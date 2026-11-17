/**
 * 编译输出的 NDJSON 流式响应。
 *
 * 独立成纯函数（只依赖 node:http 与编译服务）便于用真实 http.Server 做端到端测试：
 * 服务端边编译边写日志，浏览器侧 compileJavaScalaStream 边收边渲染。
 * 事件格式：{"type":"log","text":...} / {"type":"result","result":...} / {"type":"error","error":...}
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { CompileRequest, CompileResult, compileJavaScala } from './compile-service';

/** 编译执行器：默认走真实 Maven，测试可注入桩函数 */
export type CompileRunner = (req: CompileRequest, onOutput?: (chunk: string) => void) => Promise<CompileResult>;

const STREAM_HEADERS = {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
    'Access-Control-Allow-Origin': '*'
} as const;

export async function streamCompile(
    req: IncomingMessage,
    res: ServerResponse,
    body: CompileRequest,
    run: CompileRunner = compileJavaScala
): Promise<void> {
    res.writeHead(200, STREAM_HEADERS);
    res.flushHeaders?.();

    // 浏览器关闭页面 / 取消请求后不再写，避免 ERR_STREAM_WRITE_AFTER_END
    let clientGone = false;
    req.on('close', () => {
        clientGone = true;
    });
    const writeEvent = (payload: unknown): void => {
        if (clientGone || res.writableEnded) {
            return;
        }
        res.write(`${JSON.stringify(payload)}\n`);
    };

    try {
        const result = await run(body, chunk => writeEvent({ type: 'log', text: chunk }));
        writeEvent({ type: 'result', result });
    } catch (error) {
        writeEvent({ type: 'error', error: error instanceof Error ? error.message : String(error) });
    } finally {
        if (!res.writableEnded) {
            res.end();
        }
    }
}
