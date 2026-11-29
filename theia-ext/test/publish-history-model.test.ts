/**
 * 发布历史纯模型（publishHistoryModel）单测。
 *
 * 覆盖：资源显示名（字段取 表.列，其余取末段）、按类型分组（顺序稳定、空类型隐藏、
 * 截断标记）、发布时间格式化。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  buildDomainGroups,
  buildResourceSections,
  displayNameOf,
  DOMAIN_DETAIL_CAP,
  DOMAIN_RESOURCE_TYPES,
  formatPublishTime,
  NAME_LIST_CAP,
  resolveDomainFor,
  RESOURCE_TYPES
} from '../src/browser/dataforge/views/knowledge-base/publishHistoryModel';

const summary = (assetId: string, state = 'published') => ({
  assetId,
  entityType: 'x',
  assetVersion: 1,
  state,
  contentHash: null,
  deleteTag: 0,
  publishVersion: 1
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

describe('类型分组', () => {
  test('按 RESOURCE_TYPES 固定顺序输出，空类型隐藏', () => {
    const sections = buildResourceSections([
      { entityType: 'Metric', total: 2, records: [summary('metric:GMV'), summary('metric:RATE')] },
      { entityType: 'BusinessDomain', total: 1, records: [summary('bdomain:sales')] },
      { entityType: 'QualityRule', total: 0, records: [] }
    ]);
    assert.deepEqual(
      sections.map(section => section.entityType),
      ['BusinessDomain', 'Metric']
    );
    assert.equal(sections[0].label, '业务域');
    assert.equal(sections[1].total, 2);
    assert.deepEqual(sections[1].entries.map(entry => entry.name), ['GMV', 'RATE']);
    assert.ok(!sections[1].truncated);
  });

  test('超过展示上限时截断并保留 total 计数', () => {
    const records = Array.from({ length: NAME_LIST_CAP + 10 }, (_, i) => summary(`metric:M${i}`));
    const sections = buildResourceSections([{ entityType: 'Metric', total: NAME_LIST_CAP + 10, records }]);
    assert.equal(sections.length, 1);
    assert.equal(sections[0].entries.length, NAME_LIST_CAP);
    assert.equal(sections[0].total, NAME_LIST_CAP + 10);
    assert.ok(sections[0].truncated);
  });

  test('全部为空时不产生区块', () => {
    assert.deepEqual(buildResourceSections([{ entityType: 'Metric', total: 0, records: [] }]), []);
    assert.deepEqual(buildResourceSections([]), []);
  });

  test('字段条目名带上表名前缀，且保留生命周态', () => {
    const sections = buildResourceSections([
      {
        entityType: 'SourceField',
        total: 2,
        records: [
          summary('table:cluster/catalog/dw/dwd_sales_order_d/order_id'),
          summary('table:cluster/catalog/dw/dwd_sales_order_d/amount', 'draft')
        ]
      }
    ]);
    assert.deepEqual(sections[0].entries.map(entry => entry.name), [
      'dwd_sales_order_d.order_id',
      'dwd_sales_order_d.amount'
    ]);
    assert.equal(sections[0].entries[1].state, 'draft');
  });
});

describe('资源类型清单', () => {
  test('覆盖建模/物理/指标/清洗/质检十类，顺序稳定', () => {
    assert.deepEqual(RESOURCE_TYPES.map(t => t.entityType), [
      'BusinessDomain',
      'SourceEntity',
      'SourceField',
      'Metric',
      'Dimension',
      'BusinessTerm',
      'BusinessProcess',
      'CleaningRule',
      'CleaningVersion',
      'QualityRule'
    ]);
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

  test('库表凭 assetId 末段表名即可解析域', () => {
    assert.equal(resolveDomainFor('SourceEntity', TABLE), 'sales');
    assert.equal(resolveDomainFor('SourceEntity', TABLE2), 'customer');
    assert.equal(resolveDomainFor('SourceEntity', 'table:cluster/catalog/dw/date_dim'), null);
  });

  test('指标经 fromField → 父表解析域；关系缺失回退 payload.sourceTable', () => {
    assert.equal(resolveDomainFor('Metric', 'metric:GMV', detailOf('metric:GMV', { fromField: [FIELD] })), 'sales');
    assert.equal(
      resolveDomainFor('Metric', 'metric:RATE', detailOf('metric:RATE', {}, { sourceTable: 'dw.dwd_payment_trade_d' })),
      'payment'
    );
    assert.equal(resolveDomainFor('Metric', 'metric:orphan', detailOf('metric:orphan', {})), null);
  });

  test('清洗规则 targetsField、清洗版本 appliesToField/sourceTable、质检规则 on', () => {
    assert.equal(resolveDomainFor('CleaningRule', 'cleaning:r1', detailOf('cleaning:r1', { targetsField: [`${TABLE2}/customer_id`] })), 'customer');
    assert.equal(
      resolveDomainFor('CleaningVersion', 'cleaning:v1', detailOf('cleaning:v1', { appliesToField: [FIELD] })),
      'sales'
    );
    assert.equal(resolveDomainFor('QualityRule', 'qualityrule:q1', detailOf('qualityrule:q1', { on: [TABLE] })), 'sales');
  });

  test('未知类型不造域', () => {
    assert.equal(resolveDomainFor('BusinessTerm', 'term:gmv', undefined), null);
    assert.equal(resolveDomainFor('Dimension', 'dim:channel', undefined), null);
  });
});

describe('域展开：按域分组', () => {
  test('只保留该域下有资源的类型，顺序随 DOMAIN_RESOURCE_TYPES', () => {
    const entries = [
      { entityType: 'Metric', assetId: 'metric:GMV', domainCode: 'sales' },
      { entityType: 'SourceEntity', assetId: 'table:a/b', domainCode: 'sales' },
      { entityType: 'SourceEntity', assetId: 'table:c/d', domainCode: 'customer' },
      { entityType: 'QualityRule', assetId: 'qualityrule:q1', domainCode: 'customer' },
      { entityType: 'CleaningVersion', assetId: 'cleaning:v1', domainCode: null }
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

  test('该域无资源时返回空数组', () => {
    assert.deepEqual(buildDomainGroups([{ entityType: 'Metric', assetId: 'm:1', domainCode: 'sales' }], 'payment'), []);
    assert.deepEqual(buildDomainGroups([], 'sales'), []);
  });
});
