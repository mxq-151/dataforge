/**
 * 发布历史纯模型（publishHistoryModel）单测。
 *
 * 覆盖：资源显示名（字段取 表.列，其余取末段）、已发布合并清单按类型分组
 * （新读面 /publish/assets 行：顺序稳定、空类型隐藏、截断标记、发布时间）、
 * 待发布增量分组、发布时间格式化、域展开与 payload 摘要。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  buildDeltaSections,
  buildDomainGroups,
  buildPendingSections,
  buildResourceSections,
  declaredDomainsOf,
  diffPublishedAssets,
  displayNameOf,
  DOMAIN_DETAIL_CAP,
  DOMAIN_RESOURCE_TYPES,
  formatPublishTime,
  NAME_LIST_CAP,
  PENDING_CHANGE_LABEL,
  PUBLISH_STATE_LABEL,
  resolveDomainsFor,
  RESOURCE_TYPES,
  summarizePayload
} from '../src/browser/dataforge/views/semantic-management/publishHistoryModel';

/** 新读面 /publish/assets 行构造（payload 为 {payload,relations} 包裹或裸属性包）。 */
const publishedRow = (
  assetId: string,
  entityType: string,
  extra: Partial<{
    assetVersion: number;
    contentHash: string | null;
    payload: Record<string, unknown> | null;
    publishedAt: string | null;
  }> = {}
) => ({
  assetId,
  entityType,
  assetVersion: 1,
  contentHash: null,
  payload: {},
  publishedAt: '2026-12-05T10:00:00',
  ...extra
});

describe('资源显示名', () => {
  test('字段资产显示 表.列', () => {
    assert.equal(
      displayNameOf('table:cluster/catalog/dw/dwd_sales_order_d/order_id', 'SourceField'),
      'dwd_sales_order_d.order_id'
    );
  });

  test('表资产取表名，code 类资产取业务码', () => {
    assert.equal(displayNameOf('table:cluster/catalog/dw/dwd_sales_order_d', 'SourceEntity'), 'dwd_sales_order_d');
    assert.equal(displayNameOf('bdomain:sales', 'BusinessDomain'), 'sales');
    assert.equal(displayNameOf('metric:GMV', 'Metric'), 'GMV');
    assert.equal(displayNameOf('term:gmv', 'BusinessTerm'), 'gmv');
  });

  test('非法/不完整字段 id 退回末段', () => {
    assert.equal(displayNameOf('table:short/col', 'SourceField'), 'col');
  });
});

describe('已发布合并清单分组', () => {
  test('按行内 entityType 分组，顺序随 RESOURCE_TYPES，空类型隐藏', () => {
    const { sections, total } = buildResourceSections(
      [
        publishedRow('metric:GMV', 'Metric'),
        publishedRow('metric:RATE', 'Metric'),
        publishedRow('qualityrule:q1', 'QualityRule')
      ],
      3
    );
    assert.equal(total, 3);
    assert.deepEqual(
      sections.map(section => section.entityType),
      ['Metric', 'QualityRule']
    );
    assert.equal(sections[1].label, '质检规则');
    assert.equal(sections[0].total, 2);
    assert.deepEqual(sections[0].entries.map(entry => entry.name), ['GMV', 'RATE']);
    assert.ok(!sections[0].truncated);
  });

  test('发布版行 state 固定 published，updatedAt 取 publishedAt，createdAt 置空', () => {
    const { sections } = buildResourceSections(
      [publishedRow('qualityrule:q1', 'QualityRule', { publishedAt: '2026-12-01T08:30:00' })],
      1
    );
    assert.equal(sections.length, 1);
    const entry = sections[0].entries[0];
    assert.equal(entry.state, 'published');
    assert.equal(entry.updatedAt, '2026-12-01T08:30:00');
    assert.equal(entry.createdAt, '');
  });

  test('超过展示上限时截断并保留类型计数', () => {
    const rows = Array.from({ length: NAME_LIST_CAP + 10 }, (_, i) =>
      publishedRow(`metric:M${i}`, 'Metric')
    );
    const { sections } = buildResourceSections(rows, NAME_LIST_CAP + 10);
    assert.equal(sections.length, 1);
    assert.equal(sections[0].entries.length, NAME_LIST_CAP);
    assert.equal(sections[0].total, NAME_LIST_CAP + 10);
    assert.ok(sections[0].truncated);
  });

  test('全部为空时不产生区块', () => {
    assert.deepEqual(buildResourceSections([], 0), { sections: [], total: 0 });
  });

  test('字段条目名带上表名前缀', () => {
    const { sections } = buildResourceSections(
      [
        publishedRow('table:cluster/catalog/dw/dwd_sales_order_d/order_id', 'SourceField'),
        publishedRow('table:cluster/catalog/dw/dwd_sales_order_d/amount', 'SourceField')
      ],
      2
    );
    assert.deepEqual(sections[0].entries.map(entry => entry.name), [
      'dwd_sales_order_d.order_id',
      'dwd_sales_order_d.amount'
    ]);
    assert.deepEqual(sections[0].entries.map(entry => entry.state), ['published', 'published']);
  });

  test('payload 包裹形态解包后折叠摘要（与待发布口径一致）', () => {
    const { sections } = buildResourceSections(
      [
        publishedRow('table:cluster/catalog/tpch/lineitem', 'SourceEntity', {
          payload: { payload: { db: 'tpch', tableKind: 'fact', columnCount: 16 } }
        })
      ],
      1
    );
    assert.equal(sections[0].entries[0].meta, 'tpch · 事实表 · 16 列');
  });

  test('payload 为 null（引用行）时摘要为空串，不抛错', () => {
    const { sections } = buildResourceSections(
      [publishedRow('metric:orphan', 'Metric', { payload: null })],
      1
    );
    assert.equal(sections[0].entries[0].meta, '');
    assert.equal(sections[0].entries[0].name, 'orphan');
  });
});

describe('待发布增量分组', () => {
  const pendingAsset = (
    assetId: string,
    entityType: string,
    changeType: string,
    extra: Record<string, unknown> = {}
  ) => ({
    assetId,
    entityType,
    assetVersion: 1,
    changeType,
    state: 1,
    contentHash: null,
    updatedAt: '2026-11-29T09:40:12',
    payload: {},
    ...extra
  });

  test('按固定资源类型顺序分组，并保留变更类型/时间/摘要', () => {
    const sections = buildPendingSections([
      pendingAsset('table:c/cat/dw/olist_orders', 'SourceEntity', 'modified', {
        payload: { payload: { db: 'dw', tableKind: 'fact', columnCount: 12 } }
      }),
      pendingAsset('metric:GMV', 'Metric', 'added'),
      pendingAsset('bdomain:order', 'BusinessDomain', 'deleted')
    ]);
    assert.deepEqual(
      sections.map(section => section.entityType),
      ['SourceEntity', 'Metric', 'BusinessDomain']
    );
    assert.equal(sections[0].entries[0].name, 'olist_orders');
    assert.equal(sections[0].entries[0].meta, 'dw · 事实表 · 12 列');
    assert.equal(sections[1].entries[0].name, 'GMV');
    assert.equal(sections[1].entries[0].updatedAt, '2026-11-29T09:40:12');
    assert.equal(sections[2].entries[0].changeType, 'deleted');
  });

  test('数字 state 映射为工作区状态：0=草稿，1=已审批（不是已发布）', () => {
    const sections = buildPendingSections([
      pendingAsset('metric:approved', 'Metric', 'added', { state: 1 }),
      pendingAsset('metric:draft', 'Metric', 'modified', { state: 0 })
    ]);
    assert.deepEqual(sections[0].entries.map(entry => entry.state), ['approved', 'draft']);
    assert.equal(PUBLISH_STATE_LABEL.approved, '已审批');
    assert.equal(PUBLISH_STATE_LABEL.draft, '草稿');
    assert.equal(PUBLISH_STATE_LABEL.published, '已发布');
  });

  test('语义词典、值域与清单未收录类型均不丢行，未知类型按返回顺序追加', () => {
    const sections = buildPendingSections([
      pendingAsset('lexicon:common', 'SemanticLexicon', 'added', {
        payload: { payload: { name: '问数语义词典' } }
      }),
      pendingAsset('metric:olist_avg_approval_days', 'Metric', 'added'),
      pendingAsset('vdom:status', 'ValueDomain', 'modified'),
      pendingAsset('fn:upper', 'Function', 'modified')
    ]);
    assert.deepEqual(
      sections.map(section => section.entityType),
      ['SemanticLexicon', 'Metric', 'ValueDomain', 'Function']
    );
    assert.equal(sections[0].label, '语义词典');
    assert.equal(sections[0].entries[0].meta, '问数语义词典');
    assert.equal(sections[2].label, '值域');
    assert.equal(sections[3].label, 'Function');
    assert.equal(sections.reduce((sum, section) => sum + section.total, 0), 4);
    assert.equal(sections.reduce((sum, section) => sum + section.entries.length, 0), 4);
  });

  test('无待发布资产时返回空分组；变更文案齐全', () => {
    assert.deepEqual(buildPendingSections([]), []);
    assert.deepEqual(PENDING_CHANGE_LABEL, { added: '新增', modified: '修改', deleted: '删除' });
  });
});

describe('资源类型清单', () => {
  test('覆盖语义词典/物理/指标/值域/清洗/质检八类，顺序稳定', () => {
    assert.deepEqual(RESOURCE_TYPES.map(t => t.entityType), [
      'SemanticLexicon',
      'SourceEntity',
      'SourceField',
      'Metric',
      'ValueDomain',
      'CleaningRule',
      'CleaningVersion',
      'QualityRule'
    ]);
  });

  test('已发布清单中未收录 entityType 追加在末尾，不静默丢行', () => {
    const { sections } = buildResourceSections(
      [
        publishedRow('metric:GMV', 'Metric'),
        publishedRow('vdom:status', 'ValueDomain'),
        publishedRow('fn:upper', 'Function')
      ],
      3
    );
    assert.deepEqual(
      sections.map(section => section.entityType),
      ['Metric', 'ValueDomain', 'Function']
    );
    assert.equal(sections[1].label, '值域');
    assert.equal(sections[2].label, 'Function');
  });
});

describe('发布时间格式化', () => {
  test('ISO 时间转 YYYY-MM-DD HH:mm:ss（本地时区）', () => {
    const formatted = formatPublishTime('2026-11-29T10:00:00');
    assert.match(formatted, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    // 无时区后缀按本地时间解析：+8 环境下日期与小时不变
    assert.equal(formatted, '2026-11-29 10:00:00');
  });

  test('空/非法时间原样返回不造时间', () => {
    assert.equal(formatPublishTime(null), '');
    assert.equal(formatPublishTime(''), '');
    assert.equal(formatPublishTime('not-a-time'), 'not-a-time');
  });
});

describe('增量模式：版本间资源差集', () => {
  const row = (assetId: string, entityType: string, contentHash: string | null) =>
    publishedRow(assetId, entityType, { contentHash });

  test('assetId 新出现=新增，contentHash 变化=修改，未变化不进结果', () => {
    const current = [
      row('table:a/b', 'SourceEntity', 'h1'),
      row('metric:GMV', 'Metric', 'h2'),       // 与上一版相同 → 排除
      row('metric:RATE', 'Metric', 'h2-new'),  // hash 变化 → 修改
      row('qualityrule:q1', 'QualityRule', 'h9') // 上一版没有 → 新增
    ];
    const previous = [
      row('table:a/b', 'SourceEntity', 'h1'),
      row('metric:GMV', 'Metric', 'h2'),
      row('metric:RATE', 'Metric', 'h2-old'),
      row('bdomain:gone', 'BusinessDomain', 'h0') // 上一版有、本版没有 → 不属于本版资源，忽略
    ];
    const changes = diffPublishedAssets(current, previous);
    assert.deepEqual(
      changes.map(({ asset, changeType }) => `${asset.assetId}:${changeType}`),
      ['metric:RATE:modified', 'qualityrule:q1:added']
    );
  });

  test('无上一版本（首个发布版）→ 全部按新增', () => {
    const changes = diffPublishedAssets([row('metric:GMV', 'Metric', 'h1')], null);
    assert.equal(changes.length, 1);
    assert.equal(changes[0].changeType, 'added');
    assert.deepEqual(diffPublishedAssets([], null), []);
  });

  test('contentHash null 边界：双 null 视为未变，单侧为值视为修改', () => {
    const changes = diffPublishedAssets(
      [row('metric:A', 'Metric', null), row('metric:B', 'Metric', null), row('metric:C', 'Metric', 'h3')],
      [row('metric:A', 'Metric', null), row('metric:B', 'Metric', 'h2-old'), row('metric:C', 'Metric', null)]
    );
    // A：双 null 未变排除；B：null→值 修改；C：值→null 修改
    assert.deepEqual(
      changes.map(({ asset }) => asset.assetId),
      ['metric:B', 'metric:C']
    );
  });

  test('buildDeltaSections：按类型分组、带变更类型、顺序随 RESOURCE_TYPES', () => {
    const changes = diffPublishedAssets(
      [
        row('qualityrule:q1', 'QualityRule', 'h9'),
        row('metric:RATE', 'Metric', 'h2-new'),
        row('table:a/b', 'SourceEntity', 'h-new')
      ],
      [row('metric:RATE', 'Metric', 'h2-old'), row('table:a/b', 'SourceEntity', 'h-old')]
    );
    const sections = buildDeltaSections(changes);
    assert.deepEqual(
      sections.map(section => section.entityType),
      ['SourceEntity', 'Metric', 'QualityRule']
    );
    assert.equal(sections[0].entries[0].changeType, 'modified');
    assert.equal(sections[0].entries[0].state, 'published');
    assert.equal(sections[0].entries[0].name, 'b');
    assert.equal(sections[1].entries[0].changeType, 'modified');
    assert.equal(sections[2].entries[0].changeType, 'added');
  });

  test('buildDeltaSections：摘要随 payload 折叠，空变更返回空数组', () => {
    const changes = diffPublishedAssets(
      [
        publishedRow('table:cluster/catalog/tpch/lineitem', 'SourceEntity', {
          contentHash: 'h-new',
          payload: { payload: { db: 'tpch', tableKind: 'fact', columnCount: 16 } }
        })
      ],
      [publishedRow('table:cluster/catalog/tpch/lineitem', 'SourceEntity', { contentHash: 'h-old' })]
    );
    const sections = buildDeltaSections(changes);
    assert.equal(sections.length, 1);
    assert.equal(sections[0].entries[0].meta, 'tpch · 事实表 · 16 列');
    assert.deepEqual(buildDeltaSections([]), []);
  });
});

describe('域展开：资源类型与域归属', () => {
  const TABLE = 'table:cluster/catalog/dw/dwd_sales_order_d';
  const FIELD = `${TABLE}/order_id`;
  const TABLE2 = 'table:cluster/catalog/dw/dwd_customer_profile_d';

  const detailOf = (assetId: string, relations: Record<string, unknown>, payload: Record<string, unknown> = {}) => ({
    assetId,
    entityType: 'x',
    assetVersion: 1,
    state: 'published',
    payload,
    relations,
    fields: []
  });

  test('资源类型清单：库表不需要详情，指标/清洗/质检需要详情', () => {
    assert.deepEqual(
      DOMAIN_RESOURCE_TYPES.map(t => [t.entityType, t.needDetail]),
      [
        ['SourceEntity', false],
        ['Metric', true],
        ['CleaningRule', true],
        ['CleaningVersion', true],
        ['QualityRule', true]
      ]
    );
    assert.equal(DOMAIN_DETAIL_CAP, 300);
  });

  test('库表：语义规约域声明（payload.businessDomains）优先，一表可属多域', () => {
    assert.deepEqual(
      resolveDomainsFor('SourceEntity', 'table:c/cat/dw/olist_orders', {
        payload: { businessDomains: ['order', 'customer', 'logistics'] }
      }),
      ['order', 'customer', 'logistics']
    );
    // 清单 payload 也可能是裸 payload（非信封）
    assert.deepEqual(
      resolveDomainsFor('SourceEntity', 'table:c/cat/dw/olist_customers', {
        businessDomains: ['customer', 'logistics']
      }),
      ['customer', 'logistics']
    );
  });

  test('库表：未声明业务域时回落表名规范解析（{分层}_{域}_{实体}）', () => {
    assert.deepEqual(resolveDomainsFor('SourceEntity', TABLE), ['sales']);
    assert.deepEqual(resolveDomainsFor('SourceEntity', TABLE2), ['customer']);
    // 两段式等表名解析不出域的表（如 olist_orders）为未分类
    assert.deepEqual(resolveDomainsFor('SourceEntity', 'table:c/cat/dw/olist_orders', null), []);
    assert.deepEqual(resolveDomainsFor('SourceEntity', 'table:cluster/catalog/dw/date_dim'), []);
  });

  test('declaredDomainsOf：兼容数组/逗号串/信封，空内容返回空数组', () => {
    assert.deepEqual(declaredDomainsOf({ payload: { businessDomains: ['order', 'customer'] } }), ['order', 'customer']);
    assert.deepEqual(declaredDomainsOf({ businessDomains: 'order,customer' }), ['order', 'customer']);
    assert.deepEqual(declaredDomainsOf({ businessDomains: [] }), []);
    assert.deepEqual(declaredDomainsOf(null), []);
    assert.deepEqual(declaredDomainsOf({ payload: { db: 'dw' } }), []);
  });

  test('指标经 fromField → 父表解析域；关系缺失回退 payload.sourceTable', () => {
    assert.deepEqual(
      resolveDomainsFor('Metric', 'metric:GMV', detailOf('metric:GMV', { fromField: [FIELD] })),
      ['sales']
    );
    assert.deepEqual(
      resolveDomainsFor('Metric', 'metric:RATE', detailOf('metric:RATE', {}, { sourceTable: 'dw.dwd_payment_trade_d' })),
      ['payment']
    );
    assert.deepEqual(resolveDomainsFor('Metric', 'metric:orphan', detailOf('metric:orphan', {})), []);
  });

  test('清洗规则 targetsField、清洗版本 appliesToField/sourceTable、质检规则 on', () => {
    assert.deepEqual(
      resolveDomainsFor('CleaningRule', 'cleaning:r1', detailOf('cleaning:r1', { targetsField: [`${TABLE2}/customer_id`] })),
      ['customer']
    );
    assert.deepEqual(
      resolveDomainsFor('CleaningVersion', 'cleaning:v1', detailOf('cleaning:v1', { appliesToField: [FIELD] })),
      ['sales']
    );
    assert.deepEqual(
      resolveDomainsFor('QualityRule', 'qualityrule:q1', detailOf('qualityrule:q1', { on: [TABLE] })),
      ['sales']
    );
  });

  test('未知类型不造域', () => {
    assert.deepEqual(resolveDomainsFor('BusinessTerm', 'term:gmv', undefined), []);
    assert.deepEqual(resolveDomainsFor('Dimension', 'dim:channel', undefined), []);
  });
});

describe('域展开：按域分组', () => {
  test('只保留该域下有资源的类型，顺序随 DOMAIN_RESOURCE_TYPES', () => {
    const entries = [
      { entityType: 'Metric', assetId: 'metric:GMV', domainCodes: ['sales'] },
      { entityType: 'SourceEntity', assetId: 'table:a/b', domainCodes: ['sales'] },
      { entityType: 'SourceEntity', assetId: 'table:c/d', domainCodes: ['customer'] },
      { entityType: 'QualityRule', assetId: 'qualityrule:q1', domainCodes: ['customer'] },
      { entityType: 'CleaningVersion', assetId: 'cleaning:v1', domainCodes: [] }
    ];
    const sales = buildDomainGroups(entries, 'sales');
    assert.deepEqual(sales.map(g => g.entityType), ['SourceEntity', 'Metric']);
    assert.equal(sales[1].label, '指标');
    assert.deepEqual(sales[1].entries.map(e => e.name), ['GMV']);

    const customer = buildDomainGroups(entries, 'customer');
    assert.deepEqual(customer.map(g => g.entityType), ['SourceEntity', 'QualityRule']);

    const unclassified = buildDomainGroups(entries, null);
    assert.deepEqual(unclassified.map(g => g.entityType), ['CleaningVersion']);
  });

  test('多域条目出现在其归属的每个域下', () => {
    const entries: Array<{ entityType: string; assetId: string; domainCodes: string[] }> = [
      { entityType: 'SourceEntity', assetId: 'table:c/cat/dw/olist_orders', domainCodes: ['order', 'customer', 'logistics'] }
    ];
    assert.deepEqual(
      buildDomainGroups(entries, 'order').flatMap(g => g.entries.map(e => e.name)),
      ['olist_orders']
    );
    assert.deepEqual(
      buildDomainGroups(entries, 'customer').flatMap(g => g.entries.map(e => e.name)),
      ['olist_orders']
    );
    assert.deepEqual(buildDomainGroups(entries, 'logistics').flatMap(g => g.entries.map(e => e.name)), ['olist_orders']);
    assert.deepEqual(buildDomainGroups(entries, 'product'), []);
    // 条目带上完整域归属（详情徽章用）
    assert.deepEqual(buildDomainGroups(entries, 'order')[0].entries[0].domainCodes, [
      'order',
      'customer',
      'logistics'
    ]);
  });

  test('该域无资源时返回空数组', () => {
    assert.deepEqual(buildDomainGroups([{ entityType: 'Metric', assetId: 'm:1', domainCodes: ['sales'] }], 'payment'), []);
    assert.deepEqual(buildDomainGroups([], 'sales'), []);
  });
});

describe('payload 摘要（按类型折叠一行）', () => {
  test('库表：库 · 事实/维表 · 列数 · 主键 · 外键数 · 注释', () => {
    assert.equal(
      summarizePayload('SourceEntity', {
        db: 'tpch_ods_test',
        tableKind: 'fact',
        columnCount: 16,
        pkColumns: ['l_orderkey', 'l_linenumber'],
        foreignKeys: [{}, {}, {}],
        comment: '订单明细'
      }),
      'tpch_ods_test · 事实表 · 16 列 · 主键 l_orderkey,l_linenumber · 3 个外键 · 订单明细'
    );
  });

  test('库表：无 pkColumns 时回落 keyFields，tableKind=other 显示其他表', () => {
    assert.equal(
      summarizePayload('SourceEntity', { db: 'dw', tableKind: 'other', columnCount: 3, keyFields: ['id'] }),
      'dw · 其他表 · 3 列 · 主键 id'
    );
  });

  test('字段：类型 · 可空性 · 主键 · 外键目标', () => {
    assert.equal(
      summarizePayload('SourceField', {
        type: 'bigint',
        nullable: false,
        isPrimaryKey: true,
        referencedTable: 'orders',
        referencedColumn: 'o_orderkey'
      }),
      'bigint · 非空 · 主键 · 外键→orders.o_orderkey'
    );
    assert.equal(
      summarizePayload('SourceField', { type: 'string', nullable: true, comment: '备注' }),
      'string · 可空 · 备注'
    );
  });

  test('其他类型取 displayName/name · status · 描述；空 payload 返回空串', () => {
    assert.equal(
      summarizePayload('Metric', { name: 'GMV', status: 'confirmed', description: '成交总额' }),
      'GMV · confirmed · 成交总额'
    );
    assert.equal(summarizePayload('Metric', null), '');
    assert.equal(summarizePayload('Metric', {}), '');
  });

  test('分组条目带发布时间与摘要（publishedAt → updatedAt）', () => {
    const { sections } = buildResourceSections(
      [
        publishedRow('table:cluster/catalog/tpch/lineitem', 'SourceEntity', {
          publishedAt: '2026-11-29T09:40:12',
          payload: { payload: { db: 'tpch', tableKind: 'fact', columnCount: 16 } }
        })
      ],
      1
    );
    assert.equal(sections[0].entries[0].updatedAt, '2026-11-29T09:40:12');
    assert.equal(sections[0].entries[0].meta, 'tpch · 事实表 · 16 列');
  });
});
