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

/**
 * 浏览器侧 controlFetch 会先向同源接口取控制 token；
 * 测试里用最小 window 桩指向 mock server，由 mock server 下发 token。
 */
const testWindow = { location: { protocol: 'http:', origin: '', search: '' } };
(globalThis as unknown as { window: unknown }).window = testWindow;

afterEach(async () => {
  await Promise.all(
    servers.map(
      server =>
        new Promise<void>(resolve => {
          server.close(() => resolve());
        })
    )
  );
  servers.length = 0;
});

/** 起一个只处理编译流的 server，返回流式端点 */
async function startServer(run: CompileRunner): Promise<string> {
  const server = http.createServer((req, res) => {
    if (req.url === '/dataforge/control-token') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ token: 'test-token' }));
      return;
    }
    void streamCompile(req, res, { codeContent: 'object Job', codeType: 'scala' } as CompileRequest, run);
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  testWindow.location.origin = `http://127.0.0.1:${port}`;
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

    assert.deepEqual(
      seen.map(item => item.text),
      ['[compile] 解析依赖…\n', 'BUILD SUCCESS\n']
    );
    const finishedAt = Date.now() - started;
    // 第一段必须在编译结束前明显更早到达：证明是流式而非等结束再返回。
    // 用相对耗时而非固定 50ms，避免机器负载导致的偶发失败（runner 在两次输出间固定 sleep 60ms）。
    assert.ok(seen[0].at < finishedAt - 30, `首段输出应早于编译结束，实际首段 ${seen[0].at}ms、结束 ${finishedAt}ms`);
    assert.equal(result.success, true);
    assert.equal(result.jarPath, '/tmp/build/target/app.jar');
  });

  test('编译器抛错时通过 error 事件传给客户端', async () => {
    const endpoint = await startServer(async () => {
      throw new Error('Maven 未安装：请设置 MAVEN_HOME');
    });
    await assert.rejects(() => compileJavaScalaStream(request, { endpoint }), /Maven 未安装/);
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
    const payload =
      JSON.stringify({ type: 'log', text: 'hello world\n' }) + '\n' + JSON.stringify({ type: 'result', result: okResult }) + '\n';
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
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/dataforge/control-token')) {
        return new Response(JSON.stringify({ token: 'test-token' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response(body, { status: 200 });
    }) as typeof fetch;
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
