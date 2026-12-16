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
          expression: '-- @metric: M01 target=value name="交易总额（GMV）" additivity=additive\nSELECT ... FROM dws_trade_day GROUP BY month',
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
  test('一行一个指标编码 × 目标表，列头固定且每行只出现一个指标编码', () => {
    const doc = projectDesignDocModel(model(), createDocumentFromDesignDocModel(model(), 'DW'));
    const body = section(doc, '2.2');
    assert.ok(body.includes('| 指标编码 | 指标名称 | 物化分层 | 引擎 | 目标表 | 物化表达式 |'), body);
    const rows = tableRows(body).slice(1);
    assert.equal(rows.length, 3, body);
    const codes = rows.map(line => line.split('|')[1]!.trim());
    assert.deepEqual(codes, ['M01', 'M01', 'M02']);
    for (const row of rows) {
      assert.ok(!row.split('|')[1]!.includes('、'), row);
      assert.ok(!row.split('|')[5]!.includes('、'), row);
      assert.ok(row.split('|')[3]!.trim() === 'ads' && row.split('|')[4]!.trim() === 'hive', row);
    }
    assert.ok(!body.includes('dim.dim_olist_region'), body);
  });

  test('同一 targetTable 的多个指标拆成多行，每行表达式只取当前指标锚点语句', () => {
    const doc = projectDesignDocModel(model(), createDocumentFromDesignDocModel(model(), 'DW'));
    const body = section(doc, '2.2');
    const rows = tableRows(body).slice(1);
    const category = rows.find(line => line.includes('| ads.ads_category_month |'))!;
    assert.ok(category.startsWith('| M01 | 交易总额（GMV） | ads | hive | ads.ads_category_month | -- @metric: M01 '), category);
    assert.ok(category.includes('GROUP BY month'), category);
    const overview = rows.filter(line => line.includes('| ads.ads_sales_overview_day |'));
    assert.equal(overview.length, 2, body);
    assert.ok(overview[0]!.startsWith('| M01 | 交易总额（GMV） | ads | hive | ads.ads_sales_overview_day | -- @metric: M01 '), overview[0]);
    assert.ok(!overview[0]!.includes('@metric: M02'), overview[0]);
    assert.ok(overview[1]!.startsWith('| M02 | 商品销售额 | ads | hive | ads.ads_sales_overview_day | -- @metric: M02 '), overview[1]);
    assert.ok(!overview[1]!.includes('@metric: M01'), overview[1]);
  });

  test('未物化指标不单独占行，由预检缺口阻断', () => {
    const doc = projectDesignDocModel(model(), createDocumentFromDesignDocModel(model(), 'DW'));
    const body = section(doc, '2.2');
    assert.ok(!tableRows(body).slice(1).some(line => line.startsWith('| M03 |')), body);
    assert.ok(!body.includes('未物化（待设计轮补充）'), body);
  });
});

describe('设计文档 2.3 数据清洗投影', () => {
  test('列头固定，物理引用归一为 层.表，动作/目标层级按规范输出', () => {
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
    assert.ok(body.includes('| 规则编码 | 规则名称 | 动作 | 目标表 | 目标层级 | 实现表达式 | 异常处理 |'), body);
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
    assert.ok(body.includes('| 规则编码 | 规则名称 | 规则类型 | 实现表达式 | 阈值 | 严重级别 | 处置动作 | 触发方式 |'), body);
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

describe('设计文档 2.5 章节移除', () => {
  test('新文档不包含 2.5 交付对象与血缘，旧文档重新投影时清理该章节', () => {
    const base = model();
    const doc = projectDesignDocModel(base, createDocumentFromDesignDocModel(base, 'DW'));
    assert.ok(!doc.includes('### 2.5'));
    assert.ok(!doc.includes('交付对象与血缘'));
    const legacy = `${doc.trimEnd()}\n\n### 2.5 交付对象与血缘\n\n| 交付对象 | 名称 |\n| --- | --- |\n| D01 | 旧内容 |\n`;
    const reprojected = projectDesignDocModel(base, legacy);
    assert.ok(!reprojected.includes('### 2.5'), reprojected);
    assert.ok(!reprojected.includes('旧内容'), reprojected);
  });
});
