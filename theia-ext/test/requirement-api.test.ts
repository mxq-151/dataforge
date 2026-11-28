/**
 * 需求（G4）API 客户端契约单测。
 *
 * 只钉接口事实，不重复测 request()：路径走 /api 前缀（后端 context-path=/api），
 * 创建体是 { title, document }（后端 RequirementSaveDTO），详情走 /{id}；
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
const env = <T>(data: T) => ({ outcome: 'ok' as const, retryable: false, data, error: null, meta: null });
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
    responder = async () => json({ code: 200, message: 'ok', data: env(requirement) });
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

  test('创建需求：POST /api/ontology/v1/requirements，只提交 title 与 document', async () => {
    const response = await requirementApi.create({ title: '  支付对账月报需求  ', document: '# 支付对账月报需求\n\n正文' });

    const call = lastCall();
    assert.equal(call.url, `${HOST}/api/ontology/v1/requirements`);
    assert.equal(call.init.method, 'POST');
    assert.deepEqual(bodyOf(call), { title: '  支付对账月报需求  ', document: '# 支付对账月报需求\n\n正文' });
    assert.equal(response.data?.id, 101);
    assert.equal(response.data?.status, 'generating');
  });

  test('详情：GET /api/ontology/v1/requirements/{id}，不缓存', async () => {
    responder = async () =>
      json({ code: 200, message: 'ok', data: env({ ...requirement, status: 'generated', artifactApprovals: [11, 12, 13] }) });

    const response = await requirementApi.detail(101);

    const call = lastCall();
    assert.equal(call.url, `${HOST}/api/ontology/v1/requirements/101`);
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
