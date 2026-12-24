/**
 * 术语词典管理 API 客户端单测：/api/semspec/lexicon/** 路径、方法、query、请求体与错误解析。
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
let lexiconApi: typeof import('../src/browser/dataforge/api/lexicon').lexiconApi;
let extractLexiconViolations: typeof import('../src/browser/dataforge/api/lexicon').extractLexiconViolations;
let ApiError: new (message: string, code: number, data?: unknown) => Error & { code: number; data?: unknown };

const json = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, statusText: 'OK' });
const env = <T>(data: T) => ({ code: 200, message: 'ok', data });
const success = (data: unknown) => json(env(data));

const apiCalls = (): FetchCall[] => calls.filter(call => !call.url.endsWith(PROBE_PATH));
const lastCall = (): FetchCall => apiCalls()[apiCalls().length - 1];
const bodyOf = (call: FetchCall): Record<string, unknown> => JSON.parse(String(call.init.body));

const CONTENT = {
  businessDomain: 'common',
  lexiconVersion: 'v2',
  synonyms: [{ name: '商品', terms: ['商品数'] }],
  fields: [{ concept: '商品', canonicalFields: ['product_id'], auxiliaryFields: [] }]
};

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

describe('lexiconApi', () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as Record<string, unknown>).window;

  before(async () => {
    storage.set('dataforge_api_host', HOST);
    storage.set('auth_token', 'tok-lexicon');
    responder = async () => success(null);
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
    const lexicon = await import('../src/browser/dataforge/api/lexicon');
    lexiconApi = lexicon.lexiconApi;
    extractLexiconViolations = lexicon.extractLexiconViolations;
  });

  after(() => {
    globalThis.fetch = originalFetch;
    (globalThis as Record<string, unknown>).window = originalWindow;
  });

  beforeEach(() => {
    calls = [];
  });

  test('meta：GET /api/semspec/lexicon/meta 读取契约版本与初始化状态', async () => {
    responder = async () => success({
      contractVersion: 'v2',
      assetId: 'lexicon:common',
      initialized: false,
      latestPublishVersion: null,
      latestPublishAssetVersion: null
    });
    const res = await lexiconApi.meta();
    assert.equal(res.data.contractVersion, 'v2');
    assert.equal(res.data.initialized, false);
    const call = lastCall();
    assert.equal(call.url, `${HOST}/api/semspec/lexicon/meta`);
    assert.equal(call.init.method, 'GET');
  });

  test('head：未初始化时业务码 404 抛出 ApiError，保留消息', async () => {
    responder = async () => json({ code: 404, message: '语义词典尚未初始化', data: null });
    await assert.rejects(
      () => lexiconApi.head(),
      (error: unknown) => {
        assert.ok(error instanceof ApiError);
        assert.equal((error as InstanceType<typeof ApiError>).code, 404);
        assert.match((error as Error).message, /尚未初始化/);
        return true;
      }
    );
    assert.equal(lastCall().url, `${HOST}/api/semspec/lexicon/head`);
  });

  test('head：返回当前头与 latestPublish', async () => {
    responder = async () => success({
      assetId: 'lexicon:common',
      assetVersion: 2,
      businessDomain: 'common',
      state: 'draft',
      assetState: 0,
      contentHash: 'hash-2',
      updateTime: '2026-12-24T10:00:00',
      updateBy: 1,
      content: CONTENT,
      latestPublish: { publishVersion: 5, assetVersion: 1 }
    });
    const res = await lexiconApi.head();
    assert.equal(res.data.assetVersion, 2);
    assert.equal(res.data.content.synonyms[0].name, '商品');
    assert.equal(res.data.latestPublish?.publishVersion, 5);
  });

  test('validate：POST /draft/validate，请求体携带 content', async () => {
    responder = async () => success({
      valid: false,
      violations: [
        { path: 'synonyms[0].terms[0]', code: 'E_LEXICON_TERM_DUPLICATE', message: '同义词组内重复词条', severity: 'error' }
      ]
    });
    const res = await lexiconApi.validate(CONTENT);
    assert.equal(res.data.valid, false);
    assert.equal(res.data.violations[0].code, 'E_LEXICON_TERM_DUPLICATE');
    const call = lastCall();
    assert.equal(call.url, `${HOST}/api/semspec/lexicon/draft/validate`);
    assert.equal(call.init.method, 'POST');
    assert.deepEqual(bodyOf(call), { content: CONTENT });
  });

  test('saveDraft：PUT /draft，携带 content 与 expectedContentHash；无指纹时不传该键', async () => {
    responder = async () => success({
      assetId: 'lexicon:common',
      assetVersion: 3,
      contentHash: 'hash-3',
      created: true
    });
    const res = await lexiconApi.saveDraft(CONTENT, 'hash-2');
    assert.equal(res.data.assetVersion, 3);
    assert.equal(res.data.created, true);
    let call = lastCall();
    assert.equal(call.url, `${HOST}/api/semspec/lexicon/draft`);
    assert.equal(call.init.method, 'PUT');
    assert.deepEqual(bodyOf(call), { content: CONTENT, expectedContentHash: 'hash-2' });

    await lexiconApi.saveDraft(CONTENT, null);
    call = lastCall();
    assert.equal('expectedContentHash' in bodyOf(call), false);
  });

  test('approve：POST /approve，请求体为 assetVersion + expectedContentHash', async () => {
    responder = async () => success({
      assetId: 'lexicon:common',
      assetVersion: 2,
      contentHash: 'hash-2',
      created: false
    });
    const res = await lexiconApi.approve(2, 'hash-2');
    assert.equal(res.data.assetVersion, 2);
    const call = lastCall();
    assert.equal(call.url, `${HOST}/api/semspec/lexicon/approve`);
    assert.equal(call.init.method, 'POST');
    assert.deepEqual(bodyOf(call), { assetVersion: 2, expectedContentHash: 'hash-2' });
  });

  test('versions / versionDetail / published：分页 query 与路径参数', async () => {
    responder = async url => {
      if (url.includes('/versions/')) {
        return success({
          assetVersion: 2,
          state: 'draft',
          businessDomain: 'common',
          contentHash: 'hash-2',
          publishVersions: [],
          content: CONTENT,
          createTime: '2026-12-24T10:00:00',
          createBy: 1
        });
      }
      if (url.includes('/versions?')) {
        return success([
          { assetVersion: 2, state: 'draft', publishVersions: [], contentHash: 'hash-2', createTime: null, createBy: 1 }
        ]);
      }
      return success({
        publishVersion: 5,
        assetVersion: 1,
        contentHash: 'hash-1',
        businessDomain: 'common',
        content: CONTENT
      });
    };

    const versions = await lexiconApi.versions(20, 50);
    assert.equal(versions.data.length, 1);
    let call = lastCall();
    assert.equal(call.url, `${HOST}/api/semspec/lexicon/versions?offset=20&limit=50`);
    assert.equal(call.init.method, 'GET');

    const detail = await lexiconApi.versionDetail(2);
    assert.equal(detail.data.assetVersion, 2);
    call = lastCall();
    assert.equal(call.url, `${HOST}/api/semspec/lexicon/versions/2`);

    const published = await lexiconApi.published(5);
    assert.equal(published.data.publishVersion, 5);
    call = lastCall();
    assert.equal(call.url, `${HOST}/api/semspec/lexicon/published?publishVersion=5`);

    await lexiconApi.published();
    call = lastCall();
    assert.equal(call.url, `${HOST}/api/semspec/lexicon/published`);
  });

  test('importDefault：POST /import-default', async () => {
    responder = async () => success({
      assetId: 'lexicon:common',
      assetVersion: 1,
      contentHash: 'hash-1',
      created: true
    });
    const res = await lexiconApi.importDefault();
    assert.equal(res.data.assetVersion, 1);
    const call = lastCall();
    assert.equal(call.url, `${HOST}/api/semspec/lexicon/import-default`);
    assert.equal(call.init.method, 'POST');
  });

  test('domains：GET /domains，列出已创建业务域', async () => {
    responder = async () => success(['common', 'olist']);
    const res = await lexiconApi.domains();
    assert.deepEqual(res.data, ['common', 'olist']);
    const call = lastCall();
    assert.equal(call.url, `${HOST}/api/semspec/lexicon/domains`);
    assert.equal(call.init.method, 'GET');
  });

  test('非默认业务域：各接口携带 businessDomain 查询参数', async () => {
    responder = async () => success({});
    await lexiconApi.meta('olist');
    assert.equal(lastCall().url, `${HOST}/api/semspec/lexicon/meta?businessDomain=olist`);
    await lexiconApi.head('olist');
    assert.equal(lastCall().url, `${HOST}/api/semspec/lexicon/head?businessDomain=olist`);
    await lexiconApi.approve(2, 'hash-2', 'olist');
    assert.equal(lastCall().url, `${HOST}/api/semspec/lexicon/approve?businessDomain=olist`);
    assert.deepEqual(bodyOf(lastCall()), { assetVersion: 2, expectedContentHash: 'hash-2' });
    await lexiconApi.versions(10, 20, 'olist');
    assert.equal(lastCall().url, `${HOST}/api/semspec/lexicon/versions?offset=10&limit=20&businessDomain=olist`);
    await lexiconApi.versionDetail(3, 'olist');
    assert.equal(lastCall().url, `${HOST}/api/semspec/lexicon/versions/3?businessDomain=olist`);
    await lexiconApi.published(5, 'olist');
    assert.equal(lastCall().url, `${HOST}/api/semspec/lexicon/published?publishVersion=5&businessDomain=olist`);
    await lexiconApi.importDefault('olist');
    assert.equal(lastCall().url, `${HOST}/api/semspec/lexicon/import-default?businessDomain=olist`);
  });

  test('业务码 400 + violations：extractLexiconViolations 提取结构化违规列表', async () => {
    const violations = [
      { path: 'synonyms', code: 'E_LEXICON_SYNONYMS_REQUIRED', message: '同义词表不能为空', severity: 'error' }
    ];
    responder = async () => json({ code: 400, message: '语义词典校验未通过', data: violations });
    let caught: unknown;
    try {
      await lexiconApi.saveDraft(CONTENT, 'hash-1');
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof ApiError);
    assert.equal((caught as InstanceType<typeof ApiError>).code, 400);
    assert.deepEqual(extractLexiconViolations(caught), violations);
    assert.deepEqual(extractLexiconViolations(new Error('plain')), []);
  });
});
