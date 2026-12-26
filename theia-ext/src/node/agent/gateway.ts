/**
 * 归一化 Agent 网关（默认 127.0.0.1:4098）。
 *
 * 对外是应用自己的 Agent 协议，不模拟任何外部引擎。
 * 数据面与控制面合一：/agent/engine 切换、/agent/sessions* 会话、/agent/events SSE。
 */
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { EngineKind, SequencedAgentEvent } from '../../common/agent/domain.js';
import type { EngineRuntimeConfig, PromptInput, RevertOptions } from '../../common/agent/engine.js';
import type { AgentService } from './service.js';
import { RevertError } from './rollback/revert-error.js';

export interface AgentGatewayOptions {
  service: AgentService;
  port?: number;
  host?: string;
  token?: string;
}

interface SseClient {
  res: http.ServerResponse;
}

const MAX_BODY = 8 * 1024 * 1024;

export class AgentGateway {
  private readonly server: http.Server;
  private readonly clients = new Set<SseClient>();
  private heartbeat?: ReturnType<typeof setInterval>;
  private readonly token?: string;

  constructor(private readonly options: AgentGatewayOptions) {
    this.token = options.token ?? process.env.DATAFORGE_AGENT_TOKEN;
    this.server = http.createServer((req, res) => {
      void this.route(req, res).catch(error => {
        console.error('[agent-gateway] 请求失败', error);
        if (!res.headersSent) {
          this.json(req, res, 500, { error: error instanceof Error ? error.message : String(error) });
        } else {
          res.end();
        }
      });
    });
  }

  listen(): Promise<number> {
    const port = this.options.port ?? Number(process.env.DATAFORGE_AGENT_PORT ?? 4098);
    const host = this.options.host ?? '127.0.0.1';
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, host, () => {
        this.server.off('error', reject);
        this.heartbeat = setInterval(() => {
          this.options.service.bus.emit({ type: 'heartbeat', at: Date.now() });
        }, 30_000);
        this.heartbeat.unref?.();
        resolve((this.server.address() as AddressInfo).port);
      });
    });
  }

  async close(): Promise<void> {
    if (this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = undefined;
    }
    for (const client of this.clients) {
      client.res.end();
    }
    this.clients.clear();
    await new Promise<void>(resolve => this.server.close(() => resolve()));
  }

  /** 仅放行本机 Theia/Electron 页面来源；无 Origin 的 Node/curl 请求不受影响。 */
  private corsHeaders(req: http.IncomingMessage): Record<string, string> {
    const origin = req.headers.origin;
    if (!origin) {
      return { 'access-control-allow-origin': 'null' };
    }
    try {
      const url = new URL(origin);
      const local = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]';
      // Electron/Theia 还可能使用 app://、file:// 或自定义本地 scheme。
      const desktop = url.protocol === 'app:' || url.protocol === 'file:' || url.protocol === 'theia:';
      if (local || desktop) {
        return {
          'access-control-allow-origin': origin,
          vary: 'Origin',
          'access-control-allow-methods': 'GET,POST,PATCH,DELETE,OPTIONS',
          'access-control-allow-headers': 'content-type,x-dataforge-token,last-event-id',
          'access-control-max-age': '600'
        };
      }
    } catch {
      // 非法 Origin 不返回 ACAO。
    }
    return {};
  }

  private json(req: http.IncomingMessage, res: http.ServerResponse, status: number, body: unknown): void {
    const text = JSON.stringify(body ?? null);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(text),
      ...this.corsHeaders(req)
    });
    res.end(text);
  }

  private async body(req: http.IncomingMessage): Promise<Record<string, any>> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BODY) {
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

  private authorized(req: http.IncomingMessage): boolean {
    if (!this.token) {
      return true;
    }
    const header = req.headers['x-dataforge-token'];
    return (Array.isArray(header) ? header[0] : header) === this.token;
  }

  private async route(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!this.authorized(req)) {
      this.json(req, res, 401, { error: '缺少或无效的 token' });
      return;
    }
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const parts = url.pathname.split('/').filter(Boolean);

    if (method === 'OPTIONS') {
      res.writeHead(204, this.corsHeaders(req));
      res.end();
      return;
    }

    if (method === 'GET' && parts.join('/') === 'health') {
      const status = this.options.service.status();
      this.json(req, res, 200, {
        ok: true,
        engine: status.engine,
        state: status.status?.state ?? 'stopped',
        switching: status.switching
      });
      return;
    }

    if (method === 'GET' && parts.join('/') === 'agent/engine') {
      this.json(req, res, 200, this.options.service.status());
      return;
    }
    if (method === 'POST' && parts.join('/') === 'agent/engine') {
      const body = await this.body(req);
      if (!body.engine || !body.config) {
        this.json(req, res, 400, { error: '需要 engine 与 config' });
        return;
      }
      const config: EngineRuntimeConfig = { ...(body.config as EngineRuntimeConfig), engine: body.engine };
      const status = await this.options.service.switchEngine(body.engine, config);
      this.json(req, res, 200, { ok: true, status });
      return;
    }

    if (parts[0] === 'agent' && parts[1] === 'events' && method === 'GET') {
      await this.openEvents(req, res);
      return;
    }

    if (parts[0] === 'agent' && parts[1] === 'sessions') {
      await this.routeSessions(req, res, method, parts, url);
      return;
    }

    if (method === 'POST' && parts[0] === 'agent' && parts[1] === 'permissions' && parts[2]) {
      const body = await this.body(req);
      const decision = body.decision === 'always' ? 'always' : body.decision === 'reject' ? 'reject' : 'once';
      await this.options.service.respondPermission(parts[2], decision, body.sessionId);
      this.json(req, res, 200, { ok: true });
      return;
    }

    if (method === 'POST' && parts[0] === 'agent' && parts[1] === 'questions' && parts[2]) {
      const body = await this.body(req);
      await this.options.service.respondQuestion(parts[2], body.answers ?? [], body.sessionId, body.cancelled === true);
      this.json(req, res, 200, { ok: true });
      return;
    }

    this.json(req, res, 404, { error: `未知路径: ${method} ${url.pathname}` });
  }

  private async routeSessions(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    method: string,
    parts: string[],
    url: URL
  ): Promise<void> {
    const service = this.options.service;

    if (method === 'GET' && parts.length === 2) {
      this.json(req, res, 200, await service.listSessions({
        directory: url.searchParams.get('directory') ?? undefined,
        engine: (url.searchParams.get('engine') as EngineKind | null) ?? undefined
      }));
      return;
    }
    if (method === 'POST' && parts.length === 2) {
      const body = await this.body(req);
      if (!body.directory && body.taskProfile !== 'diag') {
        this.json(req, res, 400, { error: '需要 directory（诊断任务可使用服务端默认目录）' });
        return;
      }
      const session = await service.createSession({
        title: body.title,
        directory: body.directory,
        engine: body.engine,
        model: body.model,
        parentId: body.parentId,
        metadata: body.taskProfile ? { ...(body.metadata ?? {}), taskProfile: body.taskProfile } : body.metadata
      });
      this.json(req, res, 200, session);
      return;
    }

    const id = parts[2];
    if (!id) {
      this.json(req, res, 400, { error: '缺少会话 ID' });
      return;
    }
    if (method === 'GET' && parts.length === 3) {
      const session = await service.getSession(id);
      if (!session) {
        this.json(req, res, 404, { error: '会话不存在' });
        return;
      }
      this.json(req, res, 200, session);
      return;
    }
    if (method === 'PATCH' && parts.length === 3) {
      const body = await this.body(req);
      this.json(req, res, 200, await service.updateSession(id, { title: body.title }));
      return;
    }
    if (method === 'DELETE' && parts.length === 3) {
      await service.deleteSession(id);
      this.json(req, res, 200, true);
      return;
    }
    if (method === 'GET' && parts[3] === 'messages') {
      const before = url.searchParams.get('before') ?? undefined;
      const limit = Number(url.searchParams.get('limit') ?? 200) || 200;
      this.json(req, res, 200, await service.getMessages(id, { before, limit }));
      return;
    }
    if (method === 'POST' && parts[3] === 'prompt') {
      const body = await this.body(req);
      const input: PromptInput = {
        text: String(body.text ?? ''),
        parts: body.parts,
        model: body.model,
        taskProfile: body.taskProfile,
        agent: body.agent,
        publishVersion: typeof body.publishVersion === 'number' ? body.publishVersion : undefined,
        experimentArm: body.experimentArm === 'schema_only' ? 'schema_only' : undefined,
        // 数据探索页数据源选择框当前值；dsh 适配器仅在 data 模式写入会话上下文。
        datasource: body.datasource,
        // code 模式部署环境：用于 @依赖 完整调度任务名拼接（缺省时不写上下文）
        deployEnv: body.deployEnv === 'prod' || body.deployEnv === 'test' || body.deployEnv === 'gray' ? body.deployEnv : undefined,
        chat: body.chat === true,
        input: body.input,
        backend: body.backend,
        identity: body.identity,
        noResume: body.noResume === true
      };
      this.json(req, res, 200, await service.prompt(id, input));
      return;
    }
    if (method === 'POST' && parts[3] === 'interrupt') {
      await service.interrupt(id);
      this.json(req, res, 200, { ok: true });
      return;
    }
    if (method === 'POST' && parts[3] === 'revert') {
      const body = await this.body(req);
      const partIdOrOptions =
        typeof body.partId === 'string' && body.partId.length > 0
          ? (body.partId as string)
          : typeof body.restoreContext === 'boolean' || typeof body.restoreFiles === 'boolean'
            ? ({
                ...(typeof body.restoreContext === 'boolean'
                  ? { restoreContext: body.restoreContext }
                  : {}),
                ...(typeof body.restoreFiles === 'boolean' ? { restoreFiles: body.restoreFiles } : {})
              } satisfies RevertOptions)
            : undefined;
      try {
        const result = await service.revert(id, String(body.messageId ?? ''), partIdOrOptions);
        this.json(req, res, 200, { ok: true, result });
      } catch (error) {
        if (error instanceof RevertError) {
          this.json(req, res, error.status, {
            error: error.message,
            code: error.code,
            ...(error.detail ? { detail: error.detail } : {})
          });
          return;
        }
        throw error;
      }
      return;
    }
    if (method === 'POST' && parts[3] === 'model') {
      const body = await this.body(req);
      if (!body.model?.provider || !body.model?.id) {
        this.json(req, res, 400, { error: '需要 model.provider 与 model.id' });
        return;
      }
      await service.setModel(id, body.model);
      this.json(req, res, 200, { ok: true });
      return;
    }

    this.json(req, res, 404, { error: `未知会话路径: ${method} ${parts.join('/')}` });
  }

  private async openEvents(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      ...this.corsHeaders(req)
    });
    const client: SseClient = { res };
    this.clients.add(client);
    res.on('close', () => this.clients.delete(client));

    const rawLast = req.headers['last-event-id'];
    const last = Number(Array.isArray(rawLast) ? rawLast[0] : rawLast);
    const replay = Number.isFinite(last) ? this.options.service.bus.replay(last) : null;
    if (replay === null || !Number.isFinite(last)) {
      const snapshot: SequencedAgentEvent = {
        seq: this.options.service.bus.lastSeq,
        type: 'snapshot',
        sessions: await this.options.service.listSessions()
      };
      this.write(client, snapshot);
    } else {
      for (const event of replay) {
        this.write(client, event);
      }
    }

    const unsubscribe = this.options.service.bus.subscribe(event => this.write(client, event));
    res.on('close', unsubscribe);
  }

  private write(client: SseClient, event: SequencedAgentEvent): void {
    if (client.res.destroyed) {
      return;
    }
    client.res.write(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  }
}
