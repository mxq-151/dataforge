// @ts-nocheck
/**
 * 问数工具：scope / metrics / sql。
 * 复用 agentkit/agents/shared/lib/ontology 的后端客户端；只读 SQL 由本地 + 后端双重校验。
 */
import { defineTool } from '@deepseek-ai/dsh-tools';
import { presetAllows, presetOf } from '../lib/preset';
import {
  getPublishCurrent,
  listAssets,
  queryTargets,
  runQuery,
  validateQuery
} from '../../../agentkit/agents/shared/lib/ontology';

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

function assetPayload(record) {
  return record?.payload?.payload ?? record?.payload ?? {};
}

function readOnlyGuard(sql) {
  const text = String(sql ?? '').trim();
  if (!/^(select|with)\b/i.test(text)) {
    throw new Error('只允许 SELECT / WITH 查询');
  }
  if (text.replace(/;\s*$/, '').includes(';')) {
    throw new Error('只允许单条语句');
  }
  if (/\b(insert|update|delete|drop|alter|create|truncate|grant|revoke|call|merge|replace)\b/i.test(text)) {
    throw new Error('检测到写操作关键字，拒绝执行');
  }
  return text;
}

/** 按任务预设注册：未选中的工具直接不出现在本 step 的 tool schema 里。 */
function registerPresetTool(ctx, tool) {
  return ctx.tools.register(tool, {
    when: context => presetAllows(presetOf(context.agent), tool.name)
  });
}

export function registerQa(ctx) {
  registerPresetTool(ctx, defineTool({
    name: 'df_qa_scope',
    description: '钉定当前发布版，返回可查询数据源、表清单与已有指标。问数/分析第一步必须先调用。',
    parameters: {
      question: { type: 'string', required: true, description: '用户问题原文，用于日志与后续口径解析' }
    },
    output: OUTPUT,
    execute: async (args) => {
      const current = unwrap(await getPublishCurrent());
      const targets = unwrap(await queryTargets({ publishVersion: current.publishVersion }));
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
        question: args.question,
        publishVersion: current.publishVersion,
        schemaRelease: current.schemaRelease ?? null,
        datasources: (targets.targets ?? []).map(target => ({
          datasourceId: target.datasourceId,
          name: target.name,
          type: target.type,
          dialect: target.dialect ?? null,
          tables: (target.tables ?? []).filter(table => table.permitted).map(table => table.physicalId)
        })),
        tables: (tables.records ?? []).map(record => {
          const payload = assetPayload(record);
          return {
            assetId: record.assetId,
            name: payload.table ?? record.assetId.split('/').pop(),
            db: payload.db ?? null,
            comment: payload.comment ?? null
          };
        }),
        metrics: (metrics.records ?? []).map(record => {
          const payload = assetPayload(record);
          return {
            assetId: record.assetId,
            code: payload.code ?? null,
            name: payload.name ?? null,
            unit: payload.unit ?? null,
            refresh: payload.refresh ?? null
          };
        })
      };
    }
  }));

  registerPresetTool(ctx, defineTool({
    name: 'df_qa_metrics',
    description: '按关键字查询指标口径（名称/code/单位/来源表）。没有命中时明确返回空列表。',
    parameters: {
      keyword: { type: 'string', description: '指标名称或 code 关键字；空表示列出全部' }
    },
    output: OUTPUT,
    execute: async (args) => {
      const current = unwrap(await getPublishCurrent());
      const metrics = unwrap(await listAssets({
        entityType: 'Metric',
        publishVersion: current.publishVersion,
        size: 500,
        includePayload: true
      }));
      const keyword = String(args.keyword ?? '').trim().toLowerCase();
      const rows = (metrics.records ?? [])
        .map(record => {
          const payload = assetPayload(record);
          return {
            assetId: record.assetId,
            code: payload.code ?? null,
            name: payload.name ?? null,
            unit: payload.unit ?? null,
            refresh: payload.refresh ?? null,
            sourceTable: payload.sourceTable ?? null,
            formula: payload.formula ?? null
          };
        })
        .filter(row =>
          !keyword ||
          String(row.code ?? '').toLowerCase().includes(keyword) ||
          String(row.name ?? '').toLowerCase().includes(keyword)
        );
      return { publishVersion: current.publishVersion, keyword: args.keyword ?? null, metrics: rows };
    }
  }));

  registerPresetTool(ctx, defineTool({
    name: 'df_qa_sql',
    description: '执行只读 SQL（SELECT/WITH）。会先做静态校验，再由后端强制行数/超时/权限。禁止写操作与多语句。',
    parameters: {
      publishVersion: { type: 'number', required: true, description: 'df_qa_scope 返回的发布版' },
      datasourceId: { type: 'number', required: true, description: 'df_qa_scope 返回的数据源 ID' },
      sql: { type: 'string', required: true, description: '只读 SQL，单条语句' },
      maxRows: { type: 'number', description: '最大返回行数，默认 200' }
    },
    output: OUTPUT,
    execute: async (args) => {
      const sql = readOnlyGuard(args.sql);
      const maxRows = Number(args.maxRows ?? 200);
      const validation = unwrap(await validateQuery({
        publishVersion: Number(args.publishVersion),
        datasourceId: Number(args.datasourceId),
        sql,
        maxRows
      }));
      if (!validation.valid || !validation.readOnly) {
        throw new Error(
          `SQL 校验失败：${(validation.errors ?? []).map(item => item.message).join('；') || '非只读语句'}`
        );
      }
      const result = unwrap(await runQuery({
        publishVersion: Number(args.publishVersion),
        datasourceId: Number(args.datasourceId),
        sql,
        maxRows
      }));
      return {
        sql,
        columns: result.columns,
        rows: result.rows,
        rowCount: result.rowCount,
        truncated: result.truncated,
        elapsedMs: result.elapsedMs,
        warnings: result.warnings ?? []
      };
    }
  }));
}
