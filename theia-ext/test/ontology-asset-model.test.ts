/**
 * 本体资产页签模型层（ontologyAssetModel）单测。
 *
 * 核心是「按域划分」的归属链路：资产 → 关系（字段/表引用）→ 父表 →
 * 表名规范解析业务域（utils/tableConvention）；关系缺失回退 payload 表名字段；
 * 全部解析不出归未分类。另覆盖行标题/副标题的回退次序。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  KIND_CONFIG,
  UNCLASSIFIED_KEY,
  domainsOfTableIds,
  leafOf,
  parentTableId,
  relList,
  rowSubtitle,
  rowTitle,
  toRow,
  type OntologyAssetKind
} from '../src/browser/dataforge/views/asset-catalog/ontologyAssetModel';

const TABLE = 'table:cluster/catalog/dw/dwd_sales_order_d';
const FIELD = `${TABLE}/order_id`;
const TABLE2 = 'table:cluster/catalog/dw/dwd_customer_profile_d';
const FIELD2 = `${TABLE2}/customer_id`;

function detailOf(assetId: string, payload: Record<string, unknown>, relations: Record<string, unknown>) {
  return { assetId, entityType: 'Metric', assetVersion: 3, state: 'published', payload, relations, fields: [] };
}

describe('assetId 工具', () => {
  test('leafOf 取前缀与路径的末段', () => {
    assert.equal(leafOf('table:cluster/catalog/dw/dwd_sales_order_d'), 'dwd_sales_order_d');
    assert.equal(leafOf('metric:gmv'), 'gmv');
    assert.equal(leafOf('bdomain:sales'), 'sales');
  });

  test('parentTableId：字段取父表，表返回自身，非表引用返回 null', () => {
    assert.equal(parentTableId(FIELD), TABLE);
    assert.equal(parentTableId(TABLE), TABLE);
    // 3 段 body 属于非法/不完整引用，不造父表
    assert.equal(parentTableId('table:cluster/dw/orders'), null);
    assert.equal(parentTableId('metric:gmv'), null);
    assert.equal(parentTableId('t:orders'), null);
  });

  test('domainsOfTableIds 去重保序', () => {
    assert.deepEqual(domainsOfTableIds([TABLE, TABLE2, TABLE]), ['sales', 'customer']);
    // 非规范表名不贡献域
    assert.deepEqual(domainsOfTableIds(['table:cluster/catalog/dw/date_dim']), []);
  });

  test('relList 单值/多值/空值统一成数组', () => {
    assert.deepEqual(relList({ a: 'x' }, 'a'), ['x']);
    assert.deepEqual(relList({ a: ['x', 'y'] }, 'a'), ['x', 'y']);
    assert.deepEqual(relList({ a: '' }, 'a'), []);
    assert.deepEqual(relList({}, 'a'), []);
  });
});

describe('toRow 域归属', () => {
  test('指标：fromField → 父表 → 业务域 sales', () => {
    const row = toRow(
      'metric',
      { assetId: 'metric:gmv', entityType: 'Metric', state: 'published', assetVersion: 2 },
      detailOf('metric:gmv', { name: '成交总额', code: 'GMV', unit: '元' }, { fromField: [FIELD], timeField: [FIELD] })
    );
    assert.equal(row.domainCode, 'sales');
    assert.deepEqual(row.domainCodes, ['sales']);
    assert.deepEqual(row.tableIds, [TABLE]);
  });

  test('指标：关系缺失回退 payload.sourceTable', () => {
    const row = toRow(
      'metric',
      { assetId: 'metric:rate', entityType: 'Metric', state: 'published', assetVersion: 1 },
      detailOf('metric:rate', { name: '支付成功率', sourceTable: 'dw.dwd_payment_trade_d' }, {})
    );
    assert.equal(row.domainCode, 'payment');
    assert.deepEqual(row.tableIds, []);
  });

  test('指标：payload 内层包裹形态（payload.payload / payload.relations）也能解出', () => {
    const wrapped = detailOf('metric:nested', {}, {});
    (wrapped as unknown as Record<string, unknown>).payload = {
      payload: { name: '净成交额' },
      relations: { fromField: [FIELD] }
    };
    const row = toRow(
      'metric',
      { assetId: 'metric:nested', entityType: 'Metric', state: 'published', assetVersion: 1 },
      wrapped
    );
    assert.equal(row.domainCode, 'sales');
  });

  test('清洗规则：targetsField → 父表', () => {
    const row = toRow(
      'cleaning',
      { assetId: 'cleaning:r1', entityType: 'CleaningRule', state: 'published', assetVersion: 1 },
      detailOf('cleaning:r1', { ruleCode: 'R1' }, { targetsField: [FIELD2] })
    );
    assert.equal(row.domainCode, 'customer');
  });

  test('清洗版本：appliesToField 与 payload.sourceTable（资产 id 形态）', () => {
    const row = toRow(
      'cleaning',
      { assetId: 'cleaningversion:v1', entityType: 'CleaningVersion', state: 'published', assetVersion: 1 },
      detailOf(
        'cleaningversion:v1',
        { sourceTable: TABLE2, rulesetCode: 'RS1' },
        { appliesToField: [FIELD] }
      )
    );
    // 主域取关系展开的第一个（sales），sourceTable 的 customer 保留在 domainCodes
    assert.equal(row.domainCode, 'sales');
    assert.deepEqual(row.domainCodes, ['sales', 'customer']);
  });

  test('质检规则：on 可混指表与字段', () => {
    const row = toRow(
      'quality',
      { assetId: 'qualityrule:q1', entityType: 'QualityRule', state: 'published', assetVersion: 1 },
      detailOf('qualityrule:q1', { ruleType: 'not_null', severity: 'P1' }, { on: [TABLE, FIELD2] })
    );
    assert.equal(row.domainCode, 'sales');
    assert.deepEqual(row.domainCodes, ['sales', 'customer']);
  });

  test('详情缺失：域为 null（未分类），标题退回 assetId 末段', () => {
    const row = toRow(
      'quality',
      { assetId: 'qualityrule:orphan', entityType: 'QualityRule', state: 'published', assetVersion: 1 },
      undefined
    );
    assert.equal(row.domainCode, null);
    assert.equal(rowTitle('quality', row), 'orphan');
    assert.equal(rowSubtitle('quality', row), '');
  });

  test('表名不符合规范：归未分类', () => {
    const row = toRow(
      'metric',
      { assetId: 'metric:x', entityType: 'Metric', state: 'published', assetVersion: 1 },
      detailOf('metric:x', {}, { fromField: ['table:cluster/catalog/dw/date_dim/d'] })
    );
    assert.equal(row.domainCode, null);
  });
});

describe('行标题 / 副标题', () => {
  const base = { state: 'published', assetVersion: 1, domainCode: null, domainCodes: [], tableIds: [] };

  test('指标优先 name，其次 code', () => {
    const noName = { assetId: 'metric:gmv', entityType: 'Metric', payload: { code: 'GMV' }, relations: {}, ...base };
    const withName = { ...noName, payload: { name: '成交总额', code: 'GMV' } };
    assert.equal(rowTitle('metric', noName), 'GMV');
    assert.equal(rowTitle('metric', withName), '成交总额');
    assert.equal(rowSubtitle('metric', noName), 'GMV');
  });

  test('清洗规则取 ruleCode，清洗版本取 cleaningVersion', () => {
    const rule = { assetId: 'cleaning:r1', entityType: 'CleaningRule', payload: { ruleCode: 'R1', action: 'dedupe' }, relations: {}, ...base };
    const version = { assetId: 'cleaning:v1', entityType: 'CleaningVersion', payload: { cleaningVersion: 'v2026.1', rulesetCode: 'RS1' }, relations: {}, ...base };
    assert.equal(rowTitle('cleaning', rule), 'R1');
    assert.equal(rowSubtitle('cleaning', rule), 'dedupe');
    assert.equal(rowTitle('cleaning', version), 'v2026.1');
    assert.equal(rowSubtitle('cleaning', version), 'RS1');
  });

  test('质检规则回退次序 name → ruleName → ruleCode → 末段', () => {
    const row = { assetId: 'qualityrule:q9', entityType: 'QualityRule', payload: { ruleCode: 'Q1' }, relations: {}, ...base };
    assert.equal(rowTitle('quality', row), 'Q1');
    const withRuleName = { ...row, payload: { ruleName: '订单ID非空', ruleCode: 'Q1' } };
    assert.equal(rowTitle('quality', withRuleName), '订单ID非空');
    assert.equal(rowSubtitle('quality', row), '');
  });
});

describe('页签配置', () => {
  test('三类页签的实体类型与后端提案三类对应', () => {
    assert.deepEqual(KIND_CONFIG.metric.entityTypes, ['Metric']);
    assert.deepEqual(KIND_CONFIG.cleaning.entityTypes, ['CleaningRule', 'CleaningVersion']);
    assert.deepEqual(KIND_CONFIG.quality.entityTypes, ['QualityRule']);
    const kinds: OntologyAssetKind[] = ['metric', 'cleaning', 'quality'];
    assert.equal(Object.keys(KIND_CONFIG).length, kinds.length);
    assert.equal(UNCLASSIFIED_KEY, '__unclassified__');
  });
});
