/**
 * 业务建模 API 客户端单测。
 *
 * 覆盖业务术语 / 别名 / 业务过程 / 业务域 / meta / targets 的路径、HTTP 方法、query 与请求体。
 * 业务读面走 /ontology/v2/assets（清单 + 按 assetId 展开详情），写面与别名/歧义走
 * /ontology/v2/business/**；仅 meta/targets 仍为 v1。业务错误为 HTTP 200 + body.code=400。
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
let clearBusinessReadCache: () => void;
let ApiError: new (message: string, code: number, data?: unknown) => Error & { code: number };

const json = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, statusText: 'OK' });
/** 统一信封：ontology 接口均为 Result<OntologyEnvelope<T>>。 */
const env = <T>(data: T) => ({ outcome: 'ok' as const, retryable: false, data, error: null, meta: null });

/** 排除后端可达性探测请求 */
const apiCalls = (): FetchCall[] => calls.filter(call => !call.url.endsWith(PROBE_PATH));
const lastCall = (): FetchCall => apiCalls()[apiCalls().length - 1];
const bodyOf = (call: FetchCall): Record<string, unknown> => JSON.parse(String(call.init.body));
const findCall = (predicate: (call: FetchCall) => boolean): FetchCall | undefined => apiCalls().find(predicate);
const called = (suffix: string): boolean => apiCalls().some(call => call.url === `${HOST}${suffix}`);

interface AssetFixture {
  summary: Record<string, unknown>;
  detail: Record<string, unknown>;
}

/** v2 资产：清单行不含 payload，内容根为 { payload, relations }。 */
const assetFixture = (
  assetId: string,
  entityType: string,
  payload: Record<string, unknown>,
  relations: Record<string, unknown> = {},
  state = 'published'
): AssetFixture => ({
  summary: {
    assetId,
    entityType,
    assetVersion: 1,
    state,
    contentHash: 'h',
    deleteTag: 0,
    publishVersion: 3
  },
  detail: {
    assetId,
    entityType,
    assetVersion: 1,
    state,
    contentHash: 'h',
    deleteTag: 0,
    publishVersion: 3,
    payload: { payload, relations },
    relations
  }
});

const pageOf = (records: unknown[]) => ({ records, total: records.length, size: 500, current: 1, pages: 1 });

/** /v2/assets：有 assetId 走详情，否则按 entityType 返回清单。 */
const assetsResponder = (fixtures: AssetFixture[]) => async (url: string): Promise<Response> => {
  const parsed = new URL(url);
  if (!parsed.pathname.endsWith('/api/ontology/v2/assets')) {
    return json({ code: 200, message: 'ok', data: env(null) });
  }
  const assetId = parsed.searchParams.get('assetId');
  if (assetId) {
    const fixture = fixtures.find(item => item.summary.assetId === assetId);
    assert.ok(fixture, `未准备资产详情：${assetId}`);
    return json({ code: 200, message: 'ok', data: env(fixture.detail) });
  }
  const entityType = parsed.searchParams.get('entityType');
  return json({
    code: 200,
    message: 'ok',
    data: env(pageOf(fixtures.filter(item => item.summary.entityType === entityType).map(item => item.summary)))
  });
};

const writeOutcome = (assetId: string) =>
  json({ code: 200, message: '操作成功', data: { assetId, assetVersion: 2, contentHash: 'h2' } });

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
    clearBusinessReadCache = biz.clearBusinessReadCache;
  });

  after(() => {
    globalThis.fetch = originalFetch;
    (globalThis as Record<string, unknown>).window = originalWindow;
  });

  beforeEach(() => {
    calls = [];
    clearBusinessReadCache();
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

  test('术语列表从 /v2/assets 读：展开详情、映射关系域，并在客户端筛选/分页', async () => {
    responder = assetsResponder([
      assetFixture(
        'term:t_credit',
        'BusinessTerm',
        {
          termCode: 't_credit',
          canonicalName: '信用额度',
          locale: 'zh-CN',
          definition: '客户可用额度',
          status: 'active',
          owner: '张数',
          aliases: [{ aliasId: 'a1', alias: '授信额度', locale: 'zh-CN', source: 'manual', status: 'approved' }],
          ambiguityFlag: false
        },
        { inBusinessDomain: 'bdomain:customer' }
      ),
      assetFixture(
        'term:t_risk',
        'BusinessTerm',
        {
          termCode: 't_risk',
          canonicalName: '风险敞口',
          locale: 'zh-CN',
          status: 'draft',
          owner: '李风控',
          ambiguityFlag: true
        },
        { inBusinessDomain: 'bdomain:risk' },
        'draft'
      )
    ]);

    const all = await businessModelApi.pageTerms({ size: 200 });
    assert.equal(all.data.total, 2);
    assert.equal(all.data.records[0].termCode, 't_credit');
    assert.equal(all.data.records[0].domainCode, 'customer');
    assert.equal(all.data.records[1].status, 'draft');
    assert.equal(all.data.records[1].ambiguityFlag, true);
    assert.ok(called('/api/ontology/v2/assets?entityType=BusinessTerm&scope=latest&current=1&size=500'));
    assert.equal(called('/api/ontology/v1/business-terms'), false, '不应再调用 v1 术语列表');

    assert.deepEqual(
      (await businessModelApi.pageTerms({ keyword: '授信' })).data.records.map(record => record.termCode),
      ['t_credit'],
      '关键词应命中别名'
    );
    assert.deepEqual(
      (await businessModelApi.pageTerms({ domainCode: 'customer' })).data.records.map(record => record.termCode),
      ['t_credit']
    );
    assert.deepEqual(
      (await businessModelApi.pageTerms({ status: 'active' })).data.records.map(record => record.termCode),
      ['t_credit']
    );
    assert.deepEqual(
      (await businessModelApi.pageTerms({ ambiguityFlag: 'true' })).data.records.map(record => record.termCode),
      ['t_risk']
    );
    const secondPage = await businessModelApi.pageTerms({ current: 2, size: 1 });
    assert.deepEqual(secondPage.data.records.map(record => record.termCode), ['t_risk']);
    assert.equal(secondPage.data.pages, 2);
  });

  test('术语详情从 /v2/assets?assetId= 读，映射别名与内容摘要', async () => {
    responder = assetsResponder([
      assetFixture(
        'term:t_credit',
        'BusinessTerm',
        {
          termCode: 't_credit',
          canonicalName: '信用额度',
          locale: 'zh-CN',
          status: 'active',
          owner: '张数',
          aliases: [{ aliasId: 'a1', alias: '授信额度', locale: 'zh-CN', source: 'manual', status: 'approved' }],
          denotations: [{ targetType: 'metric', targetRef: 'metric:warehouse.credit_limit' }]
        },
        { inBusinessDomain: 'bdomain:customer' }
      )
    ]);

    const detail = await businessModelApi.termDetail('t_credit');

    assert.ok(called('/api/ontology/v2/assets?assetId=term%3At_credit&scope=latest'));
    assert.equal(detail.data.id, 'term:t_credit');
    assert.equal(detail.data.domainCode, 'customer');
    assert.equal(detail.data.aliases[0].id, 'a1');
    assert.equal(detail.data.aliases[0].alias, '授信额度');
    assert.equal(detail.data.denotations[0].targetRef, 'metric:warehouse.credit_limit');
    assert.equal(detail.data.payloadDigest, 'h');
    assert.deepEqual(detail.data.warnings, []);
  });

  test('术语新建 / 编辑 / 退役 / 歧义 / 签核全部走 v2（code 路径 + AssetWriteOutcome）', async () => {
    responder = async () => writeOutcome('term:high_credit_customer');

    await businessModelApi.createTerm({
      termCode: 'high_credit_customer',
      canonicalName: '高信用客户',
      domainCode: 'customer',
      owner: '张数'
    });
    assert.equal(lastCall().url, `${HOST}/api/ontology/v2/business/terms`);
    assert.equal(lastCall().init.method, 'POST');
    const createBody = bodyOf(lastCall());
    assert.equal(createBody.termCode, 'high_credit_customer');
    assert.equal(createBody.canonicalName, '高信用客户');
    assert.equal('locale' in createBody, false, '未填写的可选字段不应发送');

    await businessModelApi.updateTerm('high_credit_customer', {
      termCode: 'high_credit_customer',
      canonicalName: '高信用客户',
      domainCode: 'customer',
      owner: '张数',
      status: 'draft'
    });
    assert.equal(lastCall().url, `${HOST}/api/ontology/v2/business/terms/high_credit_customer`);
    assert.equal(lastCall().init.method, 'PUT');

    await businessModelApi.retireTerm('high_credit_customer');
    assert.equal(lastCall().url, `${HOST}/api/ontology/v2/business/terms/high_credit_customer`);
    assert.equal(lastCall().init.method, 'DELETE');

    await businessModelApi.markTermAmbiguity('high_credit_customer', {
      ambiguityFlag: true,
      reason: '同名不同义'
    });
    assert.equal(
      lastCall().url,
      `${HOST}/api/ontology/v2/business/terms/high_credit_customer/ambiguity`
    );
    assert.equal(lastCall().init.method, 'PUT');
    assert.deepEqual(bodyOf(lastCall()), { ambiguityFlag: true, reason: '同名不同义' });

    await businessModelApi.approveTerm('high_credit_customer');
    assert.equal(lastCall().url, `${HOST}/api/ontology/v2/business/terms/high_credit_customer/approve`);
    assert.equal(lastCall().init.method, 'POST');
    assert.deepEqual(bodyOf(lastCall()), {});
  });

  test('别名行内维护走 v2：termCode + aliasId 定位，增 / 改 / 退役 / 歧义 / 签核', async () => {
    responder = async () => writeOutcome('term:t_credit');

    await businessModelApi.addAlias('t_credit', { alias: 'VIP 客户', locale: 'zh-CN', source: 'manual' });
    assert.equal(lastCall().url, `${HOST}/api/ontology/v2/business/terms/t_credit/aliases`);
    assert.equal(lastCall().init.method, 'POST');
    assert.deepEqual(bodyOf(lastCall()), { alias: 'VIP 客户', locale: 'zh-CN', source: 'manual' });

    await businessModelApi.updateAlias('t_credit', 'a1', { alias: '重点客户', locale: 'zh-CN' });
    assert.equal(lastCall().url, `${HOST}/api/ontology/v2/business/terms/t_credit/aliases/a1`);
    assert.equal(lastCall().init.method, 'PUT');

    await businessModelApi.retireAlias('t_credit', 'a1');
    assert.equal(lastCall().url, `${HOST}/api/ontology/v2/business/terms/t_credit/aliases/a1`);
    assert.equal(lastCall().init.method, 'DELETE');

    await businessModelApi.markAliasAmbiguity('t_credit', 'a1', { ambiguityFlag: false });
    assert.equal(lastCall().url, `${HOST}/api/ontology/v2/business/terms/t_credit/aliases/a1/ambiguity`);
    assert.deepEqual(bodyOf(lastCall()), { ambiguityFlag: false });

    await businessModelApi.approveAlias('t_credit', 'a1');
    assert.equal(lastCall().url, `${HOST}/api/ontology/v2/business/terms/t_credit/aliases/a1/approve`);
    assert.equal(lastCall().init.method, 'POST');
  });

  test('业务过程列表从 /v2/assets 读并映射关系；写操作走 v2 并合并 domainCodes', async () => {
    const assets = assetsResponder([
      assetFixture(
        'process:p_review',
        'BusinessProcess',
        { processCode: 'p_review', name: '信用复核', status: 'active', owner: '李风控', participantRoles: ['sales_rep'] },
        {
          participatesInBusinessDomain: ['bdomain:customer', 'bdomain:risk'],
          hasTermAnchor: ['t_credit'],
          producesMetric: ['metric:warehouse.credit_limit']
        }
      )
    ]);
    responder = async url =>
      url.includes('/api/ontology/v2/business/') ? writeOutcome('process:p_review') : assets(url);

    const page = await businessModelApi.pageProcesses({ size: 20 });
    assert.equal(page.data.total, 1);
    assert.equal(page.data.records[0].domainCode, 'customer');
    assert.deepEqual(page.data.records[0].participatesInDomains, ['customer', 'risk']);
    assert.deepEqual(page.data.records[0].termAnchors, ['t_credit']);
    assert.deepEqual(page.data.records[0].producesMetrics, ['metric:warehouse.credit_limit']);
    assert.ok(called('/api/ontology/v2/assets?entityType=BusinessProcess&scope=latest&current=1&size=500'));

    const byKeyword = await businessModelApi.pageProcesses({ keyword: '复核' });
    assert.equal(byKeyword.data.total, 1);
    const byDomain = await businessModelApi.pageProcesses({ domainCode: 'risk' });
    assert.equal(byDomain.data.total, 0, '列表按主责域（合并后的首位）筛选');
    const byCustomer = await businessModelApi.pageProcesses({ domainCode: 'customer' });
    assert.equal(byCustomer.data.total, 1);

    const payload = {
      processCode: 'customer_credit_review',
      name: '客户信用复核',
      domainCode: 'customer',
      owner: '李风控',
      participantRoles: ['customer', 'sales_rep'],
      termAnchors: ['high_credit_customer'],
      participatesInDomains: ['risk'],
      producesMetrics: ['metric:warehouse.dws_credit_ratio']
    };
    const expectedBody = {
      processCode: 'customer_credit_review',
      name: '客户信用复核',
      owner: '李风控',
      participantRoles: ['customer', 'sales_rep'],
      termAnchors: ['high_credit_customer'],
      producesMetrics: ['metric:warehouse.dws_credit_ratio'],
      domainCodes: ['customer', 'risk']
    };
    await businessModelApi.createProcess(payload);
    assert.equal(lastCall().url, `${HOST}/api/ontology/v2/business/processes`);
    assert.equal(lastCall().init.method, 'POST');
    assert.deepEqual(bodyOf(lastCall()), expectedBody);

    await businessModelApi.updateProcess('customer_credit_review', payload);
    assert.equal(lastCall().url, `${HOST}/api/ontology/v2/business/processes/customer_credit_review`);
    assert.equal(lastCall().init.method, 'PUT');
    assert.deepEqual(bodyOf(lastCall()), expectedBody);

    await businessModelApi.retireProcess('customer_credit_review');
    assert.equal(lastCall().url, `${HOST}/api/ontology/v2/business/processes/customer_credit_review`);
    assert.equal(lastCall().init.method, 'DELETE');

    await businessModelApi.approveProcess('customer_credit_review');
    assert.equal(lastCall().url, `${HOST}/api/ontology/v2/business/processes/customer_credit_review/approve`);
    assert.equal(lastCall().init.method, 'POST');
  });

  test('业务域列表/详情从 /v2/assets 读，assetId 使用 bdomain: 前缀', async () => {
    responder = assetsResponder([
      assetFixture(
        'bdomain:customer',
        'BusinessDomain',
        { domainCode: 'customer', name: '客户域', locale: 'zh-CN', status: 'active', owner: '张数' },
        {},
        'published'
      )
    ]);

    const page = await businessModelApi.pageDomains({ keyword: '客户' });
    assert.equal(page.data.total, 1);
    assert.equal(page.data.records[0].domainCode, 'customer');
    assert.ok(called('/api/ontology/v2/assets?entityType=BusinessDomain&scope=latest&current=1&size=500'));

    const detail = await businessModelApi.domainDetail('customer');
    assert.ok(called('/api/ontology/v2/assets?assetId=bdomain%3Acustomer&scope=latest'));
    assert.equal(detail.data.id, 'customer');
    assert.equal(detail.data.name, '客户域');
    assert.equal(detail.data.status, 'active');
  });

  test('业务域写操作走 v2，以 domainCode 作为路径参数', async () => {
    responder = async () =>
      json({ code: 200, message: '操作成功', data: { assetId: 'bdomain:customer', assetVersion: 1, contentHash: 'h' } });

    const payload = { domainCode: 'customer', name: '客户域', locale: 'zh-CN', owner: '张数' };
    await businessModelApi.createDomain(payload);
    assert.equal(lastCall().url, `${HOST}/api/ontology/v2/business/domains`);
    assert.equal(lastCall().init.method, 'POST');
    assert.deepEqual(bodyOf(lastCall()), payload);

    await businessModelApi.updateDomain('customer', payload);
    assert.equal(lastCall().url, `${HOST}/api/ontology/v2/business/domains/customer`);
    assert.equal(lastCall().init.method, 'PUT');

    await businessModelApi.approveDomain('customer');
    assert.equal(lastCall().url, `${HOST}/api/ontology/v2/business/domains/customer/approve`);
    assert.equal(lastCall().init.method, 'POST');
    assert.deepEqual(bodyOf(lastCall()), {});

    await businessModelApi.retireDomain('customer');
    assert.equal(lastCall().url, `${HOST}/api/ontology/v2/business/domains/customer`);
    assert.equal(lastCall().init.method, 'DELETE');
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
