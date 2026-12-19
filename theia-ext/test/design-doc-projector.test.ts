import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  DESIGN_DOC_SCHEMA_VERSION,
  createDocumentFromDesignDocModel,
  projectDesignDocModel,
  type DesignDocModel,
} from '@dataforge/contracts';

/** 一个指标（M01）由两张 ads 表物化：2.2 曾按「指标 × 表」展开成重复行。 */
function model(): DesignDocModel {
  return {
    schemaVersion: DESIGN_DOC_SCHEMA_VERSION,
    documentHash: 'a'.repeat(64),
    indicators: [
      { code: 'M01', name: '交易总额（GMV）', fields: { grain: '订单商品行', unit: 'BRL' } },
      { code: 'M02', name: '商品销售额', fields: { grain: '订单商品行', unit: 'BRL' } },
      { code: 'M03', name: '运费收入', fields: { grain: '订单商品行', unit: 'BRL' } },
    ],
    cleaningRules: [],
    qualityRules: [],
    acceptanceItems: [],
    deliveryObjects: [{ code: 'D01', name: '销售总览看板', fields: { grain: '下单日' } }],
    openQuestions: [],
    design: {
      layers: [{ code: 'ads', purpose: '应用层' }],
      tableMappings: [
        {
          code: 'TM01', deliveryCode: 'D01', layer: 'ads', table: 'ads_sales_overview_day', engine: 'hive',
          grain: '下单日', materializes: ['M01', 'M02'],
          expression: '-- @metric: M01 target=value name="交易总额（GMV）" additivity=additive\nSELECT ... FROM dws_trade_day;\n-- @metric: M02 target=value name="商品销售额" additivity=additive\nSELECT ... FROM dws_trade_day',
          sources: ['hive/olist_dws/dws_trade_day'],
        },
        {
          code: 'TM02', deliveryCode: 'D01', layer: 'ads', table: 'ads_category_month', engine: 'hive',
          grain: '下单月', materializes: ['M01'],
          expression: '-- @metric: M01 target=value name="交易总额（GMV）" additivity=additive\nSELECT ... FROM dws_trade_day;',
          sources: ['hive/olist_dws/dws_trade_day'],
        },
        {
          code: 'TM03', deliveryCode: 'D01', layer: 'dim', table: 'dim_olist_region', engine: 'hive',
          grain: '地域', materializes: [], expression: 'INSERT OVERWRITE TABLE olist_dim.dim_olist_region SELECT ...',
          sources: ['hive/olist_ods/olist_geolocation'],
        },
      ],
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

describe('设计文档 1.4~1.6 分析需求表头', () => {
  test('指标定义使用业务自然语言列头，不暴露物理实现与治理字段', () => {
    const withMetric = model();
    withMetric.indicators[0] = {
      code: 'M01', name: '交易总额（GMV）', proposedId: 'metric:M01',
      fields: {
        meaning: '平台成交金额与运费之和', domain: '交易', caliber: '商品金额加运费逐行求和',
        grain: '订单商品行', time: '按订单下单日归属', drill: '客户州、品类', filter: '排除已取消订单',
        source: '订单明细、订单', refresh: '每日', unit: '元', precision: '2 位小数',
        additivity: 'additive', owner: '数据组', sourceFields: 'order_items.price', caliberVersion: 'v3',
      },
    };
    const doc = projectDesignDocModel(withMetric, createDocumentFromDesignDocModel(withMetric, 'DW'));
    const body = section(doc, '1.4');
    assert.ok(body.includes('| 指标名称 | 业务含义 | 所属业务域 | 计算口径 | 分析维度 | 过滤条件 | 数据时效 | 单位与精度 | 负责人 |'), body);
    assert.ok(!body.includes('时间口径'), body);
    assert.ok(!body.includes('指标编码'), body);
    assert.ok(body.includes('平台成交金额与运费之和'), body);
    assert.ok(body.includes('| 天 |'), body);
    assert.ok(!body.includes('订单明细、订单'), body);
    assert.ok(body.includes('元（2 位小数）'), body);
    assert.ok(!body.includes('统计粒度'), body);
    assert.ok(!body.includes('可加'), body);
    assert.ok(!body.includes('sourceFields'), body);
    assert.ok(!body.includes('caliberVersion'), body);
    assert.ok(!body.includes('proposedId'), body);
  });

  test('1.5 数据清洗不展示派生字段类规则，派生规则仅在 2.3 数仓设计呈现', () => {
    const withRules = model();
    withRules.cleaningRules = [
      {
        code: 'cln_city', name: '城市名标准化',
        fields: {
          action: 'normalize-format', meaning: '城市名大小写不一致', target: '客户城市',
          expression: '转小写并去除首尾空格', phase: '标准化', priority: 'P1', cleaningVersion: 'v1',
        },
      },
      {
        code: 'cln_order_amount', name: '派生订单金额',
        fields: {
          action: 'derive-field', meaning: '用单价乘数量派生订单金额', target: '订单',
          expression: '金额=单价×数量', phase: '派生', priority: 'P1', cleaningVersion: 'v1',
        },
      },
      {
        code: 'cln_customer_total', name: '派生客户累计消费',
        fields: {
          action: 'derive-aggregate', meaning: '按客户汇总累计消费', target: '客户',
          expression: '累计消费=SUM(订单金额)', phase: '派生', priority: 'P1', cleaningVersion: 'v1',
        },
      },
      {
        code: 'cln_order_rank', name: '派生订单排名',
        fields: {
          action: 'derive-window', meaning: '按客户对订单金额排名', target: '订单',
          expression: 'ROW_NUMBER 排序', phase: '派生', priority: 'P1', cleaningVersion: 'v1',
        },
      },
    ];
    const doc = projectDesignDocModel(withRules, createDocumentFromDesignDocModel(withRules, 'DW'));
    const analysis = section(doc, '1.5');
    assert.ok(analysis.includes('城市名标准化'), analysis);
    assert.ok(analysis.includes('城市名大小写不一致'), analysis);
    assert.ok(!analysis.includes('派生订单金额'), analysis);
    assert.ok(!analysis.includes('派生客户累计消费'), analysis);
    assert.ok(!analysis.includes('派生订单排名'), analysis);
    const design = section(doc, '2.3');
    assert.ok(design.includes('| cln_order_amount | 派生订单金额 | derive-field |'), design);
    assert.ok(design.includes('| cln_customer_total | 派生客户累计消费 | derive-aggregate |'), design);
    assert.ok(design.includes('| cln_order_rank | 派生订单排名 | derive-window |'), design);
  });

  test('数据清洗与质检规则使用业务描述列头，实现列留给 2.3/2.4', () => {
    const withRules = model();
    withRules.cleaningRules = [{
      code: 'cln_city', name: '城市名标准化',
      fields: {
        meaning: '解决城市名大小写与前后空格不一致导致的维度重复', target: '客户/卖家城市',
        expression: '城市名转小写并去除首尾空格，重音符号归一', phase: '标准化',
        priority: 'P1', cleaningVersion: 'v2', action: 'normalize-format',
        sourceTable: 'ods_customers', targetTable: 'dim_customer', exception: '异常入质检清单',
      },
    }];
    withRules.qualityRules = [{
      code: 'q_order_id', name: '订单号完整性',
      fields: {
        meaning: '保证订单主键可唯一识别每一笔订单', target: '订单 / 订单标识',
        type: 'NOT_NULL', expression: '订单标识不能为空且全局唯一', threshold: '异常行 = 0',
        severity: 'P0', handling: 'reject', trigger: 'on-load', owner: '数据组',
      },
    }];
    const doc = projectDesignDocModel(withRules, createDocumentFromDesignDocModel(withRules, 'DW'));
    const cleaning = section(doc, '1.5');
    assert.ok(cleaning.includes('| 规则名称 | 业务含义 | 清洗对象 | 清洗规则说明 | 执行时机 | 优先级 | 生效版本 |'), cleaning);
    assert.ok(!cleaning.includes('规则编码'), cleaning);
    assert.ok(cleaning.includes('解决城市名大小写与前后空格不一致导致的维度重复'), cleaning);
    assert.ok(cleaning.includes('客户/卖家城市'), cleaning);
    assert.ok(!cleaning.includes('normalize-format'), cleaning);
    const quality = section(doc, '1.6');
    assert.ok(quality.includes('| 规则名称 | 业务含义 | 质检对象 | 检查方式 | 检查说明 | 严重级别 | 负责人 |'), quality);
    assert.ok(!quality.includes('规则编码'), quality);
    assert.ok(quality.includes('非空校验'), quality);
    assert.ok(quality.includes('订单标识不能为空且全局唯一'), quality);
    assert.ok(!quality.includes('NOT_NULL'), quality);
    assert.ok(!quality.includes('reject'), quality);
  });
});

describe('设计文档 2.2 指标定义投影', () => {
  test('一个指标编码一行，多目标表合并在同一行列出', () => {
    const doc = projectDesignDocModel(model(), createDocumentFromDesignDocModel(model(), 'DW'));
    const body = section(doc, '2.2');
    assert.ok(body.includes('| 指标编码 | 指标名称 | 物化分层 | 引擎 | 目标表 | 物化表达式 | 统计粒度 | 来源表 | 时间绑定 | 依赖清洗规则 | 指标别名 | 可下钻维度 | 备注 |'), body);
    const rows = tableRows(body).slice(1);
    assert.equal(rows.length, 2, body);
    const codes = rows.map(line => line.split('|')[1]!.trim());
    assert.deepEqual(codes, ['M01', 'M02']);
    const m01 = rows.find(line => line.startsWith('| M01 |'))!;
    assert.ok(m01.includes('| ads | hive | ads.ads_category_month、ads.ads_sales_overview_day |'), m01);
    assert.ok(m01.includes('-- @metric: M01 '), m01);
    assert.ok(!m01.includes('@metric: M02'), m01);
    const m02 = rows.find(line => line.startsWith('| M02 |'))!;
    assert.ok(m02.includes('| ads | hive | ads.ads_sales_overview_day |'), m02);
    assert.ok(!body.includes('dim.dim_olist_region'), body);
  });

  test('指标备注按规范追加在 2.2 表格最后一列', () => {
    const withRemark = model();
    withRemark.indicators[0].fields.remark = 'GMV 业务备注';
    const doc = projectDesignDocModel(withRemark, createDocumentFromDesignDocModel(withRemark, 'DW'));
    const m01 = tableRows(section(doc, '2.2')).slice(1).find(line => line.startsWith('| M01 |'))!;
    assert.ok(m01.endsWith('| GMV 业务备注 |'), m01);
    const m02 = tableRows(section(doc, '2.2')).slice(1).find(line => line.startsWith('| M02 |'))!;
    assert.ok(m02.endsWith('| — |'), m02);
  });

  test('跨分层多目标表按分层顺序合并列出分层与目标表，表达式只写一份', () => {
    const withDws = model();
    withDws.design!.layers = [{ code: 'dws', purpose: '汇总层' }, { code: 'ads', purpose: '应用层' }];
    withDws.design!.tableMappings.push({
      code: 'TM04', deliveryCode: 'D01', layer: 'dws', table: 'dws_sales_day', engine: 'hive',
      grain: '下单日', materializes: ['M01'],
      expression: '-- @metric: M01 target=value name="交易总额（GMV）" additivity=additive\nSELECT ... FROM dws_trade_day;',
      sources: ['hive/olist_dws/dws_trade_day'],
    });
    const doc = projectDesignDocModel(withDws, createDocumentFromDesignDocModel(withDws, 'DW'));
    const m01 = tableRows(section(doc, '2.2')).slice(1).find(line => line.startsWith('| M01 |'))!;
    assert.ok(m01.includes('| dws、ads | hive | dws.dws_sales_day、ads.ads_category_month、ads.ads_sales_overview_day |'), m01);
    assert.ok(m01.includes('-- @metric: M01 '), m01);
  });

  test('同一目标表物化多个指标时各占一行，表达式只取当前指标锚点语句', () => {
    const doc = projectDesignDocModel(model(), createDocumentFromDesignDocModel(model(), 'DW'));
    const rows = tableRows(section(doc, '2.2')).slice(1);
    const m01 = rows.find(line => line.startsWith('| M01 |'))!;
    const m02 = rows.find(line => line.startsWith('| M02 |'))!;
    assert.ok(m01.includes('-- @metric: M01 target=value'), m01);
    assert.ok(!m01.includes('@metric: M02'), m01);
    assert.ok(m02.includes('-- @metric: M02 target=value'), m02);
    assert.ok(!m02.includes('@metric: M01'), m02);
  });

  test('未物化指标不单独占行，由预检缺口阻断', () => {
    const doc = projectDesignDocModel(model(), createDocumentFromDesignDocModel(model(), 'DW'));
    const body = section(doc, '2.2');
    assert.ok(!tableRows(body).slice(1).some(line => line.startsWith('| M03 |')), body);
    assert.ok(!body.includes('未物化（待设计轮补充）'), body);
  });
});

describe('设计文档 2.3 数据清洗投影', () => {
  test('透传/继承类清洗规则免写 SQL：2.3 展示业务说明，不上 validationSql', () => {
    const withPassthrough = model();
    withPassthrough.cleaningRules = [
      {
        code: 'cln_fulfillment_is_delivered', name: '履约表签收标记继承',
        fields: {
          action: 'derive-field', targetLevel: 'field', targetField: 'is_delivered',
          expression: '直接继承订单事实已派生的 is_delivered 标记，保证履约签收口径与订单事实一致',
          validationSql: '-- @cleaning: cln_fulfillment_is_delivered action=derive-field target=is_delivered\nSELECT o.is_delivered AS is_delivered FROM dwd_olist_order_fact_d o',
        },
      },
    ];
    withPassthrough.design!.cleaningMappings = [
      {
        code: 'CM01', ruleCode: 'cln_fulfillment_is_delivered',
        sourceTable: 'dwd/dwd_olist_order_fact_d',
        targetLayer: 'dws', targetTable: 'dws_olist_fulfillment_d',
        expression: '',
        validationSql: '-- @cleaning: cln_fulfillment_is_delivered action=derive-field target=is_delivered\nSELECT o.is_delivered AS is_delivered FROM dwd_olist_order_fact_d o',
      } as never,
    ];
    const doc = projectDesignDocModel(withPassthrough, createDocumentFromDesignDocModel(withPassthrough, 'DW'));
    const body = section(doc, '2.3');
    const row = tableRows(body).find(line => line.startsWith('| cln_fulfillment_is_delivered |'))!;
    assert.ok(row.includes('| 直接继承订单事实已派生的 is_delivered 标记，保证履约签收口径与订单事实一致 |'), row);
    assert.ok(!row.includes('SELECT o.is_delivered AS is_delivered'), row);
    assert.ok(!body.includes('SELECT o.is_delivered AS is_delivered'), body);
  });

  test('列头固定，物理引用归一为 库.表，动作/目标层级按规范输出', () => {
    const withCleaning = model();
    withCleaning.cleaningRules = [
      {
        code: 'cln_customer_dedupe', name: '客户去重',
        fields: {
          action: 'dedupe', priority: 'P0', version: 'v2',
          exception: '保留最新', validationSql: '-- @cleaning: cln_customer_dedupe action=dedupe\nSELECT 1',
        },
      },
      { code: 'cln_city', name: '城市标准化', fields: { action: 'trim', targetLevel: 'field' } },
    ];
    withCleaning.design!.cleaningMappings = [
      {
        code: 'CM01', ruleCode: 'cln_customer_dedupe',
        sourceTable: 'hive/olist_ods/olist_customers',
        targetLayer: 'ads', targetTable: 'ads_sales_overview_day',
        expression: 'ROW_NUMBER() OVER (PARTITION BY customer_id ORDER BY updated_at DESC) = 1',
      },
    ];
    const doc = projectDesignDocModel(withCleaning, createDocumentFromDesignDocModel(withCleaning, 'DW'));
    const body = section(doc, '2.3');
    assert.ok(body.includes('| 规则编码 | 规则名称 | 动作 | 目标表 | 目标层级 | 实现表达式 | 异常处理 | 备注 |'), body);
    const mapped = tableRows(body).find(line => line.startsWith('| cln_customer_dedupe |'))!;
    assert.ok(mapped.includes('| dedupe | ads.ads_sales_overview_day | table |'), mapped);
    assert.ok(mapped.includes('| 保留最新 |'), mapped);
    const unmapped = tableRows(body).find(line => line.startsWith('| cln_city |'))!;
    assert.ok(unmapped.includes('| normalize-format | 未映射（待设计轮补充） | field | — | — |'), unmapped);
  });
});

describe('设计文档 2.4 质检规则投影', () => {
  test('列头固定，表达式回退与枚举词表归一', () => {
    const withQuality = model();
    withQuality.qualityRules = [
      {
        code: 'Q_PAY', name: '支付金额合法',
        fields: { type: 'VALUE_RANGE', severity: 'error', handling: '阻断', trigger: 'daily', threshold: '非法行 = 0' },
      },
    ];
    withQuality.design!.qualityMappings = [
      {
        code: 'QM01', ruleCode: 'Q_PAY',
        targetTable: 'hive/olist_dwd/dwd_olist_order_fact_d',
        targetField: 'dwd_olist_order_fact_d.pay_amt',
        expression: 'SELECT COUNT(*) FROM dwd_olist_order_fact_d WHERE pay_amt < 0',
        validationSql: '-- @quality: Q_PAY type=VALUE_RANGE\nSELECT COUNT(*) FROM dwd_olist_order_fact_d WHERE pay_amt < 0',
      },
    ];
    const doc = projectDesignDocModel(withQuality, createDocumentFromDesignDocModel(withQuality, 'DW'));
    const body = section(doc, '2.4');
    assert.ok(body.includes('| 规则编码 | 规则名称 | 规则类型 | 实现表达式 | 阈值 | 严重级别 | 处置动作 | 触发方式 | 备注 |'), body);
    const row = tableRows(body).find(line => line.startsWith('| Q_PAY |'))!;
    assert.ok(row.includes('| VALUE_RANGE | SELECT COUNT(*) FROM dwd_olist_order_fact_d WHERE pay_amt < 0 |'), row);
    assert.ok(row.includes('| 非法行 = 0 | P0 | reject | periodic |'), row);
  });

  test('未映射质检规则保留占位行并回退 1.6 词表归一', () => {
    const withQuality = model();
    withQuality.qualityRules = [
      { code: 'Q_NULL', name: '订单号非空', fields: { type: 'NOT_NULL', severity: 'warn', handling: '告警', trigger: 'on-load', targetField: 'order_id' } },
    ];
    const doc = projectDesignDocModel(withQuality, createDocumentFromDesignDocModel(withQuality, 'DW'));
    const row = tableRows(section(doc, '2.4')).find(line => line.startsWith('| Q_NULL |'))!;
    assert.ok(row.includes('| NOT_NULL | — | — | P1 | mark-and-keep | on-load |'), row);
  });
});

describe('设计文档 2.5/2.6 章节', () => {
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

  test('tableMappings.database 渲染真实数据库名（不能用层编码代替）', () => {
    const withDatabase = model();
    withDatabase.design!.tableMappings = [
      {
        code: 'TM01', deliveryCode: 'D01', layer: 'dws', database: 'olist_dws', table: 'dws_sales_day', engine: 'hive',
        grain: '下单日', materializes: ['M01'],
        expression: '-- @metric: M01 target=value name="交易总额（GMV）" additivity=additive\nSELECT ... FROM olist_dwd.dwd_trade_day;',
        sources: ['olist_dwd.dwd_trade_day'],
      },
      {
        code: 'TM02', deliveryCode: 'D01', layer: 'dim', database: 'olist_dim', table: 'dim_olist_region', engine: 'hive',
        grain: '地域', materializes: [], expression: 'INSERT OVERWRITE TABLE olist_dim.dim_olist_region SELECT ...',
        sources: ['olist_ods.olist_geolocation'],
      },
    ];
    withDatabase.design!.layers = [{ code: 'dws', purpose: '汇总层' }, { code: 'dim', purpose: '维度层' }];
    withDatabase.design!.cleaningMappings = [{
      code: 'CM01', ruleCode: 'cln_city', sourceTable: 'olist_ods.olist_customers',
      targetLayer: 'dim', targetTable: 'dim_olist_region',
      expression: '-- @cleaning: cln_city action=normalize-format target=customer_city\nSELECT LOWER(TRIM(customer_city)) AS customer_city FROM olist_ods.olist_customers',
    }];
    withDatabase.cleaningRules = [{ code: 'cln_city', name: '城市标准化', fields: { action: 'normalize-format', remark: '说明' } }];
    const doc = projectDesignDocModel(withDatabase, createDocumentFromDesignDocModel(withDatabase, 'DW'));
    const layersBody = section(doc, '2.1');
    assert.ok(layersBody.includes('olist_dws.dws_sales_day'), layersBody);
    assert.ok(layersBody.includes('olist_dim.dim_olist_region'), layersBody);
    assert.ok(!layersBody.includes('| dws.dws_sales_day'), layersBody);
    const metricRow = tableRows(section(doc, '2.2')).slice(1).find(line => line.startsWith('| M01 |'))!;
    assert.ok(metricRow.includes('| olist_dws.dws_sales_day |'), metricRow);
    const cleaningRow = tableRows(section(doc, '2.3')).find(line => line.startsWith('| cln_city |'))!;
    assert.ok(cleaningRow.includes('| olist_dim.dim_olist_region |'), cleaningRow);
  });

  test('2.2 渲染无序可下钻维度，2.5 渲染值域，2.6 渲染字段层级', () => {
    const withDrill = model();
    withDrill.design!.metricDrills = [{
      metricCode: 'M01',
      sliceableBy: [
        'table:hive/olist_dim/dim_olist_region/customer_city',
        'table:hive/olist_dim/dim_olist_region/customer_state',
      ],
    }];
    withDrill.design!.valueDomains = [{
      name: 'order_status',
      label: '订单状态',
      valueType: 'string',
      values: [
        { code: 'INIT', label: '待支付', aliases: ['未支付'], parentCode: undefined, ordinal: 10 },
        { code: 'PAID', label: '已支付' },
      ],
      usedBy: ['table:hive/olist_dwd/dwd_olist_order_fact_d/order_status'],
      remark: '订单状态码表',
    }];
    withDrill.design!.fieldHierarchies = [{
      child: 'table:hive/olist_dim/dim_olist_region/customer_city',
      parent: 'table:hive/olist_dim/dim_olist_region/customer_state',
      remark: '城市晋级到州',
    }];
    const doc = projectDesignDocModel(withDrill, createDocumentFromDesignDocModel(withDrill, 'DW'));
    const metricRow = tableRows(section(doc, '2.2')).slice(1).find(line => line.startsWith('| M01 |'))!;
    assert.ok(metricRow.includes('olist_dim.dim_olist_region.customer_city、olist_dim.dim_olist_region.customer_state'), metricRow);
    assert.ok(!metricRow.includes('下钻路径'), metricRow);
    const vdBody = section(doc, '2.5');
    assert.ok(vdBody.includes('| 值域编码 | 值域名称 | 值类型 | 枚举值 | 引用字段 | 备注 |'), vdBody);
    assert.ok(vdBody.includes('| order_status | 订单状态 | string | INIT=待支付（别名:未支付；序号:10）；PAID=已支付 | olist_dwd.dwd_olist_order_fact_d.order_status | 订单状态码表 |'), vdBody);
    const hierarchyBody = section(doc, '2.6');
    assert.ok(hierarchyBody.includes('| 子字段 | 父字段 | 备注 |'), hierarchyBody);
    assert.ok(hierarchyBody.includes('| olist_dim.dim_olist_region.customer_city | olist_dim.dim_olist_region.customer_state | 城市晋级到州 |'), hierarchyBody);
  });
});
