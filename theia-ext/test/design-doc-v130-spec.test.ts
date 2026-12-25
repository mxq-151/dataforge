import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  DESIGN_DOC_SCHEMA_VERSION,
  buildDesignDocProposalPlan,
  createDocumentFromDesignDocModel,
  projectDesignDocModel,
  warehouseDesignSpecIssues,
  type DesignDocItem,
  type DesignDocModel,
  type ProposalRuleValidation,
} from '@dataforge/contracts';

const TIME_BINDING = '字段=pay_time, grain=day, role=pay, timezone=America/Sao_Paulo, alignment=start_inclusive_end_exclusive, requiredFilter=false, source=explicit';

function metric(overrides: Partial<DesignDocItem> = {}, fields: Record<string, string> = {}): DesignDocItem {
  return {
    code: 'M01',
    name: 'GMV',
    proposedId: 'metric:olist_m01_gmv',
    fields: {
      remark: 'GMV 备注',
      grain: '订单',
      metricGrain: '订单',
      logicalExpression: 'SUM(pay_amt)',
      filterPredicate: 'pay_status = \'PAID\'',
      sourceTable: 'dwd_order',
      joinPath: '',
      eventTimeField: 'table:hive/olist_dwd/dwd_order/pay_time',
      timeGrain: 'day',
      timeFieldSource: 'explicit',
      eventTimeRole: 'pay',
      additivity: 'additive',
      direction: 'higher_better',
      rounding: '2',
      caliberVersion: 'v1',
      ...fields,
    },
    ...overrides,
  };
}

function model(indicators?: DesignDocItem[], designOverrides: Record<string, unknown> = {}): DesignDocModel {
  return {
    schemaVersion: DESIGN_DOC_SCHEMA_VERSION,
    documentHash: 'a'.repeat(64),
    indicators: indicators ?? [metric()],
    cleaningRules: [{
      code: 'cln_a',
      name: '金额清洗',
      proposedId: 'cleaning:dw/cln_a',
      fields: { action: 'fill-missing', cleaningVersion: 'v2', targetLevel: 'field', targetFields: 'pay_amt', remark: '清洗备注' },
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
        materializes: ['M01'],
        sources: ['olist_dwd.dwd_order'],
      }],
      ...designOverrides,
    } as DesignDocModel['design'],
  };
}

const specCodes = (input: DesignDocModel): string[] => warehouseDesignSpecIssues(input).map(issue => issue.code);

describe('2.2 指标逻辑契约校验（design-spec）', () => {
  test('合法新协议指标无指标契约问题', () => {
    const codes = specCodes(model());
    for (const code of [
      'metric-grain-missing', 'metric-grain-invalid', 'metric-source-table-missing',
      'metric-source-table-not-bare', 'metric-logical-expression-missing',
      'metric-time-binding-missing', 'metric-time-grain-invalid', 'metric-time-field-source-invalid',
      'metric-join-path-invalid', 'metric-rounding-invalid', 'metric-query-semantics-invalid',
      'metric-drill-paths-invalid', 'legacy-metric-field', 'legacy-metric-anchor',
    ]) {
      assert.ok(!codes.includes(code), `${code} 不应出现: ${JSON.stringify(warehouseDesignSpecIssues(model()).filter(i => i.code === code))}`);
    }
  });

  test('metricGrain 必填且必须是词表值；logicalExpression 必填', () => {
    assert.ok(specCodes(model([metric({}, { metricGrain: '' })])).includes('metric-grain-missing'));
    assert.ok(specCodes(model([metric({}, { metricGrain: '订单 × 品类' })])).includes('metric-grain-invalid'));
    assert.ok(specCodes(model([metric({}, { logicalExpression: '' })])).includes('metric-logical-expression-missing'));
  });

  test('sourceTable 必须是裸表名', () => {
    assert.ok(specCodes(model([metric({}, { sourceTable: 'olist_dwd.dwd_order' })])).includes('metric-source-table-not-bare'));
  });

  test('时间绑定新协议显式键值对缺键/非法值阻断', () => {
    const missingKeys = metric({}, { eventTimeField: '', timeGrain: '', timeFieldSource: '', timeBinding: '字段=pay_time, grain=day' });
    assert.ok(specCodes(model([missingKeys])).includes('metric-time-binding-missing'));

    const badGrain = metric({}, {
      timeBinding: '字段=pay_time, grain=按月, role=pay, timezone=America/Sao_Paulo, alignment=start_inclusive_end_exclusive, requiredFilter=false, source=explicit',
    });
    assert.ok(specCodes(model([badGrain])).includes('metric-time-grain-invalid'));

    assert.ok(specCodes(model([metric({}, { timeFieldSource: 'inferred' })])).includes('metric-time-field-source-invalid'));
    assert.ok(specCodes(model([metric({}, { timeGrain: '按月' })])).includes('metric-time-grain-invalid'));
    assert.ok(specCodes(model([metric({}, {
      eventTimeField: 'table:hive/olist_dwd/other_table/pay_time',
    })])).includes('metric-time-field-table-mismatch'));
  });

  test('关联路径/舍入精度/查询语义/下钻路径格式校验', () => {
    assert.ok(specCodes(model([metric({}, { joinPath: 'olist_dim.dim_customer c ON t.id = c.id' })])).includes('metric-join-path-invalid') === false);
    assert.ok(specCodes(model([metric({}, { joinPath: 'bad join path' })])).includes('metric-join-path-invalid'));
    assert.ok(specCodes(model([metric({}, { rounding: 'abc' })])).includes('metric-rounding-invalid'));
    assert.ok(specCodes(model([metric({}, { rounding: '11' })])).includes('metric-rounding-invalid'));
    assert.ok(specCodes(model([metric({}, { querySemantics: 'not a valid object' })])).includes('metric-query-semantics-invalid'));
    assert.ok(specCodes(model([metric({}, { drillPaths: '{"not":"array"}' })])).includes('metric-drill-paths-invalid'));
  });

  test('旧协议覆盖列与 @metric 锚点/物化表达式一律拒绝', () => {
    for (const legacyKey of ['indicatorKind', 'usesCleaning', 'dependsOnCleaning', 'requiredFilters']) {
      assert.ok(specCodes(model([metric({}, { [legacyKey]: 'x' })])).includes('legacy-metric-field'), legacyKey);
    }
    assert.ok(specCodes(model([metric({}, { validationSql: '-- @metric: M01 target=value\nSELECT SUM(pay_amt) AS value FROM dwd_order' })])).includes('legacy-metric-anchor'));
    assert.ok(specCodes(model([metric({}, { logicalExpression: '-- @metric: M01 target=value\nSELECT SUM(pay_amt) AS value' })])).includes('legacy-metric-anchor'));

    const legacyMapping = model();
    (legacyMapping.design!.tableMappings[0] as unknown as Record<string, unknown>).expression = '-- @metric: M01 target=value name=GMV\nSELECT SUM(pay_amt) AS value FROM dwd_order';
    assert.ok(specCodes(legacyMapping).includes('legacy-metric-anchor'));
  });
});

describe('别名规范校验（design-spec）', () => {
  test('指标别名结构、重复与 name 冲突', () => {
    assert.ok(specCodes(model([metric({}, { aliases: 'X' })])).includes('metric-alias-invalid'));
    assert.ok(specCodes(model([metric({}, { aliases: '["交易额"]' })])).includes('metric-alias-name-conflict') === false);
    assert.ok(specCodes(model([metric({}, { aliases: '["交易额","交易额"]' })])).includes('metric-alias-duplicate'));
    assert.ok(specCodes(model([
      metric(),
      metric({ code: 'M02', name: '成交额', proposedId: 'metric:olist_m02' }, { aliases: '["GMV"]' }),
    ])).includes('metric-alias-name-conflict'));
    assert.ok(specCodes(model([
      metric({}, { aliases: '["交易额"]' }),
      metric({ code: 'M02', name: '订单数', proposedId: 'metric:olist_m02' }, { aliases: '["交易额"]' }),
    ])).includes('metric-alias-cross-conflict'));
  });

  test('字段别名结构、同表冲突', () => {
    const fieldA = 'table:hive/dim/dim_product/product_category_en';
    const fieldB = 'table:hive/dim/dim_product/product_category_name';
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

describe('值域枚举后端解析格式校验（design-spec）', () => {
  test('code/label 不得包含后端分隔符', () => {
    const badCode = model([metric()], {
      valueDomains: [{ name: 'vd', valueType: 'string', values: [{ code: 'A:B', label: '甲' }] }],
    });
    assert.ok(specCodes(badCode).includes('invalid-value-domain-code'));
    const badLabel = model([metric()], {
      valueDomains: [{ name: 'vd', valueType: 'string', values: [{ code: 'A', label: '甲；乙' }] }],
    });
    assert.ok(specCodes(badLabel).includes('invalid-value-domain-value-label'));
  });

  test('共享值域必须被真实字段引用，usedBy 为空阻断', () => {
    const field = 'table:hive/dim/dim_olist_region/customer_state';
    const unused = model([metric()], {
      valueDomains: [{ name: 'vd', valueType: 'string', values: [{ code: 'A', label: '甲' }] }],
    });
    assert.ok(specCodes(unused).includes('value-domain-unused'));
    const used = model([metric()], {
      valueDomains: [{ name: 'vd', valueType: 'string', values: [{ code: 'A', label: '甲' }], usedBy: [field] }],
    });
    assert.ok(!specCodes(used).includes('value-domain-unused'));
  });
});

describe('2.2 新协议投影', () => {
  test('2.2 渲染逻辑表达式/过滤谓词/时间绑定/指标别名与 2.7 字段别名', () => {
    const input = model([metric({}, {
      aliases: '["GMV","交易额"]',
      eventTimeRole: 'pay',
    })], {
      fieldAliases: [{
        field: 'table:hive/dim/dim_product/product_category_en',
        aliases: ['商品品类', '品类'],
        remark: '标准品类名',
      }],
    });
    const doc = projectDesignDocModel(input, createDocumentFromDesignDocModel(input, 'ORDER'));
    const header = doc.split('\n').find(line => line.includes('| 指标编码 |'));
    assert.ok(header?.includes('| 逻辑表达式 | 来源表 | 时间绑定 | 可下钻维度 |'), header);
    assert.ok(!header?.includes('关联路径'), header);
    assert.ok(!header?.includes('过滤谓词'), header);
    const m01Row = doc.split('\n').find(line => line.startsWith('| M01 |'))!;
    assert.ok(m01Row.includes('| SUM(pay_amt) | dwd_order |'), m01Row);
    assert.ok(m01Row.includes('字段=pay_time, grain=day, role=pay, timezone=America/Sao_Paulo, alignment=start_inclusive_end_exclusive, requiredFilter=false, source=explicit'), m01Row);
    assert.ok(m01Row.includes('| GMV、交易额 |'), m01Row);
    assert.ok(!m01Row.includes('@metric'), m01Row);
    const aliasSection = doc.slice(doc.indexOf('### 2.7 字段别名'));
    assert.ok(aliasSection.includes('| table:hive/dim/dim_product/product_category_en | 商品品类、品类 | 标准品类名 |'), aliasSection);
  });
});

describe('回写计划（新协议）', () => {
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
            ? { computation: { kind: 'agg', fn: 'sum', filterSql: 'pay_status = \'PAID\'' }, sourceTable: 'dwd_order', grain: '订单' }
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

  test('指标回写业务字段与字段补丁合并；回写不再包含旧覆盖字段', () => {
    const field = 'table:hive/dim/dim_product/product_category_en';
    const input = model([metric({}, {
      aliases: '["GMV","交易额"]',
      definition: '平台成交总额',
      caliber: '有效订单金额之和',
      owner: '数据组',
      direction: 'higher_better',
      rounding: '2',
      querySemantics: '{"compare":"period"}',
      drillPaths: '[{"name":"by_state","steps":[]}]',
    })], {
      valueDomains: [{
        name: 'order_status',
        valueType: 'string',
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
    assert.equal(metricAsset.content.payload.definition, '平台成交总额');
    assert.equal(metricAsset.content.payload.caliber, '有效订单金额之和');
    assert.equal(metricAsset.content.payload.grain, '订单');
    assert.equal(metricAsset.content.payload.sourceTable, 'dwd_order');
    assert.equal(Object.hasOwn(metricAsset.content.payload, 'usesCleaning'), false);
    assert.equal(Object.hasOwn(metricAsset.content.payload, 'requiredFilters'), false);
    assert.equal(Object.hasOwn(metricAsset.content.payload, 'indicatorKind'), false);
    assert.equal(Object.hasOwn(metricAsset.content.payload, 'meaning'), false);
    assert.equal(Object.hasOwn(metricAsset.content.relations, 'usesCleaning'), false);

    const fieldAssets = plan.assets.filter(asset => asset.entityType === 'SourceField' && asset.assetId === field);
    assert.equal(fieldAssets.length, 1, '字段 relations 与 payload 补丁应合并为单一资产');
    assert.deepEqual(fieldAssets[0]!.payloadPatch, { aliases: ['商品品类', '品类'] });
    assert.deepEqual(fieldAssets[0]!.content.relations, { usesValueDomain: 'valuedomain:order_status' });
  });

  test('清洗/质检无 validationSql 时仍可基于元数据生成回写计划；指标缺 READY 候选拒绝', () => {
    const input = model([metric()]);
    input.qualityRules = [{
      code: 'q01',
      name: '订单主键唯一',
      proposedId: 'quality:q01',
      fields: { type: 'PRIMARY_KEY_UNIQUE', severity: 'P0', handling: 'reject', trigger: 'periodic', params: '{"keyColumns":["order_id"]}', remark: '主键唯一' },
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
    const quality = plan.assets.find(asset => asset.entityType === 'QualityRule')!;
    assert.deepEqual(quality.content.payload.params, { keyColumns: ['order_id'] });

    const missingMetric = validationsFor(input);
    delete missingMetric.M01;
    assert.throws(() => buildDesignDocProposalPlan({
      model: input,
      docPath: 'docs/olist/olist_数仓设计.md',
      projectName: 'olist_project',
      ruleValidations: missingMetric,
    }), /E_SQL_RULE_VALIDATION_REQUIRED/);
  });
});
