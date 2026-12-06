/**
 * DSH DataForge Context Bridge。
 *
 * 只绑定 127.0.0.1；使用进程级随机 capability token。后端 host/token 仅存
 * 内存，按 DataForge session + turn 提供给 DSH 插件，不写任务信封或日志。
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface DshRunContext {
  apiHost?: string;
  authToken?: string;
  identity?: Record<string, unknown>;
}

export interface DshBridgeOutcome {
  dataforgeSessionId: string;
  turnId: string;
  status: string;
  state?: string;
  output?: unknown;
  question?: string;
  errorCode?: string;
  message?: string;
  unresolvedIssues?: unknown[];
  [key: string]: unknown;
}

interface ContextEntry {
  context: DshRunContext;
  expiresAt: number;
}

const CONTEXT_TTL_MS = 60 * 60_000;
const MAX_BODY_BYTES = 2 * 1024 * 1024;

export class DshContextBridge {
  private server?: Server;
  private port = 0;
  private readonly token = randomBytes(32).toString('base64url');
  private readonly contexts = new Map<string, ContextEntry>();
  private readonly outcomes = new Map<string, DshBridgeOutcome>();
  private readonly listeners = new Set<(event: Record<string, unknown>) => void>();

  get url(): string {
    if (!this.server || this.port === 0) throw new Error('DSH Context Bridge 尚未启动');
    return `http://127.0.0.1:${this.port}`;
  }

  get capabilityToken(): string {
    return this.token;
  }

  get environment(): Record<string, string> {
    return {
      DATAFORGE_DSH_BRIDGE_URL: this.url,
      DATAFORGE_DSH_BRIDGE_TOKEN: this.token
    };
  }

  onEvent(listener: (event: Record<string, unknown>) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async ensureStarted(): Promise<void> {
    await this.start();
  }

  async start(): Promise<void> {
    if (this.server) return;
    const server = createServer((req, res) => void this.handle(req, res));
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        this.port = (server.address() as AddressInfo).port;
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this.port = 0;
    this.contexts.clear();
    if (!server) return;
    await new Promise<void>(resolve => server.close(() => resolve()));
  }

  setRunContext(dataforgeSessionId: string, turnId: string, context: DshRunContext): void {
    this.contexts.set(this.key(dataforgeSessionId, turnId), {
      context: structuredClone(context),
      expiresAt: Date.now() + CONTEXT_TTL_MS
    });
  }

  clearRunContext(dataforgeSessionId: string, turnId: string): void {
    this.contexts.delete(this.key(dataforgeSessionId, turnId));
  }

  getOutcome(dataforgeSessionId: string, turnId: string): DshBridgeOutcome | null {
    return this.outcomes.get(this.key(dataforgeSessionId, turnId)) ?? null;
  }

  clearOutcome(dataforgeSessionId: string, turnId: string): void {
    this.outcomes.delete(this.key(dataforgeSessionId, turnId));
  }

  private key(sessionId: string, turnId: string): string {
    return `${sessionId}:${turnId}`;
  }

  private authorized(req: IncomingMessage): boolean {
    const header = req.headers.authorization ?? '';
    const expected = `Bearer ${this.token}`;
    if (header.length !== expected.length) return false;
    try {
      return timingSafeEqual(Buffer.from(header), Buffer.from(expected));
    } catch {
      return false;
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const host = req.headers.host ?? '';
      if (!/^127\.0\.0\.1(?::\d+)?$/.test(host) || !this.authorized(req)) {
        this.json(res, 401, { error: 'unauthorized' });
        return;
      }
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${this.port}`);
      if (req.method === 'GET' && url.pathname === '/v1/run-context') {
        const sessionId = url.searchParams.get('dataforgeSessionId') ?? '';
        const turnId = url.searchParams.get('turnId') ?? '';
        const entry = this.contexts.get(this.key(sessionId, turnId));
        if (!entry || entry.expiresAt < Date.now()) {
          this.json(res, 404, { error: 'run context not found or expired' });
          return;
        }
        this.json(res, 200, entry.context);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/v1/events') {
        const body = await this.readBody(req);
        const event = body && typeof body === 'object' && !Array.isArray(body)
          ? body as Record<string, unknown>
          : {};
        for (const listener of this.listeners) {
          try {
            listener(event);
          } catch (error) {
            console.warn('[dsh-bridge] event listener failed', error);
          }
        }
        this.json(res, 204, null);
        return;
      }
      if (req.method === 'PUT' && url.pathname === '/v1/outcome') {
        const body = (await this.readBody(req)) as DshBridgeOutcome;
        if (!body || typeof body.dataforgeSessionId !== 'string' || typeof body.turnId !== 'string') {
          this.json(res, 400, { error: 'invalid outcome' });
          return;
        }
        this.outcomes.set(this.key(body.dataforgeSessionId, body.turnId), body);
        this.json(res, 204, null);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v1/outcome') {
        const sessionId = url.searchParams.get('dataforgeSessionId') ?? '';
        const turnId = url.searchParams.get('turnId') ?? '';
        const outcome = this.outcomes.get(this.key(sessionId, turnId));
        if (!outcome) this.json(res, 404, { error: 'outcome not found' });
        else this.json(res, 200, outcome);
        return;
      }
      this.json(res, 404, { error: 'not found' });
    } catch (error) {
      this.json(res, 500, { error: error instanceof Error ? error.message : String(error) });
    }
  }

  private async readBody(req: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > MAX_BODY_BYTES) throw new Error('request body too large');
      chunks.push(buffer);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    return text ? JSON.parse(text) : null;
  }

  private json(res: ServerResponse, status: number, value: unknown): void {
    res.statusCode = status;
    if (value === null) {
      res.end();
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(value));
  }
}
