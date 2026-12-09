import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mapRequirementModelRecords } from '../src/common/requirement-submission/requirement-model-records';
import { submitRequirementRecordWorkflow } from '../src/common/requirement-submission/requirement-record-workflow';
import { REQUIREMENT_MODEL_SCHEMA_VERSION, type RequirementModel } from '../src/common/requirement-model/types';
import { loadBrowserRequirementModel } from '../src/browser/dataforge/requirement/requirement-model-file';

function model(): RequirementModel {
  return {
    schemaVersion: REQUIREMENT_MODEL_SCHEMA_VERSION,
    documentHash: 'a'.repeat(64),
    indicators: [{
      code: 'M001', proposedId: 'metric:dw/M001',
      fields: { name: '销售额', caliber: 'SUM(amount)', source: 'orders', status: '拟新增' }
    }],
    cleaningRules: [{
      code: 'cln_orders_id_not_null', proposedId: 'cleaning:dw/cln_orders_id_not_null',
      fields: {
        phase: 'ods', action: 'filter-rows', sourceTable: 'orders', targetTable: 'orders',
        targetLevel: 'row', params: JSON.stringify({ predicate: 'id IS NOT NULL', keep: 'reject' })
      }
    }],
    qualityRules: [{
      code: 'q_orders_id_not_null', proposedId: 'quality:dw/q_orders_id_not_null',
      fields: { type: 'NOT_NULL', target: 'orders.id', handling: '阻断', trigger: 'on-load' }
    }],
    acceptanceItems: [{ code: 'AC-1', name: '口径核对', fields: { criteria: '与汇总一致' } }],
    deliveryObjects: [{ code: 'DO-1', name: 'ADS 表', fields: { path: 'sqls/ads/ads.sql' } }],
    openQuestions: []
  };
}

function gateway() {
  const record = {
    filePath: 'docs/sales/sales_开发需求.md', reqVersion: 1, reqStatus: 0, reqContent: '',
    indicators: [], cleaningRules: [], qualityRules: [], acceptanceItems: [], deliveryObjects: []
  };
  const calls: string[] = [];
  return {
    calls,
    gateway: {
      open: async (payload: unknown) => { calls.push('open'); return { record, changed: false, payload }; },
      saveDraft: async (payload: unknown) => {
        calls.push('saveDraft');
        return { record: { ...record, reqVersion: 2, ...(payload as object) }, changed: true };
      },
      validate: async () => { calls.push('validate'); return { filePath: record.filePath, reqVersion: 2, reqStatus: 0, passed: true, issues: [] }; },
      removalImpact: async () => ({ removedCount: 0, assets: [], deletable: true, confirmationRequired: false }),
      publish: async () => ({ ...record, reqStatus: 1, reqVersion: 3 }),
      submitProposals: async () => []
    }
  };
}

describe('requirement model records', () => {
  it('五类模型条目直接进入 DTO，不经过 Markdown 解析', () => {
    const mapped = mapRequirementModelRecords(model());
    assert.equal(mapped.issues.length, 0);
    assert.equal(mapped.indicators[0].code, 'M001');
    assert.equal(mapped.cleaningRules[0].ruleCode, 'cln_orders_id_not_null');
    assert.equal((mapped.cleaningRules[0].params as Record<string, unknown>).predicate, 'id IS NOT NULL');
    assert.equal(mapped.qualityRules[0].ruleType, 'NOT_NULL');
    assert.equal(mapped.acceptanceItems[0].code, 'AC-1');
    assert.equal(mapped.deliveryObjects[0].code, 'DO-1');
  });

  it('removed 条目不会被 mapper 丢弃，workflow 在 removal-impact 处停止且不上线', async () => {
    const removedModel = model();
    removedModel.indicators[0].changeStatus = 'removed';
    const mapped = mapRequirementModelRecords(removedModel);
    assert.equal(mapped.indicators.length, 1);
    assert.equal(mapped.indicators[0].changeStatus, 'removed');

    const api = gateway();
    api.gateway.removalImpact = async () => {
      api.calls.push('removalImpact');
      return {
        removedCount: 1,
        assets: [],
        deletable: false,
        confirmationRequired: true,
        confirmationToken: 'removal-token'
      };
    };
    const result = await submitRequirementRecordWorkflow({
      filePath: 'docs/sales/sales_开发需求.md',
      document: 'model-projection-not-needed-for-dto',
      requirementModel: removedModel,
      gateway: api.gateway as never
    });
    assert.equal(result.ok, false);
    assert.match(result.message, /删除影响/);
    assert.ok(api.calls.includes('removalImpact'));
    assert.ok(!api.calls.includes('publish'));
    assert.ok(!api.calls.includes('submitProposals'));
  });

  it('workflow 使用模型五类条目，且不调用 Markdown 预检阻断', async () => {
    const api = gateway();
    const result = await submitRequirementRecordWorkflow({
      filePath: 'docs/sales/sales_开发需求.md',
      // 故意不是可解析 Markdown：模型是唯一条目事实源，workflow 不应再解析正文。
      document: 'model-projection-not-needed-for-dto',
      requirementModel: model(),
      gateway: api.gateway as never
    });
    assert.equal(result.ok, true, result.message);
    assert.ok(api.calls.includes('open'));
  });

  it('模型缺少稳定 ID 时在 open 前阻断', async () => {
    const invalid = model();
    invalid.indicators[0].proposedId = undefined;
    const api = gateway();
    const result = await submitRequirementRecordWorkflow({
      filePath: 'docs/sales/sales_开发需求.md', document: '', requirementModel: invalid,
      gateway: api.gateway as never
    });
    assert.equal(result.ok, false);
    assert.deepEqual(api.calls, []);
  });

  it('workflow 缺模型参数时返回 REQUIRED，gateway 零调用', async () => {
    const api = gateway();
    const result = await submitRequirementRecordWorkflow({
      filePath: 'docs/sales/sales_开发需求.md', document: '# old markdown only',
      requirementModel: undefined as unknown as RequirementModel,
      gateway: api.gateway as never
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'E_REQUIREMENT_MODEL_REQUIRED');
    assert.deepEqual(api.calls, []);
  });

  it('浏览器入口无 Node API：缺失/非法 hash 分别阻断', async () => {
    const docUri = 'docs/sales/sales_开发需求.md';
    const missing = await loadBrowserRequirementModel({
      docUri,
      document: '# old markdown only',
      readText: async () => { throw Object.assign(new Error('not found'), { status: 404 }); },
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'E_REQUIREMENT_MODEL_REQUIRED');

    const current = model();
    const stale = await loadBrowserRequirementModel({
      docUri,
      document: '# changed markdown',
      readText: async () => JSON.stringify(current),
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.code, 'E_REQUIREMENT_MODEL_STALE');
  });
});
