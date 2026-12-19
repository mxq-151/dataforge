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

function metric(overrides: Partial<DesignDocItem> = {}, fields: Record<string, string> = {}): DesignDocItem {
  return {
    code: 'M01',
    name: 'GMV',
    proposedId: 'metric:olist_m01_gmv',
    fields: {
      remark: 'GMV 备注',
      grain: '订单',
      metricGrain: '订单',
      sourceTable: 'dwd_order',
      eventTimeField: 'table:hive/olist_dwd/dwd_order/pay_time',
      timeGrain: 'day',
      timeFieldSource: 'explicit',
      usesCleaning: '—',
      caliberVersion: 'v1',
      indicatorKind: 'atomic',
      additivity: 'additive',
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
      fields: { action: 'fill-missing', cleaningVersion: 'v2', remark: '清洗备注' },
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
        expression: '-- @metric: M01 target=value name=GMV additivity=additive indicatorKind=atomic\nSELECT SUM(pay_amt) AS value FROM dwd_order WHERE pay_time IS NOT NULL',
        sources: ['olist_dwd.dwd_order'],
      }],
      ...designOverrides,
    } as DesignDocModel['design'],
  };
}

const specCodes = (input: DesignDocModel): string[] => warehouseDesignSpecIssues(input).map(issue => issue.code);

describe('v1.30 指标本体契约校验（design-spec）', () => {
  test('合法的 v1.30 指标无指标契约问题', () => {
    const codes = specCodes(model());
    for (const code of [
      'metric-grain-missing', 'metric-grain-invalid', 'metric-source-table-missing',
      'metric-source-table-not-bare', 'metric-source-table-not-in-sql',
      'metric-time-binding-missing', 'metric-time-grain-invalid', 'metric-time-field-source-invalid',
      'metric-time-field-not-in-sql', 'metric-time-field-table-mismatch',
      'metric-uses-cleaning-unknown', 'metric-anchor-forbidden-field',
    ]) {
      assert.ok(!codes.includes(code), `${code} 不应出现: ${JSON.stringify(warehouseDesignSpecIssues(model()).filter(i => i.code === code))}`);
    }
  });

  test('metricGrain 必填且必须是词表值', () => {
    assert.ok(specCodes(model([metric({}, { metricGrain: '' })])).includes('metric-grain-missing'));
    assert.ok(specCodes(model([metric({}, { metricGrain: '订单 × 品类' })])).includes('metric-grain-invalid'));
  });

  test('依赖仍写 dependsOnCleaning 时阻断', () => {
    const legacy = metric();
    delete legacy.fields.metricGrain;
    legacy.fields = { ...legacy.fields, metricGrain: '订单', dependsOnCleaning: 'cln_a' };
    assert.ok(specCodes(model([legacy])).includes('metric-grain-legacy-field'));
  });

  test('sourceTable 必须是裸表名且出现在物化 SQL 中', () => {
    assert.ok(specCodes(model([metric({}, { sourceTable: 'olist_dwd.dwd_order' })])).includes('metric-source-table-not-bare'));
    assert.ok(specCodes(model([metric({}, { sourceTable: 'tbl_missing' })])).includes('metric-source-table-not-in-sql'));
  });

  test('时间绑定缺字段、非 explicit、事件时间字段未参与 SQL 均阻断', () => {
    const missing = metric();
    missing.fields = { ...missing.fields, eventTimeField: '', timeGrain: '', timeFieldSource: '' };
    assert.ok(specCodes(model([missing])).includes('metric-time-binding-missing'));

    assert.ok(specCodes(model([metric({}, { timeFieldSource: 'inferred' })])).includes('metric-time-field-source-invalid'));
    assert.ok(specCodes(model([metric({}, { timeGrain: '按月' })])).includes('metric-time-grain-invalid'));
    assert.ok(specCodes(model([metric({}, {
      eventTimeField: 'table:hive/olist_dwd/dwd_order/order_date',
    })])).includes('metric-time-field-not-in-sql'));
    assert.ok(specCodes(model([metric({}, {
      eventTimeField: 'table:hive/olist_dwd/other_table/pay_time',
    })])).includes('metric-time-field-table-mismatch'));
  });

  test('usesCleaning 与 requiredFilters 引用文档内清洗规则', () => {
    assert.ok(specCodes(model([metric({}, { usesCleaning: 'cln_ghost' })])).includes('metric-uses-cleaning-unknown'));
    assert.ok(specCodes(model([metric({}, {
      requiredFilters: JSON.stringify({ cleanning_code: 'cln_a', cleanning_version: 'v1' }),
    })])).includes('metric-required-filters-invalid'));
    assert.ok(specCodes(model([metric({}, {
      requiredFilters: JSON.stringify({ cleanning_code: 'cln_a', cleanning_version: 'v2' }),
    })])).includes('metric-required-filters-invalid') === false);
  });

  test('@metric 锚点禁止 legacy 属性且 grain/sourceTable 必须与模型一致', () => {
    const withForbidden = model();
    withForbidden.design!.tableMappings[0]!.expression =
      '-- @metric: M01 target=value name=GMV additivity=additive indicatorKind=atomic timeBasis=下单日\nSELECT SUM(pay_amt) AS value FROM dwd_order WHERE pay_time IS NOT NULL';
    assert.ok(specCodes(withForbidden).includes('metric-anchor-forbidden-field'));

    const grainMismatch = model([metric({}, { metricGrain: '订单商品行' })]);
    assert.ok(specCodes(grainMismatch).includes('metric-grain-anchor-mismatch') === false);
    grainMismatch.design!.tableMappings[0]!.expression =
      '-- @metric: M01 target=value name=GMV additivity=additive indicatorKind=atomic grain=订单\nSELECT SUM(pay_amt) AS value FROM dwd_order WHERE pay_time IS NOT NULL';
    assert.ok(specCodes(grainMismatch).includes('metric-grain-anchor-mismatch'));
  });
});

describe('v1.30 别名规范校验（design-spec）', () => {
  test('指标别名结构、重复与 name 冲突', () => {
    assert.ok(specCodes(model([metric({}, { aliases: 'X' })])).includes('metric-alias-invalid'));
    assert.ok(specCodes(model([metric({}, { aliases: '["交易额"]' })])).includes('metric-alias-name-conflict') === false);
    const selfName = warehouseDesignSpecIssues(model([metric({}, { aliases: '["GMV"]' })]))
      .find(issue => issue.code === 'metric-alias-name-conflict');
    assert.equal(selfName?.severity, 'warning');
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

describe('v1.30 2.2/2.7 投影', () => {
  test('2.2 渲染统计粒度/来源表/时间绑定/依赖清洗规则/指标别名与 2.7 字段别名', () => {
    const input = model([metric({}, {
      usesCleaning: 'cln_a',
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
    const m01Row = doc.split('\n').find(line => line.startsWith('| M01 |'))!;
    assert.ok(m01Row.includes('| 订单 | dwd_order | olist_dwd.dwd_order.pay_time（day / pay / explicit） | cln_a | GMV、交易额 |'), m01Row);
    const aliasSection = doc.slice(doc.indexOf('### 2.7 字段别名'));
    assert.ok(aliasSection.includes('| dim.dim_product.product_category_en | 商品品类、品类 | 标准品类名 |'), aliasSection);
  });
});

describe('v1.30 回写计划', () => {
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

  test('usesCleaning 解析为 CleaningRule 候选 assetId；requiredFilters 规范化；字段别名合并 payloadPatch', () => {
    const field = 'table:hive/dim/dim_product/product_category_en';
    const input = model([metric({}, {
      usesCleaning: 'cln_a',
      requiredFilters: JSON.stringify({ cleanning_code: 'cln_a', cleanning_version: 'v2' }),
      aliases: '["GMV","交易额"]',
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
    assert.deepEqual(metricAsset.content.relations.usesCleaning, ['cleaning:hive/olist_dwd/fill/v2/cln_a']);
    assert.deepEqual(metricAsset.content.payload.requiredFilters, { cleanning_code: 'cln_a', cleanning_version: 'v2' });
    assert.deepEqual(metricAsset.content.payload.aliases, ['GMV', '交易额']);

    const fieldAssets = plan.assets.filter(asset => asset.entityType === 'SourceField' && asset.assetId === field);
    assert.equal(fieldAssets.length, 1, '字段 relations 与 payload 补丁应合并为单一资产');
    assert.deepEqual(fieldAssets[0]!.payloadPatch, { aliases: ['商品品类', '品类'] });
    assert.deepEqual(fieldAssets[0]!.content.relations, { usesValueDomain: 'valuedomain:order_status' });
  });

  test('usesCleaning 指向不存在/已移除的清洗规则时拒绝生成回写计划', () => {
    const input = model([metric({}, { usesCleaning: 'cln_ghost' })]);
    assert.throws(() => buildDesignDocProposalPlan({
      model: input,
      docPath: 'docs/olist/olist_数仓设计.md',
      projectName: 'olist_project',
      ruleValidations: validationsFor(input),
    }), /E_USES_CLEANING_UNRESOLVED/);
  });
});
