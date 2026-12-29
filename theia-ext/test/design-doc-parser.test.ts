import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  DESIGN_DOC_SCHEMA_VERSION,
  E_DESIGN_DOC_CELL_INVALID,
  E_DESIGN_DOC_DUPLICATE,
  E_DESIGN_DOC_ENTRY_INVALID,
  E_DESIGN_DOC_GRAIN_VOCAB_INVALID,
  E_DESIGN_DOC_LAYOUT_LEGACY,
  E_DESIGN_DOC_LAYOUT_UNKNOWN,
  E_DESIGN_DOC_MAPPING_DUPLICATE,
  E_DESIGN_DOC_MAPPING_UNKNOWN_RULE,
  E_DESIGN_DOC_SECTION_MISSING,
  E_DESIGN_DOC_SECTION_TITLE_MISMATCH,
  E_DESIGN_DOC_SECTION_UNKNOWN,
  E_DESIGN_DOC_TABLE_HEADER_INVALID,
  E_DESIGN_DOC_TABLE_ROW_INVALID,
  createDocumentFromDesignDocModel,
  hydrateDesignMappingDerivations,
  parseDesignDocModel,
  projectDesignDocModel,
  resolveMetricSourceSpec,
  type DesignDocModel,
} from '@dataforge/contracts';

function fullModel(): DesignDocModel {
  return {
    schemaVersion: DESIGN_DOC_SCHEMA_VERSION,
    indicators: [
      {
        code: 'olist_m01_gmv',
        name: '交易总额',
        fields: {
          aliases: JSON.stringify(['GMV', '交易额']),
          domain: '交易',
          definition: '平台成交金额与运费之和',
          unit: '元',
          metricGrain: '订单商品行',
          sourceTable: 'olist_dwd.dwd_olist_order_fact_d',
          targetTable: 'olist_dws.dws_olist_order_d',
          additivity: 'additive',
          direction: 'higher_better',
          rounding: '2',
          drillPaths: '[{"name":"by_state","default":true,"steps":[{"kind":"field","field":"olist_dim.dim_olist_customer.customer_state"}]}]',
          owner: '数据组',
          remark: 'GMV 业务备注',
        },
      },
      {
        code: 'olist_m02_item_revenue',
        name: '商品销售额',
        fields: {
          definition: '商品成交金额合计',
          unit: '元',
          metricGrain: '订单商品行',
          sourceTable: 'olist_dwd.dwd_olist_order_fact_d',
          targetTable: 'olist_dws.dws_olist_order_d',
          additivity: 'additive',
          remark: '商品销售额备注',
        },
      },
    ],
    cleaningRules: [
      {
        code: 'cln_order_is_valid',
        name: '有效订单标记派生',
        fields: {
          meaning: '已取消订单标记为 0',
          exception: '派生异常置空',
          owner: '数据组',
          remark: '有效订单标记',
        },
      },
      {
        code: 'cln_city_trim',
        name: '城市标准化',
        fields: {
          meaning: '城市名称去空白并统一大小写',
          owner: '数据组',
          remark: '城市标准化备注',
        },
      },
    ],
    qualityRules: [
      {
        code: 'q01_order_pk',
        name: '订单标识非空且唯一',
        fields: {
          meaning: '检查订单事实表 order_id 唯一',
          severity: 'P0',
          handling: 'reject',
          trigger: 'periodic',
          acceptance: 'abnormal_cnt <= 0',
          owner: '数据组',
          remark: '订单主键唯一',
        },
      },
      {
        code: 'q02_metric_consistency',
        name: '有效订单指标一致性',
        fields: {
          meaning: '有效订单标记与指标口径一致',
          severity: 'P1',
          handling: 'quarantine',
          trigger: 'on-load',
          acceptance: 'abnormal_cnt <= 0',
          metricRef: 'olist_m01_gmv',
          owner: '数据组',
          remark: '指标一致性校验',
        },
      },
    ],
    acceptanceItems: [
      { code: 'A01', name: '订单对账通过', fields: { criteria: 'abnormal_cnt <= 0' } },
    ],
    deliveryObjects: [
      {
        code: 'DLV_ORDER',
        name: '订单明细交付',
        fields: { grain: '订单明细行', materializes: 'olist_m01_gmv', audience: '运营', scene: '日报' },
      },
    ],
    openQuestions: [
      {
        code: 'Q01',
        question: '有效订单口径是否含取消订单？',
        category: 'trade',
        blocking: true,
        affects: ['olist_m01_gmv', 'olist_m02_item_revenue'],
        status: 'open',
      },
      {
        code: 'Q02',
        question: '时效是否 T+1？',
        category: 'other',
        blocking: false,
        status: 'resolved',
      },
    ],
    design: {
      layers: [
        { code: 'ods', purpose: '贴源层职责' },
        { code: 'dwd', purpose: '明细层职责' },
        { code: 'dws', purpose: '汇总层职责' },
        { code: 'dim', purpose: '维度层职责' },
      ],
      tableMappings: [
        {
          code: 'TM_DWD_ORDER',
          deliveryCode: 'DLV_ORDER',
          layer: 'dwd',
          database: 'olist_dwd',
          table: 'dwd_olist_order_fact_d',
          engine: 'hive',
          grain: '订单',
          materializes: ['olist_m01_gmv'],
          sources: ['olist_ods.olist_orders'],
        },
        {
          code: 'TM_DWS_ORDER',
          deliveryCode: 'DLV_ORDER',
          layer: 'dws',
          database: 'olist_dws',
          table: 'dws_olist_order_d',
          engine: 'hive',
          grain: '下单日',
          materializes: ['olist_m01_gmv', 'olist_m02_item_revenue'],
          sources: ['olist_dwd.dwd_olist_order_fact_d'],
        },
        {
          code: 'TM_DIM_CUSTOMER',
          layer: 'dim',
          database: 'olist_dim',
          table: 'dim_olist_customer',
          engine: 'hive',
          materializes: [],
          sources: ['olist_ods.olist_customers'],
        },
      ],
      grainVocabulary: {
        entities: [{ atom: 'order', columns: ['order_id'] }],
        rollups: [{ from: 'order_item', to: 'order', keyColumns: ['order_id'] }],
      },
      metricDrills: [{
        metricCode: 'olist_m01_gmv',
        sliceableBy: [
          'table:hive/olist_dim/dim_olist_customer/customer_state',
          'table:hive/olist_dim/dim_olist_customer/customer_city',
        ],
      }],
      valueDomains: [
        {
          name: 'city_code',
          label: '城市编码',
          valueType: 'string',
          source: '引用表',
          sourceTable: 'olist_dim.dim_city(code_col=city_code; label_col=city_name; parent_col=province_code)',
          values: [],
          usedBy: ['table:hive/olist_dim/dim_olist_customer/customer_city'],
          remark: '维表约 300 行',
        },
        {
          name: 'order_status',
          label: '订单状态',
          valueType: 'string',
          source: '内嵌枚举',
          values: [
            { code: 'INIT', label: '待支付', ordinal: 10 },
            { code: 'PAID', label: '已支付' },
          ],
          usedBy: ['table:hive/olist_dwd/dwd_olist_order_fact_d/order_status'],
          remark: '订单状态码表',
        },
      ],
      fieldHierarchies: [{
        child: 'table:hive/olist_dim/dim_olist_customer/customer_city',
        parent: 'table:hive/olist_dim/dim_olist_customer/customer_state',
        remark: '城市归属州',
      }],
      fieldAliases: [{
        field: 'table:hive/olist_dim/dim_olist_customer/customer_state',
        aliases: ['客户州', '收货州'],
        remark: '地域维度',
      }],
      cleaningMappings: [
        {
          ruleCode: 'cln_order_is_valid',
          sourceTable: 'olist_ods.olist_orders',
          targetTable: 'dwd_olist_order_fact_d',
        },
        {
          ruleCode: 'cln_city_trim',
          targetTable: 'dwd_olist_order_fact_d',
        },
      ],
      qualityMappings: [
        {
          ruleCode: 'q01_order_pk',
          ruleType: 'PRIMARY_KEY_UNIQUE',
          targetTable: 'dwd_olist_order_fact_d',
          targetField: 'order_id',
        },
        {
          ruleCode: 'q02_metric_consistency',
          ruleType: 'METRIC_CONSISTENCY',
          targetTable: 'dws_olist_order_d',
        },
      ],
    },
  };
}

function project(model: DesignDocModel): string {
  return createDocumentFromDesignDocModel(model, 'DW');
}

function lineNumberOf(doc: string, needle: string): number {
  const index = doc.indexOf(needle);
  assert.ok(index >= 0, `未找到片段：${needle}`);
  return doc.slice(0, index).split('\n').length;
}

function sectionRange(doc: string, no: string): { start: number; end: number } {
  const start = doc.indexOf(`### ${no} `);
  assert.ok(start >= 0, `未找到章节 ${no}`);
  const next = doc.indexOf('\n### ', start + 1);
  return { start, end: next >= 0 ? next : doc.length };
}

function replaceInSection(doc: string, no: string, from: string, to: string): string {
  const { start, end } = sectionRange(doc, no);
  const body = doc.slice(start, end);
  assert.ok(body.includes(from), `章节 ${no} 未找到：${from}`);
  return `${doc.slice(0, start)}${body.replace(from, to)}${doc.slice(end)}`;
}

function errorCodes(doc: string): string[] {
  return parseDesignDocModel(doc).issues.filter(issue => issue.severity === 'error').map(issue => issue.code);
}

describe('设计文档反解析器：round-trip（规范投影文档 ↔ 模型）', () => {
  test('完整模型 → 投影 → 解析无 error；再投影逐字等价；关键字段抽查', () => {
    const model = fullModel();
    const doc = project(model);
    const parsed = parseDesignDocModel(doc);
    assert.equal(parsed.layout, 'merged-v2');
    assert.deepEqual(parsed.issues, []);
    const reProjected = projectDesignDocModel(parsed.model, doc);
    assert.equal(reProjected, doc);

    // 2.1 物理表映射等值
    assert.deepEqual(parsed.model.design?.layers, model.design?.layers);
    assert.deepEqual(parsed.model.design?.tableMappings, model.design?.tableMappings);
    assert.deepEqual(parsed.model.design?.grainVocabulary, model.design?.grainVocabulary);

    // 2.2 指标：名称进 name、别名 JSON、可下钻维度 canonical
    const m01 = parsed.model.indicators[0]!;
    assert.equal(m01.code, 'olist_m01_gmv');
    assert.equal(m01.name, '交易总额');
    assert.equal(m01.fields.name, undefined);
    assert.equal(m01.fields.aliases, JSON.stringify(['GMV', '交易额']));
    assert.equal(m01.fields.sourceTable, 'olist_dwd.dwd_olist_order_fact_d');
    assert.equal(m01.fields.sourceSpec, undefined);
    assert.equal(m01.fields.targetTable, 'olist_dws.dws_olist_order_d');
    assert.equal(m01.fields.definition, '平台成交金额与运费之和');
    assert.equal(m01.fields.sliceableBy, undefined);
    assert.deepEqual(parsed.model.design?.metricDrills, [{
      metricCode: 'olist_m01_gmv',
      sliceableBy: [
        'table:hive/olist_dim/dim_olist_customer/customer_state',
        'table:hive/olist_dim/dim_olist_customer/customer_city',
      ],
    }]);
    assert.equal(parsed.model.indicators[1]!.fields.domain, undefined);
    assert.equal(parsed.model.indicators[1]!.fields.aliases, undefined);

    // 2.3 / 2.4 规则元数据
    assert.deepEqual(parsed.model.cleaningRules.map(item => item.code), ['cln_order_is_valid', 'cln_city_trim']);
    assert.equal(parsed.model.cleaningRules[0]!.fields.exception, '派生异常置空');
    assert.equal(parsed.model.cleaningRules[1]!.fields.exception, undefined);
    assert.deepEqual(parsed.model.qualityRules[1]!.fields, {
      meaning: '有效订单标记与指标口径一致',
      severity: 'P1',
      handling: 'quarantine',
      trigger: 'on-load',
      acceptance: 'abnormal_cnt <= 0',
      metricRef: 'olist_m01_gmv',
      owner: '数据组',
      remark: '指标一致性校验',
    });

    // 2.5 值域：引用表 + 内嵌枚举（序号）
    const valueDomains = parsed.model.design?.valueDomains ?? [];
    assert.deepEqual(valueDomains.map(item => item.name), ['city_code', 'order_status']);
    assert.deepEqual(valueDomains[0]!.values, []);
    assert.equal(valueDomains[0]!.source, '引用表');
    assert.equal(valueDomains[0]!.sourceTable, 'olist_dim.dim_city(code_col=city_code; label_col=city_name; parent_col=province_code)');
    assert.deepEqual(valueDomains[0]!.usedBy, ['table:hive/olist_dim/dim_olist_customer/customer_city']);
    assert.deepEqual(valueDomains[1]!.values, [
      { code: 'INIT', label: '待支付', ordinal: 10 },
      { code: 'PAID', label: '已支付' },
    ]);
    assert.deepEqual(valueDomains[1]!.usedBy, ['table:hive/olist_dwd/dwd_olist_order_fact_d/order_status']);

    // 2.6 / 2.7
    assert.deepEqual(parsed.model.design?.fieldHierarchies, [{
      child: 'table:hive/olist_dim/dim_olist_customer/customer_city',
      parent: 'table:hive/olist_dim/dim_olist_customer/customer_state',
      remark: '城市归属州',
    }]);
    assert.deepEqual(parsed.model.design?.fieldAliases, [{
      field: 'table:hive/olist_dim/dim_olist_customer/customer_state',
      aliases: ['客户州', '收货州'],
      remark: '地域维度',
    }]);

    // 2.8 物理实现映射：仅持久字段 + 内存派生字段回填（不写 code）
    assert.deepEqual(parsed.model.design?.cleaningMappings, [
      {
        ruleCode: 'cln_order_is_valid',
        sourceTable: 'olist_ods.olist_orders',
        targetTable: 'dwd_olist_order_fact_d',
        targetLayer: 'dwd',
        meaning: '已取消订单标记为 0',
        exception: '派生异常置空',
        owner: '数据组',
      },
      {
        ruleCode: 'cln_city_trim',
        targetTable: 'dwd_olist_order_fact_d',
        targetLayer: 'dwd',
        meaning: '城市名称去空白并统一大小写',
        owner: '数据组',
      },
    ]);
    assert.deepEqual(parsed.model.design?.qualityMappings, [
      {
        ruleCode: 'q01_order_pk',
        ruleType: 'PRIMARY_KEY_UNIQUE',
        targetTable: 'dwd_olist_order_fact_d',
        targetField: 'order_id',
        severity: 'P0',
        handling: 'reject',
        trigger: 'periodic',
        acceptance: 'abnormal_cnt <= 0',
        meaning: '检查订单事实表 order_id 唯一',
        owner: '数据组',
      },
      {
        ruleCode: 'q02_metric_consistency',
        ruleType: 'METRIC_CONSISTENCY',
        targetTable: 'dws_olist_order_d',
        metricRef: 'olist_m01_gmv',
        severity: 'P1',
        handling: 'quarantine',
        trigger: 'on-load',
        acceptance: 'abnormal_cnt <= 0',
        meaning: '有效订单标记与指标口径一致',
        owner: '数据组',
      },
    ]);

    // 1.4 / 1.5 / 1.7
    assert.deepEqual(parsed.model.deliveryObjects, [{
      code: 'DLV_ORDER',
      name: '订单明细交付',
      fields: { grain: '订单明细行', materializes: 'olist_m01_gmv', audience: '运营', scene: '日报' },
    }]);
    assert.deepEqual(parsed.model.acceptanceItems, [{
      code: 'A01',
      name: '订单对账通过',
      fields: { criteria: 'abnormal_cnt <= 0' },
    }]);
    assert.deepEqual(parsed.model.openQuestions, [
      {
        code: 'Q01',
        question: '有效订单口径是否含取消订单？',
        category: 'trade',
        blocking: true,
        status: 'open',
        affects: ['olist_m01_gmv', 'olist_m02_item_revenue'],
      },
      {
        code: 'Q02',
        question: '时效是否 T+1？',
        category: 'other',
        blocking: false,
        status: 'resolved',
      },
    ]);

    // 解析模型不包含 extra / 身份字段
    assert.equal((parsed.model as unknown as Record<string, unknown>).extra, undefined);
    assert.equal((parsed.model.indicators[0] as unknown as Record<string, unknown>).extra, undefined);
  });

  test('转义 \\| 与 <br> 单元格还原后可逐字往返', () => {
    const model = fullModel();
    model.indicators[0]!.fields.definition = '平台|成交金额\n（含运费）';
    model.indicators[0]!.fields.remark = '备注含 | 管道\n第二行';
    model.cleaningRules[0]!.fields.meaning = '取消|退款订单\n标记为 0';
    const doc = project(model);
    const metricSection = doc.slice(sectionRange(doc, '2.2').start, sectionRange(doc, '2.2').end);
    assert.ok(metricSection.includes('平台\\|成交金额<br>（含运费）'), metricSection);
    const parsed = parseDesignDocModel(doc);
    assert.deepEqual(parsed.issues, []);
    assert.equal(parsed.model.indicators[0]!.fields.definition, '平台|成交金额\n（含运费）');
    assert.equal(parsed.model.indicators[0]!.fields.remark, '备注含 | 管道\n第二行');
    assert.equal(parsed.model.cleaningRules[0]!.fields.meaning, '取消|退款订单\n标记为 0');
    assert.equal(projectDesignDocModel(parsed.model, doc), doc);
  });
});

describe('设计文档反解析器：空模型骨架与占位符', () => {
  test('空模型骨架 → 解析无 error，各集合为空', () => {
    const empty: DesignDocModel = {
      schemaVersion: DESIGN_DOC_SCHEMA_VERSION,
      indicators: [],
      cleaningRules: [],
      qualityRules: [],
      acceptanceItems: [],
      deliveryObjects: [],
      openQuestions: [],
    };
    const doc = project(empty);
    assert.ok(!doc.includes('### 2.8 '), doc);
    assert.ok(doc.includes('### 2.2 指标定义'), doc);
    assert.ok(doc.includes('### 2.3 数据清洗'), doc);
    assert.ok(doc.includes('### 2.4 质检规则'), doc);
    const parsed = parseDesignDocModel(doc);
    assert.equal(parsed.layout, 'merged-v2');
    assert.deepEqual(parsed.issues, []);
    assert.deepEqual(parsed.model.indicators, []);
    assert.deepEqual(parsed.model.cleaningRules, []);
    assert.deepEqual(parsed.model.qualityRules, []);
    assert.deepEqual(parsed.model.acceptanceItems, []);
    assert.deepEqual(parsed.model.deliveryObjects, []);
    assert.deepEqual(parsed.model.openQuestions, []);
    assert.deepEqual(parsed.model.design, {
      layers: [],
      tableMappings: [],
      cleaningMappings: [],
      qualityMappings: [],
      valueDomains: [],
      metricDrills: [],
      fieldHierarchies: [],
      fieldAliases: [],
      tableRelations: [],
      metricTimeBindings: [],
    });
    assert.equal(projectDesignDocModel(parsed.model, doc), doc);
  });
});

describe('设计文档反解析器：2.2 扩展列（18 列）与来源表', () => {
  test('多来源 sourceSpec + 窗口派生 18 列 round-trip', () => {
    const model = fullModel();
    const spec = {
      combine: 'UNION_ALL',
      sources: [
        { table: 'olist_dwd.dwd_olist_order_fact_d' },
        { table: 'olist_dwd.dwd_olist_order_item_fact_d' },
      ],
    };
    model.indicators[0]!.fields.sourceTable = 'UNION_ALL(olist_dwd.dwd_olist_order_fact_d, olist_dwd.dwd_olist_order_item_fact_d)';
    model.indicators[0]!.fields.sourceSpec = JSON.stringify(spec);
    model.indicators[1]!.fields.derivation = 'WINDOW';
    model.indicators[1]!.fields.windowSpec = JSON.stringify({
      partitionBy: ['customer_id'],
      orderBy: ['order_date DESC'],
      frame: 'ROWS BETWEEN 6 PRECEDING AND CURRENT ROW',
    });
    const doc = project(model);
    const metricHeader = doc.split('\n').find(line => line.startsWith('| 指标编码 |'))!;
    assert.ok(metricHeader.endsWith('| 备注 | 时间字段 | 时间粒度 | 时间角色 | 必选过滤 | 时间备注 | 派生方式 | 窗口规格 |'), metricHeader);
    const parsed = parseDesignDocModel(doc);
    assert.deepEqual(parsed.issues, []);
    const m01 = parsed.model.indicators[0]!;
    assert.equal(m01.fields.sourceTable, 'UNION_ALL(olist_dwd.dwd_olist_order_fact_d, olist_dwd.dwd_olist_order_item_fact_d)');
    assert.deepEqual(JSON.parse(m01.fields.sourceSpec!), spec);
    assert.deepEqual(resolveMetricSourceSpec(m01.fields).consistencyErrors, []);
    assert.equal(m01.fields.derivation, 'SINGLE_AGG');
    const m02 = parsed.model.indicators[1]!;
    assert.equal(m02.fields.derivation, 'WINDOW');
    assert.deepEqual(JSON.parse(m02.fields.windowSpec!), {
      partitionBy: ['customer_id'],
      orderBy: ['order_date DESC'],
      frame: 'ROWS BETWEEN 6 PRECEDING AND CURRENT ROW',
    });
    assert.equal(projectDesignDocModel(parsed.model, doc), doc);
  });

  test('多来源元数据（branchFilter/timeField/drillableFields）引发 18 列，解析回 sourceTable + sourceSpec', () => {
    const model = fullModel();
    const spec = {
      combine: 'UNION_ALL',
      sources: [
        {
          table: 'olist_dwd.dwd_olist_order_fact_d',
          timeField: 'order_date',
          branchFilter: "status='paid,refunded'",
          drillableFields: ['olist_dim.dim_olist_customer.customer_state'],
        },
        { table: 'olist_dwd.dwd_olist_order_item_fact_d', timeField: 'order_date' },
      ],
    };
    model.indicators[0]!.fields.sourceTable = "UNION_ALL(olist_dwd.dwd_olist_order_fact_d{timeField=order_date;branchFilter=status='paid,refunded';drillableFields=olist_dim.dim_olist_customer.customer_state}, olist_dwd.dwd_olist_order_item_fact_d{timeField=order_date})";
    model.indicators[0]!.fields.sourceSpec = JSON.stringify(spec);
    const doc = project(model);
    const parsed = parseDesignDocModel(doc);
    assert.deepEqual(parsed.issues, []);
    const m01 = parsed.model.indicators[0]!;
    assert.equal(m01.fields.sourceTable, model.indicators[0]!.fields.sourceTable);
    assert.deepEqual(JSON.parse(m01.fields.sourceSpec!), spec);
    assert.deepEqual(resolveMetricSourceSpec(m01.fields).consistencyErrors, []);
    assert.equal(projectDesignDocModel(parsed.model, doc), doc);
  });

  test('单来源带元数据保持 16 列，解析回 sourceSpec 且 consistencyErrors 为空', () => {
    const model = fullModel();
    delete model.indicators[0]!.fields.aliases;
    model.indicators[0]!.fields.sourceTable = "olist_dwd.dwd_olist_order_fact_d{timeField=order_date;branchFilter=status='paid'}";
    const doc = project(model);
    const metricHeader = doc.split('\n').find(line => line.startsWith('| 指标编码 |'))!;
    assert.ok(metricHeader.endsWith('| 负责人 | 备注 | 时间字段 | 时间粒度 | 时间角色 | 必选过滤 | 时间备注 |'), metricHeader);
    const parsed = parseDesignDocModel(doc);
    assert.deepEqual(parsed.issues, []);
    const m01 = parsed.model.indicators[0]!;
    assert.equal(m01.fields.sourceTable, "olist_dwd.dwd_olist_order_fact_d{timeField=order_date;branchFilter=status='paid'}");
    assert.deepEqual(JSON.parse(m01.fields.sourceSpec!), {
      combine: 'SINGLE',
      sources: [{
        table: 'olist_dwd.dwd_olist_order_fact_d',
        timeField: 'order_date',
        branchFilter: "status='paid'",
      }],
    });
    assert.deepEqual(resolveMetricSourceSpec(m01.fields).consistencyErrors, []);
    assert.equal(projectDesignDocModel(parsed.model, doc), doc);
  });
});

describe('设计文档反解析器：2.1 物理表映射与粒度词典', () => {
  test('物理表 库.表 拆分、列表拆分、按层序+表名排序且投影幂等', () => {
    const model = fullModel();
    // 故意打乱输入顺序，投影与解析都应输出层序 + 表名字典序
    model.design!.tableMappings = [
      model.design!.tableMappings![2]!,
      model.design!.tableMappings![1]!,
      model.design!.tableMappings![0]!,
    ];
    const doc = project(model);
    const section = doc.slice(sectionRange(doc, '2.1').start, sectionRange(doc, '2.1').end);
    const dwdIndex = section.indexOf('| TM_DWD_ORDER |');
    const dwsIndex = section.indexOf('| TM_DWS_ORDER |');
    const dimIndex = section.indexOf('| TM_DIM_CUSTOMER |');
    assert.ok(dwdIndex >= 0 && dwsIndex > dwdIndex && dimIndex > dwsIndex, section);
    const parsed = parseDesignDocModel(doc);
    assert.deepEqual(parsed.issues, []);
    const mappings = parsed.model.design?.tableMappings ?? [];
    assert.deepEqual(mappings.map(item => item.code), ['TM_DWD_ORDER', 'TM_DWS_ORDER', 'TM_DIM_CUSTOMER']);
    const dws = mappings.find(item => item.code === 'TM_DWS_ORDER')!;
    assert.equal(dws.database, 'olist_dws');
    assert.equal(dws.table, 'dws_olist_order_d');
    assert.equal(dws.engine, 'hive');
    assert.equal(dws.grain, '下单日');
    assert.deepEqual(dws.materializes, ['olist_m01_gmv', 'olist_m02_item_revenue']);
    assert.deepEqual(dws.sources, ['olist_dwd.dwd_olist_order_fact_d']);
    const dim = mappings.find(item => item.code === 'TM_DIM_CUSTOMER')!;
    assert.equal(dim.deliveryCode, undefined);
    assert.equal(dim.grain, undefined);
    assert.deepEqual(dim.materializes, []);
    assert.equal(projectDesignDocModel(parsed.model, doc), doc);
    assert.equal(projectDesignDocModel(parsed.model, project(parsed.model)), project(parsed.model));
  });

  test('粒度词典解析；非法 JSON/结构报 E_DESIGN_DOC_GRAIN_VOCAB_INVALID（带行号）', () => {
    const doc = project(fullModel());
    const parsed = parseDesignDocModel(doc);
    assert.deepEqual(parsed.model.design?.grainVocabulary, fullModel().design?.grainVocabulary);
    assert.ok(doc.includes('#### 粒度词典'), doc);

    const brokenJson = doc.replace(/```json\n[\s\S]*?```/, '```json\n{\n  "entities": [\n```');
    const brokenLines = doc.split('\n');
    const jsonStartLine = brokenLines.findIndex(line => line.trim() === '```json') + 2;
    const issueJson = parseDesignDocModel(brokenJson).issues.find(item => item.code === E_DESIGN_DOC_GRAIN_VOCAB_INVALID);
    assert.ok(issueJson, JSON.stringify(parseDesignDocModel(brokenJson).issues));
    assert.equal(issueJson!.severity, 'error');
    assert.equal(issueJson!.section, '2.1');
    assert.equal(issueJson!.line, jsonStartLine);

    const brokenShape = doc.replace(/```json\n[\s\S]*?```/, '```json\n{ "entities": "not-array" }\n```');
    const issueShape = parseDesignDocModel(brokenShape).issues.find(item => item.code === E_DESIGN_DOC_GRAIN_VOCAB_INVALID);
    assert.ok(issueShape, JSON.stringify(parseDesignDocModel(brokenShape).issues));
    assert.equal(issueShape!.severity, 'error');
    assert.equal(issueShape!.section, '2.1');
    assert.equal(typeof issueShape!.line, 'number');
  });

  test('无映射时输出（暂无物理表映射）→ 解析为空', () => {
    const model = fullModel();
    model.design!.tableMappings = [];
    model.design!.metricDrills = [];
    const doc = project(model);
    const section = doc.slice(sectionRange(doc, '2.1').start, sectionRange(doc, '2.1').end);
    assert.ok(section.includes('（暂无物理表映射）'), section);
    const parsed = parseDesignDocModel(doc);
    assert.deepEqual(parsed.issues, []);
    assert.deepEqual(parsed.model.design?.tableMappings, []);
    assert.equal(parsed.model.design?.layers?.length, 4);
  });
});

describe('设计文档反解析器：2.2/2.3/2.4 物理实现列', () => {
  test('派生字段回填与 round-trip', () => {
    const doc = project(fullModel());
    const section23 = doc.slice(sectionRange(doc, '2.3').start, sectionRange(doc, '2.3').end);
    const section24 = doc.slice(sectionRange(doc, '2.4').start, sectionRange(doc, '2.4').end);
    assert.ok(section23.includes('| 规则编码 | 规则名称 | 业务含义 | 异常处理说明 | 负责人 | 备注 | 源表 | 目标表 | 动作 | 目标 | 版本 | 参数 |'), section23);
    assert.ok(section24.includes('| 规则编码 | 规则名称 | 业务含义 | 严重级别 | 处置动作 | 触发方式 | 验收标准 | metricRef | 负责人 | 备注 | 规则类型 | 目标表 | 目标字段 | 参数 |'), section24);
    assert.ok(!doc.includes('### 2.8 '), doc);
    const parsed = parseDesignDocModel(doc);
    assert.deepEqual(parsed.issues, []);
    const cleaning = parsed.model.design?.cleaningMappings ?? [];
    assert.deepEqual(cleaning.map(item => item.ruleCode), ['cln_order_is_valid', 'cln_city_trim']);
    assert.equal(cleaning[0]!.targetLayer, 'dwd');
    assert.equal(cleaning[0]!.meaning, '已取消订单标记为 0');
    assert.equal(cleaning[0]!.exception, '派生异常置空');
    assert.equal(cleaning[0]!.owner, '数据组');
    assert.equal(cleaning[1]!.sourceTable, undefined);
    const quality = parsed.model.design?.qualityMappings ?? [];
    assert.equal(quality[0]!.metricRef, undefined);
    assert.equal(quality[0]!.severity, 'P0');
    assert.equal(quality[1]!.metricRef, 'olist_m01_gmv');
    assert.equal(quality[1]!.severity, 'P1');
    assert.equal(quality[1]!.handling, 'quarantine');
    assert.equal(quality[1]!.trigger, 'on-load');
    assert.equal(quality[1]!.acceptance, 'abnormal_cnt <= 0');
    assert.equal(quality[1]!.targetField, undefined);
    assert.equal(projectDesignDocModel(parsed.model, doc), doc);
  });

  test('修改 2.3/2.4 行物理实现列后解析回对应映射', () => {
    const doc = project(fullModel());
    const section23 = doc.slice(sectionRange(doc, '2.3').start, sectionRange(doc, '2.3').end);
    const cleaningRow = section23.split('\n').find(line => line.startsWith('| cln_order_is_valid |'))!;
    const updatedCleaning = cleaningRow.replace('| dwd_olist_order_fact_d |  |  |  |  |', '| dwd_olist_order_fact_d | derive-field | is_valid | v1 | {"flag":1} |');
    const cleaningDoc = replaceInSection(doc, '2.3', cleaningRow, updatedCleaning);
    const cleaningParsed = parseDesignDocModel(cleaningDoc);
    assert.deepEqual(cleaningParsed.issues, []);
    const cleaning = cleaningParsed.model.design?.cleaningMappings?.find(item => item.ruleCode === 'cln_order_is_valid')!;
    assert.equal(cleaning.action, 'derive-field');
    assert.equal(cleaning.target, 'is_valid');
    assert.equal(cleaning.version, 'v1');
    assert.equal(cleaning.params, '{"flag":1}');

    const section24 = cleaningDoc.slice(sectionRange(cleaningDoc, '2.4').start, sectionRange(cleaningDoc, '2.4').end);
    const qualityRow = section24.split('\n').find(line => line.startsWith('| q01_order_pk |'))!;
    const updatedQuality = qualityRow.replace('| order_id |  |', '| order_id | {"key":["order_id"]} |');
    const qualityDoc = replaceInSection(cleaningDoc, '2.4', qualityRow, updatedQuality);
    const qualityParsed = parseDesignDocModel(qualityDoc);
    assert.deepEqual(qualityParsed.issues, []);
    const quality = qualityParsed.model.design?.qualityMappings?.find(item => item.ruleCode === 'q01_order_pk')!;
    assert.equal(quality.ruleType, 'PRIMARY_KEY_UNIQUE');
    assert.equal(quality.targetField, 'order_id');
    assert.equal(quality.params, '{"key":["order_id"]}');
  });

  test('2.3/2.4 重复 ruleCode 报 E_DESIGN_DOC_DUPLICATE 并保留首条', () => {
    const doc = project(fullModel());
    const section23 = doc.slice(sectionRange(doc, '2.3').start, sectionRange(doc, '2.3').end);
    const cleaningRow = section23.split('\n').find(line => line.startsWith('| cln_order_is_valid |'))!;
    const duplicateCleaning = replaceInSection(doc, '2.3', cleaningRow, `${cleaningRow}\n${cleaningRow}`);
    const parsedCleaning = parseDesignDocModel(duplicateCleaning);
    const cleaningIssue = parsedCleaning.issues.find(item => item.code === E_DESIGN_DOC_DUPLICATE);
    assert.ok(cleaningIssue, JSON.stringify(parsedCleaning.issues));
    assert.equal(cleaningIssue!.severity, 'error');
    assert.equal(cleaningIssue!.section, '2.3');
    assert.equal(cleaningIssue!.line, lineNumberOf(duplicateCleaning, cleaningRow) + 1);
    assert.equal(parsedCleaning.model.cleaningRules.length, 2);
    assert.deepEqual(parsedCleaning.model.design?.cleaningMappings?.map(item => item.ruleCode), ['cln_order_is_valid', 'cln_city_trim']);

    const section24 = doc.slice(sectionRange(doc, '2.4').start, sectionRange(doc, '2.4').end);
    const qualityRow = section24.split('\n').find(line => line.startsWith('| q01_order_pk |'))!;
    const duplicateQuality = replaceInSection(doc, '2.4', qualityRow, `${qualityRow}\n${qualityRow}`);
    const parsedQuality = parseDesignDocModel(duplicateQuality);
    const qualityIssue = parsedQuality.issues.find(item => item.code === E_DESIGN_DOC_DUPLICATE);
    assert.ok(qualityIssue, JSON.stringify(parsedQuality.issues));
    assert.equal(qualityIssue!.severity, 'error');
    assert.equal(qualityIssue!.section, '2.4');
    assert.equal(qualityIssue!.line, lineNumberOf(duplicateQuality, qualityRow) + 1);
    assert.equal(parsedQuality.model.qualityRules.length, 2);
  });

  test('2.2 时间绑定列、2.3/2.4 物理实现列与 2.1 表间关联 round-trip', () => {
    const model = fullModel();
    model.design!.cleaningMappings = [{
      ruleCode: 'cln_order_is_valid',
      sourceTable: 'olist_ods.olist_orders',
      targetTable: 'dwd_olist_order_fact_d',
      action: 'derive-field',
      target: 'is_valid',
      version: 'v2',
      params: '{"flag":1}',
    }];
    model.design!.qualityMappings = [{
      ruleCode: 'q01_order_pk',
      ruleType: 'PRIMARY_KEY_UNIQUE',
      targetTable: 'dwd_olist_order_fact_d',
      targetField: 'order_id',
      params: '{"key":["order_id"]}',
    }];
    model.design!.metricTimeBindings = [{
      metricCode: 'olist_m01_gmv',
      field: 'order_purchase_timestamp',
      grain: 'day',
      role: 'order',
      requiredFilter: false,
      remark: '下单时间',
    }];
    model.design!.tableRelations = [{
      code: 'REL_1',
      leftTable: 'olist_dwd.dwd_olist_order_fact_d',
      leftFields: ['customer_id'],
      rightTable: 'olist_dim.dim_olist_customer',
      rightFields: ['customer_id'],
      cardinality: 'N:1',
      remark: '关联客户',
    }];
    const doc = project(model);
    const section22 = doc.slice(sectionRange(doc, '2.2').start, sectionRange(doc, '2.2').end);
    assert.ok(section22.includes('| 时间字段 | 时间粒度 | 时间角色 | 必选过滤 | 时间备注 |'), section22);
    const section23 = doc.slice(sectionRange(doc, '2.3').start, sectionRange(doc, '2.3').end);
    assert.ok(section23.includes('| 源表 | 目标表 | 动作 | 目标 | 版本 | 参数 |'), section23);
    const section24 = doc.slice(sectionRange(doc, '2.4').start, sectionRange(doc, '2.4').end);
    assert.ok(section24.includes('| 规则类型 | 目标表 | 目标字段 | 参数 |'), section24);
    const section21 = doc.slice(sectionRange(doc, '2.1').start, sectionRange(doc, '2.1').end);
    assert.ok(section21.includes('#### 表间关联'), section21);
    const parsed = parseDesignDocModel(doc);
    assert.deepEqual(parsed.issues, []);
    const cleaning = parsed.model.design?.cleaningMappings?.[0]!;
    assert.equal(cleaning.action, 'derive-field');
    assert.equal(cleaning.target, 'is_valid');
    assert.equal(cleaning.version, 'v2');
    assert.equal(cleaning.params, '{"flag":1}');
    const quality = parsed.model.design?.qualityMappings?.[0]!;
    assert.equal(quality.params, '{"key":["order_id"]}');
    assert.deepEqual(parsed.model.design?.metricTimeBindings, model.design!.metricTimeBindings);
    assert.deepEqual(parsed.model.design?.tableRelations, model.design!.tableRelations);
    assert.equal(projectDesignDocModel(parsed.model, doc), doc);
  });
});

describe('设计文档反解析器：2.5 值域约束与字段引用 canonical 化', () => {
  test('source 与 values/sourceTable 互斥冲突报 E_DESIGN_DOC_CELL_INVALID', () => {
    const doc = project(fullModel());
    const referenceRow = '| city_code | 城市编码 | string | 引用表 |  | olist_dim.dim_city(code_col=city_code; label_col=city_name; parent_col=province_code) | olist_dim.dim_olist_customer.customer_city | 维表约 300 行 |';
    const valuesConflict = replaceInSection(doc, '2.5', referenceRow, referenceRow.replace('| 引用表 |  |', '| 引用表 | A=甲 |'));
    const valuesParsed = parseDesignDocModel(valuesConflict);
    const valuesIssue = valuesParsed.issues.find(item => item.code === E_DESIGN_DOC_CELL_INVALID && item.field === 'values');
    assert.ok(valuesIssue, JSON.stringify(valuesParsed.issues));
    assert.equal(valuesIssue!.severity, 'error');
    assert.equal(valuesIssue!.section, '2.5');
    assert.equal(valuesIssue!.line, lineNumberOf(valuesConflict, referenceRow.replace('| 引用表 |  |', '| 引用表 | A=甲 |')));

    const inlineRow = '| order_status | 订单状态 | string | 内嵌枚举 | INIT=待支付（序号:10）；PAID=已支付 |  | olist_dwd.dwd_olist_order_fact_d.order_status | 订单状态码表 |';
    const tableConflict = replaceInSection(doc, '2.5', inlineRow, inlineRow.replace('|  | olist_dwd', '| olist_dim.dim_city(code_col=city_code; label_col=city_name) | olist_dwd'));
    const tableParsed = parseDesignDocModel(tableConflict);
    const tableIssue = tableParsed.issues.find(item => item.code === E_DESIGN_DOC_CELL_INVALID && item.field === 'sourceTable');
    assert.ok(tableIssue, JSON.stringify(tableParsed.issues));
    assert.equal(tableIssue!.section, '2.5');
    assert.equal(tableIssue!.line, lineNumberOf(tableConflict, inlineRow.replace('|  | olist_dwd', '| olist_dim.dim_city(code_col=city_code; label_col=city_name) | olist_dwd')));
  });

  test('非法枚举条目（缺 = / 非法序号）报 E_DESIGN_DOC_CELL_INVALID', () => {
    const doc = project(fullModel());
    const noEquals = doc.replace('PAID=已支付', 'PAID已支付');
    const parsedNoEquals = parseDesignDocModel(noEquals);
    const issue = parsedNoEquals.issues.find(item => item.code === E_DESIGN_DOC_CELL_INVALID && item.field === 'values');
    assert.ok(issue, JSON.stringify(parsedNoEquals.issues));
    assert.equal(issue!.severity, 'error');
    assert.equal(issue!.section, '2.5');
    assert.equal(issue!.line, lineNumberOf(noEquals, 'PAID已支付'));
    assert.deepEqual(parsedNoEquals.model.design?.valueDomains?.find(item => item.name === 'order_status')?.values, [
      { code: 'INIT', label: '待支付', ordinal: 10 },
    ]);

    const badOrdinal = doc.replace('PAID=已支付', 'PAID=已支付（序号:x）');
    const parsedBadOrdinal = parseDesignDocModel(badOrdinal);
    const ordinalIssue = parsedBadOrdinal.issues.find(item => item.code === E_DESIGN_DOC_CELL_INVALID && item.field === 'values');
    assert.ok(ordinalIssue, JSON.stringify(parsedBadOrdinal.issues));
    assert.equal(ordinalIssue!.line, lineNumberOf(badOrdinal, 'PAID=已支付（序号:x）'));
  });

  test('usedBy/2.6/2.7 三段式按 2.1 engine 转 canonical（缺省 hive），canonical 原样保留', () => {
    const model = fullModel();
    // 2.1 映射引擎改为 trino：引用该表的字段引用应 canonical 化为 trino
    const dimMapping = model.design!.tableMappings!.find(item => item.code === 'TM_DIM_CUSTOMER')!;
    dimMapping.engine = 'trino';
    model.design!.metricDrills = [{
      metricCode: 'olist_m01_gmv',
      sliceableBy: [
        'table:trino/olist_dim/dim_olist_customer/customer_state',
        'table:trino/olist_dim/dim_olist_customer/customer_city',
      ],
    }];
    model.design!.valueDomains![0]!.usedBy = ['table:trino/olist_dim/dim_olist_customer/customer_city'];
    model.design!.fieldHierarchies = [{
      child: 'table:trino/olist_dim/dim_olist_customer/customer_city',
      parent: 'table:trino/olist_dim/dim_olist_customer/customer_state',
      remark: '城市归属州',
    }];
    model.design!.fieldAliases = [
      {
        field: 'table:trino/olist_dim/dim_olist_customer/customer_state',
        aliases: ['客户州', '收货州'],
        remark: '地域维度',
      },
      {
        field: 'olist_dim.dim_unmapped.city_name',
        aliases: ['城市名称'],
      },
    ];
    const doc = project(model);
    const parsed = parseDesignDocModel(doc);
    assert.deepEqual(parsed.issues, []);
    assert.deepEqual(parsed.model.design?.metricDrills, model.design?.metricDrills);
    assert.deepEqual(parsed.model.design?.valueDomains?.find(item => item.name === 'city_code')?.usedBy, [
      'table:trino/olist_dim/dim_olist_customer/customer_city',
    ]);
    assert.deepEqual(parsed.model.design?.fieldHierarchies, model.design?.fieldHierarchies);
    const aliases = parsed.model.design?.fieldAliases ?? [];
    assert.equal(aliases.find(item => item.aliases[0] === '城市名称')?.field, 'table:hive/olist_dim/dim_unmapped/city_name');
    assert.equal(projectDesignDocModel(parsed.model, doc), doc);

    // 文档单元格直接写 canonical ID 时原样保留
    const canonicalDoc = replaceInSection(
      doc,
      '2.6',
      'olist_dim.dim_olist_customer.customer_city',
      'table:trino/olist_dim/dim_olist_customer/customer_city',
    );
    const canonicalParsed = parseDesignDocModel(canonicalDoc);
    assert.equal(canonicalParsed.model.design?.fieldHierarchies?.[0]?.child, 'table:trino/olist_dim/dim_olist_customer/customer_city');
  });
});

describe('设计文档反解析器：1.4 / 1.5 特殊字符、空括号与缺省键', () => {
  test('特殊字符/空括号/缺省键解析并 round-trip', () => {
    const model = fullModel();
    model.deliveryObjects = [
      { code: 'D01', name: '销售（含出口）总览', fields: { grain: '下单日' } },
      { code: 'D02', name: '经营总览（）', fields: {} },
      { code: 'D03', name: '客户总览', fields: { audience: '运营', scene: '日报' } },
      { code: 'D04', name: '收入|利润：口径；说明', fields: { grain: '订单=明细', materializes: 'olist_m01_gmv' } },
    ];
    model.acceptanceItems = [
      { code: 'A01', name: '验收：一期；含特别字符', fields: { criteria: 'abnormal_cnt <= 0' } },
      { code: 'A02', name: '验收（）', fields: {} },
      { code: 'A03', name: '对账|通过', fields: { criteria: 'pass_rate >= 99.9%' } },
    ];
    const doc = project(model);
    const usageSection = doc.slice(sectionRange(doc, '1.4').start, sectionRange(doc, '1.4').end);
    assert.ok(usageSection.includes('- D01：销售（含出口）总览（粒度=下单日）'), usageSection);
    assert.ok(usageSection.includes('- D02：经营总览（）'), usageSection);
    assert.ok(usageSection.includes('- D03：客户总览（面向=运营；场景=日报）'), usageSection);
    const acceptanceSection = doc.slice(sectionRange(doc, '1.5').start, sectionRange(doc, '1.5').end);
    assert.ok(acceptanceSection.includes('- A02：验收（）'), acceptanceSection);

    const parsed = parseDesignDocModel(doc);
    assert.deepEqual(parsed.issues, []);
    assert.deepEqual(parsed.model.deliveryObjects, model.deliveryObjects);
    assert.deepEqual(parsed.model.acceptanceItems, model.acceptanceItems);
    assert.equal(projectDesignDocModel(parsed.model, doc), doc);
  });

  test('无法解析的 1.4 条目/未知属性键/无法配对括号/缺冒号报 E_DESIGN_DOC_ENTRY_INVALID', () => {
    const doc = project(fullModel());
    const append = (line: string): string => replaceInSection(
      doc,
      '1.4',
      '- DLV_ORDER：订单明细交付（粒度=订单明细行；承载指标=olist_m01_gmv；面向=运营；场景=日报）',
      `- DLV_ORDER：订单明细交付（粒度=订单明细行；承载指标=olist_m01_gmv；面向=运营；场景=日报）\n${line}`,
    );
    const cases = [
      '- 没有冒号的条目',
      '- D99：未知键条目（未知=值）',
      '- D98：括号无法配对（粒度=下单日',
      '不是列表行',
    ];
    for (const line of cases) {
      const broken = append(line);
      const parsed = parseDesignDocModel(broken);
      const issue = parsed.issues.find(item => item.code === E_DESIGN_DOC_ENTRY_INVALID);
      assert.ok(issue, `${line}: ${JSON.stringify(parsed.issues)}`);
      assert.equal(issue!.severity, 'error');
      assert.equal(issue!.section, '1.4');
      assert.equal(issue!.line, lineNumberOf(broken, line));
    }
  });
});

describe('设计文档反解析器：容错与诊断定位', () => {
  test('破坏列头 / 行数不符 / 删除 2.4 章节 / 旧 2.8 章节 → 精确 section/line issue 且不抛异常', () => {
    const doc = project(fullModel());

    const brokenHeader = replaceInSection(doc, '2.2', '| 指标编码 |', '| 指标码 |');
    const headerParsed = parseDesignDocModel(brokenHeader);
    const headerIssue = headerParsed.issues.find(item => item.code === E_DESIGN_DOC_TABLE_HEADER_INVALID);
    assert.ok(headerIssue, JSON.stringify(headerParsed.issues));
    assert.equal(headerIssue!.severity, 'error');
    assert.equal(headerIssue!.section, '2.2');
    assert.equal(headerIssue!.line, lineNumberOf(brokenHeader, '| 指标码 |'));
    assert.deepEqual(headerParsed.model.indicators, []);

    const row = '| cln_order_is_valid | 有效订单标记派生 | 已取消订单标记为 0 | 派生异常置空 | 数据组 | 有效订单标记 | olist_ods.olist_orders | dwd_olist_order_fact_d |  |  |  |  |';
    const brokenRow = replaceInSection(doc, '2.3', row, '| cln_order_is_valid | 有效订单标记派生 |');
    const rowParsed = parseDesignDocModel(brokenRow);
    const rowIssue = rowParsed.issues.find(item => item.code === E_DESIGN_DOC_TABLE_ROW_INVALID);
    assert.ok(rowIssue, JSON.stringify(rowParsed.issues));
    assert.equal(rowIssue!.severity, 'error');
    assert.equal(rowIssue!.section, '2.3');
    assert.equal(rowIssue!.line, lineNumberOf(brokenRow, '| cln_order_is_valid | 有效订单标记派生 |'));
    assert.deepEqual(rowParsed.model.cleaningRules.map(item => item.code), ['cln_city_trim']);

    const sectionStart = doc.indexOf('### 2.4 质检规则');
    const nextSection = doc.indexOf('\n### 2.5 ', sectionStart);
    const without24 = doc.slice(0, sectionStart) + doc.slice(nextSection + 1);
    const missingParsed = parseDesignDocModel(without24);
    const missingIssue = missingParsed.issues.find(item => item.code === E_DESIGN_DOC_SECTION_MISSING);
    assert.ok(missingIssue, JSON.stringify(missingParsed.issues));
    assert.equal(missingIssue!.severity, 'error');
    assert.equal(missingIssue!.section, '2.4');
    assert.equal(missingIssue!.line, undefined);
    assert.equal(missingParsed.layout, 'merged-v2');
    assert.deepEqual(missingParsed.model.qualityRules, []);
    assert.deepEqual(missingParsed.model.design?.qualityMappings, []);

    // 旧 2.8 章节不再属于大纲：作为未知章节 warning 忽略，不影响其余章节解析
    const with28 = `${doc.trimEnd()}\n\n### 2.8 物理实现映射\n\n内容\n`;
    const parsed28 = parseDesignDocModel(with28);
    assert.ok(parsed28.issues.some(item => item.code === E_DESIGN_DOC_SECTION_UNKNOWN && item.section === '2.8'));

    // 其余章节正常解析
    assert.equal(parsed28.model.indicators.length, 2);
  });

  test('legacy marker / merged-v1 章节 / 9 章旧布局 → layout=legacy + E_DESIGN_DOC_LAYOUT_LEGACY', () => {
    const doc = project(fullModel());
    const legacyMarker = doc.replace('<!-- DATAFORGE_DOC_FORMAT: merged-v2 -->', '<!-- DATAFORGE_DOC_FORMAT: merged-v1 -->');
    const markerParsed = parseDesignDocModel(legacyMarker);
    assert.equal(markerParsed.layout, 'legacy');
    const markerIssue = markerParsed.issues.find(item => item.code === E_DESIGN_DOC_LAYOUT_LEGACY);
    assert.ok(markerIssue, JSON.stringify(markerParsed.issues));
    assert.equal(markerIssue!.severity, 'error');
    assert.equal(markerIssue!.line, lineNumberOf(legacyMarker, '<!-- DATAFORGE_DOC_FORMAT: merged-v1 -->'));
    assert.deepEqual(markerParsed.model.indicators, []);
    assert.deepEqual(markerParsed.model.design?.tableMappings, []);

    const legacyHeadingDoc = [
      '# DW 需求与数仓设计文档',
      '',
      '## 1. 分析需求',
      '',
      '### 1.4 指标定义',
      '',
      '| 指标名称 | 业务含义 |',
      '| --- | --- |',
      '',
      '## 2. 数仓设计',
      '',
      '### 2.1 数仓分层',
      '',
      '（待设计轮定义）',
    ].join('\n');
    const headingParsed = parseDesignDocModel(legacyHeadingDoc);
    assert.equal(headingParsed.layout, 'legacy');
    assert.ok(headingParsed.issues.some(item => item.code === E_DESIGN_DOC_LAYOUT_LEGACY));

    const nineChapterDoc = '# 设计文档\n\n## 1. 文档信息\n\n信息\n\n## 5. 指标定义\n\n指标\n\n## 9. 交付计划与验收标准\n\n验收\n';
    const nineParsed = parseDesignDocModel(nineChapterDoc);
    assert.equal(nineParsed.layout, 'legacy');
    assert.ok(nineParsed.issues.some(item => item.code === E_DESIGN_DOC_LAYOUT_LEGACY && item.severity === 'error'));
  });

  test('未知布局 → layout=unknown + E_DESIGN_DOC_LAYOUT_UNKNOWN', () => {
    const parsed = parseDesignDocModel('# 随便一个文档\n\n没有固定章节。\n');
    assert.equal(parsed.layout, 'unknown');
    const issue = parsed.issues.find(item => item.code === E_DESIGN_DOC_LAYOUT_UNKNOWN);
    assert.ok(issue, JSON.stringify(parsed.issues));
    assert.equal(issue!.severity, 'error');
    assert.equal(issue!.line, 1);
    assert.deepEqual(parsed.model.indicators, []);
    assert.deepEqual(parsed.model.design?.layers, []);
  });

  test('未知章节 warning、标题不一致 warning、重复 code error（保留首条）', () => {
    const doc = project(fullModel());
    const withUnknown = `${doc.trimEnd()}\n\n### 2.9 未知章节\n\n内容\n`;
    const unknownParsed = parseDesignDocModel(withUnknown);
    const unknownIssue = unknownParsed.issues.find(item => item.code === E_DESIGN_DOC_SECTION_UNKNOWN);
    assert.ok(unknownIssue, JSON.stringify(unknownParsed.issues));
    assert.equal(unknownIssue!.severity, 'warning');
    assert.equal(unknownIssue!.section, '2.9');
    assert.equal(unknownIssue!.line, lineNumberOf(withUnknown, '### 2.9 未知章节'));

    const mismatched = doc.replace('### 2.2 指标定义', '### 2.2 指标');
    const mismatchParsed = parseDesignDocModel(mismatched);
    const mismatchIssue = mismatchParsed.issues.find(item => item.code === E_DESIGN_DOC_SECTION_TITLE_MISMATCH);
    assert.ok(mismatchIssue, JSON.stringify(mismatchParsed.issues));
    assert.equal(mismatchIssue!.severity, 'warning');
    assert.equal(mismatchIssue!.section, '2.2');
    assert.equal(mismatchIssue!.line, lineNumberOf(mismatched, '### 2.2 指标'));

    const row = '| olist_m02_item_revenue | 商品销售额 |  |  | 商品成交金额合计 | 元 | 订单商品行 | olist_dwd.dwd_olist_order_fact_d | olist_dws.dws_olist_order_d | additive |  |  |  |  |  | 商品销售额备注 |  |  |  |  |  |';
    const duplicated = replaceInSection(doc, '2.2', row, `${row}\n${row}`);
    const dupParsed = parseDesignDocModel(duplicated);
    const dupIssue = dupParsed.issues.find(item => item.code === E_DESIGN_DOC_DUPLICATE);
    assert.ok(dupIssue, JSON.stringify(dupParsed.issues));
    assert.equal(dupIssue!.severity, 'error');
    assert.equal(dupIssue!.section, '2.2');
    assert.equal(dupIssue!.line, lineNumberOf(duplicated, row) + 1);
    assert.equal(dupParsed.model.indicators.length, 2);
  });
});

describe('设计文档反解析器：hydrateDesignMappingDerivations 纯函数', () => {
  test('按 2.1/2.3/2.4 回填映射派生字段，不写 code，返回新模型', () => {
    const model = fullModel();
    model.design!.cleaningMappings = [{
      ruleCode: 'cln_order_is_valid',
      sourceTable: 'olist_ods.olist_orders',
      targetTable: 'dwd_olist_order_fact_d',
    }];
    model.design!.qualityMappings = [{
      ruleCode: 'q01_order_pk',
      ruleType: 'PRIMARY_KEY_UNIQUE',
      targetTable: 'dwd_olist_order_fact_d',
      targetField: 'order_id',
    }];
    const hydrated = hydrateDesignMappingDerivations(model);
    assert.notEqual(hydrated, model);
    assert.deepEqual(hydrated.design?.cleaningMappings, [{
      ruleCode: 'cln_order_is_valid',
      sourceTable: 'olist_ods.olist_orders',
      targetTable: 'dwd_olist_order_fact_d',
      targetLayer: 'dwd',
      meaning: '已取消订单标记为 0',
      exception: '派生异常置空',
      owner: '数据组',
    }]);
    assert.deepEqual(hydrated.design?.qualityMappings, [{
      ruleCode: 'q01_order_pk',
      ruleType: 'PRIMARY_KEY_UNIQUE',
      targetTable: 'dwd_olist_order_fact_d',
      targetField: 'order_id',
      severity: 'P0',
      handling: 'reject',
      trigger: 'periodic',
      acceptance: 'abnormal_cnt <= 0',
      meaning: '检查订单事实表 order_id 唯一',
      owner: '数据组',
    }]);
    assert.equal((hydrated.design!.cleaningMappings![0] as unknown as Record<string, unknown>).code, undefined);
    // 输入模型未被就地修改
    assert.deepEqual(model.design?.cleaningMappings?.[0], {
      ruleCode: 'cln_order_is_valid',
      sourceTable: 'olist_ods.olist_orders',
      targetTable: 'dwd_olist_order_fact_d',
    });
  });
});

// 保留对空错误码的显式引用，确保导出稳定。
test('parse issue code 常量导出稳定', () => {
  assert.equal(E_DESIGN_DOC_TABLE_HEADER_INVALID, 'E_DESIGN_DOC_TABLE_HEADER_INVALID');
  assert.equal(E_DESIGN_DOC_LAYOUT_LEGACY, 'E_DESIGN_DOC_LAYOUT_LEGACY');
  assert.equal(E_DESIGN_DOC_LAYOUT_UNKNOWN, 'E_DESIGN_DOC_LAYOUT_UNKNOWN');
  assert.equal(E_DESIGN_DOC_CELL_INVALID, 'E_DESIGN_DOC_CELL_INVALID');
  assert.ok(errorCodes(project(fullModel())).length === 0);
});
