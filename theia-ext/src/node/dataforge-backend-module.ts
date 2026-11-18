/**
 * DataForge 后端扩展：opencode 控制端口。
 *
 * 职责：把「启动 / 停止 / 查询 state」暴露成 127.0.0.1 上的本地 HTTP 接口，
 * 供 Theia 渲染进程（无 Node 能力）调用。真实配置由前端从应用内 localStorage
 * （设置页的 dataforge_opencode_config）读出后 POST 过来，后端只做参数映射与进程管理。
 *
 * 访问控制：
 * - 每次进程启动生成一次性 token，经同源接口 /dataforge/control-token 下发给前端；
 *   /agent/*、/compile/* 必须带 X-DataForge-Token，缺失或不匹配返回 401。
 * - Origin 只放行应用自身（Electron file:// 渲染进程为 `null`，浏览器模式为本机 origin）。
 * - POST 强制 application/json，避免表单/文本跨站请求。
 * 说明：token 防的是浏览器跨站请求；本机进程本就能读取该接口，不在防护范围内。
 */
import { ContainerModule } from '@theia/core/shared/inversify';
import { BackendApplicationContribution } from '@theia/core/lib/node/backend-application';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { AgentConfig, currentStatus, healthCheck, startOpencode, stopOpencode, SERVER_URL } from './opencode-manager';
import { CompileRequest, compileJavaScala } from './compile-service';
import { streamCompile } from './compile-stream';

export const AGENT_CONTROL_PORT = 4097;

/** 每次启动生成的一次性控制 token（同一后端进程内共享） */
const CONTROL_TOKEN = randomBytes(32).toString('hex');

const CONTROL_TOKEN_HEADER = 'x-dataforge-token';
const LOCAL_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

const MAX_BODY_BYTES = 1024 * 1024;
/** 编译请求带源码，单独放宽 */
const MAX_COMPILE_BODY_BYTES = 8 * 1024 * 1024;

function isLocalOrigin(origin: string | undefined): boolean {
  // 非浏览器客户端不带 Origin；Electron file:// 渲染进程为 `null`
  if (!origin || origin === 'null') {
    return true;
  }
  try {
    const url = new URL(origin);
    return (url.protocol === 'http:' || url.protocol === 'https:') && LOCAL_HOSTNAMES.has(url.hostname);
  } catch {
    return false;
  }
}

function hasValidToken(req: http.IncomingMessage): boolean {
  const raw = req.headers[CONTROL_TOKEN_HEADER];
  const provided = Array.isArray(raw) ? raw[0] : raw;
  if (!provided || provided.length !== CONTROL_TOKEN.length) {
    return false;
  }
  return timingSafeEqual(Buffer.from(provided), Buffer.from(CONTROL_TOKEN));
}

function isJsonContentType(req: http.IncomingMessage): boolean {
  const raw = req.headers['content-type'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return !!value && /^application\/json\s*(;|$)/i.test(value.trim());
}

/** 编译请求合法性：单文件看 codeContent，批量看 entryPaths；codeType 给了就必须是 java/scala */
function isCompileRequest(body: CompileRequest | undefined): boolean {
  if (!body) {
    return false;
  }
  const hasContent = typeof body.codeContent === 'string' && body.codeContent.trim().length > 0;
  const hasEntries = Array.isArray(body.entryPaths) && body.entryPaths.length > 0;
  if (!hasContent && !hasEntries) {
    return false;
  }
  return body.codeType === undefined || body.codeType === 'java' || body.codeType === 'scala';
}

function corsHeaders(origin: string | undefined): Record<string, string> {
  return origin
    ? {
        'Access-Control-Allow-Origin': origin,
        Vary: 'Origin',
        'Access-Control-Allow-Headers': `content-type, ${CONTROL_TOKEN_HEADER}`,
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS'
      }
    : {};
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown, origin?: string): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...corsHeaders(origin)
  });
  res.end(body);
}

function readJsonBody(req: http.IncomingMessage, limit = MAX_BODY_BYTES): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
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

async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = req.url ?? '/';
  const method = req.method ?? 'GET';
  const rawOrigin = req.headers.origin;
  const origin = typeof rawOrigin === 'string' ? rawOrigin : undefined;
  const allowedOrigin = isLocalOrigin(origin);
  const reply = (status: number, payload: unknown): void => sendJson(res, status, payload, allowedOrigin ? origin : undefined);

  if (method === 'OPTIONS') {
    res.writeHead(204, corsHeaders(allowedOrigin ? origin : undefined));
    res.end();
    return;
  }
  if (!allowedOrigin) {
    reply(403, { ok: false, error: '来源不被允许' });
    return;
  }
  if (!hasValidToken(req)) {
    reply(401, { ok: false, error: '缺少或无效的控制令牌' });
    return;
  }
  if (method === 'POST' && !isJsonContentType(req)) {
    reply(415, { ok: false, error: 'Content-Type 必须为 application/json' });
    return;
  }
  if (method === 'GET' && url.startsWith('/agent/status')) {
    const status = currentStatus();
    if (!status.running) {
      // 句柄不存在但端口上可能有外部实例（例如上一次未收尾的 sidecar）
      const alive = await healthCheck();
      reply(200, { ...status, running: alive, url: SERVER_URL });
      return;
    }
    reply(200, status);
    return;
  }
  if (method === 'POST' && url.startsWith('/agent/start')) {
    const body = (await readJsonBody(req)) as { config?: AgentConfig };
    if (!body?.config) {
      reply(400, { ok: false, error: '缺少 config 字段' });
      return;
    }
    try {
      const status = await startOpencode(body.config);
      reply(200, { ok: true, ...status });
    } catch (error) {
      reply(500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }
  if (method === 'POST' && url.startsWith('/agent/stop')) {
    await stopOpencode();
    reply(200, { ok: true });
    return;
  }
  if (method === 'POST' && url.startsWith('/compile/java-scala/stream')) {
    const body = (await readJsonBody(req, MAX_COMPILE_BODY_BYTES)) as unknown as CompileRequest;
    if (!isCompileRequest(body)) {
      reply(400, { ok: false, error: '缺少编译来源：codeContent（单文件）或 entryPaths（批量）' });
      return;
    }
    // 边编译边推送输出（NDJSON），界面据此实时展示编译过程
    await streamCompile(req, res, body, undefined, corsHeaders(origin));
    return;
  }
  if (method === 'POST' && url.startsWith('/compile/java-scala')) {
    const body = (await readJsonBody(req, MAX_COMPILE_BODY_BYTES)) as unknown as CompileRequest;
    if (!isCompileRequest(body)) {
      reply(400, { ok: false, error: '缺少编译来源：codeContent（单文件）或 entryPaths（批量）' });
      return;
    }
    try {
      // 编译可能持续数十秒，不做超时截断，真实结果/错误原样返回
      const result = await compileJavaScala(body);
      reply(200, { ok: result.success, result });
    } catch (error) {
      reply(500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }
  reply(404, { ok: false, error: `未知接口: ${method} ${url}` });
}

/**
 * 把控制 token 下发给前端：同源接口，只允许应用自身页面读取。
 * Electron 渲染进程是 file://，Origin 为 `null`；浏览器模式与后端同源。
 */
export class ControlTokenServer implements BackendApplicationContribution {
  configure(app: Parameters<NonNullable<BackendApplicationContribution['configure']>>[0]): void {
    app.get('/dataforge/control-token', (req, res) => {
      const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
      const host = req.headers.host;
      const sameOrigin =
        !origin || origin === 'null' || (!!host && origin === `http://${host}`) || (!!host && origin === `https://${host}`);
      if (!sameOrigin) {
        res.status(403).json({ error: '来源不被允许' });
        return;
      }
      res.setHeader('Cache-Control', 'no-store');
      if (origin) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Vary', 'Origin');
      }
      res.json({ token: CONTROL_TOKEN });
    });
  }
}

export class AgentControlServer implements BackendApplicationContribution {
  protected server: http.Server | undefined;

  onStart(): void {
    const server = http.createServer((req, res) => {
      void handle(req, res).catch(error => {
        console.error('[dataforge-agent] 控制接口异常:', error);
        if (!res.headersSent) {
          sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
        }
      });
    });
    server.on('error', error => {
      console.error(`[dataforge-agent] 控制端口 ${AGENT_CONTROL_PORT} 监听失败:`, error);
    });
    server.listen(AGENT_CONTROL_PORT, '127.0.0.1', () => {
      const address = server.address() as AddressInfo | null;
      console.log(`[dataforge-agent] 控制接口已监听 http://127.0.0.1:${address?.port ?? AGENT_CONTROL_PORT}`);
    });
    this.server = server;
  }

  async onStop(): Promise<void> {
    try {
      this.server?.close();
    } catch {
      // 关闭失败不阻塞退出
    }
    this.server = undefined;
    await stopOpencode();
  }
}

export default new ContainerModule(bind => {
  bind(ControlTokenServer).toSelf().inSingletonScope();
  bind(BackendApplicationContribution).toService(ControlTokenServer);
  bind(AgentControlServer).toSelf().inSingletonScope();
  bind(BackendApplicationContribution).toService(AgentControlServer);
});
