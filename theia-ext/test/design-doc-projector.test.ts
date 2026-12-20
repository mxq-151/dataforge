import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  DESIGN_DOC_SCHEMA_VERSION,
  createDocumentFromDesignDocModel,
  projectDesignDocModel,
  type DesignDocModel,
} from '@dataforge/contracts';

function model(): DesignDocModel {
  return {
    schemaVersion: DESIGN_DOC_SCHEMA_VERSION,
    documentHash: 'a'.repeat(64),
    indicators: [
      {
        code: 'olist_m01_gmv',
        name: '交易总额（GMV）',
        fields: {
          grain: '订单商品行',
          metricGrain: '订单商品行',
          logicalExpression: 'SUM(t.price) + SUM(t.freight_value)',
          filterPredicate: 't.is_valid_order = 1 AND t.order_purchase_date IS NOT NULL',
          sourceTable: 'dwd_olist_order_item_fact_d',
          joinPath: 'olist_dwd.dwd_olist_review_fact_d r ON t.order_id = r.order_id',
          eventTimeField: 'table:hive/olist_dwd/dwd_olist_order_item_fact_d/order_purchase_date',
          timeGrain: 'day',
          timeFieldSource: 'explicit',
          eventTimeRole: 'order',
          aliases: 'GMV、交易额',
          domain: 'olist',
          definition: '平台成交金额与运费之和',
          caliber: '有效订单商品行金额+运费逐行求和',
          unit: '元',
          additivity: 'additive',
          direction: 'higher_better',
          rounding: '2',
          owner: '数据组',
          remark: 'GMV 业务备注',
          querySemantics: '{"compare":"period"}',
          drillPaths: '[{"name":"by_state","default":true,"steps":[{"kind":"field","field":"table:hive/olist_dim/dim_olist_customer/customer_state"}]}]',
        },
      },
      {
        code: 'olist_m02_item_revenue',
        name: '商品销售额',
        fields: {
          metricGrain: '订单商品行',
          logicalExpression: 'SUM(t.price)',
          sourceTable: 'dwd_olist_order_item_fact_d',
          eventTimeField: 'table:hive/olist_dwd/dwd_olist_order_item_fact_d/order_purchase_date',
          timeGrain: 'day',
          timeFieldSource: 'explicit',
          eventTimeRole: 'order',
          additivity: 'additive',
          remark: '商品销售额备注',
        },
      },
      {
        code: 'olist_m03_freight_amt',
        name: '运费收入',
        fields: {
          metricGrain: '订单商品行',
          logicalExpression: 'SUM(t.freight_value)',
          sourceTable: 'dwd_olist_order_item_fact_d',
          timeBinding: '字段=order_purchase_date, grain=day, role=order, timezone=America/Sao_Paulo, alignment=start_inclusive_end_exclusive, requiredFilter=false, source=explicit',
          additivity: 'additive',
          remark: '运费收入备注',
        },
      },
    ],
    cleaningRules: [
      {
        code: 'cln_customer_dedupe',
        name: '客户去重',
        fields: {
          action: 'dedupe',
          cleaningVersion: 'v4',
          executionOrder: '1',
          targetTable: 'olist_dwd.dwd_olist_order_fact_d',
          targetFields: 'order_id',
          targetLevel: 'row',
          params: '{"keys":["order_id"],"keep":"last"}',
          exception: '保留最新',
          remark: '客户去重备注',
        },
      },
      {
        code: 'cln_city_normalize',
        name: '城市标准化',
        fields: {
          action: 'trim',
          cleaningVersion: 'v4',
          targetLevel: 'field',
          targetFields: 'customer_city',
          exception: '异常入质检清单',
          remark: '城市标准化备注',
        },
      },
    ],
    qualityRules: [
      {
        code: 'q01_order_pk_unique',
        name: '订单标识非空且唯一',
        fields: {
          type: 'PRIMARY_KEY_UNIQUE',
          params: '{"keyColumns":["order_id"]}',
          threshold: '重复行数 = 0',
          severity: 'P0',
          handling: 'reject',
          trigger: 'daily',
          remark: '订单主键唯一',
        },
      },
    ],
    acceptanceItems: [],
    deliveryObjects: [{ code: 'D01', name: '销售总览看板', fields: { grain: '下单日' } }],
    openQuestions: [],
    design: {
      layers: [{ code: 'dws', purpose: '汇总层' }, { code: 'dim', purpose: '维度层' }],
      tableMappings: [
        {
          code: 'TM01',
          deliveryCode: 'D01',
          layer: 'dws',
          database: 'olist_dws',
          table: 'dws_olist_order_d',
          engine: 'hive',
          grain: '下单日',
          materializes: ['olist_m01_gmv'],
          sources: ['olist_dwd.dwd_olist_order_item_fact_d'],
        },
      ],
      metricDrills: [{
        metricCode: 'olist_m01_gmv',
        sliceableBy: [
          'table:hive/olist_dim/dim_olist_customer/customer_state',
          'table:hive/olist_dim/dim_olist_customer/customer_city',
        ],
      }],
      valueDomains: [{
        name: 'order_status',
        label: '订单状态',
        valueType: 'string',
        values: [
          { code: 'INIT', label: '待支付', aliases: ['未支付'], ordinal: 10 },
          { code: 'PAID', label: '已支付' },
        ],
        usedBy: ['table:hive/olist_dwd/dwd_olist_order_fact_d/order_status'],
        remark: '订单状态码表',
      }],
      fieldHierarchies: [{
        child: 'table:hive/olist_dim/dim_olist_customer/customer_city',
        parent: 'table:hive/olist_dim/dim_olist_customer/customer_state',
        remark: '城市晋级到州',
      }],
      fieldAliases: [{
        field: 'table:hive/olist_dim/dim_olist_product/product_category_en',
        aliases: ['商品品类', '品类'],
        remark: '标准品类名',
      }],
    },
  };
}

function section(doc: string, no: string): string {
  const start = doc.indexOf(`### ${no} `);
  const next = doc.indexOf('\n### ', start + 1);
  return doc.slice(start, next >= 0 ? next : undefined);
}

function tableRows(text: string): string[] {
  return text.split('\n').filter(line => line.startsWith('| ') && !line.startsWith('| ---'));
}

describe('设计文档 2.2 指标定义投影（新协议单表）', () => {
  test('表头固定为新协议 21 列，不再输出旧物化列与 @metric 锚点', () => {
    const doc = projectDesignDocModel(model(), createDocumentFromDesignDocModel(model(), 'DW'));
    const body = section(doc, '2.2');
    assert.ok(body.includes('| 指标编码 | 指标名称 | 指标别名 | 业务域/主题 | 业务定义 | 计算口径 | 单位 | 统计粒度 | 可加性 | 指标方向 | 舍入精度（可选） | 逻辑表达式 | 过滤谓词 | 来源表 | 关联路径 | 时间绑定 | 可下钻维度 | 查询语义（可选） | 下钻路径（可选） | 负责人 | 备注 |'), body);
    assert.ok(!body.includes('物化分层'), body);
    assert.ok(!body.includes('物化表达式'), body);
    assert.ok(!body.includes('@metric'), body);
    assert.ok(!body.includes('目标表'), body);
    const rows = tableRows(body).slice(1);
    assert.equal(rows.length, 3, body);
    assert.deepEqual(rows.map(line => line.split('|')[1]!.trim()), ['olist_m01_gmv', 'olist_m02_item_revenue', 'olist_m03_freight_amt']);
  });

  test('渲染逻辑表达式/过滤谓词/来源表/关联路径/时间绑定/可下钻维度/查询语义/下钻路径', () => {
    const doc = projectDesignDocModel(model(), createDocumentFromDesignDocModel(model(), 'DW'));
    const m01 = tableRows(section(doc, '2.2')).slice(1).find(line => line.startsWith('| olist_m01_gmv |'))!;
    assert.ok(m01.includes('| GMV、交易额 | olist | 平台成交金额与运费之和 | 有效订单商品行金额+运费逐行求和 | 元 | 订单商品行 | additive | higher_better | 2 | SUM(t.price) + SUM(t.freight_value) | t.is_valid_order = 1 AND t.order_purchase_date IS NOT NULL | dwd_olist_order_item_fact_d | olist_dwd.dwd_olist_review_fact_d r ON t.order_id = r.order_id |'), m01);
    assert.ok(m01.includes('字段=order_purchase_date, grain=day, role=order, timezone=America/Sao_Paulo, alignment=start_inclusive_end_exclusive, requiredFilter=false, source=explicit'), m01);
    assert.ok(m01.includes('olist_dim.dim_olist_customer.customer_state、olist_dim.dim_olist_customer.customer_city'), m01);
    assert.ok(m01.includes('| {"compare":"period"} |'), m01);
    assert.ok(m01.includes('by_state'), m01);
    assert.ok(m01.endsWith('| 数据组 | GMV 业务备注 |'), m01);
  });

  test('时间绑定支持新协议显式键值字符串，缺省列渲染为「—」', () => {
    const doc = projectDesignDocModel(model(), createDocumentFromDesignDocModel(model(), 'DW'));
    const rows = tableRows(section(doc, '2.2')).slice(1);
    const m03 = rows.find(line => line.startsWith('| olist_m03_freight_amt |'))!;
    assert.ok(m03.includes('字段=order_purchase_date, grain=day, role=order, timezone=America/Sao_Paulo, alignment=start_inclusive_end_exclusive, requiredFilter=false, source=explicit'), m03);
    const m02 = rows.find(line => line.startsWith('| olist_m02_item_revenue |'))!;
    assert.ok(m02.includes('| — | — | — | 商品销售额备注 |'), m02);
  });
});

describe('设计文档 2.3/2.4 规则元数据投影', () => {
  test('2.3 固定 10 列且不再输出实现表达式 SQL 列', () => {
    const doc = projectDesignDocModel(model(), createDocumentFromDesignDocModel(model(), 'DW'));
    const body = section(doc, '2.3');
    assert.ok(body.includes('| 规则编码 | 规则名称 | 动作 | 清洗版本 | 执行顺序 | 目标表 | 目标字段/层级 | 参数 params（可选） | 异常处理说明 | 备注 |'), body);
    assert.ok(!body.includes('实现表达式'), body);
    const row = tableRows(body).find(line => line.startsWith('| cln_customer_dedupe |'))!;
    assert.ok(row.includes('| dedupe | v4 | 1 | olist_dwd.dwd_olist_order_fact_d | fields=order_id; level=row | {"keys":["order_id"],"keep":"last"} | 保留最新 | 客户去重备注 |'), row);
    const second = tableRows(body).find(line => line.startsWith('| cln_city_normalize |'))!;
    assert.ok(second.includes('| normalize-format | v4 | — | — | fields=customer_city; level=field | — | 异常入质检清单 | 城市标准化备注 |'), second);
    const secondExpected = second; assert.ok(secondExpected);
  });

  test('2.4 固定 9 列且不再输出检查 SQL 列', () => {
    const doc = projectDesignDocModel(model(), createDocumentFromDesignDocModel(model(), 'DW'));
    const body = section(doc, '2.4');
    assert.ok(body.includes('| 规则编码 | 规则名称 | 规则类型 ruleType | 参数 params（可选） | 阈值/预期 | 严重级别 | 处置动作 | 触发方式 | 业务含义/备注 |'), body);
    assert.ok(!body.includes('检查 SQL'), body);
    assert.ok(!body.includes('实现表达式'), body);
    const row = tableRows(body).find(line => line.startsWith('| q01_order_pk_unique |'))!;
    assert.ok(row.includes('| PRIMARY_KEY_UNIQUE | {"keyColumns":["order_id"]} | 重复行数 = 0 | P0 | reject | periodic | 订单主键唯一 |'), row);
  });
});

describe('设计文档 2.5/2.6/2.7 章节保持', () => {
  test('2.5 值域、2.6 字段层级、2.7 字段别名结构保持', () => {
    const doc = projectDesignDocModel(model(), createDocumentFromDesignDocModel(model(), 'DW'));
    const vdBody = section(doc, '2.5');
    assert.ok(vdBody.includes('| 值域编码 | 值域名称 | 值类型 | 枚举值 | 引用字段 | 备注 |'), vdBody);
    assert.ok(vdBody.includes('| order_status | 订单状态 | string | INIT=待支付（别名:未支付；序号:10）；PAID=已支付 | olist_dwd.dwd_olist_order_fact_d.order_status | 订单状态码表 |'), vdBody);
    const hierarchyBody = section(doc, '2.6');
    assert.ok(hierarchyBody.includes('| 子字段 | 父字段 | 备注 |'), hierarchyBody);
    assert.ok(hierarchyBody.includes('| olist_dim.dim_olist_customer.customer_city | olist_dim.dim_olist_customer.customer_state | 城市晋级到州 |'), hierarchyBody);
    const aliasBody = section(doc, '2.7');
    assert.ok(aliasBody.includes('| 字段 | 字段别名 | 备注 |'), aliasBody);
    assert.ok(aliasBody.includes('| olist_dim.dim_olist_product.product_category_en | 商品品类、品类 | 标准品类名 |'), aliasBody);
  });

  test('新文档包含 2.5 值域定义与 2.6 字段层级，旧 2.5 交付对象与血缘被替换', () => {
    const base = model();
    const doc = projectDesignDocModel(base, createDocumentFromDesignDocModel(base, 'DW'));
    assert.ok(doc.includes('### 2.5 值域定义'), doc);
    assert.ok(doc.includes('### 2.6 字段层级'), doc);
    assert.ok(!doc.includes('交付对象与血缘'));
    const legacy = `${doc.trimEnd()}\n\n### 2.5 交付对象与血缘\n\n| 交付对象 | 名称 |\n| --- | --- |\n| D01 | 旧内容 |\n`;
    const reprojected = projectDesignDocModel(base, legacy);
    assert.ok(reprojected.includes('### 2.5 值域定义'), reprojected);
    assert.ok(!reprojected.includes('旧内容'), reprojected);
  });
});
