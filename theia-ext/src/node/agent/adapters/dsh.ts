/**
 * dsh 适配器：直接消费 ACP，不再经过 HTTP 桥。
 *
 * - 进程由 SidecarSupervisor 管理，Adapter 只负责协议与会话映射。
 * - 事件映射为应用领域模型；历史由 TranscriptStore 持久化。
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  AgentEvent,
  AgentMessage,
  AgentModelRef,
  AgentPart,
  AgentSession,
  EngineCapabilities,
  EngineKind,
  EngineStatus,
  PermissionRequest
} from '../../../common/agent/domain.js';
import type {
  AgentEngine,
  CreateSessionInput,
  EngineRuntimeConfig,
  HistoryQuery,
  PromptInput,
  PromptResult
} from '../../../common/agent/engine.js';
import { DSH_CAPABILITIES } from '../../../common/agent/engine.js';
import { AcpClient } from '../../dsh/acp-client.js';
import type { SidecarSupervisor } from '../supervisor.js';
import { SidecarSupervisor as DefaultSupervisor } from '../supervisor.js';
import type { TranscriptStore } from '../store.js';
import { buildDshPlan, createDshSpec, DSH_ENGINE_ID, resolveDshPlugins, toDshProvider } from '../engines/dsh-spec.js';
import { resolveTaskProfile } from '../../../common/agent/tasks.js';
import {
  DATAFORGE_SESSION_CONTEXT_VERSION,
  resolveDshAgentMode,
  sessionContextFileName,
  type DshAgentMode,
  type DshSessionContext
} from '../../../common/agent/dsh-session-context.js';
import { DshContextBridge } from '../../dsh/context-bridge.js';

/**
 * 元问题模式下各 agent 的简短身份说明。
 * 只用于“你是谁/能做什么”这类对话，不注入工作流状态机，也不给业务工具。
 */
const AGENT_CHAT_IDENTITY: Record<string, string> = {
  'docs-agent': '负责数仓设计文档的编排：探索数据、生成单文档（分析需求 + 数仓设计），再交给编码与审查环节',
  'code-agent': '负责数仓编码：读取已确认的数仓设计文档与结构化设计文档模型，生成 SQL 脚本与 Spark/Flink 作业',
  'onto-agent': '负责业务本体建模：按实体类 → 属性 → 关系三阶段从表结构与字段语义生成业务本体 ModelSpec 草稿',
  'data-agent': '负责数据分析：检索已发布本体、生成并预检 SQL、执行后解读结果并说明口径与风险'
};


interface RunState {
  assistant: AgentMessage;
  text?: AgentPart & { type: 'text' };
  reasoning?: AgentPart & { type: 'reasoning' };
  used?: number;
  contextSize?: number;
  aborted?: boolean;
}

function newId(prefix: string): string {
  return `${prefix}_${randomUUID()}`;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function contentText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (!content || typeof content !== 'object') {
    return '';
  }
  const block = content as Record<string, unknown>;
  if (typeof block.text === 'string') {
    return block.text;
  }
  return '';
}

function toolInput(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object') {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : { input: raw };
    } catch {
      return { input: raw };
    }
  }
  return {};
}

function toolOutput(content: unknown): string {
  if (!Array.isArray(content)) {
    return '';
  }
  const chunks: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const record = item as Record<string, unknown>;
    const block = record.content ?? item;
    const text = contentText(block);
    if (text) {
      chunks.push(text);
    }
  }
  return chunks.join('\n');
}

export class DshAdapter implements AgentEngine {
  readonly kind: EngineKind = 'dsh';
  readonly capabilities: EngineCapabilities = DSH_CAPABILITIES;

  private readonly supervisor: SidecarSupervisor;
  private readonly store: TranscriptStore;
  private client?: AcpClient;
  private config?: EngineRuntimeConfig;
  private dshHome?: string;
  private started = false;
  private lastError?: EngineStatus['error'];

  private readonly sessions = new Map<string, AgentSession>();
  private readonly byEngineSession = new Map<string, AgentSession>();
  private readonly listeners = new Set<(event: AgentEvent) => void>();
  private readonly runs = new Map<string, RunState>();
  private readonly permissions = new Map<
    string,
    { sessionId: string; resolve: (decision: 'once' | 'always' | 'reject') => void }
  >();
  private readonly contextBridge = new DshContextBridge();
  private bridgeEventUnsubscribe?: () => void;
  private startPromise?: Promise<EngineStatus>;

  constructor(options: { store: TranscriptStore; supervisor?: SidecarSupervisor }) {
    this.store = options.store;
    this.supervisor = options.supervisor ?? new DefaultSupervisor();
  }

  /** token 刷新只改内存；下一轮 prompt 会写入 bridge 的新上下文。 */
  updateBackendContext(backend: { host?: string; authToken?: string }): void {
    if (!this.config) return;
    this.config = {
      ...this.config,
      backend: { ...(this.config.backend ?? {}), ...backend }
    };
  }

  subscribe(listener: (event: AgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: AgentEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        console.warn('[dsh-adapter] listener 异常', error);
      }
    }
  }

  async start(config: EngineRuntimeConfig): Promise<EngineStatus> {
    if (this.started && this.status().state === 'ready') return this.status();
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.startInternal(config).finally(() => { this.startPromise = undefined; });
    return this.startPromise;
  }

  private async startInternal(config: EngineRuntimeConfig): Promise<EngineStatus> {
    this.config = config;
    const plugins = resolveDshPlugins();
    await this.contextBridge.ensureStarted();
    const plan = buildDshPlan(config, plugins, this.contextBridge.environment);
    if (!plan) {
      this.lastError = { code: 'DSH_NOT_FOUND', message: '未找到 dsh 可执行文件' };
      throw new Error(this.lastError.message);
    }
    this.dshHome = plan.dshHome;
    const spec = createDshSpec(config, plugins, this.contextBridge.environment);
    const started = await this.supervisor.start(spec, config);
    const handle = this.supervisor.handle(DSH_ENGINE_ID);
    if (!handle?.child || started.state === 'failed') {
      this.lastError = {
        code: 'DSH_START_FAILED',
        message: started.lastError ?? 'dsh 启动失败'
      };
      this.supervisor.markFailed(DSH_ENGINE_ID, this.lastError.message);
      throw new Error(this.lastError.message);
    }

    const client = new AcpClient({ child: handle.child });
    this.client = client;
    client.start();
    client.onNotification('session/update', params => this.onUpdate(params));
    client.onRequest('session/request_permission', params => this.onPermission(params));
    this.bridgeEventUnsubscribe?.();
    this.bridgeEventUnsubscribe = this.contextBridge.onEvent(event => this.onDataForgePluginEvent(event));
    client.onExit((code, signal) => {
      if (this.client !== client) return;
      this.started = false;
      this.client = undefined;
      // 非正常退出同样使旧进程的 ACP id 失效；不能只在显式 stop() 清理。
      this.byEngineSession.clear();
      this.permissions.clear();
      this.emit({
        type: 'engine.error',
        error: {
          code: 'DSH_EXITED',
          message: `dsh 进程已退出 (code=${code ?? '?'}, signal=${signal ?? '?'})`
        }
      });
    });

    try {
      await client.request(
        'initialize',
        {
          protocolVersion: 1,
          clientInfo: { name: 'dataforge-agent-adapter', version: '0.1.0' },
          clientCapabilities: {}
        },
        60_000
      );
      this.supervisor.markReady(DSH_ENGINE_ID);
      this.started = true;
      this.lastError = undefined;
      const status = this.status();
      this.emit({ type: 'engine.status', status });
      return status;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.lastError = { code: 'DSH_INIT_FAILED', message };
      this.supervisor.markFailed(DSH_ENGINE_ID, message);
      await this.stop();
      throw new Error(`dsh 初始化失败: ${message}`);
    }
  }

  async stop(): Promise<void> {
    this.started = false;
    await this.supervisor.stop(DSH_ENGINE_ID);
    this.client?.dispose();
    this.client = undefined;
    this.bridgeEventUnsubscribe?.();
    this.bridgeEventUnsubscribe = undefined;
    await this.contextBridge.stop();
    // ACP session id 只对当前 dsh 进程有效。清空进程内映射，下一轮必须
    // 先尝试 resume；resume 失败时新建，不能把旧 id 直接发给重启后的进程。
    this.byEngineSession.clear();
    this.permissions.clear();
    for (const session of this.sessions.values()) {
      session.status = 'idle';
    }
  }

  status(): EngineStatus {
    const sidecar = this.supervisor.status(DSH_ENGINE_ID);
    const state: EngineStatus['state'] =
      sidecar.state === 'ready'
        ? 'ready'
        : sidecar.state === 'starting'
          ? 'starting'
          : sidecar.state === 'degraded'
            ? 'degraded'
            : sidecar.state === 'failed'
              ? 'failed'
              : 'stopped';
    return {
      kind: 'dsh',
      state,
      pid: sidecar.pid,
      model: this.config
        ? { provider: this.config.model.provider, id: this.config.model.id }
        : undefined,
      cwd: this.config?.cwd,
      error: this.lastError,
      capabilities: this.capabilities
    };
  }

  private async requireClient(): Promise<AcpClient> {
    if (this.client && this.started) return this.client;
    if (this.config) {
      // 崩溃后 supervisor 可能已自动拉起新进程；这里重新绑定 ACP 并 initialize。
      await this.start(this.config);
      if (this.client && this.started) return this.client;
    }
    throw new Error('dsh 引擎未启动');
  }

  async createSession(input: CreateSessionInput): Promise<AgentSession> {
    const client = await this.requireClient();
    const created = await client.request('session/new', { cwd: input.directory, mcpServers: [] });
    const now = Date.now();
    const session: AgentSession = {
      id: newId('ses'),
      engine: 'dsh',
      engineSessionId: String(created?.sessionId ?? ''),
      title: input.title ?? '',
      directory: input.directory,
      parentId: input.parentId,
      createdAt: now,
      updatedAt: now,
      status: 'idle',
      model: input.model ?? (this.config ? { provider: this.config.model.provider, id: this.config.model.id } : undefined),
      metadata: input.metadata
    };
    this.sessions.set(session.id, session);
    if (session.engineSessionId) {
      this.byEngineSession.set(session.engineSessionId, session);
    }
    this.store.upsertSession(session);
    this.emit({ type: 'session.created', session: clone(session) });
    return clone(session);
  }

  async listSessions(filter: { directory?: string } = {}): Promise<AgentSession[]> {
    return this.store.listSessions(filter);
  }

  async getSession(id: string): Promise<AgentSession | null> {
    return this.store.getSession(id);
  }

  async updateSession(id: string, patch: { title?: string }): Promise<AgentSession> {
    const session = this.store.getSession(id);
    if (!session) {
      throw new Error(`会话不存在: ${id}`);
    }
    if (patch.title !== undefined) {
      session.title = patch.title;
    }
    session.updatedAt = Date.now();
    this.store.upsertSession(session);
    this.sessions.set(id, session);
    this.emit({ type: 'session.updated', session: clone(session) });
    return session;
  }

  async deleteSession(id: string): Promise<void> {
    const session = this.store.getSession(id);
    if (!session) {
      return;
    }
    if (session.engineSessionId) {
      try {
        await this.client?.request('session/close', { sessionId: session.engineSessionId }, 10_000);
      } catch (error) {
        console.warn('[dsh-adapter] 关闭 ACP 会话失败（忽略）', error);
      }
      this.byEngineSession.delete(session.engineSessionId);
    }
    this.sessions.delete(id);
    this.store.deleteSession(id);
    this.emit({ type: 'session.deleted', sessionId: id });
  }

  async getMessages(id: string, query: HistoryQuery = {}): Promise<AgentMessage[]> {
    return this.store.getMessages(id, query);
  }

  async prompt(sessionId: string, input: PromptInput & { suppressTranscript?: boolean }): Promise<PromptResult> {
    let client = await this.requireClient();
    const session = this.store.getSession(sessionId);
    if (!session) {
      throw new Error(`会话不存在: ${sessionId}`);
    }
    if (session.status === 'busy') {
      throw new Error('当前会话仍在执行中，请等待或先中断');
    }
    const turnId = `turn_${randomUUID()}`;
    const mode = resolveDshAgentMode(input);

    const text = input.text || (input.parts ?? []).filter(part => part.type === 'text').map(part => part.text).join('\n');
    const now = Date.now();
    const suppressTranscript = input.suppressTranscript === true;
    const user: AgentMessage = {
      id: newId('msg'),
      sessionId,
      role: 'user',
      createdAt: now,
      status: 'completed',
      parts: [{ type: 'text', id: newId('prt'), sessionId, messageId: '', text }]
    };
    user.parts[0].messageId = user.id;
    const assistant: AgentMessage = {
      id: newId('msg'),
      sessionId,
      role: 'assistant',
      createdAt: now,
      status: 'streaming',
      model: input.model ?? session.model,
      parts: []
    };
    if (!suppressTranscript) {
      this.store.appendMessage(user);
      this.store.appendMessage(assistant);
      this.emit({ type: 'message.created', message: clone(user) });
      this.emit({ type: 'message.created', message: clone(assistant) });
    }

    session.status = 'busy';
    session.updatedAt = now;
    this.store.upsertSession(session);
    this.emit({ type: 'session.status', sessionId, status: 'busy' });

    const run: RunState = { assistant };
    this.runs.set(sessionId, run);

    try {
      const acpSessionId = await this.ensureAcpSession(session);
      // 请求里带了模型且与当前不一致时，真正切一次引擎模型（否则只是写进消息元数据）
      if (input.model && (input.model.provider !== session.model?.provider || input.model.id !== session.model?.id)) {
        try {
          await this.setModel(sessionId, input.model);
          // setModel 改的是 store 里的副本；本函数稍后会 upsert 自己的 session，
          // 不同步过来会把旧模型写回去，导致下一轮又切一次。
          session.model = input.model;
        } catch (error) {
          console.warn('[dsh-adapter] 切换模型失败，沿用当前模型', error);
        }
      }
      this.writeSessionContext(session, input, acpSessionId, turnId, mode);
      // ensureAcpSession 期间进程可能再次退出；不能继续使用函数开头的旧 client。
      if (this.client !== client || !this.started) {
        client = await this.requireClient();
      }
      try {
        await client.request('session/prompt', {
          sessionId: acpSessionId,
          prompt: [{ type: 'text', text }]
        }, 15 * 60_000);
      } catch (error) {
        if (this.client === client && this.started) throw error;
        // 进程代际已变化：重建 ACP 会话绑定后只重试一次，避免重复执行成功请求。
        // 只有传输层在写出前失败时才应重试；无法判断是否已受理时直接交给下一轮。
        const message = error instanceof Error ? error.message : String(error);
        if (!/dsh (?:客户端未启动|进程已退出|客户端已释放)/.test(message)) throw error;
        client = await this.requireClient();
        const recoveredAcpId = await this.ensureAcpSession(session);
        this.writeSessionContext(session, input, recoveredAcpId, turnId, mode);
        await client.request('session/prompt', {
          sessionId: recoveredAcpId,
          prompt: [{ type: 'text', text }]
        }, 15 * 60_000);
      }

      if (run.text) {
        run.text.text = run.text.text;
        this.emit({ type: 'part.updated', part: clone(run.text) });
      }
      if (run.reasoning) {
        this.emit({ type: 'part.updated', part: clone(run.reasoning) });
      }
      if (run.used !== undefined) {
        const step: AgentPart = {
          type: 'step',
          id: newId('prt'),
          sessionId,
          messageId: assistant.id,
          tokens: {
            input: run.used,
            output: 0,
            reasoning: 0,
            cacheRead: 0,
            cacheWrite: 0,
            total: run.used
          }
        };
        assistant.parts.push(step);
        this.emit({ type: 'part.updated', part: clone(step) });
      }
      assistant.status = run.aborted ? 'aborted' : 'completed';
      assistant.completedAt = Date.now();
      this.emit({ type: 'message.updated', message: clone(assistant) });

      session.status = 'idle';
      session.updatedAt = Date.now();
      this.store.upsertSession(session);
      this.store.touchMessage(sessionId);
      this.emit({ type: 'session.status', sessionId, status: 'idle' });
      this.runs.delete(sessionId);
      return { messageId: assistant.id, status: run.aborted ? 'aborted' : 'completed' };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      assistant.status = run.aborted ? 'aborted' : 'error';
      assistant.completedAt = Date.now();
      const errorPart: AgentPart = {
        type: 'error',
        id: newId('prt'),
        sessionId,
        messageId: assistant.id,
        message
      };
      assistant.parts.push(errorPart);
      this.emit({ type: 'part.updated', part: clone(errorPart) });
      this.emit({ type: 'message.updated', message: clone(assistant) });

      session.status = 'idle';
      session.updatedAt = Date.now();
      this.store.upsertSession(session);
      this.store.touchMessage(sessionId);
      this.emit({ type: 'session.status', sessionId, status: 'idle' });
      this.runs.delete(sessionId);
      return {
        messageId: assistant.id,
        status: run.aborted ? 'aborted' : 'error',
        error: { code: 'DSH_PROMPT_FAILED', message }
      } as PromptResult;
    } finally {
      this.contextBridge.clearRunContext(sessionId, turnId);
    }
  }

  /** 写入 v3 会话绑定和本轮后端上下文；凭据只进内存桥，不进 JSON 文件。 */
  private writeSessionContext(
    session: AgentSession,
    input: PromptInput,
    acpSessionId: string,
    turnId: string,
    mode: DshAgentMode,
  ): void {
    if (!this.dshHome || !acpSessionId) throw new Error('E_SESSION_CONTEXT: dsh home 或 ACP session id 缺失');
    const backend = input.backend ?? this.config?.backend;
    this.contextBridge.setRunContext(session.id, turnId, {
      ...(backend?.host ? { apiHost: backend.host } : {}),
      ...(backend?.authToken ? { authToken: backend.authToken } : {}),
      identity: input.identity ?? this.config?.identity
    });

    const metadataTask = session.metadata?.taskProfile;
    const taskId = input.taskProfile ?? (typeof metadataTask === 'string' ? metadataTask : undefined) ?? 'generic';
    const profile = resolveTaskProfile(taskId);
    const chatIdentity = input.chat === true && input.agent ? input.agent : undefined;
    const identity = chatIdentity ? AGENT_CHAT_IDENTITY[chatIdentity] : undefined;
    // 诊断/分析等固定入口不是 docs/code 业务轮次：用引擎无关提示模板，
    // 但不给对应模式的工具与工作流提示。data 模式的提示由 df-data-mode 插件提供。
    const standaloneProfile = !chatIdentity && (profile.id === 'diag' || (profile.id === 'analysis' && mode !== 'data'))
      ? profile
      : undefined;
    const taskPrompt = chatIdentity
      ? [
          `你是 DataForge 的 ${chatIdentity}，${identity ?? '负责协助用户完成当前任务'}。`,
          '当前用户在询问你的身份或能力，不是业务任务：只做简洁、具体的介绍，',
          '不要调用任何业务工具，不要启动文档/编码/建模/诊断/问数工作流。'
        ].join('\n')
      : standaloneProfile?.systemPrompt;
    const context: DshSessionContext = {
      schemaVersion: DATAFORGE_SESSION_CONTEXT_VERSION,
      acpSessionId,
      dataforgeSessionId: session.id,
      turnId,
      mode,
      workspace: session.directory,
      taskProfile: chatIdentity ? 'generic' : profile.id,
      bridgeUrl: this.contextBridge.url,
      // 数据探索当前选中的数据源：由 DataExploreWidget 从数据源选择框状态透传，
      // data-agent 的 validate/execute 只认这份上下文，不再接受工具参数覆盖。
      ...(mode === 'data' && input.datasource ? { datasource: input.datasource } : {}),
      ...(mode === 'data' && input.publishVersion !== undefined ? { publishVersion: input.publishVersion } : {}),
      ...(taskPrompt ? { taskPrompt } : {}),
      ...(standaloneProfile?.outputContract ? { outputContract: standaloneProfile.outputContract } : {})
    };

    const dir = path.join(this.dshHome, 'dataforge-session-contexts');
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, sessionContextFileName(acpSessionId));
    const temp = `${target}.${process.pid}.${turnId}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(context, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temp, target);
  }

  private async ensureAcpSession(session: AgentSession): Promise<string> {
    const client = await this.requireClient();
    if (session.engineSessionId && this.byEngineSession.has(session.engineSessionId)) {
      return session.engineSessionId;
    }
    if (session.engineSessionId) {
      try {
        await client.request('session/resume', { sessionId: session.engineSessionId, cwd: session.directory }, 30_000);
        this.byEngineSession.set(session.engineSessionId, session);
        return session.engineSessionId;
      } catch (error) {
        console.warn('[dsh-adapter] resume 失败，将新建 ACP 会话', error);
      }
    }
    const created = await client.request('session/new', { cwd: session.directory, mcpServers: [] });
    session.engineSessionId = String(created?.sessionId ?? '');
    if (session.engineSessionId) {
      this.byEngineSession.set(session.engineSessionId, session);
    }
    this.store.upsertSession(session);
    return session.engineSessionId;
  }

  async interrupt(sessionId: string): Promise<void> {
    const session = this.store.getSession(sessionId);
    const run = this.runs.get(sessionId);
    if (run) {
      run.aborted = true;
    }
    if (session?.engineSessionId && this.client) {
      // ACP 的 session/cancel 是通知（无 id、无响应）。之前用 request() 发，
      // DSH 不回响应时 HTTP /interrupt 会一直等到 10s 超时，界面看起来“停不下来”。
      try {
        this.client.notify('session/cancel', { sessionId: session.engineSessionId });
      } catch (error) {
        console.warn('[dsh-adapter] 发送取消通知失败', error);
      }
    }
    if (session) {
      session.status = 'idle';
      this.store.upsertSession(session);
      this.emit({ type: 'session.status', sessionId, status: 'idle' });
    }
  }

  async respondPermission(requestId: string, decision: 'once' | 'always' | 'reject'): Promise<void> {
    const pending = this.permissions.get(requestId);
    if (!pending) {
      return;
    }
    this.permissions.delete(requestId);
    pending.resolve(decision);
    this.emit({ type: 'permission.resolved', requestId, decision });
  }

  async setModel(sessionId: string, model: AgentModelRef): Promise<void> {
    const client = await this.requireClient();
    const session = this.store.getSession(sessionId);
    if (!session?.engineSessionId) {
      throw new Error('会话尚未建立 ACP 会话');
    }
    await client.request('session/set_config_option', {
      sessionId: session.engineSessionId,
      configId: 'model',
      // ACP 的选项值是 dsh 注册的 provider/model，需要做一次 provider 归一化
      value: `${toDshProvider(model.provider)}/${model.id}`
    });
    session.model = model;
    this.store.upsertSession(session);
    this.emit({ type: 'session.updated', session: clone(session) });
  }

  /** 该工具调用是否是沙箱提权（wide-mode 重试）。 */
  private isSandboxEscalation(sessionId: string, callId: string): boolean {
    const run = this.runs.get(sessionId);
    const part = run?.assistant.parts.find(
      candidate => candidate.type === 'tool' && candidate.callId === callId
    );
    if (!part || part.type !== 'tool') {
      return false;
    }
    const input = part.input as Record<string, unknown> | undefined;
    return !!input && ('sandbox_permissions' in input || 'justification' in input);
  }

  private onPermission(params: any): Promise<unknown> {
    const session = this.byEngineSession.get(String(params?.sessionId ?? ''));
    const sessionId = session?.id ?? '';
    const toolName = String(params?.toolCall?.toolCallId ?? 'tool');
    const mode = this.config?.permissionMode ?? 'ask';

    const decide = async (): Promise<'once' | 'always' | 'reject'> => {
      // 沙箱提权请求（工具参数带 sandbox_permissions/justification）绝不自动放行：
      // 否则模型可以写工作区之外的文件（例如父进程写入的任务预设）。
      if (mode === 'auto' && this.isSandboxEscalation(sessionId, toolName)) {
        console.warn(`[dsh-adapter] 拒绝沙箱提权请求 call=${toolName}`);
        return 'reject';
      }
      if (mode === 'auto') {
        return 'once';
      }
      if (mode === 'reject') {
        return 'reject';
      }
      const requestId = newId('perm');
      const request: PermissionRequest = {
        id: requestId,
        sessionId,
        toolName,
        permission: 'tool',
        patterns: [toolName],
        metadata: { callId: params?.toolCall?.toolCallId }
      };
      const answer = new Promise<'once' | 'always' | 'reject'>(resolve => {
        this.permissions.set(requestId, { sessionId, resolve });
      });
      this.emit({ type: 'permission.requested', request });
      const decision = await answer;
      this.emit({ type: 'permission.resolved', requestId, decision });
      return decision;
    };

    return decide().then(decision =>
      decision === 'reject'
        ? { outcome: { outcome: 'reject_once', optionId: 'reject-once' } }
        : { outcome: { outcome: 'allow_once', optionId: 'allow-once' } }
    );
  }

  /** DataForge 插件事件 → 主会话时间线。子工具保留 dispatch/child 关联，供递归展示。 */
  private onDataForgePluginEvent(event: Record<string, unknown>): void {
    const sessionId = String(event.dataforgeSessionId ?? event.parentSessionId ?? '');
    if (!sessionId) return;
    const run = this.runs.get(sessionId);
    if (!run || run.aborted) return;

    const type = String(event.type ?? '');
    const isSubagentLifecycle = type.startsWith('subagent.');
    const isChildTool = type.startsWith('tool.') && !!event.dispatchId && !!event.childSessionId && event.childSessionId !== sessionId;
    const callId = String(event.callId ?? event.dispatchId ?? newId('df'));
    const dispatchId = typeof event.dispatchId === 'string' ? event.dispatchId : undefined;
    const childSessionId = typeof event.childSessionId === 'string' ? event.childSessionId : undefined;
    const agentId = typeof event.agentId === 'string' ? event.agentId : undefined;

    if (type === 'tool.started' || type === 'subagent.started') {
      const name = isSubagentLifecycle ? 'subagent' : String(event.tool ?? 'tool');
      const input = (event.input && typeof event.input === 'object' && !Array.isArray(event.input)
        ? event.input
        : isSubagentLifecycle ? { agentId } : {}) as Record<string, unknown>;
      const metadata = {
        ...(dispatchId ? { dispatchId } : {}),
        ...(childSessionId ? { childSessionId } : {}),
        ...(agentId ? { agentId } : {}),
        ...(isChildTool ? { role: 'child' as const } : {})
      };
      let part = run.assistant.parts.find(
        item => item.type === 'tool' && item.callId === callId &&
          (!isChildTool || !item.metadata?.dispatchId || item.metadata.dispatchId === dispatchId)
      ) as (AgentPart & { type: 'tool' }) | undefined;
      if (part) {
        // ACP 可能先于插件发出同名 tool_call；补齐业务输入与父子关系，避免重复行。
        part.name = name;
        part.input = { ...part.input, ...input };
        part.metadata = { ...part.metadata, ...metadata };
        part.title = name;
      } else {
        part = {
          type: 'tool', id: newId('prt'), sessionId, messageId: run.assistant.id,
          callId, name, input, status: 'running', title: name,
          metadata, startedAt: Date.now()
        };
        run.assistant.parts.push(part);
      }
      this.emit({ type: 'part.updated', part: clone(part) });
      return;
    }

    if (type === 'tool.succeeded' || type === 'tool.failed' ||
      type === 'subagent.completed' || type === 'subagent.failed' || type === 'subagent.cancelled') {
      const part = run.assistant.parts.find(
        item => item.type === 'tool' && item.callId === callId &&
          (!isChildTool || item.metadata?.dispatchId === dispatchId)
      ) as (AgentPart & { type: 'tool' }) | undefined;
      if (!part) return;
      const failed = type === 'tool.failed' || type === 'subagent.failed' || type === 'subagent.cancelled';
      part.status = failed ? 'error' : 'completed';
      if (typeof event.output === 'string') {
        part.output = event.output;
      } else if (event.output !== undefined && event.output !== null) {
        try {
          part.output = JSON.stringify(event.output, null, 2).slice(0, 8000);
        } catch {
          // 不可序列化的事件负载保留上一次输出，不影响状态收敛。
        }
      }
      part.error = failed
        ? String(event.error ?? event.output ?? (type === 'subagent.cancelled' ? '子智能体已停止' : '工具执行失败'))
        : undefined;
      part.endedAt = Date.now();
      if (dispatchId || childSessionId) {
        part.metadata = {
          ...part.metadata,
          ...(dispatchId ? { dispatchId } : {}),
          ...(childSessionId ? { childSessionId } : {})
        };
      }
      this.emit({ type: 'part.updated', part: clone(part) });
    }
  }

  private onUpdate(params: any): void {
    const session = this.byEngineSession.get(String(params?.sessionId ?? ''));
    if (!session) {
      return;
    }
    const run = this.runs.get(session.id);
    if (!run) {
      return;
    }
    // 用户已中断：DSH 取消是异步的，收尾阶段仍可能送来 chunk/tool_call；
    // 不再写入时间线，避免“点了停止还在继续输出”。
    if (run.aborted) {
      return;
    }
    const update = params?.update;
    if (!update || typeof update !== 'object') {
      return;
    }

    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const delta = contentText(update.content);
        if (!delta) {
          return;
        }
        if (!run.text) {
          run.text = {
            type: 'text',
            id: newId('prt'),
            sessionId: session.id,
            messageId: run.assistant.id,
            text: ''
          };
          run.assistant.parts.push(run.text);
          this.emit({ type: 'part.updated', part: clone(run.text) });
        }
        run.text.text += delta;
        this.emit({
          type: 'part.delta',
          sessionId: session.id,
          messageId: run.assistant.id,
          partId: run.text.id,
          channel: 'text',
          delta
        });
        return;
      }
      case 'agent_thought_chunk': {
        const delta = contentText(update.content);
        if (!delta) {
          return;
        }
        if (!run.reasoning) {
          run.reasoning = {
            type: 'reasoning',
            id: newId('prt'),
            sessionId: session.id,
            messageId: run.assistant.id,
            text: ''
          };
          run.assistant.parts.push(run.reasoning);
          this.emit({ type: 'part.updated', part: clone(run.reasoning) });
        }
        run.reasoning.text += delta;
        this.emit({
          type: 'part.delta',
          sessionId: session.id,
          messageId: run.assistant.id,
          partId: run.reasoning.id,
          channel: 'reasoning',
          delta
        });
        return;
      }
      case 'tool_call': {
        const part: AgentPart = {
          type: 'tool',
          id: newId('prt'),
          sessionId: session.id,
          messageId: run.assistant.id,
          callId: String(update.toolCallId ?? newId('call')),
          name: String(update.title ?? 'tool'),
          input: toolInput(update.rawInput),
          status: 'running',
          title: String(update.title ?? 'tool'),
          startedAt: Date.now()
        };
        run.assistant.parts.push(part);
        this.emit({ type: 'part.updated', part: clone(part) });
        return;
      }
      case 'tool_call_update': {
        const callId = String(update.toolCallId ?? '');
        const part = run.assistant.parts.find(
          candidate => candidate.type === 'tool' && candidate.callId === callId
        ) as (AgentPart & { type: 'tool' }) | undefined;
        if (!part) {
          return;
        }
        const rawStatus = String(update.status ?? 'completed');
        const active = rawStatus === 'pending' || rawStatus === 'in_progress' || rawStatus === 'running';
        part.status = rawStatus === 'failed' || rawStatus === 'error'
          ? 'error'
          : active ? (rawStatus === 'pending' ? 'pending' : 'running') : 'completed';
        if (update.rawInput && typeof update.rawInput === 'object' && !Array.isArray(update.rawInput)) {
          part.input = { ...part.input, ...(update.rawInput as Record<string, unknown>) };
        }
        const output = toolOutput(update.content);
        if (output) part.output = output;
        if (part.status === 'error') {
          part.error = output || '工具调用失败';
        } else if (part.status === 'completed') {
          part.error = undefined;
          part.endedAt = Date.now();
        }
        this.emit({ type: 'part.updated', part: clone(part) });
        return;
      }
      case 'usage_update': {
        if (typeof update.used === 'number') {
          run.used = update.used;
        }
        if (typeof update.size === 'number') {
          run.contextSize = update.size;
        }
        return;
      }
      default:
        return;
    }
  }
}
