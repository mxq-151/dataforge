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
  buildTableDetails,
  collectPublishedAssets,
  domainsOfTableIds,
  fieldOrdinal,
  leafOf,
  parentTableId,
  resolveParentTableId,
  relList,
  rowSubtitle,
  rowTitle,
  toRow,
  toRowFromPublished,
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

describe('toRowFromPublished（/publish/assets 行 → 行）', () => {
  /** 新接口行构造：payload 是 { payload, relations } 包裹（assets_info.asset_payload 原文）。 */
  function publishedOf(
    assetId: string,
    entityType: string,
    payload: Record<string, unknown> | null,
    assetVersion = 2
  ) {
    return {
      assetId,
      assetVersion,
      entityType,
      contentHash: 'abc123',
      payload,
      publishedAt: '2026-12-05T10:00:00'
    };
  }

  test('包裹形态解出：标题取内层 payload.name，域取内层 relations.fromField', () => {
    const row = toRowFromPublished(
      'metric',
      publishedOf('metric:gmv', 'Metric', {
        payload: { name: '成交总额', code: 'GMV' },
        relations: { fromField: [FIELD] }
      })
    );
    assert.equal(row.state, 'published');
    assert.equal(row.assetVersion, 2);
    assert.equal(rowTitle('metric', row), '成交总额');
    assert.equal(rowSubtitle('metric', row), 'GMV');
    assert.equal(row.domainCode, 'sales');
    assert.deepEqual(row.tableIds, [TABLE]);
  });

  test('裸属性包形态（播种器写入）同样兼容', () => {
    const row = toRowFromPublished(
      'cleaning',
      publishedOf('cleaning:r1', 'CleaningRule', { ruleCode: 'R1', action: 'dedupe' })
    );
    assert.equal(rowTitle('cleaning', row), 'R1');
    assert.equal(row.domainCode, null);
  });

  test('payload 为 null（includePayload=false 引用行）→ 未分类 + assetId 末段标题', () => {
    const row = toRowFromPublished('quality', publishedOf('qualityrule:q1', 'QualityRule', null));
    assert.equal(row.state, 'published');
    assert.equal(row.domainCode, null);
    assert.equal(rowTitle('quality', row), 'q1');
    assert.deepEqual(row.payload, {});
    assert.deepEqual(row.relations, {});
  });

  test('清洗页签两类实体（Rule/Version）都能建行', () => {
    const rule = toRowFromPublished(
      'cleaning',
      publishedOf('cleaning:r1', 'CleaningRule', {
        payload: { ruleCode: 'R1' },
        relations: { targetsField: [FIELD] }
      })
    );
    const version = toRowFromPublished(
      'cleaning',
      publishedOf('cleaningversion:v1', 'CleaningVersion', {
        payload: { cleaningVersion: 'v2026.1', rulesetCode: 'RS1', sourceTable: 'dw.dwd_payment_trade_d' },
        relations: { appliesToField: [FIELD2] }
      })
    );
    assert.equal(rowTitle('cleaning', rule), 'R1');
    assert.equal(rule.domainCode, 'sales');
    assert.equal(rowTitle('cleaning', version), 'v2026.1');
    // 主域取关系展开序（customer），sourceTable 的 payment 保留在 domainCodes
    assert.equal(version.domainCode, 'customer');
    assert.ok(version.domainCodes.includes('payment'));
  });
});

describe('buildTableDetails（发布版表/字段内联）', () => {
  const NEW_TABLE = 'table:hive/olist_ods/olist_order_items';
  const NEW_FIELD = `${NEW_TABLE}/order_id`;
  const OLD_TABLE = TABLE;
  const OLD_FIELD = FIELD;

  function published(
    assetId: string,
    entityType: string,
    payload: Record<string, unknown> | null
  ) {
    return {
      assetId,
      assetVersion: 1,
      entityType,
      contentHash: null,
      payload,
      publishedAt: null
    };
  }

  test('新三段表身份：table:{engine}/{db}/{table} 的字段全部归入父表', () => {
    const details = buildTableDetails(
      [published(NEW_TABLE, 'SourceEntity', { payload: { table: 'olist_order_items' }, relations: { hasField: [NEW_FIELD] } })],
      [published(NEW_FIELD, 'SourceField', { payload: { column: 'order_id', type: 'string' } })]
    );
    assert.equal(details[NEW_TABLE].fields.length, 1);
    assert.equal(details[NEW_TABLE].fields[0].assetId, NEW_FIELD);
  });

  test('旧四段表身份：字段同样归入父表，表自身不会被当成字段', () => {
    const details = buildTableDetails(
      [published(OLD_TABLE, 'SourceEntity', { payload: { table: 'dwd_sales_order_d' } })],
      [
        published(OLD_TABLE, 'SourceEntity', null),
        published(OLD_FIELD, 'SourceField', { payload: { column: 'order_id' } })
      ]
    );
    assert.deepEqual(details[OLD_TABLE].fields.map(field => field.assetId), [OLD_FIELD]);
  });

  test('缺少 hasField 时按已加载表 ID 前缀归属；无匹配表的字段不猜测', () => {
    const orphan = 'table:hive/other_db/other_table/id';
    assert.equal(resolveParentTableId(NEW_FIELD, [NEW_TABLE]), NEW_TABLE);
    assert.equal(resolveParentTableId(orphan, [NEW_TABLE]), null);
    const details = buildTableDetails(
      [published(NEW_TABLE, 'SourceEntity', null)],
      [published(NEW_FIELD, 'SourceField', null), published(orphan, 'SourceField', null)]
    );
    assert.deepEqual(details[NEW_TABLE].fields.map(field => field.assetId), [NEW_FIELD]);
  });

  test('hasField 声明优先于字符串前缀（兼容 cluster/catalog 迁移后的引用）', () => {
    const legacyField = 'table:kyuubi-local/_unset/olist_ods/olist_order_items/order_id';
    const declared = new Map([[legacyField, NEW_TABLE]]);
    assert.equal(resolveParentTableId(legacyField, [NEW_TABLE], declared), NEW_TABLE);
    const details = buildTableDetails(
      [published(NEW_TABLE, 'SourceEntity', { relations: { hasField: [legacyField] } })],
      [published(legacyField, 'SourceField', { payload: { column: 'order_id' } })]
    );
    assert.equal(details[NEW_TABLE].fields.length, 1);
  });

  test('字段按 ordinal 排序：先解 {payload} 包裹，字符串序号也可比较', () => {
    assert.equal(fieldOrdinal({ payload: { ordinal: 2 } }), 2);
    assert.equal(fieldOrdinal({ payload: { ordinal: '10' } }), 10);
    assert.equal(fieldOrdinal(null), Number.MAX_SAFE_INTEGER);
    const second = `${NEW_TABLE}/price`;
    const third = `${NEW_TABLE}/freight`;
    const details = buildTableDetails(
      [published(NEW_TABLE, 'SourceEntity', null)],
      [
        published(third, 'SourceField', { ordinal: 3 }),
        published(NEW_FIELD, 'SourceField', { payload: { ordinal: '1' } }),
        published(second, 'SourceField', { payload: { ordinal: 2 } })
      ]
    );
    assert.deepEqual(details[NEW_TABLE].fields.map(field => field.assetId), [
      NEW_FIELD,
      second,
      third
    ]);
  });
});

describe('collectPublishedAssets（offset 分页累加）', () => {
  /** 构造 fetchPage：按 offset 从固定池切片，并记录每次请求的 (offset, limit)。 */
  function pagerOf(pool: Array<{ id: string }>, total?: number) {
    const calls: Array<[number, number]> = [];
    return {
      calls,
      fetchPage: async (offset: number, limit: number) => {
        calls.push([offset, limit]);
        return {
          assets: pool.slice(offset, offset + limit),
          total: total ?? pool.length
        };
      }
    };
  }

  test('一页取满即停：只发一次请求', async () => {
    const { fetchPage, calls } = pagerOf([{ id: 'a' }, { id: 'b' }]);
    const result = await collectPublishedAssets(fetchPage, { pageSize: 10, maxPages: 5 });
    assert.deepEqual(calls, [[0, 10]]);
    assert.equal(result.rows.length, 2);
    assert.equal(result.total, 2);
    assert.equal(result.truncated, false);
  });

  test('跨页累加：offset 按 0/limit/2*limit 递进', async () => {
    const pool = Array.from({ length: 7 }, (_, i) => ({ id: `a${i}` }));
    const { fetchPage, calls } = pagerOf(pool);
    const result = await collectPublishedAssets(fetchPage, { pageSize: 3, maxPages: 5 });
    assert.deepEqual(calls, [[0, 3], [3, 3], [6, 3]]);
    assert.deepEqual(result.rows.map(row => row.id), pool.map(row => row.id));
    assert.equal(result.truncated, false);
  });

  test('total 大于池内容时按空页收敛（不无限请求）', async () => {
    const pool = [{ id: 'a' }];
    const { fetchPage, calls } = pagerOf(pool, 50);
    const result = await collectPublishedAssets(fetchPage, { pageSize: 2, maxPages: 5 });
    // 第一页取到 1 条 < total=50 → 第二页 offset=2 空页 → 停
    assert.deepEqual(calls, [[0, 2], [2, 2]]);
    assert.equal(result.rows.length, 1);
    assert.equal(result.truncated, false);
  });

  test('达到 maxPages 仍未取满 → truncated=true', async () => {
    const pool = Array.from({ length: 10 }, (_, i) => ({ id: `a${i}` }));
    const { fetchPage, calls } = pagerOf(pool);
    const result = await collectPublishedAssets(fetchPage, { pageSize: 4, maxPages: 2 });
    assert.deepEqual(calls, [[0, 4], [4, 4]]);
    assert.equal(result.rows.length, 8);
    assert.equal(result.total, 10);
    assert.equal(result.truncated, true);
  });

  test('默认参数：单页 100、最多 10 页（对齐组件常量）', async () => {
    const pool = Array.from({ length: 150 }, (_, i) => ({ id: `a${i}` }));
    const { fetchPage, calls } = pagerOf(pool);
    const result = await collectPublishedAssets(fetchPage);
    assert.deepEqual(calls, [[0, 100], [100, 100]]);
    assert.equal(result.rows.length, 150);
    assert.equal(result.truncated, false);
  });
});
