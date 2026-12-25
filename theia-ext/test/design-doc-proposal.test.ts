import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  buildDesignDocProposalPlan,
  designDocBatchId,
  ruleBusinessInputs,
  ruleSqlForItem,
  type DesignDocModel,
  type ProposalRuleValidation,
} from '@dataforge/contracts';

function validationsFor(model: DesignDocModel): Record<string, ProposalRuleValidation> {
  const result: Record<string, ProposalRuleValidation> = {};
  for (const collection of ['indicators', 'cleaningRules', 'qualityRules'] as const) {
    for (const item of model[collection]) {
      if (item.changeStatus === 'removed') continue;
      const entityType = collection === 'indicators' ? 'Metric' : collection === 'cleaningRules' ? 'CleaningRule' : 'QualityRule';
      result[item.code] = {
        entityType,
        code: item.code,
        status: 'READY',
        payload: collection === 'indicators'
          ? { computation: { kind: 'agg', fn: 'sum' }, sourceTable: 'dwd_order' }
          : collection === 'cleaningRules'
            ? { action: 'dedupe', params: { keys: ['order_id'], keep: 'last' } }
            : { ruleType: 'NOT_NULL', params: { checkSql: 'SELECT 1' } },
        relations: {},
      };
    }
  }
  return result;
}

function model(): DesignDocModel {
  return {
    schemaVersion: 'design-doc/v1',
    documentHash: 'a'.repeat(64),
    indicators: [{
      code: 'olist_m01_gmv',
      proposedId: 'metric:olist_m01_gmv',
      name: 'GMV',
      fields: {
        name: 'GMV',
        caliber: '有效订单金额之和',
        logicalExpression: 'SUM(t.pay_amt)',
        filterPredicate: 't.pay_status = \'PAID\'',
        sourceTable: 'dwd_order',
        metricGrain: '订单',
        eventTimeField: 'table:hive/olist_dwd/dwd_order/pay_time',
        timeGrain: 'day',
        timeFieldSource: 'explicit',
        eventTimeRole: 'pay',
        additivity: 'additive',
        direction: 'higher_better',
        rounding: '2',
        remark: 'GMV 备注',
        caliberVersion: 'v1',
      },
    }],
    cleaningRules: [{
      code: 'c_dedupe',
      proposedId: 'cleaning:dw/c_dedupe',
      name: '去重',
      fields: {
        name: '去重', action: 'dedupe', cleaningVersion: 'v1', targetTable: 'dwd_order',
        targetFields: 'order_id', targetLevel: 'row', params: '{"keys":["order_id"],"keep":"last"}', remark: '去重备注',
      },
    }],
    qualityRules: [{
      code: 'Q_NOT_NULL',
      proposedId: 'quality:dw/q_not_null',
      name: '非空',
      fields: {
        name: '非空', type: 'NOT_NULL', params: '{"column":"order_id"}', threshold: '0 行',
        severity: 'P0', handling: 'reject', trigger: 'on-load', remark: '非空备注',
      },
    }],
    acceptanceItems: [{ code: 'A1', name: '验收 GMV', fields: { criteria: '与财务一致', priority: 'P0' } }],
    deliveryObjects: [{ code: 'D1', name: 'GMV 宽表', fields: { grain: '订单', materializes: 'olist_m01_gmv' } }],
    openQuestions: [],
  };
}

describe('design doc proposal plan', () => {
  test('batchId 使用项目名称 + 设计文档文件名', () => {
    assert.equal(designDocBatchId('test_project', '/workspace/docs/olist/olist_数仓设计.md'), 'test_project_olist_数仓设计.md');
    assert.throws(() => designDocBatchId('', 'x.md'), /项目名称/);
  });

  test('五类条目生成稳定资产，缺失 ID 使用文档路径和 code', () => {
    const input = model();
    const plan = buildDesignDocProposalPlan({
      model: input, docPath: 'docs/olist/olist_数仓设计.md', projectName: 'olist_project',
      ruleValidations: validationsFor(input),
    });
    assert.equal(plan.batchId, 'olist_project_olist_数仓设计.md');
    assert.equal(plan.assets.length, 5);
    const byCollection = Object.fromEntries(plan.assets.map(asset => [asset.collection, asset]));
    assert.equal(byCollection.indicators.assetId, 'metric:olist_m01_gmv');
    assert.equal(byCollection.cleaningRules.entityType, 'CleaningRule');
    assert.equal(byCollection.qualityRules.content.payload.ruleType, 'NOT_NULL');
    assert.equal(byCollection.qualityRules.content.payload.remediation.action, 'reject');
    assert.match(byCollection.acceptanceItems.assetId, /^acceptance:[0-9a-f]{8}\/A1$/);
    assert.match(byCollection.deliveryObjects.assetId, /^out:[0-9a-f]{8}\/D1$/);
    assert.deepEqual(byCollection.deliveryObjects.content.relations, { materializes: ['metric:olist_m01_gmv'] });
    assert.equal(byCollection.indicators.content.payload.additivity, 'additive');
  });

  test('removed 条目进入删除计划，不生成写入内容', () => {
    const input = model();
    input.indicators[0]!.changeStatus = 'removed';
    input.qualityRules[0]!.changeStatus = 'removed';
    const plan = buildDesignDocProposalPlan({ model: input, docPath: 'docs/olist/olist_数仓设计.md', projectName: 'p', ruleValidations: validationsFor(input) });
    assert.deepEqual(plan.removed.map(asset => asset.code), ['olist_m01_gmv', 'Q_NOT_NULL']);
    assert.equal(plan.assets.filter(asset => !asset.removed).length, 3);
  });

  test('同一文档与条目重复生成相同 ID，不依赖随机数', () => {
    const input = model();
    const ruleValidations = validationsFor(input);
    const first = buildDesignDocProposalPlan({ model: input, docPath: 'docs/olist/olist_数仓设计.md', projectName: 'p', ruleValidations });
    const second = buildDesignDocProposalPlan({ model: input, docPath: 'docs/olist/olist_数仓设计.md', projectName: 'p', ruleValidations });
    assert.deepEqual(first.assets.map(asset => asset.assetId), second.assets.map(asset => asset.assetId));
  });
});

describe('SQL parse businessInputs 白名单（新协议）', () => {
  test('实现结构不能从 fields/businessInputs 注入，治理与外部引用保留', () => {
    const item = {
      code: 'Q1', name: '非空',
      fields: {
        name: '非空', type: 'NOT_NULL', remediation: '{"action":"reject","scope":"row","trigger":"on-load"}',
        businessInputs: JSON.stringify({
          name: '非空', remediation: { action: 'reject' }, metricRef: 'metric:m1',
          params: { predicate: { node: 'literal', value: true }, checkSql: 'SELECT 1' },
          predicate: { node: 'literal', value: true }, comparison: {
            left: { role: 'main', table: 'evil', field: 'evil', aggMode: 'max' },
            right: { role: 'reference', table: 'other' },
          },
          timeBinding: { eventTimeField: 'table:evil/time' },
          keyColumns: ['table:evil/id'], targetFields: ['table:evil/id'],
          keys: ['id'], keep: 'last', bounds: { lower: 0 }, joinPath: { joins: [] },
        }),
      },
    };
    const input = ruleBusinessInputs('qualityRules', item);
    assert.deepEqual(input.remediation, { action: 'reject' });
    assert.deepEqual(input.comparison, { left: { role: 'main' }, right: { role: 'reference' } });
    for (const key of ['params', 'predicate', 'keyColumns', 'targetFields', 'keys', 'keep', 'bounds', 'joinPath']) {
      assert.equal(Object.hasOwn(input, key), false, `${key} 不应发送`);
    }
    const metric = ruleBusinessInputs('indicators', {
      code: 'M1', fields: {
        name: 'GMV', additivity: 'additive', metricGrain: '订单',
        logicalExpression: 'SUM(pay_amt)', sourceTable: 'dwd_order',
        eventTimeField: 'table:hive/olist_dwd/dwd_order/pay_time', timeGrain: 'day', timeFieldSource: 'explicit',
        usesCleaning: 'cln_a', aliases: '["GMV","交易额"]',
        querySemantics: '{"compare":"period"}', drillPaths: '[{"name":"by_state","steps":[]}]',
        businessInputs: '{"computation":{"fn":"max"},"sourceTable":"dwd_order"}',
      },
    });
    assert.equal(metric.sourceTable, 'dwd_order');
    assert.equal(metric.grain, '订单');
    assert.deepEqual(metric.timeBinding, {
      eventTimeField: 'table:hive/olist_dwd/dwd_order/pay_time',
      grain: 'day',
      timeFieldSource: 'explicit',
      timezone: 'America/Sao_Paulo',
      alignment: 'start_inclusive_end_exclusive',
      requiredFilter: false,
    });
    assert.deepEqual(metric.querySemantics, { compare: 'period' });
    assert.deepEqual(metric.drillPaths, [{ name: 'by_state', steps: [] }]);
    assert.equal(Object.hasOwn(metric, 'computation'), false);
    assert.equal(Object.hasOwn(metric, 'aliases'), false);
    assert.equal(Object.hasOwn(metric, 'usesCleaning'), false);
    assert.equal(Object.hasOwn(metric, 'dependsOnCleaning'), false);
    assert.equal(Object.hasOwn(metric, 'indicatorKind'), false);
  });

  test('指标校验 SQL 由逻辑契约合成：@metric 锚点 + FROM 来源表 + 过滤谓词 + 时间恒真占位', () => {
    const input = model();
    const source = ruleSqlForItem('indicators', input.indicators[0]!, input)!;
    assert.ok(source.sql.includes('-- @metric: olist_m01_gmv target=value'));
    assert.ok(source.sql.includes('SELECT SUM(t.pay_amt) AS value'));
    assert.ok(source.sql.includes('FROM dwd_order t'));
    assert.ok(source.sql.includes("WHERE (t.pay_status = 'PAID') AND (t.pay_time IS NOT NULL OR t.pay_time IS NULL)"));
    const inputs = source.businessInputs.olist_m01_gmv as Record<string, unknown>;
    assert.equal(inputs.filterSql, "t.pay_status = 'PAID'");
    assert.equal(inputs.sourceTable, 'dwd_order');
    assert.equal(inputs.grain, '订单');
    assert.equal(typeof inputs.timeBinding, 'object');
    assert.equal(Object.hasOwn(inputs, 'aliases'), false);
  });

  test('清洗/质检无 validationSql 时不产生 SQL 校验源', () => {
    const input = model();
    assert.equal(ruleSqlForItem('cleaningRules', input.cleaningRules[0]!, input), null);
    assert.equal(ruleSqlForItem('qualityRules', input.qualityRules[0]!, input), null);
  });
});

describe('回写 payload：新协议字段不进入旧映射', () => {
  const base = {
    schemaVersion: 'design-doc/v1',
    documentHash: 'a'.repeat(64),
    indicators: [],
    cleaningRules: [],
    qualityRules: [],
    acceptanceItems: [],
    deliveryObjects: [],
    openQuestions: [],
  } as unknown as DesignDocModel;

  const plan = (input: Partial<DesignDocModel>) => {
    const model = { ...base, ...input } as DesignDocModel;
    return buildDesignDocProposalPlan({
      model,
      docPath: 'docs/olist/olist_数仓设计.md',
      projectName: 'olist_project',
      ruleValidations: validationsFor(model),
    });
  };

  const payloadOf = (input: Partial<DesignDocModel>, entityType: string) =>
    plan(input).assets.find(asset => asset.entityType === entityType)?.content.payload as Record<string, any>;

  test('质检 trigger 业务周期词归一为 periodic，severity 归一为 P0/P1/P2', () => {
    for (const trigger of ['daily', 'monthly', '每月', 'periodic']) {
      const payload = payloadOf({
        qualityRules: [{
          code: 'q01_order_pk_unique',
          fields: { target: 'olist_dwd.dwd_olist_order_fact_d.order_id', ruleType: 'PRIMARY_KEY_UNIQUE', severity: 'P0', trigger },
        }],
      }, 'QualityRule');
      assert.equal(payload.remediation.trigger, 'periodic', `trigger=${trigger}`);
    }
    for (const [input, expected] of [['error', 'P0'], ['warn', 'P1'], ['阻断', 'P0'], ['提示', 'P2'], ['P2', 'P2']] as const) {
      const payload = payloadOf({
        qualityRules: [{
          code: 'q01_order_pk_unique',
          fields: { target: 'olist_dwd.dwd_olist_order_fact_d.order_id', ruleType: 'PRIMARY_KEY_UNIQUE', severity: input, trigger: 'daily' },
        }],
      }, 'QualityRule');
      assert.equal(payload.severity, expected, `severity=${input}`);
    }
  });

  test('指标 payload 携带新协议业务字段，清洗依赖/旧字段不进入 payload', () => {
    const input = {
      indicators: [{
        code: 'olist_m01_gmv',
        proposedId: 'metric:olist_m01_gmv',
        name: 'GMV',
        fields: {
          caliber: '有效订单金额之和', definition: '平台成交总额', metricGrain: '订单商品行', unit: 'BRL',
          direction: 'higher_better', rounding: '2', querySemantics: '{"compare":"period"}',
          drillPaths: '[{"name":"by_state","steps":[]}]',
          caliberVersion: 'v2', aliases: '["GMV","交易额"]', usesCleaning: 'cln_amount_invalid_nullify',
        },
      }],
      cleaningRules: [{
        code: 'cln_amount_invalid_nullify',
        proposedId: 'cleaning:dw/cln_amount_invalid_nullify',
        fields: { name: '金额非法值处理', action: 'fill-missing', cleaningVersion: 'v2' },
      }],
    };
    const model = { ...base, ...input } as DesignDocModel;
    const built = buildDesignDocProposalPlan({
      model,
      docPath: 'docs/olist/olist_数仓设计.md',
      projectName: 'olist_project',
      ruleValidations: validationsFor(model),
    });
    const metricAsset = built.assets.find(asset => asset.entityType === 'Metric')!;
    const payload = metricAsset.content.payload as Record<string, unknown>;
    assert.equal(payload.caliberVersion, 'v2');
    assert.equal(payload.grain, '订单商品行');
    assert.equal(payload.definition, '平台成交总额；口径：有效订单金额之和');
    assert.equal(payload.caliber, '平台成交总额；口径：有效订单金额之和');
    assert.deepEqual(payload.aliases, ['GMV', '交易额']);
    assert.equal(payload.direction, 'higher_better');
    assert.equal(payload.rounding, 2);
    assert.equal(Object.hasOwn(payload, 'meaning'), false);
    assert.equal(Object.hasOwn(payload, 'dependsOnCleaning'), false);
    assert.equal(Object.hasOwn(payload, 'usesCleaning'), false);
    assert.equal(Object.hasOwn(payload, 'indicatorKind'), false);
    assert.equal(payload.timeBinding, undefined);
    assert.deepEqual(metricAsset.content.relations.usesCleaning, undefined);
  });

  test('回写实现字段只采用后端 READY 候选，模型篡改的 computation/sourceTable/params 不进入 payload', () => {
    const input = model();
    input.indicators[0]!.fields.materialization = 'EVIL METRIC SQL';
    input.indicators[0]!.fields.computation = '{"kind":"expr","formula":"EVIL"}';
    input.indicators[0]!.fields.computationBasis = 'EVIL BASIS';
    input.indicators[0]!.fields.sourceTable = 'EVIL_TABLE';
    input.indicators[0]!.fields.sourceAssetId = 'field:EVIL';
    input.cleaningRules[0]!.fields.expression = 'EVIL CLEANING SQL';
    input.cleaningRules[0]!.fields.params = '{"keys":["evil"],"keep":"first"}';
    input.qualityRules[0]!.fields.expression = 'EVIL QUALITY SQL';
    input.qualityRules[0]!.fields.targetAssetId = 'field:EVIL';
    const validations = validationsFor(input);
    const built = buildDesignDocProposalPlan({
      model: input, docPath: 'docs/olist/olist_数仓设计.md', projectName: 'p', ruleValidations: validations,
    });
    const metricAsset = built.assets.find(asset => asset.entityType === 'Metric')!;
    const cleaningAsset = built.assets.find(asset => asset.entityType === 'CleaningRule')!;
    const qualityAsset = built.assets.find(asset => asset.entityType === 'QualityRule')!;
    const metric = metricAsset.content.payload;
    const cleaning = cleaningAsset.content.payload;
    const quality = qualityAsset.content.payload;
    assert.equal(JSON.stringify(metric).includes('EVIL'), false);
    assert.equal(metric.sourceTable, 'dwd_order');
    assert.ok(metric.computation && typeof metric.computation === 'object');
    assert.deepEqual(metric.computation, { kind: 'agg', fn: 'sum' });
    assert.equal(JSON.stringify(metricAsset.content.relations).includes('EVIL'), false);
    assert.equal(cleaning.params.expression, undefined);
    assert.equal(quality.params.checkSql, 'SELECT 1');
  });

  test('缺少/非 READY/类型或 code 不匹配的指标候选拒绝生成计划', () => {
    const input = model();
    const validations = validationsFor(input);
    const make = (ruleValidations: Record<string, ProposalRuleValidation>) => () => buildDesignDocProposalPlan({
      model: input, docPath: 'docs/olist/olist_数仓设计.md', projectName: 'p', ruleValidations,
    });
    assert.throws(make({ ...validations, olist_m01_gmv: undefined as unknown as ProposalRuleValidation }), /E_SQL_RULE_VALIDATION_REQUIRED/);
    assert.throws(make({ ...validations, olist_m01_gmv: { ...validations.olist_m01_gmv!, status: 'NEEDS_INPUT' } }), /E_SQL_RULE_VALIDATION_REQUIRED/);
    assert.throws(make({ ...validations, olist_m01_gmv: { ...validations.olist_m01_gmv!, entityType: 'QualityRule' } }), /E_SQL_RULE_VALIDATION_REQUIRED/);
    assert.throws(make({ ...validations, olist_m01_gmv: { ...validations.olist_m01_gmv!, code: 'OTHER' } }), /E_SQL_RULE_VALIDATION_REQUIRED/);
  });

  test('指标/清洗/质检的 remark 进入回写 payload，空占位符不写入', () => {
    const metric = payloadOf({
      indicators: [{
        code: 'olist_m01_gmv', proposedId: 'metric:olist_m01_gmv', name: 'GMV',
        fields: { remark: '交易总额口径备注' },
      }],
    }, 'Metric');
    assert.equal(metric.remark, '交易总额口径备注');

    const cleaning = payloadOf({
      cleaningRules: [{
        code: 'cln_city_normalize', proposedId: 'cleaning:cln_city_normalize', name: '城市标准化',
        fields: { action: 'normalize-format', remark: '城市名大小写统一备注' },
      }],
    }, 'CleaningRule');
    assert.equal(cleaning.remark, '城市名大小写统一备注');

    const quality = payloadOf({
      qualityRules: [{
        code: 'q01_order_pk_unique', proposedId: 'quality:q01_order_pk_unique', name: '订单标识唯一',
        fields: { type: 'PRIMARY_KEY_UNIQUE', target: 'dwd_olist_order_fact_d.order_id', remark: '主键唯一性备注' },
      }],
    }, 'QualityRule');
    assert.equal(quality.remark, '主键唯一性备注');

    const blank = payloadOf({
      indicators: [{
        code: 'olist_m01_gmv', proposedId: 'metric:olist_m01_gmv', name: 'GMV',
        fields: { remark: '—' },
      }],
    }, 'Metric');
    assert.equal(Object.hasOwn(blank, 'remark'), false);
  });

  test('清洗 payload 携带 cleaningVersion 与 predecessorCleaning', () => {
    const payload = payloadOf({
      cleaningRules: [{
        code: 'cln_city_normalize',
        proposedId: 'cleaning:cln_city_normalize',
        name: '城市标准化',
        fields: {
          action: 'normalize-format', sourceTable: 'olist_customers', targetTable: 'dim_olist_order_customer',
          cleaningVersion: 'v2', predecessorCleaning: 'v1',
        },
      }],
    }, 'CleaningRule');
    assert.equal(payload.cleaningVersion, 'v2');
    assert.equal(payload.predecessorCleaning, 'v1');
  });

  test('清洗 payload.sourceTable 归一为 canonical SourceTable ID（R-CL34）', () => {
    const input = model();
    input.cleaningRules[0]!.fields.sourceTable = 'dwd_olist_order_fact_d';
    const ruleValidations = validationsFor(input);
    ruleValidations.c_dedupe = {
      ...ruleValidations.c_dedupe!,
      assetId: 'cleaning:hive/olist_dwd/dwd_olist_order_fact_d/rs_olist/v1/c_dedupe',
      validatedInputs: { sourceTable: 'dwd_olist_order_fact_d' },
    };
    const plan = buildDesignDocProposalPlan({
      model: input, docPath: 'docs/olist/olist_数仓设计.md', projectName: 'p', ruleValidations,
    });
    const cleaning = plan.assets.find(asset => asset.collection === 'cleaningRules')!;
    assert.equal(cleaning.content.payload.sourceTable, 'table:hive/olist_dwd/dwd_olist_order_fact_d');
  });
});

describe('ValueDomain / 下钻约束 / 字段层级 / 字段别名回写计划', () => {
  const fieldState = 'table:hive/dim/dim_olist_region/customer_state';
  const fieldCity = 'table:hive/dim/dim_olist_region/customer_city';
  const fieldStatus = 'table:hive/dwd/dwd_olist_order_fact_d/order_status';

  test('输出 ValueDomain 资产（无 status/source/evidence）与 SourceField 关系补丁', () => {
    const input = model();
    input.design = {
      ...(input.design ?? { layers: [], tableMappings: [] }),
      valueDomains: [{
        name: 'order_status',
        label: '订单状态',
        valueType: 'string',
        values: [
          { code: 'INIT', label: '待支付', aliases: ['未支付'], ordinal: 10 },
          { code: 'PAID', label: '已支付' },
        ],
        usedBy: [fieldStatus],
        remark: '交易订单状态码表',
      }],
      fieldHierarchies: [{ child: fieldCity, parent: fieldState, remark: '城市归属州' }],
    };
    const plan = buildDesignDocProposalPlan({
      model: input, docPath: 'docs/olist/olist_数仓设计.md', projectName: 'olist_project',
      ruleValidations: validationsFor(input),
    });
    const valueDomain = plan.assets.find(asset => asset.entityType === 'ValueDomain')!;
    assert.equal(valueDomain.assetId, 'valuedomain:order_status');
    assert.deepEqual(valueDomain.content.payload, {
      name: 'order_status',
      label: '订单状态',
      valueType: 'string',
      source: '内嵌枚举',
      values: [
        { code: 'INIT', label: '待支付', aliases: ['未支付'], ordinal: 10 },
        { code: 'PAID', label: '已支付' },
      ],
      remark: '交易订单状态码表',
    });
    for (const forbidden of ['status', 'evidence']) {
      assert.equal(Object.hasOwn(valueDomain.content.payload, forbidden), false);
    }
    const statusPatch = plan.assets.find(asset => asset.assetId === fieldStatus)!;
    assert.equal(statusPatch.entityType, 'SourceField');
    assert.deepEqual(statusPatch.relationPatch, { usesValueDomain: 'valuedomain:order_status' });
    const hierarchyPatch = plan.assets.find(asset => asset.assetId === fieldCity)!;
    assert.deepEqual(hierarchyPatch.relationPatch, { parentField: fieldState });
  });

  test('指标回写只采用后端候选中的 relations.sliceableBy，不从 1.4 业务维度推导', () => {
    const input = model();
    input.indicators[0]!.fields.drill = '客户州、客户城市';
    const validations = validationsFor(input);
    validations.olist_m01_gmv = {
      ...validations.olist_m01_gmv!,
      payload: { computation: { kind: 'agg', fn: 'sum' } },
      relations: { sliceableBy: [fieldState, fieldCity] },
    };
    const plan = buildDesignDocProposalPlan({
      model: input, docPath: 'docs/olist/olist_数仓设计.md', projectName: 'olist_project',
      ruleValidations: validations,
    });
    const metric = plan.assets.find(asset => asset.entityType === 'Metric')!;
    assert.deepEqual(metric.content.relations.sliceableBy, [fieldState, fieldCity]);
  });

  test('ruleBusinessInputs 优先传递 design.metricDrills 的 sliceableBy', () => {
    const input = model();
    input.design = {
      ...(input.design ?? { layers: [], tableMappings: [] }),
      metricDrills: [{ metricCode: 'olist_m01_gmv', sliceableBy: [fieldState] }],
    };
    const metric = input.indicators[0]!;
    const source = ruleSqlForItem('indicators', metric, input)!;
    const businessInputs = source.businessInputs[metric.code] as Record<string, unknown>;
    assert.deepEqual(businessInputs.sliceableBy, [fieldState]);
  });
});
