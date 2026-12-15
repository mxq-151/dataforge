/**
 * 本体资产页签模型层（ontologyAssetModel）单测。
 *
 * 核心是「按主来源表分组」的归属链路：sourceTable → 关系/计算口径/目标字段 →
 * 清洗资产路径；新身份字段必须结合已发布表目录识别，不能按段数猜测。
 * 每条资产只归一个主表，跨表引用保留在 tableIds；另覆盖业务域辅助解析、
 * 表分组排序、搜索文本与行标题/副标题回退次序。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  KIND_CONFIG,
  UNCLASSIFIED_KEY,
  UNLINKED_TABLE_KEY,
  buildTableDetails,
  collectPublishedAssets,
  createTableDirectory,
  domainsOfTableIds,
  fieldOrdinal,
  groupRowsByTable,
  leafOf,
  parentTableId,
  resolveParentTableId,
  resolveBareTableName,
  resolveTableRef,
  rowSearchText,
  relList,
  rowSubtitle,
  rowTitle,
  tableLayerOfLabel,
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

describe('toRow 主表归属与业务域', () => {
  const NEW_ORDER = 'table:hive/olist_dwd/dwd_olist_order_fact_d';
  const NEW_ORDER_FIELD = `${NEW_ORDER}/order_id`;
  const NEW_ITEM = 'table:hive/olist_dwd/dwd_olist_order_item_fact_d';
  const NEW_ITEM_FIELD = `${NEW_ITEM}/order_id`;
  const NEW_CUSTOMER = 'table:hive/olist_ods/olist_customers';
  const NEW_CUSTOMER_FIELD = `${NEW_CUSTOMER}/customer_unique_id`;
  const directory = createTableDirectory([TABLE, TABLE2, NEW_ORDER, NEW_ITEM, NEW_CUSTOMER]);

  function summary(assetId: string, entityType: string) {
    return { assetId, entityType, state: 'published', assetVersion: 1 };
  }

  test('指标：fromField → 精确父表，业务域仅作辅助信息', () => {
    const row = toRow(
      'metric',
      summary('metric:gmv', 'Metric'),
      detailOf('metric:gmv', { name: '成交总额', code: 'GMV', unit: '元' }, { fromField: [FIELD], timeField: [FIELD] }),
      directory
    );
    assert.equal(row.tableId, TABLE);
    assert.equal(row.tableKey, TABLE);
    assert.equal(row.tableLabel, 'dw.dwd_sales_order_d');
    assert.deepEqual(row.tableIds, [TABLE]);
    assert.equal(row.domainCode, 'sales');
    assert.deepEqual(row.domainCodes, ['sales']);
  });

  test('指标：sourceTable 裸表名可映射到已发布表，且优先于关系', () => {
    const payment = 'table:hive/olist_dwd/dwd_payment_trade_d';
    const dir = createTableDirectory([...directory.ids, payment]);
    const row = toRow(
      'metric',
      summary('metric:rate', 'Metric'),
      detailOf('metric:rate', { sourceTable: 'dwd_payment_trade_d' }, { fromField: [FIELD] }),
      dir
    );
    assert.equal(row.tableId, payment);
    assert.equal(row.tableLabel, 'olist_dwd.dwd_payment_trade_d');
    assert.deepEqual(row.tableIds, [payment, TABLE]);
    assert.equal(row.domainCode, 'payment');
  });

  test('sourceTable 指向未发布表：保留显式 db.table 独立成组，但不伪造 tableId', () => {
    const row = toRow(
      'metric',
      summary('metric:rate', 'Metric'),
      detailOf('metric:rate', { sourceTable: 'dw.dwd_payment_trade_d' }, {}),
      directory
    );
    assert.equal(row.tableId, null);
    assert.equal(row.tableKey, 'name:dw.dwd_payment_trade_d');
    assert.equal(row.tableLabel, 'dw.dwd_payment_trade_d');
    assert.equal(row.domainCode, 'payment');
  });

  test('payload 内层包裹形态（payload.payload / payload.relations）也能解出', () => {
    const wrapped = detailOf('metric:nested', {}, {});
    (wrapped as unknown as Record<string, unknown>).payload = {
      payload: { name: '净成交额' },
      relations: { fromField: [FIELD] }
    };
    const row = toRow('metric', summary('metric:nested', 'Metric'), wrapped, directory);
    assert.equal(row.tableId, TABLE);
    assert.equal(row.domainCode, 'sales');
  });

  test('新三段表身份：不能把 hive/db/field 误判成表，必须由表目录识别', () => {
    const withoutDirectory = toRow(
      'quality',
      summary('quality:q1', 'QualityRule'),
      detailOf('quality:q1', {}, { on: [NEW_ORDER_FIELD] })
    );
    assert.equal(withoutDirectory.tableId, null);
    assert.equal(withoutDirectory.tableKey, UNLINKED_TABLE_KEY);

    const row = toRow(
      'quality',
      summary('quality:q1', 'QualityRule'),
      detailOf('quality:q1', {}, { on: [NEW_ORDER_FIELD] }),
      directory
    );
    assert.equal(row.tableId, NEW_ORDER);
    assert.equal(row.tableLabel, 'olist_dwd.dwd_olist_order_fact_d');
  });

  test('清洗规则：targetsField → 父表；不再产生 unique/city 这类伪分组', () => {
    const row = toRow(
      'cleaning',
      summary('cleaning:r1', 'CleaningRule'),
      detailOf('cleaning:r1', { ruleCode: 'R1' }, { targetsField: [NEW_CUSTOMER_FIELD] }),
      directory
    );
    assert.equal(row.tableId, NEW_CUSTOMER);
    assert.equal(row.tableLabel, 'olist_ods.olist_customers');
    assert.equal(row.domainCode, null);
  });

  test('清洗版本：sourceTable 是主表，appliesToField 的其他表保留在 tableIds', () => {
    const row = toRow(
      'cleaning',
      summary('cleaningversion:v1', 'CleaningVersion'),
      detailOf(
        'cleaningversion:v1',
        { sourceTable: TABLE2, rulesetCode: 'RS1' },
        { appliesToField: [FIELD] }
      ),
      directory
    );
    assert.equal(row.tableId, TABLE2);
    assert.deepEqual(row.tableIds, [TABLE2, TABLE]);
    assert.deepEqual(row.domainCodes, ['customer', 'sales']);
  });

  test('质检规则：sourceTable 优先于 on 中的维度表，跨表只归主表一次', () => {
    const row = toRow(
      'quality',
      summary('quality:q9', 'QualityRule'),
      detailOf(
        'quality:q9',
        { sourceTable: 'dwd_olist_order_item_fact_d' },
        { on: ['table:hive/olist_dim/dim_olist_product', NEW_ITEM] }
      ),
      directory
    );
    assert.equal(row.tableId, NEW_ITEM);
    assert.deepEqual(row.tableIds, [NEW_ITEM]);
  });

  test('质检无 sourceTable 时按 on 的顺序确定主表，全部 on 表保留', () => {
    const row = toRow(
      'quality',
      summary('quality:q1', 'QualityRule'),
      detailOf('quality:q1', { ruleType: 'not_null' }, { on: [TABLE, FIELD2] }),
      directory
    );
    assert.equal(row.tableId, TABLE);
    assert.deepEqual(row.tableIds, [TABLE, TABLE2]);
    assert.deepEqual(row.domainCodes, ['sales', 'customer']);
  });

  test('计算口径 JSON 字符串中的 fromField 可作为关系缺失时的兜底', () => {
    const row = toRow(
      'metric',
      summary('metric:m', 'Metric'),
      detailOf(
        'metric:m',
        { computation: JSON.stringify({ kind: 'agg', fromField: [NEW_ORDER_FIELD] }) },
        {}
      ),
      directory
    );
    assert.equal(row.tableId, NEW_ORDER);
  });

  test('清洗行级规则无 targetsField：target.fields 与 assetId 路径都能归属', () => {
    const byTarget = toRow(
      'cleaning',
      summary('cleaning:hive/olist_ods/olist_orders/rs/v4/cln_x', 'CleaningRule'),
      detailOf('cleaning:r', { target: JSON.stringify({ fields: [NEW_CUSTOMER_FIELD], level: 'field' }) }, {}),
      directory
    );
    assert.equal(byTarget.tableId, NEW_CUSTOMER);

    const byPath = toRow(
      'cleaning',
      summary('cleaning:hive/olist_ods/olist_customers/rs_olist/v4/cln_row_dedup', 'CleaningRule'),
      detailOf('cleaning:r', { target: { fields: [], level: 'row' } }, { targetsField: [] }),
      directory
    );
    assert.equal(byPath.tableId, NEW_CUSTOMER);
  });

  test('质检 keyColumns 可在 on 缺失时提供字段证据', () => {
    const row = toRow(
      'quality',
      summary('quality:q2', 'QualityRule'),
      detailOf('quality:q2', { keyColumns: [NEW_ITEM_FIELD] }, { on: [] }),
      directory
    );
    assert.equal(row.tableId, NEW_ITEM);
  });

  test('详情缺失：归未关联表，标题退回 assetId 末段', () => {
    const row = toRow(
      'quality',
      summary('qualityrule:orphan', 'QualityRule'),
      undefined,
      directory
    );
    assert.equal(row.tableId, null);
    assert.equal(row.tableKey, UNLINKED_TABLE_KEY);
    assert.equal(row.tableLabel, null);
    assert.equal(row.domainCode, null);
    assert.equal(rowTitle('quality', row), 'orphan');
    assert.equal(rowSubtitle('quality', row), '');
  });

  test('表真实存在但名称不规范：仍按表分组，业务域为空而不是未关联', () => {
    const custom = 'table:hive/olist_ods/olist_orders';
    const row = toRow(
      'quality',
      summary('quality:x', 'QualityRule'),
      detailOf('quality:x', {}, { on: [`${custom}/order_id`] }),
      createTableDirectory([custom])
    );
    assert.equal(row.tableId, custom);
    assert.equal(row.domainCode, null);
    assert.equal(groupRowsByTable([row])[0].label, 'olist_ods.olist_orders');
  });

  test('表业务域声明优先于表名规范，并清理 bdomain 前缀', () => {
    const table = 'table:hive/olist_dws/dws_olist_customer_m';
    const publishedTable = {
      assetId: table,
      assetVersion: 1,
      entityType: 'SourceEntity',
      contentHash: null,
      publishedAt: null,
      payload: {
        payload: { table: 'dws_olist_customer_m', db: 'olist_dws', businessDomains: ['customer'] },
        relations: { belongsToBusinessDomain: ['bdomain:order'] }
      }
    };
    const dir = createTableDirectory([publishedTable]);
    const row = toRow(
      'metric',
      summary('metric:m', 'Metric'),
      detailOf('metric:m', { sourceTable: 'dws_olist_customer_m' }, {}),
      dir
    );
    assert.equal(row.tableId, table);
    assert.deepEqual(row.domainCodes, ['customer', 'order']);
  });

  test('显式 db.table 不跨库兜底；同名裸表有歧义时不猜', () => {
    const one = 'table:hive/db1/same_table';
    const two = 'table:hive/db2/same_table';
    const dir = createTableDirectory([one, two]);
    assert.equal(resolveBareTableName('db1.same_table', dir), one);
    assert.equal(resolveBareTableName('other.same_table', dir), null);
    assert.equal(resolveBareTableName('same_table', dir), null);
  });

  test('旧字段 ID 即使不在目录中，也只有至少 5 段才按结构取父表', () => {
    assert.equal(resolveTableRef(FIELD, createTableDirectory()), TABLE);
    assert.equal(
      resolveTableRef('table:hive/olist_ads/ads_sales/gmv', createTableDirectory()),
      null
    );
  });
});

describe('按表分组与搜索', () => {
  const tableA = 'table:hive/olist_ads/ads_olist_sales_overview_d';
  const tableD = 'table:hive/olist_dwd/dwd_olist_order_fact_d';
  function row(assetId: string, tableId: string | null, label: string | null, title: string) {
    return {
      assetId,
      entityType: 'Metric',
      state: 'published',
      assetVersion: 1,
      payload: { name: title },
      relations: {},
      tableId,
      tableKey: tableId ?? UNLINKED_TABLE_KEY,
      tableLabel: label,
      tableIds: tableId ? [tableId] : [],
      domainCode: null,
      domainCodes: []
    };
  }

  test('分层兼容表名前缀与 olist_ods 这类库名前缀', () => {
    assert.equal(tableLayerOfLabel('olist_dwd.dwd_orders_d'), 'dwd');
    assert.equal(tableLayerOfLabel('olist_ods.olist_orders'), 'ods');
    assert.equal(tableLayerOfLabel('dwd_orders_d'), 'dwd');
    assert.equal(tableLayerOfLabel('olist_orders'), null);
  });

  test('分层排序 ODS→DIM→DWD→DWS→ADS，未关联表最后，组内不复制资产', () => {
    const ods = row('metric:o', 'table:hive/olist_ods/olist_orders', 'olist_ods.olist_orders', 'O');
    const ads = row('metric:a', tableA, 'olist_ads.ads_olist_sales_overview_d', 'A');
    const dwd = row('metric:b', tableD, 'olist_dwd.dwd_olist_order_fact_d', 'B');
    const orphan = row('metric:c', null, null, 'C');
    const groups = groupRowsByTable([ads, orphan, dwd, ods, { ...ads, assetId: 'metric:a2' }]);
    assert.deepEqual(groups.map(group => group.key), [
      'table:hive/olist_ods/olist_orders',
      tableD,
      tableA,
      UNLINKED_TABLE_KEY
    ]);
    assert.deepEqual(groups.map(group => group.rows.length), [1, 1, 2, 1]);
    assert.equal(groups[3].label, '未关联表');
  });

  test('搜索文本包含主表名和全部关联表 ID，搜表名可命中整组', () => {
    const item = row('metric:a', tableA, 'olist_ads.ads_olist_sales_overview_d', '成交总额');
    assert.ok(rowSearchText('metric', item).includes('ads_olist_sales_overview_d'));
    assert.ok(rowSearchText('metric', item).includes('olist_ads'));
    assert.ok(rowSearchText('metric', item).includes('成交总额'));
  });
});

describe('行标题 / 副标题', () => {
  const base = {
    state: 'published',
    assetVersion: 1,
    tableId: null,
    tableKey: UNLINKED_TABLE_KEY,
    tableLabel: null,
    domainCode: null,
    domainCodes: [],
    tableIds: []
  };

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
    assert.equal(UNLINKED_TABLE_KEY, '__unlinked_table__');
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

  test('包裹形态解出：标题取内层 payload.name，主表取内层 relations.fromField', () => {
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
    assert.equal(row.tableId, TABLE);
    assert.equal(row.domainCode, 'sales');
    assert.deepEqual(row.tableIds, [TABLE]);
  });

  test('裸属性包形态（播种器写入）同样兼容', () => {
    const row = toRowFromPublished(
      'cleaning',
      publishedOf('cleaning:r1', 'CleaningRule', { ruleCode: 'R1', action: 'dedupe' })
    );
    assert.equal(rowTitle('cleaning', row), 'R1');
    assert.equal(row.tableKey, UNLINKED_TABLE_KEY);
    assert.equal(row.domainCode, null);
  });

  test('payload 为 null（includePayload=false 引用行）→ 未关联表 + assetId 末段标题', () => {
    const row = toRowFromPublished('quality', publishedOf('qualityrule:q1', 'QualityRule', null));
    assert.equal(row.state, 'published');
    assert.equal(row.tableKey, UNLINKED_TABLE_KEY);
    assert.equal(row.domainCode, null);
    assert.equal(rowTitle('quality', row), 'q1');
    assert.deepEqual(row.payload, {});
    assert.deepEqual(row.relations, {});
  });

  test('清洗页签两类实体（Rule/Version）都能建行', () => {
    const directory = createTableDirectory([TABLE, TABLE2]);
    const rule = toRowFromPublished(
      'cleaning',
      publishedOf('cleaning:r1', 'CleaningRule', {
        payload: { ruleCode: 'R1' },
        relations: { targetsField: [FIELD] }
      }),
      directory
    );
    const version = toRowFromPublished(
      'cleaning',
      publishedOf('cleaningversion:v1', 'CleaningVersion', {
        payload: { cleaningVersion: 'v2026.1', rulesetCode: 'RS1', sourceTable: 'dw.dwd_payment_trade_d' },
        relations: { appliesToField: [FIELD2] }
      }),
      directory
    );
    assert.equal(rowTitle('cleaning', rule), 'R1');
    assert.equal(rule.tableId, TABLE);
    assert.equal(rule.domainCode, 'sales');
    assert.equal(rowTitle('cleaning', version), 'v2026.1');
    // sourceTable 是主表（未发布但显式声明），关系中的 customer 表仍保留。
    assert.equal(version.tableKey, 'name:dw.dwd_payment_trade_d');
    assert.equal(version.domainCode, 'payment');
    assert.ok(version.domainCodes.includes('customer'));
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
