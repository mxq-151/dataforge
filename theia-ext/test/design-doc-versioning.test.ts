import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  DESIGN_DOC_SCHEMA_VERSION,
  designDocVersionIssues,
  type DesignDocItem,
  type DesignDocModel,
} from '@dataforge/contracts';

function indicator(overrides: Partial<DesignDocItem> = {}, fields: Record<string, string> = {}): DesignDocItem {
  return {
    code: 'olist_m01_gmv',
    proposedId: 'metric:olist_m01_gmv',
    fields: {
      caliber: 'SUM(item_amount + freight)', logicalExpression: 'SUM(t.item_amount) + SUM(t.freight_value)',
      filterPredicate: 't.is_valid_order = 1', sourceTable: 'dwd_olist_order_item_fact_d',
      metricGrain: '订单商品行', grain: '订单商品行', unit: 'BRL', caliberVersion: 'v1', ...fields,
    },
    ...overrides,
  };
}

function cleaning(overrides: Partial<DesignDocItem> = {}, fields: Record<string, string> = {}): DesignDocItem {
  return {
    code: 'cln_city_normalize',
    proposedId: 'cleaning:cln_city_normalize',
    fields: { action: 'normalize-format', params: '{"strategy":"trim"}', targetFields: 'customer_city', targetLevel: 'field', cleaningVersion: 'v1', ...fields },
    ...overrides,
  };
}

function model(input: { indicators?: DesignDocItem[]; cleaningRules?: DesignDocItem[] } = {}): DesignDocModel {
  return {
    schemaVersion: DESIGN_DOC_SCHEMA_VERSION,
    documentHash: 'a'.repeat(64),
    indicators: input.indicators ?? [indicator()],
    cleaningRules: input.cleaningRules ?? [cleaning()],
    qualityRules: [],
    acceptanceItems: [],
    deliveryObjects: [],
    openQuestions: [],
  };
}

const codes = (issues: Array<{ code: string }>) => issues.map(issue => issue.code);

describe('升版纪律：版本字段必备与格式', () => {
  test('缺 caliberVersion / cleaningVersion 阻断', () => {
    const missing = designDocVersionIssues(model({
      indicators: [indicator({ fields: { caliber: 'SUM(x)' } })],
      cleaningRules: [cleaning({ fields: { action: 'dedupe' } })],
    }));
    assert.deepEqual(codes(missing), ['E_VERSION_MISSING', 'E_VERSION_MISSING']);
  });

  test('版本号必须是 vN / vN.M', () => {
    const issues = designDocVersionIssues(model({
      indicators: [indicator({}, { caliberVersion: '1.0' })],
    }));
    assert.deepEqual(codes(issues), ['E_VERSION_FORMAT']);
  });

  test('合法 v1 模型无问题', () => {
    assert.deepEqual(designDocVersionIssues(model()), []);
  });
});

describe('升版纪律：改口径/逻辑契约必须递增版本', () => {
  const previous = model();

  test('逻辑表达式/过滤谓词变化但版本未递增 → E_VERSION_NOT_BUMPED', () => {
    for (const change of [
      { logicalExpression: 'SUM(t.item_amount)' },
      { filterPredicate: 't.is_valid_order = 1 AND t.order_purchase_date IS NOT NULL' },
      { sourceTable: 'dwd_olist_order_fact_d' },
    ]) {
      const current = model({ indicators: [indicator({}, change)] });
      const issues = designDocVersionIssues(current, previous);
      assert.deepEqual(codes(issues), ['E_VERSION_NOT_BUMPED'], JSON.stringify(change));
      assert.match(issues[0]!.message, /v1 → v1/);
    }
  });

  test('口径变更且升到 v2 → 通过', () => {
    const current = model({ indicators: [indicator({}, { logicalExpression: 'SUM(t.item_amount)', caliberVersion: 'v2' })] });
    assert.deepEqual(designDocVersionIssues(current, previous), []);
  });

  test('版本回退且口径变更 → 阻断', () => {
    const v2 = model({ indicators: [indicator({}, { caliberVersion: 'v2', logicalExpression: 'SUM(a)' })] });
    const back = model({ indicators: [indicator({}, { caliberVersion: 'v1', logicalExpression: 'SUM(b)' })] });
    assert.deepEqual(codes(designDocVersionIssues(back, v2)), ['E_VERSION_NOT_BUMPED']);
  });

  test('不影响口径的字段（展示名）变化不要求升版', () => {
    const current = model({ indicators: [indicator({ name: 'GMV（新名称）' })] });
    assert.deepEqual(designDocVersionIssues(current, previous), []);
  });

  test('清洗元数据变更未升版 → 阻断；升到 v2 需 predecessorCleaning', () => {
    const changed = model({ cleaningRules: [cleaning({}, { params: '{"strategy":"upper"}' })] });
    assert.deepEqual(codes(designDocVersionIssues(changed, previous)), ['E_VERSION_NOT_BUMPED']);

    const bumped = model({ cleaningRules: [cleaning({}, { params: '{"strategy":"upper"}', cleaningVersion: 'v2' })] });
    assert.deepEqual(codes(designDocVersionIssues(bumped, previous)), ['E_PREDECESSOR_MISSING']);

    const withPredecessor = model({
      cleaningRules: [cleaning({}, { params: '{"strategy":"upper"}', cleaningVersion: 'v2', predecessorCleaning: 'v1' })],
    });
    assert.deepEqual(designDocVersionIssues(withPredecessor, previous), []);
  });
});
