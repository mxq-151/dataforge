import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  BACKEND_TO_LOCAL_CODE,
  DESIGN_DOC_SCHEMA_VERSION,
  LOCAL_TO_BACKEND_CODE,
  backendCodeForLocalIssue,
  buildDesignDocProposalPlan,
  createDocumentFromDesignDocModel,
  formatMetricSourceTable,
  mapBackendDiagnosticsToLocalIssues,
  parseMetricSourceSpecField,
  projectDesignDocModel,
  resolveLocalIssueCode,
  resolveMetricSourceSpec,
  validateMetricSourceTable,
  warehouseDesignSpecIssues,
  type DesignDocItem,
  type DesignDocModel,
  type ProposalRuleValidation,
} from '@dataforge/contracts';

function metric(overrides: Partial<DesignDocItem> = {}, fields: Record<string, string> = {}): DesignDocItem {
  return {
    code: 'm01_gmv',
    name: 'GMV',
    proposedId: 'metric:m01_gmv',
    fields: {
      remark: 'GMV 备注',
      grain: '订单',
      metricGrain: '订单',
      definition: '有效订单成交金额之和',
      unit: '元',
      sourceTable: 'olist_dwd.dwd_order',
      targetTable: 'olist_dws.dws_order_d',
      additivity: 'additive',
      direction: 'higher_better',
      rounding: '2',
      owner: '数据组',
      caliberVersion: 'v1',
      ...fields,
    },
    ...overrides,
  };
}

function model(indicators?: DesignDocItem[], designOverrides: Record<string, unknown> = {}): DesignDocModel {
  const activeIndicators = indicators ?? [metric()];
  return {
    schemaVersion: DESIGN_DOC_SCHEMA_VERSION,
    documentHash: 'a'.repeat(64),
    indicators: activeIndicators,
    cleaningRules: [{
      code: 'cln_a',
      name: '金额清洗',
      proposedId: 'cleaning:dw/cln_a',
      fields: { meaning: '金额缺失按 0 填充', action: 'fill-missing', cleaningVersion: 'v2', targetLevel: 'field', targetFields: 'pay_amt', remark: '清洗备注' },
    }],
    qualityRules: [],
    acceptanceItems: [],
    deliveryObjects: [],
    openQuestions: [],
    design: {
      layers: [{ code: 'dws' }],
      tableMappings: [{
        code: 'TM01',
        layer: 'dws',
        database: 'olist_dws',
        table: 'dws_order_d',
        engine: 'hive',
        materializes: activeIndicators.filter(item => item.changeStatus !== 'removed').map(item => item.code),
        sources: ['olist_dwd.dwd_order'],
      }],
      metricDrills: activeIndicators.filter(item => item.changeStatus !== 'removed').map(item => ({
        metricCode: item.code,
        sliceableBy: ['olist_dim.dim_customer.customer_state'],
      })),
      ...designOverrides,
    } as DesignDocModel['design'],
  };
}

const specCodes = (input: DesignDocModel): string[] => warehouseDesignSpecIssues(input).map(issue => issue.code);

describe('2.2 指标定义校验（16 列新规范）', () => {
  test('合法新规范指标无指标契约问题', () => {
    const codes = specCodes(model());
    for (const code of [
      'metric-code-invalid', 'metric-definition-missing', 'metric-unit-missing', 'metric-unit-invalid',
      'metric-grain-missing', 'metric-grain-invalid', 'metric-source-table-missing', 'metric-source-table-invalid',
      'metric-additivity-missing', 'metric-additivity-invalid', 'METRIC_TARGET_TABLE_REQUIRED',
      'METRIC_TARGET_LAYER_INVALID', 'METRIC_TARGET_NOT_MAPPED', 'metric-drill-missing',
      'metric-rounding-invalid', 'metric-drill-paths-invalid', 'legacy-metric-field', 'legacy-metric-anchor',
    ]) {
      assert.ok(!codes.includes(code), `${code} 不应出现: ${JSON.stringify(warehouseDesignSpecIssues(model()).filter(i => i.code === code))}`);
    }
  });

  test('指标编码 [a-z][a-z0-9_]*；业务定义/单位/统计粒度/可加性必填', () => {
    assert.ok(specCodes(model([metric({ code: 'M01_GMV' }, {})])).includes('metric-code-invalid'));
    assert.ok(specCodes(model([metric({}, { definition: '', caliber: '' })])).includes('metric-definition-missing'));
    assert.ok(specCodes(model([metric({}, { unit: '' })])).includes('metric-unit-missing'));
    assert.ok(specCodes(model([metric({}, { unit: '单' })])).includes('metric-unit-invalid'));
    assert.ok(specCodes(model([metric({}, { metricGrain: '' })])).includes('metric-grain-missing'));
    assert.ok(specCodes(model([metric({}, { metricGrain: '订单 × 品类' })])).includes('metric-grain-invalid'));
    assert.ok(specCodes(model([metric({}, { additivity: '' })])).includes('metric-additivity-missing'));
  });

  test('单位词表补入 期/分', () => {
    for (const unit of ['期', '分']) {
      assert.ok(!specCodes(model([metric({}, { unit })])).includes('metric-unit-invalid'), unit);
    }
  });

  test('来源表必须是单主表 库.表', () => {
    assert.ok(specCodes(model([metric({}, { sourceTable: '' })])).includes('metric-source-table-missing'));
    assert.ok(specCodes(model([metric({}, { sourceTable: 'dwd_order' })])).includes('metric-source-table-invalid'));
  });

  test('目标表条件必填：ods/dwd 必填且至少一个 dws/ads；dws/ads/dim 可选但填写须 dws/ads；须在 tableMappings 且物化该指标', () => {
    assert.ok(specCodes(model([metric({}, { targetTable: '' })])).includes('METRIC_TARGET_TABLE_REQUIRED'));
    assert.ok(specCodes(model([metric({}, { targetTable: 'olist_dwd.dwd_order' })])).includes('METRIC_TARGET_LAYER_INVALID'));
    assert.ok(specCodes(model([metric({}, { targetTable: 'olist_dws.dws_other_d' })])).includes('METRIC_TARGET_NOT_MAPPED'));
    assert.ok(specCodes(model([metric({}, { sourceTable: 'olist_dws.dws_order_d', targetTable: '' })])).includes('METRIC_TARGET_TABLE_REQUIRED') === false);
    assert.ok(specCodes(model([metric({}, { sourceTable: 'olist_dws.dws_order_d', targetTable: 'olist_dws.dws_order_d' })])).includes('METRIC_TARGET_TABLE_REQUIRED') === false);
  });

  test('可下钻维度 2.2 列或 metricDrills 至少一处非空，且必须 库.表.列', () => {
    const noDrill = model([metric()], { metricDrills: [] });
    assert.ok(specCodes(noDrill).includes('metric-drill-missing'));
    const cellDrill = model([metric({}, { sliceableBy: 'olist_dim.dim_customer.customer_state' })], { metricDrills: [] });
    assert.ok(!specCodes(cellDrill).includes('metric-drill-missing'));
    const badDrill = model([metric({}, { sliceableBy: 'customer_state' })], { metricDrills: [] });
    assert.ok(specCodes(badDrill).includes('invalid-source-field-ref'));
  });

  test('舍入精度/下钻路径格式校验', () => {
    assert.ok(specCodes(model([metric({}, { rounding: 'abc' })])).includes('metric-rounding-invalid'));
    assert.ok(specCodes(model([metric({}, { rounding: '11' })])).includes('metric-rounding-invalid'));
    assert.ok(specCodes(model([metric({}, { drillPaths: '{"not":"array"}' })])).includes('metric-drill-paths-invalid'));
  });

  test('旧协议列（逻辑表达式/过滤谓词/关联路径/时间绑定/查询语义）与 @metric 物化表达式一律拒绝', () => {
    for (const legacyKey of ['indicatorKind', 'usesCleaning', 'dependsOnCleaning', 'requiredFilters', 'logicalExpression', 'filterPredicate', 'joinPath', 'timeBinding', 'querySemantics']) {
      assert.ok(specCodes(model([metric({}, { [legacyKey]: 'x' })])).includes('legacy-metric-field'), legacyKey);
    }
    assert.ok(specCodes(model([metric({}, { validationSql: '-- @metric: m01_gmv target=value\nSELECT SUM(pay_amt) AS value FROM dwd_order' })])).includes('legacy-metric-anchor'));
    const legacyMapping = model();
    (legacyMapping.design!.tableMappings[0] as unknown as Record<string, unknown>).expression = '-- @metric: m01_gmv target=value\nSELECT SUM(pay_amt) AS value FROM dwd_order';
    assert.ok(specCodes(legacyMapping).includes('legacy-metric-anchor'));
  });
});

describe('2.3/2.4 规则列校验（design-spec）', () => {
  test('2.3 编码/业务含义/备注；2.4 验收标准与 metricRef 条件必填', () => {
    const badCleaning = model();
    badCleaning.cleaningRules[0]!.code = 'CLN_A';
    badCleaning.cleaningRules[0]!.fields.meaning = '';
    const cleaningCodes = specCodes(badCleaning);
    assert.ok(cleaningCodes.includes('cleaning-code-invalid'));
    assert.ok(cleaningCodes.includes('cleaning-meaning-missing'));

    const missingAcceptance = model();
    missingAcceptance.qualityRules = [{
      code: 'q01', name: '非空', proposedId: 'quality:q01',
      fields: { meaning: '非空检查', type: 'NOT_NULL', severity: 'P0', handling: 'reject', trigger: 'on-load', remark: '备注' },
    }];
    assert.ok(specCodes(missingAcceptance).includes('quality-acceptance-missing'));
    missingAcceptance.qualityRules[0]!.fields.acceptance = '重复行数 = 0';
    assert.ok(specCodes(missingAcceptance).includes('quality-acceptance-invalid'));

    const metricConsistency = model();
    metricConsistency.qualityRules = [{
      code: 'q02', name: '指标一致', proposedId: 'quality:q02',
      fields: { meaning: '指标一致性', type: 'METRIC_CONSISTENCY', acceptance: 'abnormal_cnt <= 0', severity: 'P0', handling: 'quarantine', trigger: 'periodic', remark: '备注' },
    }];
    assert.ok(specCodes(metricConsistency).includes('quality-metric-ref-missing'));
    metricConsistency.qualityRules[0]!.fields.metricRef = 'm99_unknown';
    assert.ok(specCodes(metricConsistency).includes('quality-metric-ref-unknown'));
    metricConsistency.qualityRules[0]!.fields.metricRef = 'm01_gmv';
    assert.ok(!specCodes(metricConsistency).includes('quality-metric-ref-missing'));

    const notAllowed = model();
    notAllowed.qualityRules = [{
      code: 'q03', name: '非空', proposedId: 'quality:q03',
      fields: { meaning: '非空', type: 'NOT_NULL', acceptance: 'abnormal_cnt <= 0', metricRef: 'm01_gmv', severity: 'P0', handling: 'reject', trigger: 'on-load', remark: '备注' },
    }];
    assert.ok(specCodes(notAllowed).includes('quality-metric-ref-not-allowed'));
  });
});

describe('别名规范校验（design-spec）', () => {
  test('指标别名结构、重复与 name 冲突', () => {
    assert.ok(specCodes(model([metric({}, { aliases: 'X' })])).includes('metric-alias-invalid'));
    assert.ok(specCodes(model([metric({}, { aliases: '["交易额"]' })])).includes('metric-alias-name-conflict') === false);
    assert.ok(specCodes(model([metric({}, { aliases: '["交易额","交易额"]' })])).includes('metric-alias-duplicate'));
    assert.ok(specCodes(model([
      metric(),
      metric({ code: 'm02', name: '成交额', proposedId: 'metric:m02' }, { aliases: '["GMV"]' }),
    ])).includes('metric-alias-name-conflict'));
    assert.ok(specCodes(model([
      metric({}, { aliases: '["交易额"]' }),
      metric({ code: 'm02', name: '订单数', proposedId: 'metric:m02' }, { aliases: '["交易额"]' }),
    ])).includes('metric-alias-cross-conflict'));
  });

  test('字段别名结构、同表冲突', () => {
    const fieldA = 'olist_dim.dim_product.product_category_en';
    const fieldB = 'olist_dim.dim_product.product_category_name';
    const ok = model([metric()], {
      fieldAliases: [{ field: fieldA, aliases: ['商品品类', '品类'] }],
    });
    assert.ok(!specCodes(ok).includes('field-alias-conflict'));

    const badRef = model([metric()], { fieldAliases: [{ field: 'product_category_en', aliases: ['商品品类'] }] });
    assert.ok(specCodes(badRef).includes('field-alias-ref-invalid'));

    const conflict = model([metric()], {
      fieldAliases: [
        { field: fieldA, aliases: ['商品品类'] },
        { field: fieldB, aliases: ['商品品类'] },
      ],
    });
    assert.ok(specCodes(conflict).includes('field-alias-conflict'));
  });
});

describe('2.5 值域定义校验（8 列新规范）', () => {
  const field = 'olist_dim.dim_olist_region.customer_state';

  test('值域来源必填、编码不允许连字符', () => {
    const missingSource = model([metric()], {
      valueDomains: [{ name: 'vd', valueType: 'string', values: [{ code: 'A', label: '甲' }], usedBy: [field] }],
    });
    assert.ok(specCodes(missingSource).includes('value-domain-source-missing'));
    const hyphen = model([metric()], {
      valueDomains: [{ name: 'order-status', valueType: 'string', source: '内嵌枚举', values: [{ code: 'A', label: '甲' }], usedBy: [field] }],
    });
    assert.ok(specCodes(hyphen).includes('invalid-value-domain-name'));
  });

  test('内嵌枚举 ≤50，>50 报 VALUE_DOMAIN_INLINE_TOO_MANY', () => {
    const values = Array.from({ length: 51 }, (_, index) => ({ code: `c${index}`, label: `值${index}` }));
    const tooMany = model([metric()], {
      valueDomains: [{ name: 'vd', valueType: 'string', source: '内嵌枚举', values, usedBy: [field] }],
    });
    assert.ok(specCodes(tooMany).includes('VALUE_DOMAIN_INLINE_TOO_MANY'));
    const ok = model([metric()], {
      valueDomains: [{ name: 'vd', valueType: 'string', source: '内嵌枚举', values: values.slice(0, 50), usedBy: [field] }],
    });
    assert.ok(!specCodes(ok).includes('VALUE_DOMAIN_INLINE_TOO_MANY'));
  });

  test('引用表格式、枚举值留空与非首层必须引用表', () => {
    const badRef = model([metric()], {
      valueDomains: [{ name: 'vd', valueType: 'string', source: '引用表', sourceTable: 'olist_dim.dim_city(city_code; city_name)', values: [], usedBy: [field] }],
    });
    assert.ok(specCodes(badRef).includes('invalid-value-domain-reference-table'));

    const valuesNotEmpty = model([metric()], {
      valueDomains: [{ name: 'vd', valueType: 'string', source: '引用表', sourceTable: 'olist_dim.dim_city(code_col=city_code; label_col=city_name)', values: [{ code: 'A' }], usedBy: [field] }],
    });
    assert.ok(specCodes(valuesNotEmpty).includes('value-domain-reference-values-not-empty'));

    const lowerLevel = model([metric()], {
      fieldHierarchies: [{ child: field, parent: 'olist_dim.dim_olist_region.province_code' }],
      valueDomains: [{ name: 'vd', valueType: 'string', source: '内嵌枚举', values: [{ code: 'A', label: '甲' }], usedBy: [field] }],
    });
    assert.ok(specCodes(lowerLevel).includes('VALUE_DOMAIN_LOWER_LEVEL_MUST_REFERENCE_TABLE'));

    const lowerRefMissingParent = model([metric()], {
      fieldHierarchies: [{ child: field, parent: 'olist_dim.dim_olist_region.province_code' }],
      valueDomains: [{ name: 'vd', valueType: 'string', source: '引用表', sourceTable: 'olist_dim.dim_city(code_col=city_code; label_col=city_name)', values: [], usedBy: [field] }],
    });
    assert.ok(specCodes(lowerRefMissingParent).includes('value-domain-parent-column-missing'));

    const refOk = model([metric()], {
      valueDomains: [{ name: 'vd', valueType: 'string', source: '引用表', sourceTable: 'olist_dim.dim_city(code_col=city_code; label_col=city_name; parent_col=province_code)', values: [], usedBy: [field] }],
    });
    assert.ok(!specCodes(refOk).includes('invalid-value-domain-reference-table'));
  });

  test('code/label 不得包含后端分隔符', () => {
    const badCode = model([metric()], {
      valueDomains: [{ name: 'vd', valueType: 'string', source: '内嵌枚举', values: [{ code: 'A:B', label: '甲' }], usedBy: [field] }],
    });
    assert.ok(specCodes(badCode).includes('invalid-value-domain-code'));
    const badLabel = model([metric()], {
      valueDomains: [{ name: 'vd', valueType: 'string', source: '内嵌枚举', values: [{ code: 'A', label: '甲；乙' }], usedBy: [field] }],
    });
    assert.ok(specCodes(badLabel).includes('invalid-value-domain-value-label'));
  });

  test('共享值域必须被真实字段引用，usedBy 为空阻断；引用字段统一 库.表.列', () => {
    const unused = model([metric()], {
      valueDomains: [{ name: 'vd', valueType: 'string', source: '内嵌枚举', values: [{ code: 'A', label: '甲' }] }],
    });
    assert.ok(specCodes(unused).includes('value-domain-unused'));
    const badRefField = model([metric()], {
      valueDomains: [{ name: 'vd', valueType: 'string', source: '内嵌枚举', values: [{ code: 'A', label: '甲' }], usedBy: ['customer_state'] }],
    });
    assert.ok(specCodes(badRefField).includes('invalid-source-field-ref'));
    const used = model([metric()], {
      valueDomains: [{ name: 'vd', valueType: 'string', source: '内嵌枚举', values: [{ code: 'A', label: '甲' }], usedBy: [field] }],
    });
    assert.ok(!specCodes(used).includes('value-domain-unused'));
  });
});

describe('2.2 新规范投影', () => {
  test('2.2 渲染 16 列；2.6/2.7 字段引用输出 库.表.列', () => {
    const input = model([metric({}, {
      aliases: '["GMV","交易额"]',
    })], {
      fieldHierarchies: [{ child: 'olist_dim.dim_region.district_code', parent: 'olist_dim.dim_region.city_code', remark: '区属于市' }],
      fieldAliases: [{
        field: 'table:hive/olist_dim/dim_product/product_category_en',
        aliases: ['商品品类', '品类'],
        remark: '标准品类名',
      }],
    });
    const doc = projectDesignDocModel(input, createDocumentFromDesignDocModel(input, 'ORDER'));
    const header = doc.split('\n').find(line => line.includes('| 指标编码 |'));
    assert.ok(header?.includes('| 指标编码 | 指标名称 | 指标别名 | 业务域/主题 | 业务定义 | 单位 | 统计粒度 | 来源表 | 目标表 | 可加性 | 指标方向 | 舍入精度 | 可下钻维度 | 下钻路径 | 负责人 | 备注 |'), header);
    assert.ok(!header?.includes('逻辑表达式'), header);
    assert.ok(!header?.includes('计算口径'), header);
    assert.ok(!header?.includes('时间绑定'), header);
    const m01Row = doc.split('\n').find(line => line.startsWith('| m01_gmv |'))!;
    assert.ok(m01Row.includes('| 有效订单成交金额之和 | 元 | 订单 | olist_dwd.dwd_order | olist_dws.dws_order_d | additive | higher_better | 2 |'), m01Row);
    assert.ok(m01Row.includes('| GMV、交易额 |'), m01Row);
    assert.ok(!m01Row.includes('@metric'), m01Row);
    const hierarchySection = doc.slice(doc.indexOf('### 2.6 字段层级'));
    assert.ok(hierarchySection.includes('| olist_dim.dim_region.district_code | olist_dim.dim_region.city_code | 区属于市 |'), hierarchySection);
    const aliasSection = doc.slice(doc.indexOf('### 2.7 字段别名'));
    assert.ok(aliasSection.includes('| olist_dim.dim_product.product_category_en | 商品品类、品类 | 标准品类名 |'), aliasSection);
  });
});

describe('回写计划（新规范）', () => {
  const validationsFor = (input: DesignDocModel): Record<string, ProposalRuleValidation> => {
    const result: Record<string, ProposalRuleValidation> = {};
    for (const collection of ['indicators', 'cleaningRules', 'qualityRules'] as const) {
      for (const item of input[collection]) {
        if (item.changeStatus === 'removed') continue;
        const entityType = collection === 'indicators' ? 'Metric' : collection === 'cleaningRules' ? 'CleaningRule' : 'QualityRule';
        result[item.code] = {
          entityType,
          code: item.code,
          status: 'READY',
          assetId: collection === 'cleaningRules' ? 'cleaning:hive/olist_dwd/fill/v2/cln_a' : undefined,
          payload: collection === 'indicators'
            ? { computation: { kind: 'agg', fn: 'sum' }, sourceTable: 'dwd_order', grain: '订单' }
            : collection === 'cleaningRules'
              ? { ruleCode: 'cln_a', cleaningVersion: 'v2', status: 'active' }
              : { ruleType: 'NOT_NULL' },
          relations: {},
        };
      }
    }
    return result;
  };

  test('预览场景允许缺少后端实时校验（allowUnvalidatedRules）', () => {
    const input = model();
    const plan = buildDesignDocProposalPlan({
      model: input,
      docPath: 'docs/olist/olist_数仓设计.md',
      projectName: 'olist_project',
      ruleValidations: {},
      allowUnvalidatedRules: true,
    });
    assert.ok(plan.assets.some(asset => asset.entityType === 'Metric'));
    assert.ok(plan.assets.some(asset => asset.entityType === 'CleaningRule'));
  });

  test('指标回写业务字段：definition 与 caliber 均写合并文本；字段补丁合并为单一资产', () => {
    const field = 'olist_dim.dim_product.product_category_en';
    const input = model([metric({}, {
      aliases: '["GMV","交易额"]',
      definition: '平台成交总额',
      caliber: '有效订单金额之和',
      owner: '数据组',
      direction: 'higher_better',
      rounding: '2',
      drillPaths: '[{"name":"by_state","steps":[]}]',
    })], {
      valueDomains: [{
        name: 'order_status',
        valueType: 'string',
        source: '内嵌枚举',
        values: [{ code: 'PAID', label: '已支付' }],
        usedBy: [field],
      }],
      fieldAliases: [{ field, aliases: ['商品品类', '品类'] }],
    });
    const plan = buildDesignDocProposalPlan({
      model: input,
      docPath: 'docs/olist/olist_数仓设计.md',
      projectName: 'olist_project',
      ruleValidations: validationsFor(input),
    });
    const metricAsset = plan.assets.find(asset => asset.entityType === 'Metric')!;
    assert.deepEqual(metricAsset.content.payload.aliases, ['GMV', '交易额']);
    assert.equal(metricAsset.content.payload.definition, '平台成交总额；口径：有效订单金额之和');
    assert.equal(metricAsset.content.payload.caliber, '平台成交总额；口径：有效订单金额之和');
    assert.equal(metricAsset.content.payload.grain, '订单');
    assert.equal(metricAsset.content.payload.sourceTable, 'dwd_order');
    assert.equal(Object.hasOwn(metricAsset.content.payload, 'usesCleaning'), false);
    assert.equal(Object.hasOwn(metricAsset.content.payload, 'requiredFilters'), false);
    assert.equal(Object.hasOwn(metricAsset.content.payload, 'indicatorKind'), false);
    assert.equal(Object.hasOwn(metricAsset.content.payload, 'meaning'), false);
    assert.equal(Object.hasOwn(metricAsset.content.relations, 'usesCleaning'), false);

    const fieldAssets = plan.assets.filter(asset => asset.entityType === 'SourceField' && asset.assetId === 'table:hive/olist_dim/dim_product/product_category_en');
    assert.equal(fieldAssets.length, 1, '字段 relations 与 payload 补丁应合并为单一资产');
    assert.deepEqual(fieldAssets[0]!.payloadPatch, { aliases: ['商品品类', '品类'] });
    assert.deepEqual(fieldAssets[0]!.content.relations, { usesValueDomain: 'valuedomain:order_status' });
  });

  test('值域引用表回写：payload 不展开 values，携带 source/sourceTable 与列映射', () => {
    const input = model();
    input.design = {
      ...(input.design ?? { layers: [], tableMappings: [] }),
      valueDomains: [{
        name: 'city_code',
        label: '城市编码',
        valueType: 'string',
        source: '引用表',
        sourceTable: 'olist_dim.dim_city(code_col=city_code; label_col=city_name; parent_col=province_code)',
        values: [],
        usedBy: ['olist_dim.dim_region.city_code'],
        remark: '维表约 300 行',
      }],
    };
    const plan = buildDesignDocProposalPlan({
      model: input, docPath: 'docs/olist/olist_数仓设计.md', projectName: 'p',
      ruleValidations: validationsFor(input),
    });
    const valueDomain = plan.assets.find(asset => asset.entityType === 'ValueDomain')!;
    assert.deepEqual(valueDomain.content.payload, {
      name: 'city_code',
      label: '城市编码',
      valueType: 'string',
      source: '引用表',
      values: [],
      sourceTable: 'olist_dim.dim_city',
      codeColumn: 'city_code',
      labelColumn: 'city_name',
      parentColumn: 'province_code',
      remark: '维表约 300 行',
    });
    const patch = plan.assets.find(asset => asset.assetId === 'table:hive/olist_dim/dim_region/city_code')!;
    assert.deepEqual(patch.relationPatch, { usesValueDomain: 'valuedomain:city_code' });
  });

  test('清洗/质检无 validationSql 时仍可基于元数据生成回写计划；指标缺 READY 候选拒绝', () => {
    const input = model([metric()]);
    input.qualityRules = [{
      code: 'q01',
      name: '订单主键唯一',
      proposedId: 'quality:q01',
      fields: {
        meaning: '订单主键唯一', type: 'PRIMARY_KEY_UNIQUE', acceptance: 'abnormal_cnt <= 0',
        severity: 'P0', handling: 'reject', trigger: 'periodic', params: '{"keyColumns":["order_id"]}', remark: '主键唯一',
      },
    }];
    const ruleValidations = validationsFor(input);
    delete ruleValidations.cln_a;
    delete ruleValidations.q01;
    const plan = buildDesignDocProposalPlan({
      model: input,
      docPath: 'docs/olist/olist_数仓设计.md',
      projectName: 'olist_project',
      ruleValidations,
    });
    const cleaning = plan.assets.find(asset => asset.entityType === 'CleaningRule')!;
    assert.equal(cleaning.content.payload.ruleCode, 'cln_a');
    assert.equal(cleaning.content.payload.cleaningVersion, 'v2');
    assert.equal(cleaning.content.payload.meaning, '金额缺失按 0 填充');
    const quality = plan.assets.find(asset => asset.entityType === 'QualityRule')!;
    assert.deepEqual(quality.content.payload.params, { keyColumns: ['order_id'] });
    assert.equal(quality.content.payload.acceptance, 'abnormal_cnt <= 0');

    const missingMetric = validationsFor(input);
    delete missingMetric.m01_gmv;
    assert.throws(() => buildDesignDocProposalPlan({
      model: input,
      docPath: 'docs/olist/olist_数仓设计.md',
      projectName: 'olist_project',
      ruleValidations: missingMetric,
    }), /E_SQL_RULE_VALIDATION_REQUIRED/);
  });
});

describe('2.2 P2：多来源 sourceTable/sourceSpec 与窗口派生校验', () => {
  const srcSpec = (sources: string[], combine = 'UNION_ALL') => JSON.stringify({
    combine,
    sources: sources.map(table => ({ table })),
  });

  test('多来源来源表语法合法；单表旧格式保持合法', () => {
    for (const sourceTable of [
      'UNION_ALL(olist_dwd.dwd_order, olist_dwd.dwd_refund)',
      'UNION_DISTINCT(olist_dwd.dwd_order, olist_dwd.dwd_refund)',
      'FULL_OUTER(olist_dwd.dwd_order, olist_dwd.dwd_refund)',
      'olist_dwd.dwd_order',
    ]) {
      const codes = specCodes(model([metric({}, { sourceTable })]));
      assert.ok(!codes.includes('metric-source-table-invalid'), `${sourceTable}: ${JSON.stringify(codes)}`);
      assert.ok(!codes.includes('metric-source-table-missing'), sourceTable);
    }
  });

  test('多来源来源表非法：少于 2 张/未知组合/非全限定/重复，错误信息给出示例', () => {
    const cases = [
      'UNION_ALL(olist_dwd.dwd_order)',
      'UNION(olist_dwd.dwd_order, olist_dwd.dwd_refund)',
      'UNION_ALL(olist_dwd.dwd_order, dwd_refund)',
      'UNION_ALL(olist_dwd.dwd_order, olist_dwd.dwd_order)',
    ];
    for (const sourceTable of cases) {
      const issues = warehouseDesignSpecIssues(model([metric({}, { sourceTable })]));
      const issue = issues.find(item => item.code === 'metric-source-table-invalid');
      assert.ok(issue, sourceTable);
      assert.ok(issue!.message.includes('UNION_ALL(db.t1, db.t2)'), issue!.message);
    }
  });

  test('fields.sourceSpec 可结构化表达多来源，且与 sourceTable 必须一致', () => {
    const specOnly = metric({}, {
      sourceTable: '',
      sourceSpec: srcSpec(['olist_dwd.dwd_order', 'olist_dwd.dwd_refund']),
    });
    const specOnlyCodes = specCodes(model([specOnly]));
    assert.ok(!specOnlyCodes.includes('metric-source-table-missing'), JSON.stringify(specOnlyCodes));
    assert.ok(!specOnlyCodes.includes('metric-source-spec-invalid'));
    assert.ok(!specOnlyCodes.includes('metric-source-table-invalid'));

    const mismatch = metric({}, {
      sourceTable: 'olist_dwd.dwd_order',
      sourceSpec: srcSpec(['olist_dwd.dwd_order', 'olist_dwd.dwd_refund']),
    });
    const mismatchIssues = warehouseDesignSpecIssues(model([mismatch]));
    assert.ok(mismatchIssues.some(item => item.code === 'metric-source-table-invalid' && item.message.includes('sourceSpec')));
  });

  test('sourceSpec JSON 非法/不合法组合被阻断', () => {
    const badJson = metric({}, { sourceTable: '', sourceSpec: '{"combine":' });
    assert.ok(specCodes(model([badJson])).includes('metric-source-spec-invalid'));
    const badCombine = metric({}, { sourceTable: '', sourceSpec: srcSpec(['olist_dwd.dwd_order', 'olist_dwd.dwd_refund'], 'UNION') });
    assert.ok(specCodes(model([badCombine])).includes('metric-source-spec-invalid'));
    const singleTwo = metric({}, { sourceTable: '', sourceSpec: srcSpec(['olist_dwd.dwd_order', 'olist_dwd.dwd_refund'], 'SINGLE') });
    assert.ok(specCodes(model([singleTwo])).includes('metric-source-spec-invalid'));
  });

  test('窗口派生：合法三键窗口规格通过；非法结构/JSON/键/orderBy/frame 均报 metric-window-spec-invalid 并给示例', () => {
    const valid = metric({}, {
      derivation: 'WINDOW',
      windowSpec: JSON.stringify({
        partitionBy: ['customer_id'],
        orderBy: ['order_date DESC'],
        frame: 'ROWS BETWEEN 6 PRECEDING AND CURRENT ROW',
      }),
    });
    assert.ok(!specCodes(model([valid])).includes('metric-window-spec-invalid'));

    const invalidSpecs = [
      '{bad json',
      '[]',
      '{"partitionBy":["customer_id"],"orderBy":["order_date DESC"],"unknownKey":"x"}',
      '{"orderBy":["order_date UP"]}',
      '{"frame":"BETWEEN 6 PRECEDING AND CURRENT ROW"}',
      '{}',
      '{"partitionBy":[]}',
    ];
    for (const windowSpec of invalidSpecs) {
      const issues = warehouseDesignSpecIssues(model([metric({}, { derivation: 'WINDOW', windowSpec })]));
      const issue = issues.find(item => item.code === 'metric-window-spec-invalid');
      assert.ok(issue, `${windowSpec}`);
    }
    const invalidExample = warehouseDesignSpecIssues(model([metric({}, { derivation: 'WINDOW', windowSpec: '{"frame":"BETWEEN 1 AND 2"}' })]))
      .find(item => item.code === 'metric-window-spec-invalid');
    assert.ok(invalidExample!.message.includes('ROWS BETWEEN 6 PRECEDING AND CURRENT ROW'), invalidExample!.message);
  });

  test('派生方式与窗口规格组合校验：WINDOW 缺少规格 / 非法派生方式 / SINGLE_AGG 带窗口规格', () => {
    assert.ok(specCodes(model([metric({}, { derivation: 'WINDOW' })])).includes('metric-window-spec-invalid'));
    assert.ok(specCodes(model([metric({}, { derivation: 'ROLLING' })])).includes('metric-derivation-invalid'));
    assert.ok(specCodes(model([metric({}, {
      derivation: 'SINGLE_AGG',
      windowSpec: JSON.stringify({ partitionBy: ['customer_id'] }),
    })])).includes('metric-window-spec-invalid'));
    // 派生方式留空 + 窗口规格：隐含 WINDOW，合法
    assert.ok(!specCodes(model([metric({}, {
      windowSpec: JSON.stringify({ partitionBy: ['customer_id'] }),
    })])).includes('metric-window-spec-invalid'));
  });
});

describe('2.2 P2：来源表元数据子语法（branchFilter/timeField/drillableFields）', () => {
  const metadataCell = "UNION_ALL(db.t1{timeField=order_date;branchFilter=status='paid,refunded';drillableFields=dim.city.city_code|dim.state.state_code}, db.t2)";

  test('解析 → 格式化 → 再解析往返元数据不丢失，顶层逗号尊重引号/花括号/括号', () => {
    const parsed = validateMetricSourceTable(metadataCell);
    assert.deepEqual(parsed.errors, []);
    assert.equal(parsed.spec!.combine, 'UNION_ALL');
    assert.equal(parsed.spec!.sources[0]!.table, 'db.t1');
    assert.equal(parsed.spec!.sources[0]!.timeField, 'order_date');
    assert.equal(parsed.spec!.sources[0]!.branchFilter, "status='paid,refunded'");
    assert.deepEqual(parsed.spec!.sources[0]!.drillableFields, ['dim.city.city_code', 'dim.state.state_code']);
    assert.equal(parsed.spec!.sources[1]!.table, 'db.t2');

    const formatted = formatMetricSourceTable(parsed.spec);
    assert.equal(formatted, "UNION_ALL(db.t1{timeField=order_date;branchFilter=status='paid,refunded';drillableFields=dim.city.city_code|dim.state.state_code}, db.t2)");
    const reparsed = validateMetricSourceTable(formatted);
    assert.deepEqual(reparsed.errors, []);
    assert.deepEqual(reparsed.spec, parsed.spec);
  });

  test('单来源 db.table{opts} 与含函数括号/引号的 branchFilter 解析格式化往返', () => {
    const parsed = validateMetricSourceTable("olist_dwd.dwd_order{timeField=order_date;branchFilter=IF(status='paid',amount,0)>0;drillableFields=olist_dim.dim_customer.customer_state}");
    assert.deepEqual(parsed.errors, []);
    assert.equal(parsed.spec!.combine, 'SINGLE');
    assert.equal(parsed.spec!.sources[0]!.branchFilter, "IF(status='paid',amount,0)>0");
    const formatted = formatMetricSourceTable(parsed.spec);
    assert.deepEqual(validateMetricSourceTable(formatted).spec, parsed.spec);
  });

  test('元数据空值/非法格式/未知键/重复键/空列表报错并附示例', () => {
    const badCells = [
      'db.t1{timeField=}',
      'db.t1{timeField=order-date}',
      'db.t1{unknownKey=1}',
      'db.t1{timeField=order_date;timeField=pay_date}',
      'db.t1{drillableFields=}',
      'db.t1{drillableFields=city}',
      'db.t1{branchFilter=}',
      'db.t1{}',
      'UNION_ALL(db.t1{branchFilter=}, db.t2)',
      'UNION_ALL(db.t1, )',
      'UNION_ALL(db.t1{timeField=order_date}, db.t1{timeField=pay_date})',
    ];
    for (const sourceTable of badCells) {
      const parsed = validateMetricSourceTable(sourceTable);
      assert.ok(parsed.errors.length > 0, sourceTable);
      assert.ok(parsed.errors.join('；').includes("UNION_ALL(db.t1{timeField=order_date;branchFilter=status='paid';drillableFields=dim.city|dim.state}, db.t2)"), sourceTable);
      const issues = warehouseDesignSpecIssues(model([metric({}, { sourceTable })]));
      const issue = issues.find(item => item.code === 'metric-source-table-invalid');
      assert.ok(issue, `${sourceTable}: ${JSON.stringify(issues.map(item => item.code))}`);
      assert.equal(issue!.backendCode, 'DESIGN_METRIC_MISSING');
    }
  });

  test('sourceSpec 元数据校验（timeField/drillableFields/未知键）与 sourceTable 单元格一致性', () => {
    const spec = {
      combine: 'UNION_ALL',
      sources: [
        {
          table: 'olist_dwd.dwd_order',
          timeField: 'order_date',
          branchFilter: "status='paid'",
          drillableFields: ['olist_dim.dim_customer.customer_state'],
        },
        { table: 'olist_dwd.dwd_refund' },
      ],
    };
    const fields = { sourceTable: formatMetricSourceTable(spec as never), sourceSpec: JSON.stringify(spec) };
    const consistent = resolveMetricSourceSpec(fields);
    assert.deepEqual(consistent.consistencyErrors, []);
    assert.deepEqual(consistent.spec, spec);

    const mismatchCell = resolveMetricSourceSpec({
      sourceTable: 'UNION_ALL(olist_dwd.dwd_order, olist_dwd.dwd_refund)',
      sourceSpec: JSON.stringify(spec),
    });
    assert.equal(mismatchCell.consistencyErrors.length, 1);
    assert.ok(mismatchCell.consistencyErrors[0]!.includes('sourceSpec'));

    const mismatchMetadata = resolveMetricSourceSpec({
      sourceTable: formatMetricSourceTable(spec as never).replace("timeField=order_date;", ''),
      sourceSpec: JSON.stringify(spec),
    });
    assert.equal(mismatchMetadata.consistencyErrors.length, 1);
    assert.ok(mismatchMetadata.consistencyErrors[0]!.includes('sourceSpec'));

    for (const badSource of [
      { table: 'db.t1', timeField: 'order-date' },
      { table: 'db.t1', timeField: '' },
      { table: 'db.t1', branchFilter: '' },
      { table: 'db.t1', drillableFields: [] },
      { table: 'db.t1', drillableFields: ['city'] },
      { table: 'db.t1', unknownKey: 'x' },
    ]) {
      const parsed = parseMetricSourceSpecField(JSON.stringify({ combine: 'SINGLE', sources: [badSource] }));
      assert.ok(parsed.errors.length > 0, JSON.stringify(badSource));
      assert.ok(parsed.errors.join('；').includes("UNION_ALL(db.t1{timeField=order_date;branchFilter=status='paid';drillableFields=dim.city|dim.state}, db.t2)"), JSON.stringify(badSource));
    }
  });

  test('design-spec issue 携带 backendCode；诊断码双向映射 helper 与转换函数可用', () => {
    const sourceIssue = warehouseDesignSpecIssues(model([metric({}, { sourceTable: 'UNION_ALL(db.t1{unknown=1}, db.t2)' })]))
      .find(item => item.code === 'metric-source-table-invalid');
    assert.equal(sourceIssue?.backendCode, 'DESIGN_METRIC_MISSING');
    const windowIssue = warehouseDesignSpecIssues(model([metric({}, { derivation: 'WINDOW' })]))
      .find(item => item.code === 'metric-window-spec-invalid');
    assert.equal(windowIssue?.backendCode, 'DESIGN_WINDOW_SPEC_INVALID');

    assert.equal(LOCAL_TO_BACKEND_CODE['metric-source-table-invalid'], 'DESIGN_METRIC_MISSING');
    assert.equal(LOCAL_TO_BACKEND_CODE['metric-window-spec-invalid'], 'DESIGN_WINDOW_SPEC_INVALID');
    assert.equal(LOCAL_TO_BACKEND_CODE['metric-derivation-invalid'], 'DESIGN_WINDOW_SPEC_INVALID');
    assert.equal(LOCAL_TO_BACKEND_CODE['design-column-mismatch'], 'DESIGN_COLUMN_MISMATCH');
    assert.equal(LOCAL_TO_BACKEND_CODE['unresolved-source-table'], 'DEPENDENCY_MISSING_DDL');
    assert.equal(LOCAL_TO_BACKEND_CODE['unresolved-time-event-field'], 'METRIC_TIME_FIELD_NOT_FOUND');
    assert.equal(LOCAL_TO_BACKEND_CODE['unresolved-time-reference'], 'METRIC_TIME_FIELD_IS_PARTITION');
    assert.equal(BACKEND_TO_LOCAL_CODE['DESIGN_METRIC_MISSING'], 'metric-source-table-invalid');
    assert.equal(backendCodeForLocalIssue('metric-source-table-invalid'), 'DESIGN_METRIC_MISSING');
    assert.equal(backendCodeForLocalIssue('not-a-local-code'), undefined);
    assert.equal(resolveLocalIssueCode('DESIGN_WINDOW_SPEC_INVALID'), 'metric-window-spec-invalid');
    assert.equal(resolveLocalIssueCode('UNKNOWN_BACKEND_CODE'), undefined);

    const mapped = mapBackendDiagnosticsToLocalIssues([
      { code: 'DESIGN_WINDOW_SPEC_INVALID', severity: 'error', message: '窗口规格非法' },
      { code: 'UNKNOWN_BACKEND_CODE', severity: 'warning', message: '未知诊断' },
    ]);
    assert.deepEqual(mapped.map(item => [item.code, item.backendCode, item.severity]), [
      ['metric-window-spec-invalid', 'DESIGN_WINDOW_SPEC_INVALID', 'error'],
      ['UNKNOWN_BACKEND_CODE', 'UNKNOWN_BACKEND_CODE', 'warning'],
    ]);
  });
});
