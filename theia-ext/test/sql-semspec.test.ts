/** SQL 语义规约守卫结果契约：validate / 409 issues 解析 / 面板展示口径。 */
import { after, before, beforeEach, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';

const HOST = 'http://localhost:9395';
const PROBE = '/api/system/auth/info';
let calls: Array<{ url: string; init: RequestInit }> = [];
let responder: (url: string) => unknown;

let sqlSemspec: typeof import('../src/browser/dataforge/api/sqlSemspec');
let semspec: typeof import('../src/browser/dataforge/api/semspec').semspecApi;

const storage = new Map<string, string>();
const localStorageStub = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => void storage.set(key, String(value)),
  removeItem: (key: string) => void storage.delete(key),
  clear: () => void storage.clear(),
  key: (index: number) => [...storage.keys()][index] ?? null,
  get length() { return storage.size; }
};

describe('sql semspec contracts', () => {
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
    sqlSemspec = await import('../src/browser/dataforge/api/sqlSemspec');
    semspec = (await import('../src/browser/dataforge/api/semspec')).semspecApi;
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
          message: 'orders 与 sellers 在语义规约中没有关系路径',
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

    const result = await sqlSemspec.sqlSemspecApi.validateSql({
      sql: 'select * from orders o join sellers s on s.seller_id = o.seller_id',
      datasource: 'dw_hive_prod',
      datasourceId: 7,
      publishVersion: 42
    });

    assert.equal(last().url, `${HOST}/api/semspec/sql/validate`);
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
    const normalized = sqlSemspec.normalizeSqlSemspecValidation({});
    assert.equal(normalized.ok, false);
    assert.equal(normalized.parseable, false);
    assert.equal(normalized.publishVersion, null);
    assert.deepEqual(normalized.issues, []);
    // mode 缺省按 enforce 保守兜底（不做任何推断）。
    assert.equal(normalized.mode, 'enforce');
    assert.equal(sqlSemspec.resolveGuardMode(normalized), 'enforce');
    const dirty = sqlSemspec.normalizeSqlSemspecValidation({
      ok: true,
      mode: 'observe',
      issues: [{ code: 'R2_ENUM_INVALID', severity: 'ERROR', message: '枚举非法' }, { message: '缺 code 的脏数据' }]
    });
    assert.equal(dirty.issues.length, 1);
    assert.equal(dirty.issues[0]?.severity, 'error');
    assert.equal(dirty.mode, 'observe');
    assert.equal(sqlSemspec.normalizeSqlSemspecValidation({ mode: 'bogus' }).mode, 'enforce');
  });

  test('409 拒绝载荷可从 ApiResponse / ApiError.data / data 三种入参提取', async () => {
    const payload = {
      errorCode: 'E_SQL_SEMSPEC_BLOCKED',
      issues: [{ code: 'R1_JOIN_PAIR_MISMATCH', severity: 'error', statementIndex: 1, message: 'join 列对不匹配' }],
      executionId: 'exec_9',
      publishVersion: 42,
      datasource: 'dw_hive_prod',
      statementCount: 2
    };
    const fromResponse = sqlSemspec.extractSqlSemspecBlocked({ code: 409, message: '拒绝', data: payload });
    assert.equal(fromResponse?.errorCode, 'E_SQL_SEMSPEC_BLOCKED');
    assert.equal(fromResponse?.issues[0]?.statementIndex, 1);
    assert.equal(fromResponse?.executionId, 'exec_9');
    assert.equal(fromResponse?.statementCount, 2);
    assert.equal(sqlSemspec.extractSqlSemspecBlocked(payload)?.publishVersion, 42);
    assert.equal(sqlSemspec.extractSqlSemspecBlocked({ code: 500, message: '失败', data: null }), null);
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
    const result = await semspec.listPublishedAssetsByIds({
      assetIds: ['bentity:orders'],
      publishVersion: 42
    });
    assert.equal(
      last().url,
      `${HOST}/api/semspec/assets/published?assetIds=bentity%3Aorders&limit=100&publishVersion=42&includePayload=true`
    );
    assert.equal(result.data.assets[0]?.assetId, 'bentity:orders');
    assert.equal(result.meta, undefined);
  });
});

describe('sql semspec display', () => {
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
    const groups = sqlSemspec.groupIssuesByStatement([
      { ...baseIssue, statementIndex: 1 },
      { ...baseIssue },
      { ...baseIssue, statementIndex: 0 }
    ]);
    assert.deepEqual(groups.map(group => group.statementIndex), [0, 1]);
    assert.equal(groups[0]?.issues.length, 2);
  });

  test('enforce 下 error 阻断；observe 观察期降级为黄色建议且不禁用执行', () => {
    const enforce = sqlSemspec.summarizeSqlSemspec({ validation });
    assert.equal(enforce.blocked, true);
    assert.equal(enforce.errorCount, 2);
    assert.equal(enforce.warningCount, 1);

    // mode 只消费后端显式回传的 data.mode；ok=true 不再反推 observe。
    const observe = sqlSemspec.summarizeSqlSemspec({
      validation: { ...validation, ok: true, mode: 'observe' }
    });
    assert.equal(observe.blocked, false);
    assert.equal(observe.observe, true);
    assert.equal(sqlSemspec.displaySeverity(baseIssue, 'observe'), 'warning');

    const noMode = sqlSemspec.summarizeSqlSemspec({
      validation: { ...validation, ok: true, mode: 'enforce' }
    });
    assert.equal(noMode.observe, false);
    assert.equal(noMode.blocked, true);
  });

  test('总开关关闭 / 无发布基线 / stale 的提示口径', () => {
    const disabled = sqlSemspec.summarizeSqlSemspec({
      validation: { ...validation, ok: true, issues: [], mode: 'off' }
    });
    assert.equal(disabled.blocked, false);
    assert.equal(disabled.guardDisabled, true);
    assert.match(disabled.title, /未启用/);

    const noBaseline = sqlSemspec.summarizeSqlSemspec({
      validation: { ...validation, ok: true, issues: [], publishVersion: null },
      meta: { warnings: [{ code: 'E_NO_BASELINE', message: '无基线' }] }
    });
    assert.equal(noBaseline.noBaseline, true);
    assert.equal(noBaseline.blocked, false);
    assert.match(noBaseline.title, /尚未发布语义规约/);

    assert.equal(
      sqlSemspec.staleVersionNotice({ publishVersion: 42, currentPublishVersion: 45, stale: true }),
      '语义规约已发布新版本（42 → 45），本次校验基于 42 版'
    );
    assert.equal(sqlSemspec.staleVersionNotice({ publishVersion: 42, currentPublishVersion: 42 }), null);
  });

  test('语法问题与语义规约问题分层标注', () => {
    assert.equal(sqlSemspec.issueLayer({ code: 'W_PARSE_FAILED', severity: 'warning', message: '' }), 'syntax');
    assert.equal(sqlSemspec.issueLayer({ code: 'R0_GUARD_UNAVAILABLE', severity: 'error', message: '' }), 'syntax');
    assert.equal(sqlSemspec.issueLayer({ code: 'R3_OPTIONAL_FK_INNER_JOIN', severity: 'warning', message: '' }), 'semspec');
    assert.equal(sqlSemspec.layerLabel('syntax'), '语法解析');
    assert.equal(sqlSemspec.layerLabel('semspec'), '语义规约');
  });

  test('写场景判定：整段脚本含写语句即写（含 WITH ... INSERT），注释/字符串不误判', () => {
    assert.equal(sqlSemspec.isWriteSql('select * from orders'), false);
    assert.equal(sqlSemspec.isWriteSql('  -- insert into t\n select 1'), false);
    assert.equal(sqlSemspec.isWriteSql("select 'delete from t' as x"), false);
    assert.equal(sqlSemspec.isWriteSql('insert overwrite table t select 1'), true);
    assert.equal(sqlSemspec.isWriteSql('update t set a = 1'), true);
    assert.equal(sqlSemspec.isWriteSql('delete from t where id = 1'), true);
    assert.equal(sqlSemspec.isWriteSql('create table t as select 1'), true);
    assert.equal(sqlSemspec.isWriteSql('with x as (select 1) insert into t select * from x'), true);
    assert.equal(sqlSemspec.isWriteSql('select 1; drop table t'), true);
  });

  test('写场景跳过标记：兼容 guard 对象与布尔别名，文案与“校验通过”区分', () => {
    const fromGuard = sqlSemspec.extractSqlGuardSkip({ guard: { status: 'skipped', reason: 'write', statementIndexes: [0, 1] } });
    assert.equal(fromGuard?.reason, 'write');
    assert.deepEqual(fromGuard?.statementIndexes, [0, 1]);
    assert.equal(sqlSemspec.extractSqlGuardSkip({ sqlSemspecSkipped: true })?.reason, 'write');
    assert.equal(sqlSemspec.extractSqlGuardSkip({ semspecGuard: { skipped: true } })?.reason, 'write');
    assert.equal(sqlSemspec.extractSqlGuardSkip({ success: true }), null);
    assert.match(sqlSemspec.guardSkipLabel(fromGuard), /Ranger/);
    assert.match(sqlSemspec.guardSkipLabel(fromGuard), /第 1、2 条/);
    assert.doesNotMatch(sqlSemspec.guardSkipLabel(fromGuard), /通过/);
  });
});
