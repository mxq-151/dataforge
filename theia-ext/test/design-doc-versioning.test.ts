import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  DESIGN_DOC_SCHEMA_VERSION,
  designDocCleaningDependencyIssues,
  designDocVersionIssues,
  type DesignDocItem,
  type DesignDocModel,
} from '../src/common/design-doc-model';

function indicator(overrides: Partial<DesignDocItem> = {}, fields: Record<string, string> = {}): DesignDocItem {
  return {
    code: 'olist_m01_gmv',
    proposedId: 'metric:olist_m01_gmv',
    fields: { caliber: 'SUM(item_amount + freight)', grain: '订单商品行', unit: 'BRL', caliberVersion: 'v1', ...fields },
    ...overrides,
  };
}

function cleaning(overrides: Partial<DesignDocItem> = {}, fields: Record<string, string> = {}): DesignDocItem {
  return {
    code: 'cln_city_normalize',
    proposedId: 'cleaning:cln_city_normalize',
    fields: { action: 'normalize-format', expression: 'lower(trim(city))', cleaningVersion: 'v1', ...fields },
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

describe('升版纪律：改口径必须递增版本', () => {
  const previous = model();

  test('口径变更但版本未递增 → E_VERSION_NOT_BUMPED', () => {
    const current = model({ indicators: [indicator({}, { caliber: 'SUM(item_amount)' })] });
    const issues = designDocVersionIssues(current, previous);
    assert.deepEqual(codes(issues), ['E_VERSION_NOT_BUMPED']);
    assert.match(issues[0].message, /v1 → v1/);
  });

  test('口径变更且升到 v2 → 通过', () => {
    const current = model({ indicators: [indicator({}, { caliber: 'SUM(item_amount)', caliberVersion: 'v2' })] });
    assert.deepEqual(designDocVersionIssues(current, previous), []);
  });

  test('版本回退且口径变更 → 阻断', () => {
    const v2 = model({ indicators: [indicator({}, { caliberVersion: 'v2', caliber: 'SUM(a)' })] });
    const back = model({ indicators: [indicator({}, { caliberVersion: 'v1', caliber: 'SUM(b)' })] });
    assert.deepEqual(codes(designDocVersionIssues(back, v2)), ['E_VERSION_NOT_BUMPED']);
  });

  test('不影响口径的字段（展示名）变化不要求升版', () => {
    const current = model({ indicators: [indicator({ name: 'GMV（新名称）' })] });
    assert.deepEqual(designDocVersionIssues(current, previous), []);
  });

  test('清洗实现变更未升版 → 阻断；升到 v2 需 predecessorCleaning', () => {
    const changed = model({ cleaningRules: [cleaning({}, { expression: 'upper(trim(city))' })] });
    assert.deepEqual(codes(designDocVersionIssues(changed, previous)), ['E_VERSION_NOT_BUMPED']);

    const bumped = model({ cleaningRules: [cleaning({}, { expression: 'upper(trim(city))', cleaningVersion: 'v2' })] });
    assert.deepEqual(codes(designDocVersionIssues(bumped, previous)), ['E_PREDECESSOR_MISSING']);

    const withPredecessor = model({
      cleaningRules: [cleaning({}, { expression: 'upper(trim(city))', cleaningVersion: 'v2', predecessorCleaning: 'v1' })],
    });
    assert.deepEqual(designDocVersionIssues(withPredecessor, previous), []);
  });
});

describe('指标 → 清洗依赖（dependsOnCleaning）', () => {
  test('未声明依赖阻断；"-" 表示无依赖', () => {
    const missing = designDocCleaningDependencyIssues(model());
    assert.deepEqual(codes(missing), ['E_CLEANING_DEPENDENCY_MISSING']);

    const none = model({ indicators: [indicator({}, { dependsOnCleaning: '-' })] });
    assert.deepEqual(designDocCleaningDependencyIssues(none), []);
  });

  test('依赖指向不存在的清洗规则 → 阻断', () => {
    const unknown = model({ indicators: [indicator({}, { dependsOnCleaning: 'cln_ghost' })] });
    assert.deepEqual(codes(designDocCleaningDependencyIssues(unknown)), ['E_CLEANING_DEPENDENCY_UNKNOWN']);
  });

  test('被依赖的清洗实现变更 → 指标不升版阻断，升版放行', () => {
    const previous = model({ indicators: [indicator({}, { dependsOnCleaning: 'cln_city_normalize' })] });
    const changedCleaning = cleaning({}, { expression: 'upper(trim(city))', cleaningVersion: 'v2', predecessorCleaning: 'v1' });

    const stale = model({
      indicators: [indicator({}, { dependsOnCleaning: 'cln_city_normalize' })],
      cleaningRules: [changedCleaning],
    });
    const issues = designDocCleaningDependencyIssues(stale, previous);
    assert.deepEqual(codes(issues), ['E_CALIBER_VERSION_NOT_BUMPED_FOR_CLEANING']);
    assert.match(issues[0].message, /cln_city_normalize/);

    const bumped = model({
      indicators: [indicator({}, { dependsOnCleaning: 'cln_city_normalize', caliberVersion: 'v2' })],
      cleaningRules: [changedCleaning],
    });
    assert.deepEqual(designDocCleaningDependencyIssues(bumped, previous), []);
  });

  test('清洗未变更时不要求指标升版', () => {
    const previous = model({ indicators: [indicator({}, { dependsOnCleaning: 'cln_city_normalize' })] });
    assert.deepEqual(designDocCleaningDependencyIssues(previous, previous), []);
  });
});
