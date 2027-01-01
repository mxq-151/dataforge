/**
 * 智能问数查询结果补拉缓存单测：inFlight 去重、成功/失败缓存、手动重试与后端响应解析。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  AskDataExecutionCache,
  parseAskDataExecutionResponse,
  type AskDataFullExecution
} from '../src/browser/dataforge/views/ask-data/ask-data-executions';

const COLUMNS = ['month', 'total'];

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

function successResponse(overrides: Record<string, unknown> = {}): any {
  return {
    code: 200,
    message: 'ok',
    data: {
      success: true,
      executionId: 'EXEC_OK',
      status: 'SUCCESS',
      outputLog: '',
      errorMessage: null,
      affectedRows: null,
      resultData: null,
      columns: ['a', 'b'],
      rows: [[1, null]],
      startTime: null,
      endTime: null,
      durationMs: null,
      ...overrides
    }
  };
}

describe('智能问数查询结果补拉缓存', () => {
  test('成功加载后缓存结果，重复 load 不再调用 fetcher，并通知订阅者', async () => {
    let calls = 0;
    const cache = new AskDataExecutionCache(async () => {
      calls += 1;
      return { columns: COLUMNS, rows: [['2017-01', '10']] } satisfies AskDataFullExecution;
    });
    const versions: number[] = [];
    const unsubscribe = cache.subscribe(() => versions.push(cache.getVersion()));
    const first = await cache.load('EXEC_1');
    assert.deepEqual(first, { columns: COLUMNS, rows: [['2017-01', '10']] });
    assert.equal(cache.getVersion(), 2); // loading + loaded
    assert.deepEqual(cache.getResult('EXEC_1'), first);
    assert.equal(cache.getError('EXEC_1'), undefined);
    assert.equal(cache.isLoading('EXEC_1'), false);
    assert.deepEqual(Array.from(cache.getResults().keys()), ['EXEC_1']);
    const second = await cache.load('EXEC_1');
    assert.equal(second, first);
    assert.equal(calls, 1);
    assert.deepEqual(versions, [1, 2]);
    unsubscribe();
  });

  test('并发 load 复用同一 inFlight 请求', async () => {
    const gate = deferred<AskDataFullExecution>();
    let calls = 0;
    const cache = new AskDataExecutionCache(() => {
      calls += 1;
      return gate.promise;
    });
    const p1 = cache.load('EXEC_2');
    const p2 = cache.load('EXEC_2');
    assert.equal(cache.isLoading('EXEC_2'), true);
    await Promise.resolve();
    assert.equal(calls, 1);
    gate.resolve({ columns: COLUMNS, rows: [] });
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1, r2);
    assert.equal(calls, 1);
    assert.equal(cache.isLoading('EXEC_2'), false);
    assert.ok(cache.getResult('EXEC_2'));
  });

  test('失败缓存错误信息且不自动重试；reload 可手动重试成功', async () => {
    let calls = 0;
    const cache = new AskDataExecutionCache(async () => {
      calls += 1;
      if (calls === 1) throw new Error('任务不存在或已过期');
      return { columns: COLUMNS, rows: [['2017-02', '20']] };
    });
    const failed = await cache.load('EXEC_3');
    assert.equal(failed, null);
    assert.equal(cache.getError('EXEC_3'), '任务不存在或已过期');
    const again = await cache.load('EXEC_3');
    assert.equal(again, null);
    assert.equal(calls, 1);
    const retried = await cache.reload('EXEC_3');
    assert.ok(retried);
    assert.equal(calls, 2);
    assert.equal(cache.getError('EXEC_3'), undefined);
  });

  test('空列结果按失败处理；非法 executionId 直接返回 null', async () => {
    let calls = 0;
    const cache = new AskDataExecutionCache(async () => {
      calls += 1;
      return { columns: [], rows: [] };
    });
    assert.equal(await cache.load('EXEC_EMPTY'), null);
    assert.ok(cache.getError('EXEC_EMPTY'));
    assert.equal(await cache.load('   '), null);
    assert.equal(calls, 1);
  });
});

describe('parseAskDataExecutionResponse', () => {
  test('解析成功响应并规范化行为字符串', () => {
    const parsed = parseAskDataExecutionResponse(successResponse());
    assert.deepEqual(parsed.columns, ['a', 'b']);
    assert.deepEqual(parsed.rows, [['1', '']]);
  });

  test('结果过期/无权限/不含行数据时抛出明确错误', () => {
    assert.throws(
      () =>
        parseAskDataExecutionResponse(
          successResponse({ success: false, status: 'FAILED', errorMessage: '任务不存在或已过期: EXEC_EXPIRED' })
        ),
      /任务不存在或已过期/
    );
    assert.throws(
      () => parseAskDataExecutionResponse({ code: 403, message: 'execution_access_denied', data: null } as any),
      /execution_access_denied/
    );
    assert.throws(
      () => parseAskDataExecutionResponse(successResponse({ rows: null })),
      /行数据/
    );
    assert.throws(() => parseAskDataExecutionResponse(null), /获取执行结果失败/);
  });

  test('缺少 columns 时回退解析 resultData', () => {
    const parsed = parseAskDataExecutionResponse(
      successResponse({
        columns: null,
        rows: null,
        resultData: JSON.stringify({ columns: ['month', 'total'], rows: [['2017-03', 30]] })
      })
    );
    assert.deepEqual(parsed.columns, ['month', 'total']);
    assert.deepEqual(parsed.rows, [['2017-03', '30']]);
  });
});
