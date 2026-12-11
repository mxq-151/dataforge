import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  buildDesignDocProposalPlan,
  designDocBatchId,
  type DesignDocModel,
} from '../src/common/design-doc-model';

function model(): DesignDocModel {
  return {
    schemaVersion: 'design-doc/v1',
    documentHash: 'a'.repeat(64),
    indicators: [{
      code: 'M_GMV',
      proposedId: 'metric:dw/gmv',
      name: 'GMV',
      fields: {
        name: 'GMV', caliber: 'SUM(price)', sourceTable: 'dwd_order', sourceAssetId: 'field:dw/order/price',
        additivity: '可加', time: 'pay_time',
      },
    }],
    cleaningRules: [{
      code: 'c_dedupe',
      proposedId: 'cleaning:dw/c_dedupe',
      fields: { name: '去重', action: 'dedupe', targetTable: 'dwd_order', targetFields: 'order_id', params: '{"keys":["order_id"],"keep":"latest"}' },
    }],
    qualityRules: [{
      code: 'Q_NOT_NULL',
      proposedId: 'quality:dw/q_not_null',
      fields: { name: '非空', type: 'NOT_NULL', target: 'dwd_order.order_id', handling: '阻断', trigger: 'on-load' },
    }],
    acceptanceItems: [{ code: 'A1', name: '验收 GMV', fields: { criteria: '与财务一致', priority: 'P0' } }],
    deliveryObjects: [{ code: 'D1', name: 'GMV 宽表', fields: { grain: '订单', materializes: 'M_GMV' } }],
    openQuestions: [],
  };
}

describe('design doc proposal plan', () => {
  test('batchId 使用项目名称 + 设计文档文件名', () => {
    assert.equal(designDocBatchId('test_project', '/workspace/docs/olist/olist_数仓设计.md'), 'test_project_olist_数仓设计.md');
    assert.throws(() => designDocBatchId('', 'x.md'), /项目名称/);
  });

  test('五类条目生成稳定资产，缺失 ID 使用文档路径和 code', () => {
    const plan = buildDesignDocProposalPlan({
      model: model(), docPath: 'docs/olist/olist_数仓设计.md', projectName: 'olist_project',
    });
    assert.equal(plan.batchId, 'olist_project_olist_数仓设计.md');
    assert.equal(plan.assets.length, 5);
    const byCollection = Object.fromEntries(plan.assets.map(asset => [asset.collection, asset]));
    assert.equal(byCollection.indicators.assetId, 'metric:dw/gmv');
    assert.equal(byCollection.cleaningRules.entityType, 'CleaningRule');
    assert.equal(byCollection.qualityRules.content.payload.ruleType, 'NOT_NULL');
    assert.equal(byCollection.qualityRules.content.payload.remediation.action, 'reject');
    assert.match(byCollection.acceptanceItems.assetId, /^acceptance:[0-9a-f]{8}\/A1$/);
    assert.match(byCollection.deliveryObjects.assetId, /^out:[0-9a-f]{8}\/D1$/);
    assert.deepEqual(byCollection.deliveryObjects.content.relations, { materializes: ['metric:dw/gmv'] });
    assert.equal(byCollection.indicators.content.payload.additivity, 'additive');
  });

  test('removed 条目进入删除计划，不生成写入内容', () => {
    const input = model();
    input.indicators[0].changeStatus = 'removed';
    input.qualityRules[0].changeStatus = 'removed';
    const plan = buildDesignDocProposalPlan({ model: input, docPath: 'docs/olist/olist_数仓设计.md', projectName: 'p' });
    assert.deepEqual(plan.removed.map(asset => asset.code), ['M_GMV', 'Q_NOT_NULL']);
    assert.equal(plan.assets.filter(asset => !asset.removed).length, 3);
  });

  test('同一文档与条目重复生成相同 ID，不依赖随机数', () => {
    const input = model();
    const first = buildDesignDocProposalPlan({ model: input, docPath: 'docs/olist/olist_数仓设计.md', projectName: 'p' });
    const second = buildDesignDocProposalPlan({ model: input, docPath: 'docs/olist/olist_数仓设计.md', projectName: 'p' });
    assert.deepEqual(first.assets.map(asset => asset.assetId), second.assets.map(asset => asset.assetId));
  });
});

describe('回写 payload：词表归一与升版字段', () => {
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

  const plan = (input: Partial<DesignDocModel>) =>
    buildDesignDocProposalPlan({
      model: { ...base, ...input } as DesignDocModel,
      docPath: 'docs/olist/olist_数仓设计.md',
      projectName: 'olist_project',
    });

  const payloadOf = (input: Partial<DesignDocModel>, entityType: string) =>
    plan(input).assets.find(asset => asset.entityType === entityType)?.content.payload as Record<string, any>;

  test('质检 trigger 业务周期词归一为 periodic，不再落成 on-load', () => {
    for (const trigger of ['daily', 'monthly', '每月', 'periodic']) {
      const payload = payloadOf({
        qualityRules: [{
          code: 'q01_order_pk_unique',
          fields: { target: 'olist_dwd.dwd_olist_order_fact_d.order_id', ruleType: 'PRIMARY_KEY_UNIQUE', severity: 'P0', trigger },
        }],
      }, 'QualityRule');
      assert.equal(payload.remediation.trigger, 'periodic', `trigger=${trigger}`);
    }
  });

  test('质检 severity 归一为 P0/P1/P2', () => {
    const cases: Array<[string, string]> = [['error', 'P0'], ['warn', 'P1'], ['阻断', 'P0'], ['提示', 'P2'], ['P2', 'P2']];
    for (const [input, expected] of cases) {
      const payload = payloadOf({
        qualityRules: [{
          code: 'q01_order_pk_unique',
          fields: { target: 'olist_dwd.dwd_olist_order_fact_d.order_id', ruleType: 'PRIMARY_KEY_UNIQUE', severity: input, trigger: 'daily' },
        }],
      }, 'QualityRule');
      assert.equal(payload.severity, expected, `severity=${input}`);
    }
  });

  test('指标 payload 携带 caliberVersion 与 dependsOnCleaning', () => {
    const payload = payloadOf({
      indicators: [{
        code: 'olist_m01_gmv',
        proposedId: 'metric:olist_m01_gmv',
        name: 'GMV',
        fields: {
          caliber: 'SUM(item_amount)', grain: '订单商品行', unit: 'BRL',
          caliberVersion: 'v2', dependsOnCleaning: 'cln_amount_invalid_nullify',
        },
      }],
    }, 'Metric');
    assert.equal(payload.caliberVersion, 'v2');
    assert.equal(payload.dependsOnCleaning, 'cln_amount_invalid_nullify');
  });

  test('清洗 payload 携带 cleaningVersion 与 predecessorCleaning', () => {
    const payload = payloadOf({
      cleaningRules: [{
        code: 'cln_city_normalize',
        proposedId: 'cleaning:cln_city_normalize',
        name: '城市标准化',
        fields: {
          action: 'normalize-format', sourceTable: 'olist_customers', targetTable: 'dim_olist_customer',
          cleaningVersion: 'v2', predecessorCleaning: 'v1',
        },
      }],
    }, 'CleaningRule');
    assert.equal(payload.cleaningVersion, 'v2');
    assert.equal(payload.predecessorCleaning, 'v1');
  });
});
