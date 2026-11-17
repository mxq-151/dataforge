/**
 * DataForge 后端扩展：opencode 控制端口。
 *
 * 职责：把「启动 / 停止 / 查询 state」暴露成 127.0.0.1 上的本地 HTTP 接口，
 * 供 Theia 渲染进程（无 Node 能力）调用。真实配置由前端从应用内 localStorage
 * （设置页的 dataforge_opencode_config）读出后 POST 过来，后端只做参数映射与进程管理。
 */
import { ContainerModule } from '@theia/core/shared/inversify';
import { BackendApplicationContribution } from '@theia/core/lib/node/backend-application';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
    AgentConfig,
    currentStatus,
    healthCheck,
    startOpencode,
    stopOpencode,
    SERVER_URL,
} from './opencode-manager';
import { CompileRequest, compileJavaScala } from './compile-service';
import { streamCompile } from './compile-stream';

export const AGENT_CONTROL_PORT = 4097;

const MAX_BODY_BYTES = 1024 * 1024;
/** 编译请求带源码，单独放宽 */
const MAX_COMPILE_BODY_BYTES = 8 * 1024 * 1024;

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'content-type',
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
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
    if (method === 'OPTIONS') {
        sendJson(res, 204, {});
        return;
    }
    if (method === 'GET' && url.startsWith('/agent/status')) {
        const status = currentStatus();
        if (!status.running) {
            // 句柄不存在但端口上可能有外部实例（例如上一次未收尾的 sidecar）
            const alive = await healthCheck();
            sendJson(res, 200, { ...status, running: alive, url: SERVER_URL });
            return;
        }
        sendJson(res, 200, status);
        return;
    }
    if (method === 'POST' && url.startsWith('/agent/start')) {
        const body = await readJsonBody(req) as { config?: AgentConfig };
        if (!body?.config) {
            sendJson(res, 400, { ok: false, error: '缺少 config 字段' });
            return;
        }
        try {
            const status = await startOpencode(body.config);
            sendJson(res, 200, { ok: true, ...status });
        } catch (error) {
            sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
        }
        return;
    }
    if (method === 'POST' && url.startsWith('/agent/stop')) {
        await stopOpencode();
        sendJson(res, 200, { ok: true });
        return;
    }
    if (method === 'POST' && url.startsWith('/compile/java-scala/stream')) {
        const body = await readJsonBody(req, MAX_COMPILE_BODY_BYTES) as unknown as CompileRequest;
        if (!body || typeof body.codeContent !== 'string' || (body.codeType !== 'java' && body.codeType !== 'scala')) {
            sendJson(res, 400, { ok: false, error: '缺少 codeContent 或 codeType（java/scala）' });
            return;
        }
        // 边编译边推送输出（NDJSON），界面据此实时展示编译过程
        await streamCompile(req, res, body);
        return;
    }
    if (method === 'POST' && url.startsWith('/compile/java-scala')) {
        const body = await readJsonBody(req, MAX_COMPILE_BODY_BYTES) as unknown as CompileRequest;
        if (!body || typeof body.codeContent !== 'string' || (body.codeType !== 'java' && body.codeType !== 'scala')) {
            sendJson(res, 400, { ok: false, error: '缺少 codeContent 或 codeType（java/scala）' });
            return;
        }
        try {
            // 编译可能持续数十秒，不做超时截断，真实结果/错误原样返回
            const result = await compileJavaScala(body);
            sendJson(res, 200, { ok: result.success, result });
        } catch (error) {
            sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
        }
        return;
    }
    sendJson(res, 404, { ok: false, error: `未知接口: ${method} ${url}` });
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
    bind(AgentControlServer).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(AgentControlServer);
});
