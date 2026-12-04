// @ts-nocheck
/**
 * 本体建模工具：snapshot / validate / submit-spec / push-drafts。
 * 只写草稿，绝不 approve/publish。
 */
import { defineTool } from '@deepseek-ai/dsh-tools';
import { presetAllows, presetOf } from '../lib/preset';
import {
  getLatestSchemaRelease,
  getPublishCurrent,
  listAssets,
  validateGraph
} from '../../../agentkit/agents/shared/lib/ontology';
import { requestJson } from '../../../agentkit/agents/shared/lib/http';
import { sessionIdOf, stateOf } from '../lib/state';

const OUTPUT = {
  schema: { type: 'json' },
  render: (_args, value) => [
    { type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }
  ]
};

function unwrap(result) {
  if (!result || result.status !== 'ok') {
    throw new Error(`${result?.code ?? 'E_UNKNOWN'}: ${result?.message ?? '后端调用失败'}`);
  }
  return result.data;
}

function payloadOf(record) {
  return record?.payload?.payload ?? record?.payload ?? {};
}

/** 按任务预设注册：未选中的工具直接不出现在本 step 的 tool schema 里。 */
function registerPresetTool(ctx, tool) {
  return ctx.tools.register(tool, {
    when: context => presetAllows(presetOf(context.agent), tool.name)
  });
}

export function registerOntology(ctx) {
  registerPresetTool(ctx, defineTool({
    name: 'df_ontology_snapshot',
    description: '读取当前本体：发布版、schema 版本、可用源表与已有指标。后续规格只能引用这里返回的表/字段。',
    parameters: {
      requirement: { type: 'string', required: true, description: '用户需求原文' }
    },
    output: OUTPUT,
    execute: async (args) => {
      const current = unwrap(await getPublishCurrent());
      const release = unwrap(await getLatestSchemaRelease());
      const tables = unwrap(await listAssets({
        entityType: 'SourceEntity',
        publishVersion: current.publishVersion,
        size: 200,
        includePayload: true
      }));
      const metrics = unwrap(await listAssets({
        entityType: 'Metric',
        publishVersion: current.publishVersion,
        size: 200,
        includePayload: true
      }));
      return {
        requirement: args.requirement,
        publishVersion: current.publishVersion,
        schemaRelease: current.schemaRelease ?? release?.releaseVersion ?? null,
        tables: (tables.records ?? []).map(record => {
          const payload = payloadOf(record);
          return {
            assetId: record.assetId,
            name: payload.table ?? record.assetId.split('/').pop(),
            db: payload.db ?? null,
            keyFields: payload.keyFields ?? [],
            fields: (record.payload?.relations?.hasField ?? []).map(id => String(id).split('/').pop())
          };
        }),
        metrics: (metrics.records ?? []).map(record => {
          const payload = payloadOf(record);
          return {
            assetId: record.assetId,
            code: payload.code ?? null,
            name: payload.name ?? null,
            unit: payload.unit ?? null,
            refresh: payload.refresh ?? null
          };
        }),
        vocabulary: release?.vocabulary?.vocabularies ?? {}
      };
    }
  }));

  registerPresetTool(ctx, defineTool({
    name: 'df_ontology_validate',
    description: '建议性图校验（不写库、不阻断）。提交规格前用于检查实体/关系/领域是否完整。',
    parameters: {
      releaseVersion: { type: 'string', description: 'schema 发布版，缺省用最新' },
      domainCode: { type: 'string', description: '业务域 code' },
      entityTypes: { type: 'array', items: { type: 'string' }, description: '要校验的实体类型列表' }
    },
    output: OUTPUT,
    execute: async (args) => {
      const result = unwrap(await validateGraph({
        releaseVersion: args.releaseVersion,
        domainCode: args.domainCode,
        entityTypes: args.entityTypes
      }));
      return result;
    }
  }));

  registerPresetTool(ctx, defineTool({
    name: 'df_submit_ontology_spec',
    description: '提交本体建模规格（JSON 字符串）。必须包含 metrics/cleaning/quality/questions 四类数组；成功后本轮才算完成。',
    parameters: {
      specJson: { type: 'string', required: true, description: '规格 JSON 字符串，含 metrics/cleaning/quality/questions' }
    },
    output: OUTPUT,
    execute: async (args, exec) => {
      let spec;
      try {
        spec = JSON.parse(args.specJson);
      } catch (error) {
        throw new Error(`规格不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
      }
      const required = ['metrics', 'cleaning', 'quality', 'questions'];
      for (const key of required) {
        if (!Array.isArray(spec?.[key])) {
          throw new Error(`规格缺少数组字段 ${key}`);
        }
      }
      const sessionId = sessionIdOf(exec.agent);
      const state = stateOf(sessionId);
      state.submittedSpec = spec;
      state.submittedAt = Date.now();
      return {
        ok: true,
        counts: {
          metrics: spec.metrics.length,
          cleaning: spec.cleaning.length,
          quality: spec.quality.length,
          questions: spec.questions.length
        },
        note: '规格已接收。写回草稿前必须得到用户明确确认。'
      };
    }
  }));

  registerPresetTool(ctx, defineTool({
    name: 'df_push_drafts',
    description: '把已确认的草稿写入本体（仅 draft，不 approve/publish）。必须 confirm=true，且 drafts 为 [{entityType, assetId, payload, relations?}]。',
    parameters: {
      confirm: { type: 'boolean', required: true, description: '必须为 true' },
      draftsJson: { type: 'string', required: true, description: '草稿数组 JSON 字符串' }
    },
    output: OUTPUT,
    execute: async (args) => {
      if (args.confirm !== true) {
        throw new Error('写回需要 confirm=true');
      }
      let drafts;
      try {
        drafts = JSON.parse(args.draftsJson);
      } catch (error) {
        throw new Error(`drafts 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
      }
      if (!Array.isArray(drafts) || drafts.length === 0) {
        throw new Error('drafts 必须是非空数组');
      }
      const created = [];
      const failures = [];
      for (const draft of drafts) {
        if (!draft?.entityType || !draft?.assetId) {
          failures.push({ assetId: draft?.assetId ?? null, error: '缺少 entityType/assetId' });
          continue;
        }
        try {
          const outcome = await requestJson('/api/ontology/v2/assets/drafts', {
            method: 'POST',
            body: draft
          });
          created.push({
            assetId: draft.assetId,
            entityType: draft.entityType,
            assetVersion: outcome?.assetVersion,
            contentHash: outcome?.contentHash
          });
        } catch (error) {
          failures.push({
            assetId: draft.assetId,
            error: error instanceof Error ? error.message : String(error)
          });
        }
      }
      if (failures.length > 0) {
        throw new Error(
          `写回失败 ${failures.length}/${drafts.length}：${failures
            .slice(0, 5)
            .map(item => `${item.assetId} -> ${item.error}`)
            .join('；')}`
        );
      }
      return {
        ok: true,
        count: created.length,
        assets: created,
        note: '仅写入草稿，未 approve/publish。'
      };
    }
  }));
}
