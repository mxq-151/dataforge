/**
 * 流式编译的端到端测试：真实 http.Server + 真实 NDJSON 写入 + 浏览器侧解析。
 *
 * 覆盖：输出分段到达（不是结束后一次性返回）、成功结果、编译抛错时的 error 事件。
 */
import { afterEach, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { CompileRequest, CompileResult } from '../src/node/compile-service';
import { CompileRunner, streamCompile } from '../src/node/compile-stream';
import { NodeCompileResult, compileJavaScalaStream } from '../src/browser/dataforge/schedule/compile-client';

const okResult: CompileResult = {
    success: true,
    jarPath: '/tmp/build/target/app.jar',
    output: 'BUILD SUCCESS',
    error: '',
    packageName: 'com.dataforge.ods',
    className: 'Job',
    mainClass: 'com.dataforge.ods.Job',
    buildDir: '/tmp/build',
    command: 'mvn package',
    sourceFiles: ['/p/Job.scala'],
    missing: []
};

const servers: http.Server[] = [];

afterEach(async () => {
    await Promise.all(servers.map(server => new Promise<void>(resolve => {
        server.close(() => resolve());
    })));
    servers.length = 0;
});

/** 起一个只处理编译流的 server，返回流式端点 */
async function startServer(run: CompileRunner): Promise<string> {
    const server = http.createServer((req, res) => {
        void streamCompile(req, res, { codeContent: 'object Job', codeType: 'scala' } as CompileRequest, run);
    });
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as AddressInfo;
    return `http://127.0.0.1:${port}/compile/java-scala/stream`;
}

const request = { codeContent: 'object Job', codeType: 'scala' as const, fileName: 'Job.scala' };

describe('流式编译端到端', () => {
    test('编译过程中的分段输出会实时到达客户端，最后返回结果', async () => {
        const seen: Array<{ text: string; at: number }> = [];
        const started = Date.now();
        const endpoint = await startServer(async (_req, onOutput) => {
            onOutput?.('[compile] 解析依赖…\n');
            await new Promise(resolve => setTimeout(resolve, 60));
            onOutput?.('BUILD SUCCESS\n');
            return okResult;
        });

        const result = await compileJavaScalaStream(request, {
            endpoint,
            onLog: text => seen.push({ text, at: Date.now() - started })
        });

        assert.deepEqual(seen.map(item => item.text), ['[compile] 解析依赖…\n', 'BUILD SUCCESS\n']);
        // 第一段在编译结束（约 60ms 后）之前就到：证明是流式而非等结束再返回
        assert.ok(seen[0].at < 50, `首段输出应在 50ms 内到达，实际 ${seen[0].at}ms`);
        assert.equal(result.success, true);
        assert.equal(result.jarPath, '/tmp/build/target/app.jar');
    });

    test('编译器抛错时通过 error 事件传给客户端', async () => {
        const endpoint = await startServer(async () => {
            throw new Error('Maven 未安装：请设置 MAVEN_HOME');
        });
        await assert.rejects(
            () => compileJavaScalaStream(request, { endpoint }),
            /Maven 未安装/
        );
    });

    test('编译失败但正常返回时，success=false 与错误原因原样透传', async () => {
        const endpoint = await startServer(async (_req, onOutput) => {
            onOutput?.('[ERROR] cannot find symbol\n');
            return { ...okResult, success: false, jarPath: '', error: '[ERROR] cannot find symbol' } as CompileResult;
        });
        const result: NodeCompileResult = await compileJavaScalaStream(request, { endpoint });
        assert.equal(result.success, false);
        assert.match(result.error, /cannot find symbol/);
    });
});

describe('流式解析的边界情况', () => {
    test('同一事件被切分到多个 chunk 时仍能正确解析', async () => {
        const payload = JSON.stringify({ type: 'log', text: 'hello world\n' }) + '\n'
            + JSON.stringify({ type: 'result', result: okResult }) + '\n';
        const encoder = new TextEncoder();
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                // 按 7 个字符硬切，覆盖 JSON 中间断开的场景
                for (const piece of payload.match(/[\s\S]{1,7}/g) ?? []) {
                    controller.enqueue(encoder.encode(piece));
                }
                controller.close();
            }
        });
        const original = globalThis.fetch;
        globalThis.fetch = (async () => new Response(body, { status: 200 })) as typeof fetch;
        try {
            const logs: string[] = [];
            const result = await compileJavaScalaStream(request, { onLog: text => logs.push(text) });
            assert.deepEqual(logs, ['hello world\n']);
            assert.equal(result.jarPath, '/tmp/build/target/app.jar');
        } finally {
            globalThis.fetch = original;
        }
    });
});
