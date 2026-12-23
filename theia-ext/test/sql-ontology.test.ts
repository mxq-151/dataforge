/** SQL 本体守卫结果契约：validate / 409 issues 解析 / 面板展示口径。 */
import { after, before, beforeEach, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';

const HOST = 'http://localhost:9395';
const PROBE = '/api/system/auth/info';
let calls: Array<{ url: string; init: RequestInit }> = [];
let responder: (url: string) => unknown;

let sqlOntology: typeof import('../src/browser/dataforge/api/sqlOntology');
let ontology: typeof import('../src/browser/dataforge/api/ontology').ontologyApi;

const storage = new Map<string, string>();
const localStorageStub = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => void storage.set(key, String(value)),
  removeItem: (key: string) => void storage.delete(key),
  clear: () => void storage.clear(),
  key: (index: number) => [...storage.keys()][index] ?? null,
  get length() { return storage.size; }
};

describe('sql ontology contracts', () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as Record<string, unknown>).window;

  before(async () => {
    storage.set('dataforge_api_host', HOST);
    storage.set('auth_token', 'tok-sql');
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
    sqlOntology = await import('../src/browser/dataforge/api/sqlOntology');
    ontology = (await import('../src/browser/dataforge/api/ontology')).ontologyApi;
  });

  after(() => {
    globalThis.fetch = originalFetch;
    (globalThis as Record<string, unknown>).window = originalWindow;
  });

  beforeEach(() => { calls = []; });

  const apiCalls = () => calls.filter(call => !call.url.endsWith(PROBE));
  const last = () => apiCalls()[apiCalls().length - 1];
  const body = () => JSON.parse(String(last().init.body)) as Record<string, unknown>;

  test('validate 走 /sql/validate，携带 datasource 与钉定版本，issues/meta 原样解析', async () => {
    responder = () => ({
      code: 200,
      message: '操作成功',
      data: {
        ok: false,
        parseable: true,
        publishVersion: 42,
        datasource: 'dw_hive_prod',
        storageEngine: 'hive',
        statements: [{ index: 0, kind: 'SELECT', parseable: true, ok: false }],
        issues: [{
          code: 'R1_NO_RELATION_PATH',
          severity: 'error',
          rule: 'R1',
          statementIndex: 0,
          message: 'orders 与 sellers 在本体中没有关系路径',
          suggestion: '改走 orders.customer_id → customers.id',
          sqlSnippet: 'join sellers s on s.seller_id = o.seller_id',
          assetIds: ['bentity:orders', 'bentity:sellers'],
          impact: '结果行数与金额指标均不可信'
        }]
      },
      meta: {
        publishVersion: 42,
        currentPublishVersion: 45,
        stale: true,
        warnings: [{ code: 'W_PUBLISH_VERSION_STALE', message: '版本落后' }],
        elapsedMs: 37
      }
    });

    const result = await sqlOntology.sqlOntologyApi.validateSql({
      sql: 'select * from orders o join sellers s on s.seller_id = o.seller_id',
      datasource: 'dw_hive_prod',
      datasourceId: 7,
      publishVersion: 42
    });

    assert.equal(last().url, `${HOST}/api/asset-contract/sql/validate`);
    assert.equal(last().init.method, 'POST');
    assert.deepEqual(body(), {
      sql: 'select * from orders o join sellers s on s.seller_id = o.seller_id',
      datasource: 'dw_hive_prod',
      datasourceId: 7,
      publishVersion: 42
    });
    assert.equal(result.data.ok, false);
    assert.equal(result.data.publishVersion, 42);
    assert.equal(result.data.issues[0]?.severity, 'error');
    assert.deepEqual(result.data.issues[0]?.assetIds, ['bentity:orders', 'bentity:sellers']);
    assert.equal(result.meta?.stale, true);
  });

  test('缺少字段的 data 按“未通过/未解析”兜底，不把缺失当通过', async () => {
    const normalized = sqlOntology.normalizeSqlOntologyValidation({});
    assert.equal(normalized.ok, false);
    assert.equal(normalized.parseable, false);
    assert.equal(normalized.publishVersion, null);
    assert.deepEqual(normalized.issues, []);
    // mode 缺省按 enforce 保守兜底（不做任何推断）。
    assert.equal(normalized.mode, 'enforce');
    assert.equal(sqlOntology.resolveGuardMode(normalized), 'enforce');
    const dirty = sqlOntology.normalizeSqlOntologyValidation({
      ok: true,
      mode: 'observe',
      issues: [{ code: 'R2_ENUM_INVALID', severity: 'ERROR', message: '枚举非法' }, { message: '缺 code 的脏数据' }]
    });
    assert.equal(dirty.issues.length, 1);
    assert.equal(dirty.issues[0]?.severity, 'error');
    assert.equal(dirty.mode, 'observe');
    assert.equal(sqlOntology.normalizeSqlOntologyValidation({ mode: 'bogus' }).mode, 'enforce');
  });

  test('409 拒绝载荷可从 ApiResponse / ApiError.data / data 三种入参提取', async () => {
    const payload = {
      errorCode: 'E_SQL_ONTOLOGY_BLOCKED',
      issues: [{ code: 'R1_JOIN_PAIR_MISMATCH', severity: 'error', statementIndex: 1, message: 'join 列对不匹配' }],
      executionId: 'exec_9',
      publishVersion: 42,
      datasource: 'dw_hive_prod',
      statementCount: 2
    };
    const fromResponse = sqlOntology.extractSqlOntologyBlocked({ code: 409, message: '拒绝', data: payload });
    assert.equal(fromResponse?.errorCode, 'E_SQL_ONTOLOGY_BLOCKED');
    assert.equal(fromResponse?.issues[0]?.statementIndex, 1);
    assert.equal(fromResponse?.executionId, 'exec_9');
    assert.equal(fromResponse?.statementCount, 2);
    assert.equal(sqlOntology.extractSqlOntologyBlocked(payload)?.publishVersion, 42);
    assert.equal(sqlOntology.extractSqlOntologyBlocked({ code: 500, message: '失败', data: null }), null);
  });

  test('资产详情按 assetId 集合走 /assets/published 且钉 publishVersion', async () => {
    responder = () => ({
      code: 200,
      message: 'ok',
      data: {
        publishVersion: 42,
        total: 1,
        records: [{ assetId: 'bentity:orders', entityType: 'BusinessEntity', assetVersion: 3, payload: { payload: { name: 'orders' }, relations: {} } }]
      }
    });
    const result = await ontology.listPublishedAssetsByIds({
      assetIds: ['bentity:orders'],
      publishVersion: 42
    });
    assert.equal(
      last().url,
      `${HOST}/api/asset-contract/assets/published?assetIds=bentity%3Aorders&limit=100&publishVersion=42&includePayload=true`
    );
    assert.equal(result.data.assets[0]?.assetId, 'bentity:orders');
    assert.equal(result.meta, undefined);
  });
});

describe('sql ontology display', () => {
  const baseIssue = {
    code: 'R1_NO_RELATION_PATH',
    severity: 'error' as const,
    message: '没有关系路径'
  };
  const validation = {
    ok: false,
    parseable: true,
    publishVersion: 42,
    mode: 'enforce' as const,
    statements: [],
    issues: [
      { ...baseIssue, statementIndex: 1 },
      { code: 'R2_ENUM_INVALID', severity: 'error' as const, message: '枚举非法', statementIndex: 0 },
      { code: 'W_PARSE_FAILED', severity: 'warning' as const, message: '解析失败', statementIndex: 0 }
    ]
  };

  test('按语句分组，未标注 statementIndex 归到第 1 条', () => {
    const groups = sqlOntology.groupIssuesByStatement([
      { ...baseIssue, statementIndex: 1 },
      { ...baseIssue },
      { ...baseIssue, statementIndex: 0 }
    ]);
    assert.deepEqual(groups.map(group => group.statementIndex), [0, 1]);
    assert.equal(groups[0]?.issues.length, 2);
  });

  test('enforce 下 error 阻断；observe 观察期降级为黄色建议且不禁用执行', () => {
    const enforce = sqlOntology.summarizeSqlOntology({ validation });
    assert.equal(enforce.blocked, true);
    assert.equal(enforce.errorCount, 2);
    assert.equal(enforce.warningCount, 1);

    // mode 只消费后端显式回传的 data.mode；ok=true 不再反推 observe。
    const observe = sqlOntology.summarizeSqlOntology({
      validation: { ...validation, ok: true, mode: 'observe' }
    });
    assert.equal(observe.blocked, false);
    assert.equal(observe.observe, true);
    assert.equal(sqlOntology.displaySeverity(baseIssue, 'observe'), 'warning');

    const noMode = sqlOntology.summarizeSqlOntology({
      validation: { ...validation, ok: true, mode: 'enforce' }
    });
    assert.equal(noMode.observe, false);
    assert.equal(noMode.blocked, true);
  });

  test('总开关关闭 / 无发布基线 / stale 的提示口径', () => {
    const disabled = sqlOntology.summarizeSqlOntology({
      validation: { ...validation, ok: true, issues: [], mode: 'off' }
    });
    assert.equal(disabled.blocked, false);
    assert.equal(disabled.guardDisabled, true);
    assert.match(disabled.title, /未启用/);

    const noBaseline = sqlOntology.summarizeSqlOntology({
      validation: { ...validation, ok: true, issues: [], publishVersion: null },
      meta: { warnings: [{ code: 'E_NO_BASELINE', message: '无基线' }] }
    });
    assert.equal(noBaseline.noBaseline, true);
    assert.equal(noBaseline.blocked, false);
    assert.match(noBaseline.title, /尚未发布本体/);

    assert.equal(
      sqlOntology.staleVersionNotice({ publishVersion: 42, currentPublishVersion: 45, stale: true }),
      '本体已发布新版本（42 → 45），本次校验基于 42 版'
    );
    assert.equal(sqlOntology.staleVersionNotice({ publishVersion: 42, currentPublishVersion: 42 }), null);
  });

  test('语法问题与本体问题分层标注', () => {
    assert.equal(sqlOntology.issueLayer({ code: 'W_PARSE_FAILED', severity: 'warning', message: '' }), 'syntax');
    assert.equal(sqlOntology.issueLayer({ code: 'R0_GUARD_UNAVAILABLE', severity: 'error', message: '' }), 'syntax');
    assert.equal(sqlOntology.issueLayer({ code: 'R3_OPTIONAL_FK_INNER_JOIN', severity: 'warning', message: '' }), 'ontology');
    assert.equal(sqlOntology.layerLabel('syntax'), '语法解析');
    assert.equal(sqlOntology.layerLabel('ontology'), '本体语义');
  });

  test('写场景判定：整段脚本含写语句即写（含 WITH ... INSERT），注释/字符串不误判', () => {
    assert.equal(sqlOntology.isWriteSql('select * from orders'), false);
    assert.equal(sqlOntology.isWriteSql('  -- insert into t\n select 1'), false);
    assert.equal(sqlOntology.isWriteSql("select 'delete from t' as x"), false);
    assert.equal(sqlOntology.isWriteSql('insert overwrite table t select 1'), true);
    assert.equal(sqlOntology.isWriteSql('update t set a = 1'), true);
    assert.equal(sqlOntology.isWriteSql('delete from t where id = 1'), true);
    assert.equal(sqlOntology.isWriteSql('create table t as select 1'), true);
    assert.equal(sqlOntology.isWriteSql('with x as (select 1) insert into t select * from x'), true);
    assert.equal(sqlOntology.isWriteSql('select 1; drop table t'), true);
  });

  test('写场景跳过标记：兼容 guard 对象与布尔别名，文案与“校验通过”区分', () => {
    const fromGuard = sqlOntology.extractSqlGuardSkip({ guard: { status: 'skipped', reason: 'write', statementIndexes: [0, 1] } });
    assert.equal(fromGuard?.reason, 'write');
    assert.deepEqual(fromGuard?.statementIndexes, [0, 1]);
    assert.equal(sqlOntology.extractSqlGuardSkip({ sqlOntologySkipped: true })?.reason, 'write');
    assert.equal(sqlOntology.extractSqlGuardSkip({ ontologyGuard: { skipped: true } })?.reason, 'write');
    assert.equal(sqlOntology.extractSqlGuardSkip({ success: true }), null);
    assert.match(sqlOntology.guardSkipLabel(fromGuard), /Ranger/);
    assert.match(sqlOntology.guardSkipLabel(fromGuard), /第 1、2 条/);
    assert.doesNotMatch(sqlOntology.guardSkipLabel(fromGuard), /通过/);
  });
});
