import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  DESIGN_DOC_SCHEMA_VERSION,
  createDocumentFromDesignDocModel,
  designDocModelSchema,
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
          aliases: 'GMV、交易额',
          domain: '交易',
          definition: '平台成交金额与运费之和',
          caliber: '有效订单商品行金额+运费逐行求和',
          unit: '元',
          sourceTable: 'olist_dwd.dwd_olist_order_item_fact_d',
          targetTable: 'olist_dws.dws_olist_order_d',
          additivity: 'additive',
          direction: 'higher_better',
          rounding: '2',
          owner: '数据组',
          remark: 'GMV 业务备注',
          drillPaths: '[{"name":"by_state","default":true,"steps":[{"kind":"field","field":"olist_dim.dim_olist_customer.customer_state"}]}]',
        },
      },
      {
        code: 'olist_m02_item_revenue',
        name: '商品销售额',
        fields: {
          metricGrain: '订单商品行',
          definition: '商品成交金额合计',
          unit: '元',
          sourceTable: 'olist_dwd.dwd_olist_order_item_fact_d',
          targetTable: 'olist_dws.dws_olist_order_d',
          additivity: 'additive',
          remark: '商品销售额备注',
        },
      },
      {
        code: 'olist_m03_freight_amt',
        name: '运费收入',
        fields: {
          metricGrain: '订单商品行',
          definition: '有效订单运费合计',
          unit: '元',
          sourceTable: 'olist_dwd.dwd_olist_order_item_fact_d',
          targetTable: 'olist_dws.dws_olist_order_d',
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
          meaning: '按客户最新记录去重，保留最近一次有效记录',
          exception: '保留最新',
          owner: '数据组',
          action: 'dedupe',
          cleaningVersion: 'v4',
          executionOrder: '1',
          targetTable: 'olist_dwd.dwd_olist_order_fact_d',
          targetFields: 'order_id',
          targetLevel: 'row',
          params: '{"keys":["order_id"],"keep":"last"}',
          remark: '客户去重备注',
        },
      },
      {
        code: 'cln_city_normalize',
        name: '城市标准化',
        fields: {
          meaning: '城市名称去空白并统一大小写',
          exception: '异常入质检清单',
          action: 'trim',
          cleaningVersion: 'v4',
          targetLevel: 'field',
          targetFields: 'customer_city',
          remark: '城市标准化备注',
        },
      },
    ],
    qualityRules: [
      {
        code: 'q01_order_pk_unique',
        name: '订单标识非空且唯一',
        fields: {
          meaning: '检查订单事实表 order_id 唯一',
          type: 'PRIMARY_KEY_UNIQUE',
          params: '{"keyColumns":["order_id"]}',
          acceptance: 'abnormal_cnt <= 0',
          severity: 'P0',
          handling: 'reject',
          trigger: 'daily',
          owner: '数据组',
          remark: '订单主键唯一',
        },
      },
      {
        code: 'q02_valid_order_consistency',
        name: '有效订单指标一致性',
        fields: {
          meaning: '有效订单标记与有效订单指标口径一致',
          type: 'METRIC_CONSISTENCY',
          acceptance: 'abnormal_cnt <= 0',
          metricRef: 'olist_m01_gmv',
          severity: 'P0',
          handling: 'quarantine',
          trigger: 'periodic',
          remark: '指标一致性校验',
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
          materializes: ['olist_m01_gmv', 'olist_m02_item_revenue', 'olist_m03_freight_amt'],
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
        source: '内嵌枚举',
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

describe('设计文档 2.2 指标定义投影（16 列业务/治理元数据）', () => {
  test('表头固定为 16 列，不再输出计算口径/逻辑表达式/时间绑定等旧列', () => {
    const doc = projectDesignDocModel(model(), createDocumentFromDesignDocModel(model(), 'DW'));
    const body = section(doc, '2.2');
    assert.ok(body.includes('| 指标编码 | 指标名称 | 指标别名 | 业务域/主题 | 业务定义 | 单位 | 统计粒度 | 来源表 | 目标表 | 可加性 | 指标方向 | 舍入精度 | 可下钻维度 | 下钻路径 | 负责人 | 备注 |'), body);
    for (const legacy of ['计算口径', '逻辑表达式', '过滤谓词', '关联路径', '时间绑定', '查询语义', '物化表达式', '@metric']) {
      assert.ok(!body.includes(legacy), `${legacy} 不应出现在 2.2:\n${body}`);
    }
    const rows = tableRows(body).slice(1);
    assert.equal(rows.length, 3, body);
    assert.deepEqual(rows.map(line => line.split('|')[1]!.trim()), ['olist_m01_gmv', 'olist_m02_item_revenue', 'olist_m03_freight_amt']);
  });

  test('渲染业务定义（合并口径要点）/来源表主表/目标表/可下钻维度/下钻路径/负责人', () => {
    const doc = projectDesignDocModel(model(), createDocumentFromDesignDocModel(model(), 'DW'));
    const m01 = tableRows(section(doc, '2.2')).slice(1).find(line => line.startsWith('| olist_m01_gmv |'))!;
    assert.ok(m01.includes('| GMV、交易额 | 交易 | 平台成交金额与运费之和；口径：有效订单商品行金额+运费逐行求和 | 元 | 订单商品行 | olist_dwd.dwd_olist_order_item_fact_d | olist_dws.dws_olist_order_d | additive | higher_better | 2 |'), m01);
    assert.ok(m01.includes('olist_dim.dim_olist_customer.customer_state、olist_dim.dim_olist_customer.customer_city'), m01);
    assert.ok(m01.includes('[{"name":"by_state"'), m01);
    assert.ok(m01.endsWith('| 数据组 | GMV 业务备注 |'), m01);
    assert.ok(!m01.includes('SUM(t.price)'), m01);
    assert.ok(!m01.includes('table:hive/'), m01);
  });

  test('可选列缺省留空（禁止「—」）', () => {
    const doc = projectDesignDocModel(model(), createDocumentFromDesignDocModel(model(), 'DW'));
    const rows = tableRows(section(doc, '2.2')).slice(1);
    const m02 = rows.find(line => line.startsWith('| olist_m02_item_revenue |'))!;
    assert.ok(m02.endsWith('| 商品销售额备注 |'), m02);
    assert.ok(!m02.includes('—'), m02);
    assert.ok(m02.includes('|  |  |'), m02);
  });
});

describe('设计文档 2.3/2.4 规则元数据投影', () => {
  test('2.3 固定 6 列且不再输出动作/版本/目标表/参数列', () => {
    const doc = projectDesignDocModel(model(), createDocumentFromDesignDocModel(model(), 'DW'));
    const body = section(doc, '2.3');
    assert.ok(body.includes('| 规则编码 | 规则名称 | 业务含义 | 异常处理说明 | 负责人 | 备注 |'), body);
    for (const legacy of ['动作', '清洗版本', '执行顺序', '目标字段/层级', '参数 params', '实现表达式']) {
      assert.ok(!body.includes(legacy), `${legacy} 不应出现在 2.3:\n${body}`);
    }
    const row = tableRows(body).find(line => line.startsWith('| cln_customer_dedupe |'))!;
    assert.ok(row.includes('| cln_customer_dedupe | 客户去重 | 按客户最新记录去重，保留最近一次有效记录 | 保留最新 | 数据组 | 客户去重备注 |'), row);
    const second = tableRows(body).find(line => line.startsWith('| cln_city_normalize |'))!;
    assert.ok(second.includes('| cln_city_normalize | 城市标准化 | 城市名称去空白并统一大小写 | 异常入质检清单 |  | 城市标准化备注 |'), second);
    assert.ok(!second.includes('—'), second);
  });

  test('2.4 固定 10 列且不再输出规则类型/参数/阈值/检查 SQL 列', () => {
    const doc = projectDesignDocModel(model(), createDocumentFromDesignDocModel(model(), 'DW'));
    const body = section(doc, '2.4');
    assert.ok(body.includes('| 规则编码 | 规则名称 | 业务含义 | 严重级别 | 处置动作 | 触发方式 | 验收标准 | metricRef | 负责人 | 备注 |'), body);
    for (const legacy of ['规则类型 ruleType', '参数 params', '阈值/预期', '检查 SQL']) {
      assert.ok(!body.includes(legacy), `${legacy} 不应出现在 2.4:\n${body}`);
    }
    const row = tableRows(body).find(line => line.startsWith('| q01_order_pk_unique |'))!;
    assert.ok(row.includes('| q01_order_pk_unique | 订单标识非空且唯一 | 检查订单事实表 order_id 唯一 | P0 | reject | periodic | abnormal_cnt <= 0 |  | 数据组 | 订单主键唯一 |'), row);
    const consistency = tableRows(body).find(line => line.startsWith('| q02_valid_order_consistency |'))!;
    assert.ok(consistency.includes('| abnormal_cnt <= 0 | olist_m01_gmv |  | 指标一致性校验 |'), consistency);
  });
});

describe('设计文档 2.5/2.6/2.7 章节保持', () => {
  test('2.5 值域 8 列、2.6/2.7 字段引用统一 库.表.列', () => {
    const doc = projectDesignDocModel(model(), createDocumentFromDesignDocModel(model(), 'DW'));
    const vdBody = section(doc, '2.5');
    assert.ok(vdBody.includes('| 值域编码 | 值域名称 | 值类型 | 值域来源 | 枚举值 | 引用表 | 引用字段 | 备注 |'), vdBody);
    assert.ok(vdBody.includes('| order_status | 订单状态 | string | 内嵌枚举 | INIT=待支付（序号:10）；PAID=已支付 |  | olist_dwd.dwd_olist_order_fact_d.order_status | 订单状态码表 |'), vdBody);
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

describe('设计文档后端解析对齐规范（merged-v2）', () => {
  test('分析需求不再重复指标/清洗/质检表格；2.2~2.7 每节只有一张表且无「—」占位', () => {
    const doc = projectDesignDocModel(model(), createDocumentFromDesignDocModel(model(), 'DW'));
    assert.ok(doc.includes('<!-- DATAFORGE_DOC_FORMAT: merged-v2 -->'), doc);
    assert.ok(!doc.includes('### 1.4 指标定义'), doc);
    assert.ok(!doc.includes('### 1.5 数据清洗'), doc);
    assert.ok(!doc.includes('### 1.6 质检规则'), doc);
    assert.ok(doc.includes('### 1.4 使用方式'), doc);
    assert.ok(doc.includes('### 1.5 验收标准'), doc);
    assert.ok(doc.includes('### 1.6 时效、口径与假设'), doc);
    assert.ok(doc.includes('### 1.7 待确认问题索引'), doc);
    for (const no of ['2.2', '2.3', '2.4', '2.5', '2.6', '2.7']) {
      const body = section(doc, no);
      const separators = body.split('\n').filter(line => line.startsWith('| ---'));
      assert.equal(separators.length, 1, `${no} 应只有一张表:\n${body}`);
      assert.ok(!body.includes('—'), `${no} 不得出现「—」占位:\n${body}`);
    }
  });

  test('2.5 引用表模式不展开枚举值；内嵌枚举只输出 code=label（序号:n）', () => {
    const input = model();
    input.design!.valueDomains = [{
      name: 'geo_state',
      label: '州与大区',
      valueType: 'string',
      source: '内嵌枚举',
      values: [
        { code: 'reg_n', label: '北部大区', ordinal: 1 },
        { code: 'AC', label: '阿克里', parentCode: 'reg_n', aliases: ['Acre'], description: '州' },
      ],
      usedBy: ['table:hive/olist_dim/dim_olist_customer/customer_state'],
    }, {
      name: 'city_code',
      label: '城市编码',
      valueType: 'string',
      source: '引用表',
      sourceTable: 'olist_dim.dim_city(code_col=city_code; label_col=city_name; parent_col=province_code)',
      values: [],
      usedBy: ['table:hive/olist_dim/dim_region/city_code'],
      remark: '维表约 300 行',
    }];
    const doc = projectDesignDocModel(input, createDocumentFromDesignDocModel(input, 'DW'));
    const vd = section(doc, '2.5');
    assert.ok(vd.includes('reg_n=北部大区（序号:1）；AC=阿克里'), vd);
    assert.ok(!vd.includes('父值='), vd);
    assert.ok(!vd.includes('别名:'), vd);
    assert.ok(!vd.includes('说明:'), vd);
    assert.ok(vd.includes('| olist_dim.dim_olist_customer.customer_state |'), vd);
    assert.ok(vd.includes('| city_code | 城市编码 | string | 引用表 |  | olist_dim.dim_city(code_col=city_code; label_col=city_name; parent_col=province_code) | olist_dim.dim_region.city_code | 维表约 300 行 |'), vd);
  });

  test('旧 merged-v1 两部分文档自动迁移为 merged-v2：保留自由章节，移除重复表格', () => {
    const base = model();
    const old = [
      '# DW 需求与数仓设计文档', '', '<!-- DATAFORGE_DOC_FORMAT: merged-v1 -->', '',
      '## 1. 分析需求', '',
      '### 1.1 业务背景与目标', '', '业务背景正文', '',
      '### 1.2 数据现状与数据探索', '', '数据现状正文', '',
      '### 1.3 业务域与主题划分', '', '主题正文', '',
      '### 1.4 指标定义', '', '| 指标名称 | 业务含义 |', '| --- | --- |', '| GMV | 旧表 |', '',
      '### 1.5 数据清洗', '', '| 规则名称 |', '| --- |', '',
      '### 1.6 质检规则', '', '| 规则名称 |', '| --- |', '',
      '### 1.7 使用方式', '', '旧使用方式', '',
      '### 1.8 验收标准', '', '旧验收', '',
      '### 1.9 时效、口径与假设', '', '时效口径正文', '',
      '### 1.10 待确认问题索引', '', '旧待确认', '',
      '## 2. 数仓设计', '',
      '### 2.1 数仓分层', '', '（待设计轮定义）', '',
      '### 2.2 指标定义', '', '（暂无指标定义）', '',
      '### 2.3 数据清洗', '', '（暂无清洗规则）', '',
      '### 2.4 质检规则', '', '（暂无质检规则）', '',
      '### 2.5 值域定义', '', '（暂无值域定义）', '',
      '### 2.6 字段层级', '', '（暂无字段层级）', '',
      '### 2.7 字段别名', '', '（暂无字段别名）', '',
    ].join('\n');
    const migrated = projectDesignDocModel(base, old);
    assert.ok(migrated.includes('<!-- DATAFORGE_DOC_FORMAT: merged-v2 -->'), migrated);
    assert.ok(!migrated.includes('### 1.4 指标定义'), migrated);
    assert.ok(!migrated.includes('旧表'), migrated);
    assert.ok(migrated.includes('### 1.4 使用方式'), migrated);
    assert.ok(migrated.includes('### 1.6 时效、口径与假设'), migrated);
    assert.ok(migrated.includes('时效口径正文'), migrated);
    assert.ok(migrated.includes('业务背景正文'), migrated);
  });
});

describe('设计文档 2.2 P2 可选 18 列投影（多来源 sourceSpec / 窗口派生）', () => {
  function extendedModel(): DesignDocModel {
    const input = model();
    input.indicators[0]!.fields.sourceTable = 'UNION_ALL(olist_dwd.dwd_olist_order_item_fact_d, olist_dwd.dwd_olist_order_fact_d)';
    input.indicators[0]!.fields.sourceSpec = JSON.stringify({
      combine: 'UNION_ALL',
      sources: [
        { table: 'olist_dwd.dwd_olist_order_item_fact_d' },
        { table: 'olist_dwd.dwd_olist_order_fact_d' },
      ],
    });
    input.indicators[1]!.fields.derivation = 'WINDOW';
    input.indicators[1]!.fields.windowSpec = JSON.stringify({
      partitionBy: ['customer_id'],
      orderBy: ['order_date DESC'],
      frame: 'ROWS BETWEEN 6 PRECEDING AND CURRENT ROW',
    });
    return input;
  }

  test('存在多来源或窗口派生时在「备注」后追加 派生方式/窗口规格 两列并渲染多来源语法与窗口 JSON', () => {
    const input = extendedModel();
    const doc = projectDesignDocModel(input, createDocumentFromDesignDocModel(input, 'DW'));
    const body = section(doc, '2.2');
    assert.ok(body.includes('| 指标编码 | 指标名称 | 指标别名 | 业务域/主题 | 业务定义 | 单位 | 统计粒度 | 来源表 | 目标表 | 可加性 | 指标方向 | 舍入精度 | 可下钻维度 | 下钻路径 | 负责人 | 备注 | 派生方式 | 窗口规格 |'), body);
    const rows = tableRows(body).slice(1);
    assert.equal(rows.length, 3, body);
    const m01 = rows.find(line => line.startsWith('| olist_m01_gmv |'))!;
    assert.ok(m01.includes('UNION_ALL(olist_dwd.dwd_olist_order_item_fact_d, olist_dwd.dwd_olist_order_fact_d)'), m01);
    assert.ok(m01.endsWith('| GMV 业务备注 | SINGLE_AGG |  |'), m01);
    const m02 = rows.find(line => line.startsWith('| olist_m02_item_revenue |'))!;
    assert.ok(m02.endsWith('| 商品销售额备注 | WINDOW | {"partitionBy":["customer_id"],"orderBy":["order_date DESC"],"frame":"ROWS BETWEEN 6 PRECEDING AND CURRENT ROW"} |'), m02);
    const m03 = rows.find(line => line.startsWith('| olist_m03_freight_amt |'))!;
    assert.ok(m03.endsWith('| 运费收入备注 | SINGLE_AGG |  |'), m03);
    // 再次投影应幂等往返
    assert.equal(projectDesignDocModel(input, doc), doc);
  });

  test('仅 fields.sourceSpec 的多来源指标也输出 18 列并按 sourceSpec.sources 渲染来源表', () => {
    const input = model();
    delete input.indicators[0]!.fields.sourceTable;
    input.indicators[0]!.fields.sourceSpec = JSON.stringify({
      combine: 'FULL_OUTER',
      sources: [{ table: 'olist_dwd.dwd_olist_order_fact_d' }, { table: 'olist_dwd.dwd_olist_refund_fact_d' }],
    });
    const doc = projectDesignDocModel(input, createDocumentFromDesignDocModel(input, 'DW'));
    const body = section(doc, '2.2');
    assert.ok(body.includes('| 备注 | 派生方式 | 窗口规格 |'), body);
    const m01 = tableRows(body).slice(1).find(line => line.startsWith('| olist_m01_gmv |'))!;
    assert.ok(m01.includes('FULL_OUTER(olist_dwd.dwd_olist_order_fact_d, olist_dwd.dwd_olist_refund_fact_d)'), m01);
    assert.ok(m01.endsWith('| SINGLE_AGG |  |'), m01);
  });

  test('单来源 SINGLE_AGG（含仅单来源 sourceSpec）仍保持 16 列，mock 字段可被 schema 解析', () => {
    const input = model();
    input.indicators[0]!.fields.sourceSpec = JSON.stringify({
      combine: 'SINGLE',
      sources: [{ table: 'olist_dwd.dwd_olist_order_item_fact_d' }],
    });
    assert.equal(designDocModelSchema.safeParse(input).success, true);
    const doc = projectDesignDocModel(input, createDocumentFromDesignDocModel(input, 'DW'));
    const body = section(doc, '2.2');
    assert.ok(body.includes('| 负责人 | 备注 |'), body);
    assert.ok(!body.includes('派生方式'), body);
    assert.ok(!body.includes('窗口规格'), body);
  });

  test('多来源来源表元数据（branchFilter/timeField/drillableFields）在 18 列投影中正确输出并可往返', () => {
    const input = model();
    const sources = [
      {
        table: 'olist_dwd.dwd_olist_order_item_fact_d',
        timeField: 'order_date',
        branchFilter: "status='paid,refunded'",
        drillableFields: ['olist_dim.dim_olist_customer.customer_state'],
      },
      {
        table: 'olist_dwd.dwd_olist_order_fact_d',
        timeField: 'order_date',
      },
    ];
    input.indicators[0]!.fields.sourceTable = "UNION_ALL(olist_dwd.dwd_olist_order_item_fact_d{timeField=order_date;branchFilter=status='paid,refunded';drillableFields=olist_dim.dim_olist_customer.customer_state}, olist_dwd.dwd_olist_order_fact_d{timeField=order_date})";
    input.indicators[0]!.fields.sourceSpec = JSON.stringify({ combine: 'UNION_ALL', sources });
    assert.equal(designDocModelSchema.safeParse(input).success, true);
    const doc = projectDesignDocModel(input, createDocumentFromDesignDocModel(input, 'DW'));
    const body = section(doc, '2.2');
    assert.ok(body.includes('| 备注 | 派生方式 | 窗口规格 |'), body);
    const m01 = tableRows(body).slice(1).find(line => line.startsWith('| olist_m01_gmv |'))!;
    assert.ok(
      m01.includes("UNION_ALL(olist_dwd.dwd_olist_order_item_fact_d{timeField=order_date;branchFilter=status='paid,refunded';drillableFields=olist_dim.dim_olist_customer.customer_state}, olist_dwd.dwd_olist_order_fact_d{timeField=order_date})"),
      m01,
    );
    assert.ok(m01.endsWith('| GMV 业务备注 | SINGLE_AGG |  |'), m01);
    // 再次投影应幂等往返
    assert.equal(projectDesignDocModel(input, doc), doc);
  });

  test('单来源带元数据仍保持 16 列并在来源表单元格输出 db.table{opts}', () => {
    const input = model();
    delete input.indicators[0]!.fields.sourceSpec;
    input.indicators[0]!.fields.sourceTable = "olist_dwd.dwd_olist_order_item_fact_d{timeField=order_date;branchFilter=status='paid'}";
    const doc = projectDesignDocModel(input, createDocumentFromDesignDocModel(input, 'DW'));
    const body = section(doc, '2.2');
    assert.ok(body.includes('| 负责人 | 备注 |'), body);
    assert.ok(!body.includes('派生方式'), body);
    const m01 = tableRows(body).slice(1).find(line => line.startsWith('| olist_m01_gmv |'))!;
    assert.ok(m01.includes("olist_dwd.dwd_olist_order_item_fact_d{timeField=order_date;branchFilter=status='paid'}"), m01);
    assert.equal(projectDesignDocModel(input, doc), doc);
  });
});
