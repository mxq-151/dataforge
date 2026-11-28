/**
 * 业务建模 API 客户端单测。
 *
 * 覆盖业务术语 / 别名 / 业务过程 / meta / targets 的路径、HTTP 方法、query 与请求体字段。
 * 字段命名以 2026-11-25 对 8082 新版本实测为准：请求体与响应均为 camelCase，
 * 列表 query 为控制器声明的 camelCase；业务错误为 HTTP 200 + body.code=400。
 * fetch 使用最小桩，不依赖真实后端。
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
let businessModelApi: typeof import('../src/browser/dataforge/api/businessModel').businessModelApi;
let ApiError: new (message: string, code: number, data?: unknown) => Error & { code: number };

const json = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, statusText: 'OK' });
/** 统一信封：ontology 接口均为 Result<OntologyEnvelope<T>>。 */
const env = <T>(data: T) => ({ outcome: 'ok' as const, retryable: false, data, error: null, meta: null });

/** 排除后端可达性探测请求 */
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

describe('businessModelApi', () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as Record<string, unknown>).window;

  before(async () => {
    storage.set('dataforge_api_host', HOST);
    storage.set('auth_token', 'tok-biz');
    responder = async () => json({ code: 200, message: 'ok', data: null });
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
    const biz = await import('../src/browser/dataforge/api/businessModel');
    businessModelApi = biz.businessModelApi;
  });

  after(() => {
    globalThis.fetch = originalFetch;
    (globalThis as Record<string, unknown>).window = originalWindow;
  });

  beforeEach(() => {
    calls = [];
  });

  test('meta 使用实测的 camelCase 字段，枚举可直接驱动界面', async () => {
    const meta = {
      defaultLocale: 'zh-CN',
      statuses: ['draft', 'active', 'deprecated', 'retired'],
      aliasStatuses: ['proposed', 'approved', 'retired'],
      aliasSources: ['manual', 'llm', 'import'],
      participantRoles: ['customer', 'supplier'],
      denotationTargetTypes: ['metric', 'dimension'],
      processRelations: ['term_anchor', 'participates_in', 'produces'],
      processTargetTypes: ['term', 'domain', 'metric'],
      rules: ['同一 locale 下别名重复需整组标记歧义']
    };
    responder = async () => json({ code: 200, message: '操作成功', data: env(meta) });

    const result = await businessModelApi.meta();

    assert.equal(lastCall().url, `${HOST}/api/ontology/v1/business-models/meta`);
    assert.equal(lastCall().init.method, 'GET');
    assert.deepEqual(result.data, meta);
  });

  test('targets 只发送 type/limit/keyword，空关键词不出现在 query 中', async () => {
    responder = async () => json({ code: 200, message: '操作成功', data: env([]) });

    await businessModelApi.targets('Metric', '', 15);
    assert.equal(lastCall().url, `${HOST}/api/ontology/v1/business-models/targets?type=Metric&limit=15`);

    await businessModelApi.targets('Metric', '营收', 5);
    assert.equal(
      lastCall().url,
      `${HOST}/api/ontology/v1/business-models/targets?type=Metric&limit=5&keyword=${encodeURIComponent('营收')}`
    );
  });

  test('术语分页 query 使用控制器声明的 camelCase 参数名，仅带非空筛选', async () => {
    responder = async () =>
      json({
        code: 200,
        message: '操作成功',
        data: env({ records: [], total: 0, size: 20, current: 1, pages: 0 })
      });

    await businessModelApi.pageTerms({ size: 200 });
    assert.equal(lastCall().url, `${HOST}/api/ontology/v1/business-terms?size=200`);

    await businessModelApi.pageTerms({
      current: 2,
      size: 20,
      keyword: '信用',
      domainCode: 'customer',
      status: 'active',
      ambiguityFlag: 'true'
    });
    assert.equal(
      lastCall().url,
      `${HOST}/api/ontology/v1/business-terms?current=2&size=20&keyword=${encodeURIComponent(
        '信用'
      )}&domainCode=customer&status=active&ambiguityFlag=true`
    );
  });

  test('术语新建 / 编辑 / 退役 / 歧义 / 签核 路径、方法与 camelCase 请求体', async () => {
    responder = async () => json({ code: 200, message: '操作成功', data: env({ id: 7 }) });

    await businessModelApi.createTerm({
      termCode: 'high_credit_customer',
      canonicalName: '高信用客户',
      domainCode: 'customer',
      owner: '张数'
    });
    assert.equal(lastCall().url, `${HOST}/api/ontology/v1/business-terms`);
    assert.equal(lastCall().init.method, 'POST');
    const createBody = bodyOf(lastCall());
    assert.equal(createBody.termCode, 'high_credit_customer');
    assert.equal(createBody.canonicalName, '高信用客户');
    assert.equal('locale' in createBody, false, '未填写的可选字段不应发送');

    await businessModelApi.updateTerm(7, {
      termCode: 'high_credit_customer',
      canonicalName: '高信用客户',
      domainCode: 'customer',
      owner: '张数',
      status: 'draft'
    });
    assert.equal(lastCall().url, `${HOST}/api/ontology/v1/business-terms/7`);
    assert.equal(lastCall().init.method, 'PUT');

    await businessModelApi.retireTerm(7);
    assert.equal(lastCall().url, `${HOST}/api/ontology/v1/business-terms/7`);
    assert.equal(lastCall().init.method, 'DELETE');

    await businessModelApi.markTermAmbiguity(7, { ambiguityFlag: true, reason: '同名不同义' });
    assert.equal(lastCall().url, `${HOST}/api/ontology/v1/business-terms/7/ambiguity`);
    assert.equal(lastCall().init.method, 'PUT');
    assert.deepEqual(bodyOf(lastCall()), { ambiguityFlag: true, reason: '同名不同义' });

    await businessModelApi.approveTerm(7);
    assert.equal(lastCall().url, `${HOST}/api/ontology/v1/business-terms/7/approve`);
    assert.equal(lastCall().init.method, 'POST');
    assert.deepEqual(bodyOf(lastCall()), {});
  });

  test('别名行内维护：增 / 改 / 退役 / 歧义 / 签核', async () => {
    responder = async () => json({ code: 200, message: '操作成功', data: env({ id: 3 }) });

    await businessModelApi.addAlias(7, { alias: 'VIP 客户', locale: 'zh-CN', source: 'manual' });
    assert.equal(lastCall().url, `${HOST}/api/ontology/v1/business-terms/7/aliases`);
    assert.equal(lastCall().init.method, 'POST');
    assert.deepEqual(bodyOf(lastCall()), { alias: 'VIP 客户', locale: 'zh-CN', source: 'manual' });

    await businessModelApi.updateAlias(7, 3, { alias: '重点客户', locale: 'zh-CN' });
    assert.equal(lastCall().url, `${HOST}/api/ontology/v1/business-terms/7/aliases/3`);
    assert.equal(lastCall().init.method, 'PUT');

    await businessModelApi.retireAlias(7, 3);
    assert.equal(lastCall().init.method, 'DELETE');

    await businessModelApi.markAliasAmbiguity(7, 3, { ambiguityFlag: false });
    assert.equal(lastCall().url, `${HOST}/api/ontology/v1/business-terms/7/aliases/3/ambiguity`);
    assert.deepEqual(bodyOf(lastCall()), { ambiguityFlag: false });

    await businessModelApi.approveAlias(7, 3);
    assert.equal(lastCall().url, `${HOST}/api/ontology/v1/business-terms/7/aliases/3/approve`);
    assert.equal(lastCall().init.method, 'POST');
  });

  test('业务过程分页与写操作保留数组字段', async () => {
    responder = async () => json({ code: 200, message: '操作成功', data: env({ id: 9 }) });

    await businessModelApi.pageProcesses({ current: 1, size: 20, keyword: '复核', status: 'draft' });
    assert.equal(
      lastCall().url,
      `${HOST}/api/ontology/v1/business-processes?current=1&size=20&keyword=${encodeURIComponent('复核')}&status=draft`
    );

    await businessModelApi.pageProcesses({ domainCode: 'customer' });
    assert.equal(lastCall().url, `${HOST}/api/ontology/v1/business-processes?domainCode=customer`);

    const payload = {
      processCode: 'customer_credit_review',
      name: '客户信用复核',
      domainCode: 'customer',
      owner: '李风控',
      participantRoles: ['customer', 'sales_rep'],
      termAnchors: ['high_credit_customer'],
      participatesInDomains: ['customer'],
      producesMetrics: ['metric:warehouse.dws_credit_ratio']
    };
    await businessModelApi.createProcess(payload);
    assert.equal(lastCall().url, `${HOST}/api/ontology/v1/business-processes`);
    assert.equal(lastCall().init.method, 'POST');
    assert.deepEqual(bodyOf(lastCall()), payload);

    await businessModelApi.updateProcess(9, payload);
    assert.equal(lastCall().url, `${HOST}/api/ontology/v1/business-processes/9`);
    assert.equal(lastCall().init.method, 'PUT');

    await businessModelApi.retireProcess(9);
    assert.equal(lastCall().init.method, 'DELETE');

    await businessModelApi.approveProcess(9);
    assert.equal(lastCall().url, `${HOST}/api/ontology/v1/business-processes/9/approve`);
  });

  test('HTTP 200 + body.code=400 的业务错误必须抛出 ApiError 并保留后端消息', async () => {
    responder = async () => json({ code: 400, message: '术语编码已存在：dup', data: null });

    await assert.rejects(
      () =>
        businessModelApi.createTerm({
          termCode: 'dup',
          canonicalName: '重复',
          domainCode: 'customer',
          owner: '张数'
        }),
      (error: unknown) => {
        assert.ok(error instanceof ApiError);
        assert.equal((error as Error & { code: number }).code, 400);
        assert.equal((error as Error).message, '术语编码已存在：dup');
        return true;
      }
    );
  });
});
