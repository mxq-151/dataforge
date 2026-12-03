/**
 * dsh ↔ opencode 协议桥。
 *
 * 监听 127.0.0.1:4096，对前端暴露原 opencode v2 的 REST + SSE 协议，
 * 底层把请求翻译成 dsh ACP（Agent Client Protocol）的 stdio JSON-RPC。
 * 这样开发助手 / 数据探索 / 调度诊断 / 本体建模等既有 UI 完全不用改协议层。
 */
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { AcpClient } from './acp-client.js';
import {
  acpContentToText,
  assistantMessage,
  globalEvent,
  newId,
  normalizeToolInput,
  reasoningPart,
  sessionJson,
  stepFinishPart,
  textPart,
  toolOutputText,
  toolPart,
  userMessage,
  type MessageEntry,
  type SessionRecord
} from './protocol.js';

export interface BridgeOptions {
  port?: number;
  /** auto=自动允许工具调用；reject=全部拒绝；ask=弹窗询问 */
  permissionMode?: 'auto' | 'reject' | 'ask';
  model?: string;
  /** 前端配置里的 provider id（用于 /api/model，保持与设置页一致） */
  providerId?: string;
  /** 模型 context 窗口；前端用它渲染上下文占用条 */
  contextWindow?: number;
  /** 会话/消息的落盘路径；重启后仍能加载历史。为空则只用内存。 */
  storePath?: string;
  version?: string;
}

interface SseClient {
  res: http.ServerResponse;
  directory?: string;
}

interface PromptRun {
  assistant: MessageEntry;
  text: Record<string, any>;
  thought?: Record<string, any>;
  used?: number;
  size?: number;
}

interface PendingPermission {
  sessionID: string;
  resolve: (reply: 'once' | 'always' | 'reject') => void;
}

const HEARTBEAT_MS = 30_000;

function normalizeDir(dir: string | undefined): string {
  if (!dir) {
    return '';
  }
  return dir.replace(/\\/g, '/').replace(/\/+$/, '');
}

function decodeHeader(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (!raw) {
    return undefined;
  }
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export class DshBridge {
  private readonly server: http.Server;
  private readonly port: number;
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly byAcp = new Map<string, SessionRecord>();
  private readonly sseClients = new Set<SseClient>();
  private readonly permissions = new Map<string, PendingPermission>();
  private readonly permissionMode: 'auto' | 'reject' | 'ask';
  private readonly model?: string;
  private readonly providerId?: string;
  private readonly contextWindow?: number;
  private readonly storePath?: string;
  private readonly version: string;
  private persistTimer?: ReturnType<typeof setTimeout>;
  private readyGate?: Promise<void>;
  private resolveReady?: () => void;
  private rejectReady?: (error: Error) => void;
  private client: AcpClient | undefined;
  private heartbeat: ReturnType<typeof setInterval> | undefined;

  constructor(options: BridgeOptions = {}) {
    this.port = options.port ?? 4096;
    this.permissionMode = options.permissionMode ?? 'ask';
    this.model = options.model;
    this.providerId = options.providerId;
    this.contextWindow = options.contextWindow;
    this.storePath = options.storePath;
    this.version = options.version ?? 'dsh-bridge/0.1.0';
    this.loadStore();
    this.server = http.createServer((req, res) => {
      void this.route(req, res).catch(error => {
        console.error('[dsh-bridge] 请求处理失败', error);
        if (!res.headersSent) {
          this.json(res, 500, { error: error instanceof Error ? error.message : String(error) });
        } else {
          res.end();
        }
      });
    });
  }

  listen(): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, '127.0.0.1', () => {
        this.server.off('error', reject);
        const address = this.server.address() as AddressInfo;
        this.heartbeat = setInterval(() => {
          this.broadcast('server.heartbeat', {});
        }, HEARTBEAT_MS);
        this.heartbeat.unref?.();
        resolve(address.port);
      });
    });
  }

  async close(): Promise<void> {
    this.persist();
    if (this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = undefined;
    }
    for (const client of this.sseClients) {
      client.res.end();
    }
    this.sseClients.clear();
    await new Promise<void>(resolve => this.server.close(() => resolve()));
  }

  attachClient(client: AcpClient): void {
    this.client = client;
    client.onNotification('session/update', params => this.onAcpUpdate(params));
    client.onRequest('session/request_permission', params => this.onPermissionRequest(params));
    client.onExit(() => {
      for (const session of this.sessions.values()) {
        session.busy = false;
      }
      this.broadcast('session.status', { sessionID: '', status: { type: 'idle' } });
    });
  }

  getSessionCount(): number {
    return this.sessions.size;
  }

  /**
   * 允许界面先挂载、ACP 在后台初始化：prompt 会等这个 gate。
   * 未调用时（测试/纯桥接）不阻塞任何请求。
   */
  setReadyGate(): void {
    this.readyGate = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    // gate 可能一直没人 await（界面只读历史时），避免 unhandled rejection。
    void this.readyGate.catch(() => undefined);
  }

  markReady(): void {
    this.resolveReady?.();
    this.resolveReady = undefined;
    this.rejectReady = undefined;
  }

  failReady(error: Error): void {
    this.rejectReady?.(error);
    this.resolveReady = undefined;
    this.rejectReady = undefined;
  }

  private async waitReady(): Promise<void> {
    if (this.readyGate) {
      await this.readyGate;
    }
  }

  /** 从 storePath 恢复会话与消息（不含临时流式状态）。 */
  private loadStore(): void {
    if (!this.storePath) {
      return;
    }
    try {
      const raw = fs.readFileSync(this.storePath, 'utf8');
      const data = JSON.parse(raw) as { sessions?: Array<Record<string, any>> };
      for (const item of data.sessions ?? []) {
        if (!item?.id) {
          continue;
        }
        const { messages, currentRun: _run, busy: _busy, ...rest } = item;
        const session: SessionRecord = { ...(rest as SessionRecord), busy: false };
        this.sessions.set(session.id, session);
        if (Array.isArray(messages)) {
          this.messages.set(session.id, messages);
        }
      }
      if (this.sessions.size > 0) {
        console.log(`[dsh-bridge] 已载入 ${this.sessions.size} 个持久化会话`);
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        console.warn('[dsh-bridge] 会话存储读取失败', error);
      }
    }
  }

  /** 合并写盘，避免流式期间每个事件都写文件。 */
  private schedulePersist(): void {
    if (!this.storePath || this.persistTimer) {
      return;
    }
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      this.persist();
    }, 150);
    this.persistTimer.unref?.();
  }

  private persist(): void {
    if (!this.storePath) {
      return;
    }
    try {
      const payload = {
        version: 1,
        sessions: [...this.sessions.values()].map(session => ({
          ...session,
          currentRun: undefined,
          messages: (this.messages.get(session.id) ?? []).slice(-500)
        }))
      };
      const tmp = `${this.storePath}.tmp`;
      fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(payload));
      fs.renameSync(tmp, this.storePath);
    } catch (error) {
      console.warn('[dsh-bridge] 会话存储写入失败', error);
    }
  }

  /** 重启后首次使用某个会话时，优先 resume dsh 侧会话；失败再新建。 */
  private async ensureAcpSession(session: SessionRecord): Promise<void> {
    const client = this.client;
    if (!client) {
      throw new Error('dsh 引擎未启动');
    }
    if (session.acpSessionId && this.byAcp.has(session.acpSessionId)) {
      return;
    }
    if (session.acpSessionId) {
      try {
        await client.request('session/resume', { sessionId: session.acpSessionId, cwd: session.directory }, 30_000);
        this.byAcp.set(session.acpSessionId, session);
        return;
      } catch (error) {
        console.warn(
          `[dsh-bridge] 恢复 ACP 会话失败，将新建：${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
    const created = await client.request('session/new', { cwd: session.directory, mcpServers: [] });
    session.acpSessionId = String(created?.sessionId ?? newId('acp'));
    this.byAcp.set(session.acpSessionId, session);
  }

  private json(res: http.ServerResponse, status: number, body: unknown, headers?: Record<string, string>): void {
    const text = JSON.stringify(body ?? null);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(text),
      ...headers
    });
    res.end(text);
  }

  private fail(res: http.ServerResponse, status: number, message: string): void {
    this.json(res, status, { name: 'DshBridgeError', data: { message } });
  }

  private broadcast(type: string, properties: Record<string, unknown>, session?: SessionRecord): void {
    const frame = `data: ${JSON.stringify(globalEvent(session?.directory ?? '', type, properties))}\n\n`;
    for (const client of this.sseClients) {
      // 带目录的客户端只收自己目录的事件，复刻 opencode 的 x-opencode-directory 隔离。
      if (client.directory && session && normalizeDir(client.directory) !== normalizeDir(session.directory)) {
        continue;
      }
      if (!client.res.destroyed) {
        client.res.write(frame);
      }
    }
  }

  private emit(type: string, properties: Record<string, unknown>, session: SessionRecord): void {
    session.updatedAt = Date.now();
    this.broadcast(type, properties, session);
  }

  private async route(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const parts = url.pathname
      .split('/')
      .filter(Boolean)
      .map(segment => {
        try {
          return decodeURIComponent(segment);
        } catch {
          return segment;
        }
      });

    // ── 健康检查与事件流 ──
    if (method === 'GET' && parts[0] === 'health') {
      this.json(res, 200, { healthy: !!this.client, version: this.version });
      return;
    }
    if (method === 'GET' && (parts.join('/') === 'event' || parts.join('/') === 'global/event')) {
      this.openEventStream(req, res, url.searchParams.get('directory') ?? undefined);
      return;
    }
    if (method === 'GET' && parts.join('/') === 'global/health') {
      this.json(res, 200, { healthy: !!this.client, version: this.version });
      return;
    }

    // ── 模型 / 配置：前端只读用途，给出最小可用响应 ──
    if (method === 'GET' && parts.join('/') === 'api/model') {
      const directory = url.searchParams.get('directory') ?? '';
      const model = this.model ?? 'deepseek-v4-flash';
      const providerID = this.providerId ?? 'deepseek';
      // 前端按 (providerID, modelID) 精确匹配；给真实条目，避免每次发送都打 4 次
      // 「模型表中无 xxx」的警告并回落硬编码窗口。
      this.json(res, 200, {
        location: { directory },
        data: [
          {
            id: model,
            providerID,
            name: model,
            limit: { context: this.contextWindow ?? 128_000 }
          }
        ]
      });
      return;
    }
    if (method === 'GET' && parts[0] === 'config') {
      this.json(res, 200, {
        model: this.model ?? 'deepseek-v4-flash',
        provider: this.providerId ?? 'deepseek-official'
      });
      return;
    }
    if (method === 'GET' && parts.join('/') === 'config/providers') {
      this.json(res, 200, { providers: [], default: {} });
      return;
    }
    if (method === 'GET' && parts[0] === 'provider') {
      this.json(res, 200, { all: [], default: {}, connected: ['deepseek'] });
      return;
    }

    // ── 会话管理 ──
    if (parts[0] === 'session') {
      await this.routeSession(req, res, method, parts, url);
      return;
    }

    // ── 权限 / 提问回复 ──
    if (method === 'POST' && parts[0] === 'permission' && parts[2] === 'reply') {
      await this.replyPermission(res, parts[1], bodyString(await this.readBody(req)));
      return;
    }
    if (method === 'POST' && parts[0] === 'question' && (parts[2] === 'reply' || parts[2] === 'reject')) {
      await this.replyPermission(res, parts[1], parts[2] === 'reject' ? 'reject' : 'once');
      return;
    }

    this.fail(res, 404, `未知路径: ${req.method} ${url.pathname}`);
  }

  private openEventStream(req: http.IncomingMessage, res: http.ServerResponse, directory?: string): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    const client: SseClient = { res, directory: directory ? decodeURIComponentSafe(directory) : undefined };
    this.sseClients.add(client);
    res.write(`data: ${JSON.stringify(globalEvent(client.directory ?? '', 'server.connected', {}))}\n\n`);
    req.on('close', () => this.sseClients.delete(client));
  }

  private directoryOf(req: http.IncomingMessage, url: URL): string {
    const fromQuery = url.searchParams.get('directory') ?? url.searchParams.get('location[directory]');
    return normalizeDir(fromQuery ? decodeURIComponentSafe(fromQuery) : decodeHeader(req.headers['x-opencode-directory']));
  }

  private async routeSession(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    method: string,
    parts: string[],
    url: URL
  ): Promise<void> {
    const client = this.client;
    if (!client) {
      this.fail(res, 503, 'dsh 引擎未启动');
      return;
    }

    // GET /session/status
    if (method === 'GET' && parts[1] === 'status') {
      const status: Record<string, { type: string }> = {};
      for (const [id, session] of this.sessions) {
        status[id] = { type: session.busy ? 'busy' : 'idle' };
      }
      this.json(res, 200, status);
      return;
    }

    // POST /session —— 新建会话（每个 session 绑定自己的 cwd）
    if (method === 'POST' && parts.length === 1) {
      const body = (await this.readBody(req)) as Record<string, unknown>;
      const directory = this.directoryOf(req, url) || process.cwd();
      const title = typeof body.title === 'string' ? body.title : '';
      const created = await client.request('session/new', { cwd: directory, mcpServers: [] });
      const acpSessionId = String(created?.sessionId ?? newId('acp'));
      const session: SessionRecord = {
        id: newId('ses'),
        acpSessionId,
        title,
        directory,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        agent: typeof body.agent === 'string' ? body.agent : undefined,
        model: this.model,
        busy: false
      };
      this.sessions.set(session.id, session);
      this.byAcp.set(acpSessionId, session);
      this.emit('session.created', { sessionID: session.id, info: sessionJson(session) }, session);
      this.schedulePersist();
      this.json(res, 200, sessionJson(session));
      return;
    }

    // GET /session —— 按目录列出会话
    if (method === 'GET' && parts.length === 1) {
      const directory = normalizeDir(this.directoryOf(req, url));
      const list = [...this.sessions.values()]
        .filter(session => !directory || normalizeDir(session.directory) === directory)
        .map(sessionJson);
      this.json(res, 200, list);
      return;
    }

    const session = this.sessions.get(parts[1] ?? '');
    if (!session) {
      this.fail(res, 404, `会话不存在: ${parts[1] ?? ''}`);
      return;
    }

    // GET /session/{id}
    if (method === 'GET' && parts.length === 2) {
      this.json(res, 200, sessionJson(session));
      return;
    }
    // PATCH /session/{id} —— 重命名
    if (method === 'PATCH' && parts.length === 2) {
      const body = (await this.readBody(req)) as Record<string, unknown>;
      if (typeof body.title === 'string') {
        session.title = body.title;
        session.updatedAt = Date.now();
      }
      this.emit('session.updated', { sessionID: session.id, info: sessionJson(session) }, session);
      this.schedulePersist();
      this.json(res, 200, sessionJson(session));
      return;
    }
    // DELETE /session/{id}
    if (method === 'DELETE' && parts.length === 2) {
      try {
        await client.request('session/close', { sessionId: session.acpSessionId });
      } catch (error) {
        console.warn('[dsh-bridge] 关闭 ACP 会话失败（忽略）', error);
      }
      this.sessions.delete(session.id);
      if (session.acpSessionId) {
        this.byAcp.delete(session.acpSessionId);
      }
      this.broadcast('session.deleted', { sessionID: session.id, info: sessionJson(session) }, session);
      this.messages.delete(session.id);
      this.schedulePersist();
      this.json(res, 200, true);
      return;
    }
    // GET /session/{id}/children|todo
    if (method === 'GET' && parts[2] === 'children') {
      this.json(res, 200, []);
      return;
    }
    if (method === 'GET' && parts[2] === 'todo') {
      this.json(res, 200, []);
      return;
    }
    // GET /session/{id}/message —— 历史消息（支持 before 游标）
    if (method === 'GET' && parts[2] === 'message') {
      const limit = Number(url.searchParams.get('limit') ?? 200) || 200;
      const before = url.searchParams.get('before') ?? undefined;
      const entries = this.messages.get(session.id) ?? [];
      const end = before ? Math.max(0, entries.findIndex(entry => entry.info.id === before)) : entries.length;
      const start = Math.max(0, end - limit);
      const page = entries.slice(start, end);
      this.json(res, 200, page, start > 0 ? { 'x-next-cursor': entries[start - 1]?.info.id ?? '' } : undefined);
      return;
    }
    // DELETE /session/{id}/message/{messageId}
    if (method === 'DELETE' && parts[2] === 'message' && parts[3]) {
      const entries = this.messages.get(session.id) ?? [];
      this.messages.set(
        session.id,
        entries.filter(entry => entry.info.id !== parts[3])
      );
      this.json(res, 200, true);
      return;
    }
    // POST /session/{id}/abort
    if (method === 'POST' && parts[2] === 'abort') {
      try {
        await client.request('session/cancel', { sessionId: session.acpSessionId }, 10_000);
      } catch (error) {
        console.warn('[dsh-bridge] cancel 失败', error);
      }
      session.busy = false;
      this.emit('session.status', { sessionID: session.id, status: { type: 'idle' } }, session);
      this.json(res, 200, true);
      return;
    }
    // POST /session/{id}/revert —— 回退到指定消息之后
    if (method === 'POST' && parts[2] === 'revert') {
      const body = (await this.readBody(req)) as Record<string, unknown>;
      const entries = this.messages.get(session.id) ?? [];
      const index = entries.findIndex(entry => entry.info.id === body.messageID);
      if (index >= 0) {
        this.messages.set(session.id, entries.slice(0, index + 1));
      }
      this.json(res, 200, sessionJson(session));
      return;
    }
    // POST /session/{id}/summarize —— dsh ACP 无对应方法，保留调用契约
    if (method === 'POST' && parts[2] === 'summarize') {
      await this.readBody(req);
      this.emit('session.compacted', { sessionID: session.id }, session);
      this.json(res, 200, true);
      return;
    }
    // POST /session/{id}/message 与 /session/{id}/command —— 对话入口
    if (method === 'POST' && (parts[2] === 'message' || parts[2] === 'command')) {
      const body = (await this.readBody(req)) as Record<string, unknown>;
      const text = this.promptText(body);
      if (!text.trim()) {
        this.fail(res, 400, '对话内容不能为空');
        return;
      }
      const model = typeof body.model === 'object' && body.model
        ? String((body.model as Record<string, unknown>).modelID ?? this.model ?? '')
        : typeof body.model === 'string'
          ? body.model.split('/').pop()
          : this.model;
      if (typeof body.agent === 'string') {
        session.agent = body.agent;
      }
      const result = await this.runPrompt(session, text, model);
      this.json(res, 200, result);
      return;
    }

    this.fail(res, 404, `未知会话路径: ${method} ${parts.join('/')}`);
  }

  private readonly messages = new Map<string, MessageEntry[]>();

  private promptText(body: Record<string, unknown>): string {
    const rawParts = Array.isArray(body.parts) ? body.parts : [];
    const textParts = rawParts
      .filter(part => part && typeof part === 'object' && (part as Record<string, unknown>).type === 'text')
      .map(part => String((part as Record<string, unknown>).text ?? ''));
    // 不要把 opencode 的 agent/command 以 `[agent:xxx]` 形式拼进用户文本：
    // dsh 只有一个 root agent，模型会把它误读成「另一个 agent 发来的消息」。
    // agent/command 仅作为会话元数据保存（session.agent）。
    return textParts.join('\n') || (typeof body.arguments === 'string' ? body.arguments : '');
  }

  private async runPrompt(session: SessionRecord, text: string, model?: string): Promise<Record<string, unknown>> {
    // 界面可能先于 ACP 初始化完成就允许发送：这里等到真正可用为止。
    await this.waitReady();
    const client = this.client;
    if (!client) {
      throw new Error('dsh 引擎未启动');
    }
    if (session.busy) {
      throw new Error('当前会话仍在执行中，请等待或先中断');
    }
    const entries = this.messages.get(session.id) ?? [];
    const user = userMessage(session, text, model);
    // userMessage 的 text part 需要回填自己的 messageID。
    user.parts[0].messageID = user.info.id;
    entries.push(user);
    const assistant = assistantMessage(session, user.info.id, model);
    const textSegment = textPart(session, assistant.info.id);
    assistant.parts.push(textSegment);
    entries.push(assistant);
    this.messages.set(session.id, entries);

    this.emit('message.updated', { sessionID: session.id, info: user.info }, session);
    // 用户消息的正文必须作为 part 事件补发：message.updated 只带 info，
    // 前端会把本地乐观消息（id=user-*）替换成这个空 parts 的真实消息，
    // 不补发就会表现为「用户输入的内容看不到」。
    for (const part of user.parts) {
      this.emit('message.part.updated', { sessionID: session.id, part, time: Date.now() }, session);
    }
    this.emit('message.updated', { sessionID: session.id, info: assistant.info }, session);
    session.busy = true;
    this.emit('session.status', { sessionID: session.id, status: { type: 'busy' } }, session);

    const run: PromptRun = { assistant, text: textSegment };
    session.currentRun = run;

    try {
      await this.ensureAcpSession(session);
      const result = await client.request('session/prompt', {
        sessionId: session.acpSessionId,
        prompt: [{ type: 'text', text }]
      });
      const stopReason = result?.stopReason;
      this.emit(
        'message.part.updated',
        { sessionID: session.id, part: { ...textSegment, time: { ...textSegment.time, end: Date.now() } }, time: Date.now() },
        session
      );
      if (run.thought) {
        this.emit('message.part.updated', { sessionID: session.id, part: run.thought, time: Date.now() }, session);
      }
      const finish = stepFinishPart(session, assistant.info.id, run.used, run.size);
      assistant.parts.push(finish);
      this.emit('message.part.updated', { sessionID: session.id, part: finish, time: Date.now() }, session);
      assistant.info.finish = stopReason === 'cancelled' ? 'abort' : 'stop';
      assistant.info.time.completed = Date.now();
      this.emit('message.updated', { sessionID: session.id, info: assistant.info }, session);
      session.busy = false;
      this.emit('session.status', { sessionID: session.id, status: { type: 'idle' } }, session);
      this.emit('session.idle', { sessionID: session.id }, session);
      session.currentRun = undefined;
      this.schedulePersist();
      return { info: assistant.info, parts: assistant.parts };
    } catch (error) {
      session.busy = false;
      session.currentRun = undefined;
      const rawMessage = error instanceof Error ? error.message : String(error);
      const hint = /not found|404/i.test(rawMessage)
        ? '\n提示：dsh 已连通，但模型端点返回 404。DeepSeek 官方的 Base URL 应填 https://api.deepseek.com/anthropic（或留空），模型 ID 填 deepseek-flash；自建网关需支持 Anthropic Messages 的 /v1/messages。'
        : '';
      const message = `${rawMessage}${hint}`;
      console.warn(`[dsh-bridge] 对话失败: ${rawMessage}`);
      assistant.info.finish = 'error';
      this.emit('message.updated', { sessionID: session.id, info: assistant.info }, session);
      this.emit('session.error', { sessionID: session.id, error: { name: 'DshEngineError', data: { message } } }, session);
      this.emit('session.status', { sessionID: session.id, status: { type: 'idle' } }, session);
      this.emit('session.idle', { sessionID: session.id }, session);
      this.schedulePersist();
      throw error;
    }
  }

  /** 把 ACP session/update 通知翻译成 opencode 的 message.part.* 事件。 */
  private onAcpUpdate(params: any): void {
    const sessionId = String(params?.sessionId ?? '');
    const session = this.byAcp.get(sessionId);
    const run = session?.currentRun as PromptRun | undefined;
    if (!session || !run) {
      return;
    }
    const update = params?.update;
    if (!update || typeof update !== 'object') {
      return;
    }
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const delta = acpContentToText(update.content);
        if (!delta) {
          return;
        }
        run.text.text += delta;
        this.emit(
          'message.part.delta',
          { sessionID: session.id, messageID: run.assistant.info.id, partID: run.text.id, field: 'text', delta },
          session
        );
        return;
      }
      case 'agent_thought_chunk': {
        const delta = acpContentToText(update.content);
        if (!delta) {
          return;
        }
        if (!run.thought) {
          run.thought = reasoningPart(session, run.assistant.info.id);
          run.assistant.parts.push(run.thought);
        }
        run.thought.text += delta;
        this.emit(
          'message.part.delta',
          { sessionID: session.id, messageID: run.assistant.info.id, partID: run.thought.id, field: 'reasoning', delta },
          session
        );
        return;
      }
      case 'tool_call': {
        const callId = String(update.toolCallId ?? newId('call'));
        const name = String(update.title ?? 'tool');
        const part = toolPart(session, run.assistant.info.id, callId, name, normalizeToolInput(update.rawInput));
        run.assistant.parts.push(part);
        this.emit('message.part.updated', { sessionID: session.id, part, time: Date.now() }, session);
        return;
      }
      case 'tool_call_update': {
        const callId = String(update.toolCallId ?? '');
        const part = run.assistant.parts.find(
          candidate => candidate.type === 'tool' && candidate.callID === callId
        ) as Record<string, any> | undefined;
        if (!part) {
          return;
        }
        const failed = update.status === 'failed';
        part.state = {
          ...part.state,
          status: failed ? 'error' : 'completed',
          output: toolOutputText(update.content) || (failed ? '工具调用失败' : ''),
          title: part.state?.title ?? part.tool,
          time: { ...(part.state?.time ?? {}), end: Date.now() }
        };
        this.emit('message.part.updated', { sessionID: session.id, part, time: Date.now() }, session);
        return;
      }
      case 'usage_update': {
        if (typeof update.used === 'number') {
          run.used = update.used;
        }
        if (typeof update.size === 'number') {
          run.size = update.size;
        }
        return;
      }
      default:
        return;
    }
  }

  /** ACP 工具审批 → opencode permission.asked 弹窗。 */
  private async onPermissionRequest(params: any): Promise<unknown> {
    const session = this.byAcp.get(String(params?.sessionId ?? ''));
    const sessionID = session?.id ?? '';
    const toolName = String(params?.toolCall?.toolCallId ?? 'tool');
    if (this.permissionMode !== 'ask') {
      const reply = this.permissionMode === 'auto' ? 'once' : 'reject';
      this.emit('permission.replied', { sessionID, requestID: '', reply }, session ?? this.fallbackSession());
      return permissionOutcome(reply);
    }
    const requestId = newId('perm');
    const result = new Promise<'once' | 'always' | 'reject'>(resolve => {
      this.permissions.set(requestId, { sessionID, resolve });
    });
    this.emit(
      'permission.asked',
      {
        id: requestId,
        sessionID,
        permission: toolName,
        patterns: [toolName],
        metadata: { toolName },
        always: []
      },
      session ?? this.fallbackSession()
    );
    const reply = await result;
    this.emit('permission.replied', { sessionID, requestID: requestId, reply }, session ?? this.fallbackSession());
    return permissionOutcome(reply);
  }

  /** 没有匹配会话时（启动阶段）仍要给事件一个目录，避免被前端过滤掉。 */
  private fallbackSession(): SessionRecord {
    return {
      id: '',
      title: '',
      directory: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      busy: false
    };
  }

  private async replyPermission(res: http.ServerResponse, requestId: string, reply: string): Promise<void> {
    const parsed = reply === 'always' || reply === 'once' || reply === 'reject' ? reply : 'reject';
    const pending = this.permissions.get(requestId);
    if (pending) {
      this.permissions.delete(requestId);
      pending.resolve(parsed);
    }
    this.json(res, 200, true);
  }

  private readBody(req: http.IncomingMessage): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 8 * 1024 * 1024) {
          reject(new Error('请求体过大'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (chunks.length === 0) {
          resolve({});
          return;
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (error) {
          reject(new Error(`请求体不是合法 JSON: ${error instanceof Error ? error.message : String(error)}`));
        }
      });
      req.on('error', reject);
    });
  }
}

function bodyString(body: unknown): string {
  if (!body || typeof body !== 'object') {
    return 'reject';
  }
  const reply = (body as Record<string, unknown>).reply;
  return typeof reply === 'string' ? reply : 'reject';
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function permissionOutcome(reply: 'once' | 'always' | 'reject'): Record<string, unknown> {
  if (reply === 'reject') {
    return { outcome: { outcome: 'reject_once', optionId: 'reject-once' } };
  }
  return { outcome: { outcome: 'allow_once', optionId: 'allow-once' } };
}
