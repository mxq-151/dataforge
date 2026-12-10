/** Ontology v2 新发布/建模/工作区资产接口契约测试。 */
import { after, before, beforeEach, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';

const HOST = 'http://localhost:9394';
const PROBE = '/api/system/auth/info';
let calls: Array<{ url: string; init: RequestInit }> = [];
let responder: (url: string) => unknown;
let ontology: typeof import('../src/browser/dataforge/api/ontology').ontologyApi;
let modeling: typeof import('../src/browser/dataforge/api/ontologyModeling').ontologyModelingApi;
let assets: typeof import('../src/browser/dataforge/api/workspaceAssets').workspaceAssetsApi;
let normalizeValueDomain: typeof import('../src/browser/dataforge/views/ontology-modeling/ontologyModelSpec').normalizeValueDomain;
let validateReadOnlySparql: typeof import('../src/browser/dataforge/views/knowledge-base/KnowledgeExplorerTab').validateReadOnlySparql;
let projectionReady: typeof import('../src/browser/dataforge/views/knowledge-base/PublishHistoryTab').projectionReady;
let projectionFailure: typeof import('../src/browser/dataforge/views/knowledge-base/PublishHistoryTab').projectionFailure;

const storage = new Map<string, string>();
const localStorageStub = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => void storage.set(key, String(value)),
  removeItem: (key: string) => void storage.delete(key),
  clear: () => storage.clear(),
  key: (index: number) => [...storage.keys()][index] ?? null,
  get length() { return storage.size; }
};

describe('ontology v2 contracts', () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as Record<string, unknown>).window;

  before(async () => {
    storage.set('dataforge_api_host', HOST);
    storage.set('auth_token', 'tok-v2');
    responder = () => ({ code: 200, message: 'ok', data: null });
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init: init ?? {} });
      if (url.endsWith(PROBE)) return new Response(null, { status: 401 });
      return new Response(JSON.stringify(responder(url)), { status: 200 });
    }) as typeof fetch;
    (globalThis as Record<string, unknown>).window = {
      localStorage: localStorageStub,
      setTimeout,
      clearTimeout,
      location: { search: '' }
    };
    ontology = (await import('../src/browser/dataforge/api/ontology')).ontologyApi;
    modeling = (await import('../src/browser/dataforge/api/ontologyModeling')).ontologyModelingApi;
    assets = (await import('../src/browser/dataforge/api/workspaceAssets')).workspaceAssetsApi;
    normalizeValueDomain = (await import('../src/browser/dataforge/views/ontology-modeling/ontologyModelSpec')).normalizeValueDomain;
    validateReadOnlySparql = (await import('../src/browser/dataforge/views/knowledge-base/KnowledgeExplorerTab')).validateReadOnlySparql;
    const publishPanel = await import('../src/browser/dataforge/views/knowledge-base/PublishHistoryTab');
    projectionReady = publishPanel.projectionReady;
    projectionFailure = publishPanel.projectionFailure;
  });

  after(() => {
    globalThis.fetch = originalFetch;
    (globalThis as Record<string, unknown>).window = originalWindow;
  });

  beforeEach(() => { calls = []; });
  const apiCalls = () => calls.filter(call => !call.url.endsWith(PROBE));
  const last = () => apiCalls()[apiCalls().length - 1];
  const body = () => JSON.parse(String(last().init.body)) as Record<string, unknown>;

  test('全局发布读面与写面全部使用 /releases', async () => {
    await ontology.getPublishCurrent();
    assert.equal(last().url, `${HOST}/api/ontology/v2/releases/current`);
    await ontology.getPublishPending();
    assert.equal(last().url, `${HOST}/api/ontology/v2/releases/pending`);
    await ontology.getPublishPrecheck();
    assert.equal(last().url, `${HOST}/api/ontology/v2/releases/precheck`);
    await ontology.listPublishVersions(10);
    assert.equal(last().url, `${HOST}/api/ontology/v2/releases?limit=10`);
    await ontology.listPublishedAssets({ entityType: 'Metric', publishVersion: 8, offset: 0, limit: 100 });
    assert.equal(last().url, `${HOST}/api/ontology/v2/assets/published?entityType=Metric&offset=0&limit=100&publishVersion=8`);
    await ontology.getLatestSchemaRelease();
    assert.equal(last().url, `${HOST}/api/ontology/v2/releases/schema/latest`);
    await ontology.publish();
    assert.equal(last().url, `${HOST}/api/ontology/v2/releases`);
    assert.equal(last().init.method, 'POST');
    await ontology.retryProjection(8);
    assert.equal(last().url, `${HOST}/api/ontology/v2/releases/8/projection`);
    assert.equal(apiCalls().some(call => call.url.includes('/publish/')), false);
  });

  test('搜索/SPARQL/推理/业务 Schema 携带固定版本', async () => {
    await ontology.searchResources({ publishVersion: 8, query: '订单', limit: 20 });
    assert.equal(last().url, `${HOST}/api/ontology/v2/search/resources`);
    assert.equal(body().publishVersion, 8);
    await ontology.querySparql({ publishVersion: 8, query: 'SELECT ?s WHERE { ?s ?p ?o }' });
    assert.equal(body().publishVersion, 8);
    await ontology.getReasoningCapabilities();
    assert.equal(last().url, `${HOST}/api/ontology/v2/reasoning/capabilities`);
    await ontology.infer({ publishVersion: 8, intent: 'relation-path', seeds: ['bentity:order'], depth: 2 });
    assert.equal(last().url, `${HOST}/api/ontology/v2/reasoning/inferences`);
    assert.equal(body().publishVersion, 8);
    await ontology.getBusinessSchema(8);
    assert.equal(last().url, `${HOST}/api/ontology/v2/releases/business-schemas/8`);
  });

  test('建模使用 table-contexts 与 models，校验为 validation', async () => {
    const context = { datasourceId: 1, databaseName: 'dw', tables: ['orders'] };
    await modeling.buildDdlContext(context);
    assert.equal(last().url, `${HOST}/api/ontology/v2/modeling/table-contexts`);
    await modeling.getDdlContext('ctx/1');
    assert.equal(last().url, `${HOST}/api/ontology/v2/modeling/table-contexts/${encodeURIComponent('ctx/1')}`);
    await modeling.listRecords();
    assert.equal(last().url, `${HOST}/api/ontology/v2/modeling/models?offset=0&limit=50`);
    await modeling.validateRecord('model_1');
    assert.equal(last().url, `${HOST}/api/ontology/v2/modeling/models/model_1/validation`);
    await modeling.publishRecord('model_1', 3);
    assert.equal(last().url, `${HOST}/api/ontology/v2/modeling/models/model_1/publish?expectedVersion=3`);
    assert.equal(apiCalls().some(call => /business-ontology|ddl-contexts|\/validate$/.test(call.url)), false);
  });

  test('工作区资产审批使用请求体，删除携带版本且 assetId 斜杠分段编码', async () => {
    await assets.list({ entityType: 'Metric', offset: 0, limit: 50 });
    assert.equal(last().url, `${HOST}/api/ontology/v2/assets?entityType=Metric&includeDeleted=false&offset=0&limit=50`);
    await assets.detail('metric:dw/gmv');
    assert.equal(last().url, `${HOST}/api/ontology/v2/assets/detail?assetId=metric%3Adw%2Fgmv`);
    await assets.createDraft('metric:dw/gmv', 'Metric', { payload: { code: 'gmv' }, relations: {} }, 'project_olist_数仓设计.md');
    assert.equal(last().url, `${HOST}/api/ontology/v2/assets/drafts`);
    assert.deepEqual(body(), {
      assetId: 'metric:dw/gmv', entityType: 'Metric',
      content: { payload: { code: 'gmv' }, relations: {} }, batchId: 'project_olist_数仓设计.md',
    });
    await assets.updateDraft('metric:dw/gmv', 3, { payload: { code: 'gmv' }, relations: {} }, 'hash-1', 'project_olist_数仓设计.md');
    assert.equal(last().url, `${HOST}/api/ontology/v2/assets/drafts/metric%3Adw/gmv/3`);
    assert.equal(body().batchId, 'project_olist_数仓设计.md');
    await assets.listBatchDeleted({ batchId: 'project_olist_数仓设计.md', limit: 500 });
    assert.equal(last().url, `${HOST}/api/ontology/v2/assets/batch/deleted?batchId=project_olist_%E6%95%B0%E4%BB%93%E8%AE%BE%E8%AE%A1.md&offset=0&limit=500`);
    await assets.approve('metric:dw/gmv', 3);
    assert.equal(last().url, `${HOST}/api/ontology/v2/assets/approvals`);
    assert.deepEqual(body(), { assetId: 'metric:dw/gmv', assetVersion: 3 });
    await assets.remove('table:hive/db/t', 7);
    assert.equal(last().url, `${HOST}/api/ontology/v2/assets/table%3Ahive/db/t?expectedAssetVersion=7`);
    assert.equal(last().init.method, 'DELETE');
  });
});

describe('SPARQL read-only guard', () => {
  test('允许 SELECT/ASK 与 PREFIX，拦截更新和注入的第二条写语句', () => {
    assert.equal(validateReadOnlySparql('SELECT ?s WHERE { ?s ?p ?o } LIMIT 10'), null);
    assert.equal(validateReadOnlySparql('PREFIX ex: <http://example.com/> ASK { ?s ?p ?o }'), null);
    assert.match(validateReadOnlySparql('INSERT DATA { <a> <b> <c> }') ?? '', /SELECT|ASK/);
    assert.match(validateReadOnlySparql('SELECT ?s WHERE { ?s ?p ?o }; DELETE WHERE { ?s ?p ?o }') ?? '', /写操作/);
    assert.equal(validateReadOnlySparql('SELECT ?s WHERE { ?s <http://x/#delete> "INSERT" }'), null);
  });
});

describe('projection state', () => {
  test('DONE/READY 均为完成；projected=false 或 FAILED 必须显示失败', () => {
    assert.equal(projectionReady('DONE'), true);
    assert.equal(projectionReady('READY'), true);
    assert.equal(projectionReady('FAILED'), false);
    assert.equal(projectionFailure({ projected: true, projectionState: 'DONE' }), null);
    assert.match(projectionFailure({ projected: false, projectionState: 'FAILED', error: 'graph missing' }) ?? '', /graph missing/);
    assert.match(projectionFailure({ projected: true, projectionState: 'FAILED' }) ?? '', /FAILED/);
  });
});

describe('valueDomain normalization', () => {
  test('数字边界转十进制字符串，允许范围与观测范围保持分离', () => {
    const domain = normalizeValueDomain({
      allowedValues: [{ code: 'created', label: '已创建' }],
      allowedRange: { min: 0, max: 1000, includeMin: true },
      observedRange: { min: '0', max: '409.68', sampleSize: 1000 },
      unit: 'BRL',
      source: 'manual_confirmed',
      confirmed: true
    });
    assert.equal(domain?.allowedRange?.min, '0');
    assert.equal(domain?.allowedRange?.max, '1000');
    assert.equal(domain?.observedRange?.max, '409.68');
    assert.equal(domain?.observedRange?.sampleSize, 1000);
    assert.equal(domain?.confirmed, true);
  });

  test('非人工确认不能保留 confirmed=true，空对象不产生值域', () => {
    assert.equal(normalizeValueDomain({ source: 'agent_declared', confirmed: true })?.confirmed, undefined);
    assert.equal(normalizeValueDomain({ allowedValues: [], allowedRange: {}, observedRange: {} }), undefined);
  });
});
