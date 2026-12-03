/**
 * 归一化 Agent 网关（默认 127.0.0.1:4098）。
 *
 * 与旧 opencode 桥的区别：对外是应用自己的 Agent 协议，不模拟任何引擎。
 * 数据面与控制面合一：/agent/engine 切换、/agent/sessions* 会话、/agent/events SSE。
 */
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { SequencedAgentEvent } from '../../common/agent/domain.js';
import type { EngineRuntimeConfig, PromptInput } from '../../common/agent/engine.js';
import type { AgentService } from './service.js';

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
          this.json(res, 500, { error: error instanceof Error ? error.message : String(error) });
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

  private json(res: http.ServerResponse, status: number, body: unknown): void {
    const text = JSON.stringify(body ?? null);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(text),
      'access-control-allow-origin': '*'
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
      this.json(res, 401, { error: '缺少或无效的 token' });
      return;
    }
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const parts = url.pathname.split('/').filter(Boolean);

    if (method === 'GET' && parts.join('/') === 'health') {
      const status = this.options.service.status();
      this.json(res, 200, {
        ok: true,
        engine: status.engine,
        state: status.status?.state ?? 'stopped',
        switching: status.switching
      });
      return;
    }

    if (method === 'GET' && parts.join('/') === 'agent/engine') {
      this.json(res, 200, this.options.service.status());
      return;
    }
    if (method === 'POST' && parts.join('/') === 'agent/engine') {
      const body = await this.body(req);
      if (!body.engine || !body.config) {
        this.json(res, 400, { error: '需要 engine 与 config' });
        return;
      }
      const config: EngineRuntimeConfig = { ...(body.config as EngineRuntimeConfig), engine: body.engine };
      const status = await this.options.service.switchEngine(body.engine, config);
      this.json(res, 200, { ok: true, status });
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
      await this.options.service.respondPermission(parts[2], decision);
      this.json(res, 200, { ok: true });
      return;
    }

    this.json(res, 404, { error: `未知路径: ${method} ${url.pathname}` });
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
      this.json(res, 200, await service.listSessions({ directory: url.searchParams.get('directory') ?? undefined }));
      return;
    }
    if (method === 'POST' && parts.length === 2) {
      const body = await this.body(req);
      if (!body.directory) {
        this.json(res, 400, { error: '需要 directory' });
        return;
      }
      const session = await service.createSession({
        title: body.title,
        directory: body.directory,
        metadata: body.taskProfile ? { taskProfile: body.taskProfile } : body.metadata
      });
      this.json(res, 200, session);
      return;
    }

    const id = parts[2];
    if (!id) {
      this.json(res, 400, { error: '缺少会话 ID' });
      return;
    }
    if (method === 'GET' && parts.length === 3) {
      const session = await service.getSession(id);
      if (!session) {
        this.json(res, 404, { error: '会话不存在' });
        return;
      }
      this.json(res, 200, session);
      return;
    }
    if (method === 'PATCH' && parts.length === 3) {
      const body = await this.body(req);
      this.json(res, 200, await service.updateSession(id, { title: body.title }));
      return;
    }
    if (method === 'DELETE' && parts.length === 3) {
      await service.deleteSession(id);
      this.json(res, 200, true);
      return;
    }
    if (method === 'GET' && parts[3] === 'messages') {
      const before = url.searchParams.get('before') ?? undefined;
      const limit = Number(url.searchParams.get('limit') ?? 200) || 200;
      this.json(res, 200, await service.getMessages(id, { before, limit }));
      return;
    }
    if (method === 'POST' && parts[3] === 'prompt') {
      const body = await this.body(req);
      const input: PromptInput = {
        text: String(body.text ?? ''),
        parts: body.parts,
        model: body.model,
        taskProfile: body.taskProfile,
        command: body.command,
        agent: body.agent
      };
      this.json(res, 200, await service.prompt(id, input));
      return;
    }
    if (method === 'POST' && parts[3] === 'interrupt') {
      await service.interrupt(id);
      this.json(res, 200, { ok: true });
      return;
    }

    this.json(res, 404, { error: `未知会话路径: ${method} ${parts.join('/')}` });
  }

  private async openEvents(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'access-control-allow-origin': '*'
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
