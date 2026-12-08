/**
 * 需求（G4）API 客户端契约单测。
 *
 * 只钉接口事实，不重复测 request()：路径走 /api 前缀（后端 context-path=/api），
 * 创建体保留 title/document，并为固定章节需求附带确定性 proposals/source；详情走 /{id}；
 * 响应 data 是 RequirementVO，业务错误仍是 HTTP 200 + body.code != 200 由 request 抛出。
 */
import { after, before, beforeEach, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';

const HOST = 'http://localhost:9393';
const PROBE_PATH = '/api/system/auth/info';

interface FetchCall {
  url: string;
  init: RequestInit;
}

let calls: FetchCall[] = [];
let responder: (url: string, init: RequestInit) => Promise<Response>;
let requirementApi: typeof import('../src/browser/dataforge/api/requirement').requirementApi;
let ApiError: new (message: string, code: number, data?: unknown) => Error & { code: number };

const json = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, statusText: 'OK' });
/** 统一信封：ontology 接口均为 Result<OntologyEnvelope<T>>。 */
const env = <T>(data: T) => ({ code: 200, message: 'ok', data, meta: null });
const apiCalls = (): FetchCall[] => calls.filter(call => !call.url.endsWith(PROBE_PATH));
const lastCall = (): FetchCall => apiCalls()[apiCalls().length - 1];
const bodyOf = (call: FetchCall): Record<string, unknown> => JSON.parse(String(call.init.body));

const storage = new Map<string, string>();
const localStorageStub = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => {
    storage.set(key, String(value));
  },
  removeItem: (key: string) => {
    storage.delete(key);
  },
  clear: () => storage.clear(),
  key: (index: number) => Array.from(storage.keys())[index] ?? null,
  get length() {
    return storage.size;
  }
};

const requirement = {
  id: 101,
  title: '支付对账月报需求',
  status: 'generating',
  artifactApprovals: null,
  createTime: '2026-11-27T04:33:00.000+00:00'
};

describe('requirementApi', () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as Record<string, unknown>).window;

  before(async () => {
    storage.set('dataforge_api_host', HOST);
    storage.set('auth_token', 'tok-req');
    responder = async () => json(env(requirement));
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init: init ?? {} });
      if (url.endsWith(PROBE_PATH)) {
        return new Response(null, { status: 401, statusText: 'Unauthorized' });
      }
      return responder(url, init ?? {});
    }) as typeof fetch;
    (globalThis as Record<string, unknown>).window = {
      localStorage: localStorageStub,
      setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms),
      clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
      location: { search: '' }
    };

    const api = await import('../src/browser/dataforge/api/index');
    ApiError = api.ApiError;
    const mod = await import('../src/browser/dataforge/api/requirement');
    requirementApi = mod.requirementApi;
  });

  after(() => {
    globalThis.fetch = originalFetch;
    (globalThis as Record<string, unknown>).window = originalWindow;
  });

  beforeEach(() => {
    calls = [];
  });

  test('创建需求：旧的非结构化调用仍只提交 title 与 document', async () => {
    const response = await requirementApi.create({ title: '  支付对账月报需求  ', document: '# 支付对账月报需求\n\n正文' });

    const call = lastCall();
    assert.equal(call.url, `${HOST}/api/ontology/v2/requirements`);
    assert.equal(call.init.method, 'POST');
    assert.deepEqual(bodyOf(call), { title: '  支付对账月报需求  ', document: '# 支付对账月报需求\n\n正文' });
    assert.equal(response.data?.id, 101);
    assert.equal(response.data?.status, 'generating');
  });

  test('固定章节文档：请求体含共享三通道 proposals/source 与可用幂等元数据', async () => {
    const document = [
      '# 支付对账需求',
      '## 1. 文档信息',
      '| 问题编号 | 问题 | 分类 | 是否阻断 | 影响 |',
      '| --- | --- | --- | --- | --- |',
      '| Q-1 | 币种待确认 | caliber | 否 | M-1 |',
      '## 2. 业务背景与目标',
      '背景',
      '## 3. 数据现状与数据探索',
      '现状',
      '## 4. 业务域与主题划分',
      '支付',
      '## 5. 指标定义',
      '| 指标编码 | 指标名称 | 计算口径 | 数据来源 | 来源字段 |',
      '| --- | --- | --- | --- | --- |',
      '| M-001 | 支付金额 | SUM(amount) | dw.payments | amount |',
      '## 6. 数据清洗规则',
      '| 规则编码 | 阶段 | 动作 | 目标表 | 目标字段 |',
      '| --- | --- | --- | --- | --- |',
      '| C-001 | normalize | trim | dw.payments | trade_no |',
      '| C-002 | filter-invalid | filter | dw.payments | amount |',
      '## 7. 数据质检规则',
      '| 规则编码 | 规则类型 | 目标 | 严重级别 | 规则表达式 |',
      '| --- | --- | --- | --- | --- |',
      '| Q-NOTNULL-1 | NOT_NULL | dw.payments.trade_no | P0 | trade_no IS NOT NULL |',
      '## 8. 数据模型与数仓分层设计',
      'ODS DWD DWS',
      '## 9. 交付计划与验收标准',
      '验收'
    ].join('\n');
    const warnings: string[] = [];
    await requirementApi.create({
      title: '支付对账需求',
      document,
      projectName: '支付项目',
      docName: '支付域_开发需求',
      docVersion: 'v3',
      docHash: 'b'.repeat(64),
      onWarnings: items => warnings.push(...items)
    });

    const body = bodyOf(lastCall());
    assert.equal(body.document, document);
    assert.equal(body.source, 'req-doc@dsh');
    assert.equal(body.projectName, '支付项目');
    assert.equal(body.docName, '支付域_开发需求');
    assert.equal(body.docVersion, 'v3');
    assert.equal(body.docHash, `sha256:${'b'.repeat(64)}`);
    const proposals = body.proposals as {
      metric: { metrics: Array<Record<string, unknown>> };
      cleaning: { cleaningVersions: Array<Record<string, unknown>> };
      governance: { qualityRules: unknown[]; openQuestions: unknown[] };
    };
    assert.equal(proposals.metric.metrics[0].code, 'M-001');
    assert.equal(proposals.cleaning.cleaningVersions.length, 1);
    assert.equal(proposals.cleaning.cleaningVersions[0].cleaningVersion, 'v1');
    assert.match(String(proposals.cleaning.cleaningVersions[0].rulesetCode), /^RS_DW_PAYMENTS_[a-f0-9]{8}$/);
    assert.equal((proposals.cleaning.cleaningVersions[0].rules as unknown[]).length, 2);
    assert.equal(proposals.governance.qualityRules.length, 1);
    assert.equal(proposals.governance.openQuestions.length, 1);
    assert.ok(warnings.some(item => item.includes('可加性')));
    assert.equal('onWarnings' in body, false);
  });

  test('空文档或无法识别的清洗规则在本地拒绝，不发创建请求', async () => {
    await assert.rejects(
      () => requirementApi.create({ title: '空文档', document: '' }),
      (error: unknown) => (error as { code?: string }).code === 'E_REQUIREMENT_DOC_INVALID'
    );
    const invalidCleaning = [
      '## 6. 数据清洗规则',
      '| 规则编码 | 阶段 | 动作 | 目标表 |',
      '| --- | --- | --- | --- |',
      '| C-001 |  |  | dw.orders |'
    ].join('\n');
    await assert.rejects(
      () => requirementApi.create({ title: '非法清洗', document: invalidCleaning }),
      (error: unknown) => /C-001/.test((error as Error).message)
    );
    assert.equal(apiCalls().length, 0);
  });

  test('详情：GET /api/ontology/v2/requirements/{id}，不缓存', async () => {
    responder = async () => json(env({ ...requirement, status: 'generated', artifactApprovals: [11, 12, 13] }));

    const response = await requirementApi.detail(101);

    const call = lastCall();
    assert.equal(call.url, `${HOST}/api/ontology/v2/requirements/101`);
    assert.equal(call.init.method, 'GET');
    assert.equal(call.init.cache, 'no-store');
    assert.deepEqual(response.data?.artifactApprovals, [11, 12, 13]);
  });

  test('业务失败（HTTP 200 + code != 200）抛 ApiError，保留后端原因', async () => {
    responder = async () => json({ code: 400, message: 'title 必填', data: null });

    await assert.rejects(
      () => requirementApi.create({ title: '', document: 'x' }),
      (error: unknown) => {
        assert.ok(error instanceof ApiError);
        assert.equal(error.code, 400);
        assert.equal(error.message, 'title 必填');
        return true;
      }
    );
  });
});
