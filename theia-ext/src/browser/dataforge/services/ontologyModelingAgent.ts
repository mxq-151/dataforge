/**
 * 业务本体建模 Agent 调用适配层（前端驱动）。
 *
 * 建模逻辑全部在 agentkit `ontology-modeler` 里（后端不参与阶段划分）：
 * - 三个阶段固定为「实体类 → 属性 → 关系」，每次只处理一个阶段；
 * - 阶段内的 unit 规划（实体按表分组、属性按实体分组、关系按外键连通分量分组）→ `onto-stage-plan`；
 * - 阶段上下文（实体阶段只给表级信息、属性阶段只给实体字段、关系阶段只给外键约束）→ `onto-stage-context`；
 * - 阶段结果合并（属性回填、关系追加）→ `onto-merge-model`；
 * - 提交前自检 → `onto-check-model`。
 *
 * 本文件只做三件事：把 ddlDigest/当前模型序列化给 `onto-modeler`、用 JSON Schema 约束
 * 结构化输出、把结果交给工作台的归一化函数。这里不写提示词规则、不划 unit、不做合并。
 */

import { AgentClient, toEngineConfig } from '../agent/client';
import { getAuthToken } from '../api';
import { readAgentConfig } from './agent-config';
import { emptyModelSpec, normalizeModelSpec } from '../views/ontology-modeling/ontologyModelSpec';
import { mkdir } from '../bridge/fs';
import { buildModelingWorkspace } from '../utils/modelingWorkspace';
import type { DdlContext, ModelSpec } from '../api/ontologyModeling';

export const ONTOLOGY_MODELING_AGENT = 'onto-agent';

/** 人类建模顺序的三个阶段。 */
export type OntologyModelingStage = 'entities' | 'attributes' | 'relations';

/** 运行日志级别。 */
export type ModelingLogLevel = 'info' | 'success' | 'warn' | 'error';

/** 建模过程中回传给界面的运行日志（当前阶段 / 正在处理的 unit、表、实体 / 错误）。 */
export interface ModelingRunLog {
  level: ModelingLogLevel;
  /** 缺省表示与阶段无关的会话级日志。 */
  stage?: OntologyModelingStage;
  text: string;
  detail?: string;
}

/** 已规划的建模阶段；沿用批次的外形便于工作台顺序推进。 */
export interface OntologyModelingBatch {
  index: number;
  stage: OntologyModelingStage;
  /** 阶段编码，展示用。 */
  domainCode: string;
  /** 阶段名称。 */
  domainName: string;
  tableAssetIds: string[];
}

export interface OntologyModelingPlan {
  batches: OntologyModelingBatch[];
}

export interface OntologyModelingRunParams {
  /** 稳定模型身份；用于隔离工作空间并读取/校验当前建模记录。 */
  modelKey: string;
  /** 当前登录用户名，作为工作空间的用户隔离段；为空时用 anonymous。 */
  userName?: string;
  /** 建模会话的 DDL 指纹；Agent 只凭它按阶段加载上下文，不再传全量表字段。 */
  ddlDigest: string;
  databaseName?: string;
  datasourceId?: number;
  /** 截至上一阶段已确认的模型；实体阶段不传。 */
  currentModel?: ModelSpec;
  /** 当前阶段：实体类 → 属性 → 关系。 */
  stage: OntologyModelingStage;
  /** 用户在对话框里补充的建模目标/约束。 */
  instruction?: string;
  /** 本阶段超时（毫秒）；缺省按阶段默认值，也可在设置 config.modelingTimeouts 中按阶段覆盖。 */
  timeoutMs?: number;
  /** 建模过程运行日志回调：阶段、unit、表/实体、错误都会通过它实时回传。 */
  onLog?: (log: ModelingRunLog) => void;
}

export interface OntologyModelingRunResult {
  model: ModelSpec;
  /** Agent 返回的原始结构化结果，保存修订时可写入 agentMeta。 */
  raw: unknown;
}

/** 供 opencode `format` 使用的 ModelSpec 输出契约（与 kit 的 agent 输出约定一致）。 */
export const MODEL_SPEC_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['specVersion', 'domains', 'entities', 'relations', 'terms', 'openQuestions'],
  properties: {
    specVersion: { type: 'string', enum: ['model-spec/v1'] },
    domains: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['domainCode', 'name'],
        properties: {
          domainCode: { type: 'string', description: 'snake_case 业务域编码' },
          name: { type: 'string', description: '中文业务域名' },
          description: { type: 'string' },
          owner: { type: 'string' }
        }
      }
    },
    entities: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['entityCode', 'name', 'entityKind', 'domainCodes', 'representedBy', 'naturalKey', 'attributes'],
        properties: {
          entityCode: { type: 'string', description: 'snake_case 实体编码' },
          name: { type: 'string', description: '中文业务实体名' },
          entityKind: { type: 'string', enum: ['master', 'event', 'reference', 'relationship'] },
          entityNature: { type: 'string', enum: ['physical', 'derived', 'enumerated', 'role', 'abstract'] },
          derivationKind: {
            type: 'string',
            enum: ['declared_fk', 'identity_merge', 'aggregation', 'time_split', 'value_enum', 'geo_rollup', 'business_inference']
          },
          derivationNote: { type: 'string', description: '推导口径说明，例如：按稳定业务标识跨记录归并' },
          derivationSources: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                tableAssetId: { type: 'string' },
                fieldIds: { type: 'array', items: { type: 'string' } },
                columns: { type: 'array', items: { type: 'string' } },
                note: { type: 'string' }
              }
            }
          },
          abstract: { type: 'boolean', description: '抽象父类，不直接实例化' },
          subClassOf: { type: 'array', items: { type: 'string' }, description: '父概念编码' },
          enumIndividuals: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['code', 'label'],
              properties: {
                code: { type: 'string' },
                label: { type: 'string' },
                description: { type: 'string' },
                terminal: { type: 'boolean' }
              }
            }
          },
          description: { type: 'string' },
          grain: { type: 'string', description: '业务粒度，例如：一行/一个个体代表的业务对象' },
          domainCodes: { type: 'array', items: { type: 'string' } },
          representedBy: {
            type: 'array',
            items: { type: 'string' },
            description: '承载表资产 id，必须来自 DdlContext'
          },
          naturalKey: { type: 'array', items: { type: 'string' } },
          attributes: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['attributeCode', 'name', 'sourceFieldId', 'required'],
              properties: {
                attributeCode: { type: 'string' },
                name: { type: 'string' },
                sourceFieldId: { type: 'string', description: '字段资产 id，必须来自 DdlContext' },
                role: { type: 'string', enum: ['natural_key', 'descriptor', 'measure'] },
                required: { type: 'boolean' },
                valueDomain: {
                  type: 'object',
                  description: '可选值域；至少包含 allowedValues、allowedRange、observedRange 之一',
                  properties: {
                    allowedValues: {
                      type: 'array',
                      items: {
                        type: 'object',
                        required: ['code'],
                        properties: { code: { type: 'string' }, label: { type: 'string' }, description: { type: 'string' } }
                      }
                    },
                    allowedRange: { $ref: '#/$defs/valueRange' },
                    observedRange: {
                      allOf: [{ $ref: '#/$defs/valueRange' }],
                      properties: { sampleSize: { type: 'integer', minimum: 0 } }
                    },
                    unit: { type: 'string' },
                    source: { type: 'string', enum: ['manual_confirmed', 'agent_declared', 'ddl_declared', 'data_profile'] },
                    confirmed: { type: 'boolean', description: '仅 manual_confirmed 来源可为 true' }
                  }
                }
              }
            }
          }
        }
      }
    },
    relations: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['relationCode', 'name', 'fromEntity', 'toEntity', 'cardinality', 'optional', 'evidence'],
        properties: {
          relationCode: { type: 'string' },
          name: { type: 'string' },
          fromEntity: { type: 'string' },
          toEntity: { type: 'string' },
          cardinality: { type: 'string', enum: ['one_to_one', 'one_to_many', 'many_to_one', 'many_to_many'] },
          fromRole: { type: 'string' },
          toRole: { type: 'string' },
          optional: { type: 'boolean' },
          derivation: {
            type: 'string',
            enum: ['declared_fk', 'identity_merge', 'aggregation', 'time_split', 'value_enum', 'geo_rollup', 'business_inference']
          },
          derivationNote: { type: 'string' },
          inverseOf: { type: 'string', description: '反向关系编码' },
          domainCodes: { type: 'array', items: { type: 'string' } },
          evidence: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['tableAssetId', 'fromColumns', 'toColumns'],
              properties: {
                tableAssetId: { type: 'string' },
                constraintName: { type: 'string' },
                fromColumns: { type: 'array', items: { type: 'string' } },
                toColumns: { type: 'array', items: { type: 'string' } }
              }
            }
          }
        }
      }
    },
    terms: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['termCode', 'canonicalName'],
        properties: {
          termCode: { type: 'string' },
          canonicalName: { type: 'string' },
          locale: { type: 'string' },
          owner: { type: 'string' }
        }
      }
    },
    openQuestions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['question', 'category'],
        properties: {
          question: { type: 'string' },
          category: { type: 'string' },
          blocking: { type: 'boolean' },
          targetRef: { type: 'string' },
          status: { type: 'string', enum: ['open', 'answered', 'deferred'] }
        }
      }
    },
    provenance: { type: 'object', additionalProperties: true }
  },
  $defs: {
    valueRange: {
      type: 'object',
      properties: {
        min: { type: 'string', description: '十进制字符串' },
        max: { type: 'string', description: '十进制字符串' },
        includeMin: { type: 'boolean' },
        includeMax: { type: 'boolean' }
      }
    }
  }
} as const;

let gatewayPromise: Promise<AgentClient> | null = null;

async function getGateway(): Promise<AgentClient> {
  if (!gatewayPromise) {
    gatewayPromise = (async () => {
      const config = readAgentConfig();
      const client = new AgentClient({
        baseUrl: config.agentGatewayUrl || 'http://127.0.0.1:4098',
        token: (await getAuthToken()) ?? undefined
      });
      await client.switchEngine(await toEngineConfig(config, 'dsh'));
      return client;
    })();
    gatewayPromise.catch(() => {
      gatewayPromise = null;
    });
  }
  return gatewayPromise;
}

const errorText = (error: unknown): string => {
  if (error instanceof Error) {
    return error.message;
  }
  if (error && typeof error === 'object' && 'message' in error) {
    return String((error as { message: unknown }).message);
  }
  return JSON.stringify(error);
};

interface AgentRunOptions {
  title: string;
  /** 本模型专属工作目录；opencode 的读写与事件目录都落在这里。 */
  workspaceDirectory: string;
  payload: Record<string, unknown>;
  schema: Record<string, unknown>;
  timeoutMs: number;
  onLog?: (log: ModelingRunLog) => void;
}

const stageLabelOf = (stage: OntologyModelingStage | undefined): string =>
  STAGE_META.find(meta => meta.stage === stage)?.domainName ?? (stage || '建模');

const asRecord = (value: unknown): Record<string, unknown> | null => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
};

/** 工具输出是 JSON 字符串（agentkit 统一信封），解析失败时按空对象处理。 */
const parseOutput = (value: unknown): Record<string, unknown> | null => {
  if (typeof value !== 'string') {
    return asRecord(value);
  }
  try {
    return asRecord(JSON.parse(value));
  } catch {
    return null;
  }
};

const tableNamesOf = (bundle: Record<string, unknown> | null, limit = 6): string => {
  const tables = Array.isArray(bundle?.tables) ? (bundle?.tables as Array<Record<string, unknown>>) : [];
  const names = tables.map(table => String(table?.tableName ?? '').trim()).filter(Boolean);
  if (names.length === 0) {
    return '';
  }
  const shown = names.slice(0, limit).join('、');
  return names.length > limit ? `${shown} 等 ${names.length} 张` : shown;
};

const entityNamesOf = (bundle: Record<string, unknown> | null, limit = 6): string => {
  const entities = Array.isArray(bundle?.entities) ? (bundle?.entities as Array<Record<string, unknown>>) : [];
  const names = entities.map(entity => String(entity?.name ?? entity?.entityCode ?? '').trim()).filter(Boolean);
  if (names.length === 0) {
    return '';
  }
  const shown = names.slice(0, limit).join('、');
  return names.length > limit ? `${shown} 等 ${names.length} 个` : shown;
};

/** 把工具状态翻译成一条人类可读的运行日志。 */
function describeToolLog(
  tool: string,
  status: string,
  stage: OntologyModelingStage,
  input: Record<string, unknown>,
  output: Record<string, unknown> | null,
  error: unknown
): ModelingRunLog | null {
  const label = stageLabelOf(stage);
  const toolLabel = tool.replace(/^onto-/, '');
  if (status === 'running') {
    if (tool === 'onto-stage-plan') {
      return { level: 'info', stage, text: `规划${label}阶段的 unit…` };
    }
    if (tool === 'onto-stage-context') {
      const unitIndex = Number(input.unitIndex);
      const units = Array.isArray(input.units) ? (input.units as Array<Record<string, unknown>>) : [];
      const unit = Number.isFinite(unitIndex) && unitIndex >= 1 ? units[unitIndex - 1] : undefined;
      const title = unit?.title ? `：${String(unit.title)}` : '';
      const tableCount = Array.isArray(unit?.tableAssetIds) ? unit.tableAssetIds.length : 0;
      return {
        level: 'info',
        stage,
        text: `加载第 ${Number.isFinite(unitIndex) ? unitIndex : '?'} 个 unit 上下文${title}`,
        ...(tableCount > 0 ? { detail: `涉及 ${tableCount} 张表` } : {})
      };
    }
    if (tool === 'onto-merge-model') {
      return { level: 'info', stage, text: `合并本 unit 的${label}片段…` };
    }
    if (tool === 'onto-check-model') {
      return { level: 'info', stage, text: '模型自检中…' };
    }
    return null;
  }

  if (status === 'error') {
    // 收口后的并行多余调用由 kit 以 ok=true/noop 返回；若旧插件仍返回状态
    // 拒绝，也只作为提示，不计入“N 个错误”，避免误导用户以为模型失败。
    if (/E_STATE_TOOL|E_ALREADY_PASSED|already.*finalize|只需调用 onto-finalize/i.test(errorText(error))) {
      return { level: 'info', stage, text: `${label}阶段已自检通过，等待提交结果` };
    }
    return { level: 'error', stage, text: `${label}阶段 ${toolLabel} 执行失败：${errorText(error)}` };
  }

  if (status !== 'completed') {
    return null;
  }

  if (output?.noop === true) {
    return { level: 'info', stage, text: '本阶段已自检通过，等待提交结果' };
  }

  if (tool === 'onto-stage-plan') {
    const counts = asRecord(output?.counts) ?? {};
    const units = Number(counts.units ?? 0);
    const tables = Number(counts.tables ?? 0);
    const entities = Number(counts.entities ?? 0);
    return {
      level: 'success',
      stage,
      text: `阶段规划完成：${units} 个 unit`,
      detail: `${tables} 张表${entities > 0 ? `、${entities} 个实体` : ''}`
    };
  }

  if (tool === 'onto-stage-context') {
    const unit = asRecord(output?.unit);
    const title = unit?.title ? String(unit.title) : `${label} unit`;
    const tables = Array.isArray(output?.tables) ? output?.tables.length : 0;
    const names = tableNamesOf(output);
    if (stage === 'attributes') {
      const entityNames = entityNamesOf(output);
      return {
        level: 'success',
        stage,
        text: `已加载 ${title}`,
        detail: `${entityNames ? `实体：${entityNames}` : ''}${entityNames && names ? '；' : ''}${names ? `表：${names}` : ''}` || `${tables} 张表`
      };
    }
    return {
      level: 'success',
      stage,
      text: `已加载 ${title}`,
      detail: names ? `${tables} 张表：${names}` : `${tables} 张表`
    };
  }

  if (tool === 'onto-merge-model') {
    const counts = asRecord(output?.counts) ?? {};
    return {
      level: 'success',
      stage,
      text: `合并完成：实体 ${Number(counts.entities ?? 0)} 个、关系 ${Number(counts.relations ?? 0)} 条`
    };
  }

  if (tool === 'onto-check-model') {
    const issues = Array.isArray(output?.issues) ? (output?.issues as Array<Record<string, unknown>>) : [];
    const blocking = issues.filter(issue => issue?.severity === 'error').length;
    if (output?.ok === true) {
      return { level: 'success', stage, text: '模型自检通过' };
    }
    return {
      level: 'warn',
      stage,
      text: `模型自检发现 ${issues.length} 个问题`,
      ...(blocking > 0 ? { detail: `${blocking} 个阻断问题，仍需修正后重试` } : {})
    };
  }

  return null;
}

/**
 * 订阅 opencode 全局事件流，把当前会话的工具调用翻译成运行日志。
 * 只监听本会话，且对同一 callID 的状态变化去重，避免流式更新刷屏。
 */
function subscribeRunLogs(
  client: AgentClient,
  sessionId: string,
  onLog: (log: ModelingRunLog) => void,
  stage: OntologyModelingStage
): () => void {
  const seen = new Set<string>();
  client.connect(event => {
    if (event.type === 'part.updated' && event.part.sessionId === sessionId && event.part.type === 'tool') {
      const part = event.part;
      const tool = part.name;
      if (tool !== 'onto-stage-plan' && tool !== 'onto-stage-context' && tool !== 'onto-merge-model' && tool !== 'onto-check-model') {
        return;
      }
      const status = part.status;
      const dedupeKey = `${part.callId}:${status}`;
      if (seen.has(dedupeKey)) return;
      seen.add(dedupeKey);
      const input = part.input ?? {};
      const eventStage = STAGE_META.some(meta => meta.stage === input.stage) ? (input.stage as OntologyModelingStage) : stage;
      const log = describeToolLog(tool, status, eventStage, input, parseOutput(part.output), part.error);
      if (log) onLog(log);
      return;
    }
    if (event.type === 'engine.error') {
      onLog({ level: 'error', stage, text: `模型调用异常：${event.error.message}` });
    }
  });
  return () => client.disconnect();
}

/** 从最终 assistant 文本或工具输出中提取模型 JSON；不把任意中间对象当成 ModelSpec。 */
export function extractModelResult(messages: Array<{ role?: string; parts?: Array<{ type?: string; text?: string; output?: string }> }>): unknown {
  const candidates: string[] = [];
  for (const message of [...messages].reverse()) {
    if (message.role !== 'assistant') continue;
    for (const part of [...(message.parts ?? [])].reverse()) {
      if (part?.type === 'text' && part.text) candidates.push(part.text);
      if (part?.type === 'tool' && part.output) candidates.push(part.output);
    }
  }
  for (const text of candidates) {
    const direct = parseJsonCandidate(text);
    const envelope = direct && typeof direct === 'object' ? direct as Record<string, unknown> : null;
    // 业务工具失败信封即使带 model 也不能当作成功结果，必须先于解包检查。
    if (envelope?.ok === false) continue;
    const nestedCandidates = [envelope?.structured, envelope?.model, asRecord(envelope?.data)?.model];
    for (const nested of nestedCandidates) {
      if (looksLikeModelSpec(nested)) return nested;
    }
    if (looksLikeModelSpec(direct)) return direct;
  }
  return null;
}

function parseJsonCandidate(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // 继续尝试代码围栏或首个完整对象。
  }
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenced?.[1]) {
    try {
      return JSON.parse(fenced[1].trim());
    } catch {
      // ignore
    }
  }
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(trimmed.slice(start, end + 1));
    } catch {
      return null;
    }
  }
  return null;
}

function looksLikeModelSpec(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return Array.isArray(record.entities) && Array.isArray(record.relations);
}

/** 一次 DSH 会话：投递 payload，等待本轮结束后提取模型 JSON。 */
async function runAgent(options: AgentRunOptions): Promise<unknown> {
  const client = await getGateway();
  const created = await client.createSession({
    title: options.title,
    directory: options.workspaceDirectory,
    engine: 'dsh',
    agent: ONTOLOGY_MODELING_AGENT
  });
  const sessionId = created.id;
  if (!sessionId) {
    throw new Error('创建建模会话失败：网关未返回 sessionId');
  }

  const runStage = (options.payload.stage as OntologyModelingStage) ?? 'entities';
  const startedAt = Date.now();
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let unsubscribe: (() => void) | undefined;
  let succeeded = false;
  let timedOut = false;
  if (options.onLog) {
    unsubscribe = subscribeRunLogs(client, sessionId, options.onLog, runStage);
    heartbeat = setInterval(() => {
      const seconds = Math.round((Date.now() - startedAt) / 1000);
      options.onLog?.({
        level: 'info',
        stage: runStage,
        text: `模型生成中… 已等待 ${seconds} 秒`,
        detail: '长上下文/推理模型可能较慢；若持续无工具事件，可停止后重试'
      });
    }, 15_000);
  }
  try {
    const result = await withTimeout(
      client.prompt(sessionId, {
        text: JSON.stringify(options.payload),
        agent: ONTOLOGY_MODELING_AGENT,
        input: options.payload
      }),
      options.timeoutMs,
      () => {
        timedOut = true;
        void client.interrupt(sessionId).catch(() => undefined);
      }
    );
    if (result.status === 'error') {
      throw new Error(`建模 agent 调用失败：${result.error?.message ?? '未知错误'}`);
    }
    // DSH 适配器把完整终态 output 写入最后一条助手消息。优先使用它，
    // 避免从被裁剪的工具日志中提取到“前 5 个实体”的不完整模型。
    const messages = await client.getMessages(sessionId, { limit: 200 });
    const finalParts = [...messages].reverse()
      .filter(message => message.role === 'assistant')
      .flatMap(message => [...(message.parts ?? [])].reverse());
    const finalTextPart = finalParts.find(part =>
      part.type === 'text'
      && 'text' in part
      && typeof (part as { text?: unknown }).text === 'string'
      && ((part as { text: string }).text).includes('"model"')
    ) as { text?: string } | undefined;
    const finalText = finalTextPart?.text;
    let structured: unknown = null;
    if (finalText) {
      try {
        const outcome = JSON.parse(finalText) as { model?: unknown; status?: string };
        if (looksLikeModelSpec(outcome.model)) structured = outcome.model;
      } catch {
        // 终态文本可能是其他提示；继续走历史消息提取兜底。
      }
    }
    structured ??= extractModelResult(messages);
    if (!structured) {
      throw new Error('建模 agent 已结束但未返回完整 ModelSpec；请检查 DSH 终态回执中的 output.model 是否存在');
    }
    options.onLog?.({
      level: 'success',
      stage: runStage,
      text: `模型返回结果，耗时 ${Math.round((Date.now() - startedAt) / 1000)} 秒`
    });
    succeeded = true;
    return structured;
  } catch (error) {
    if (timedOut) {
      throw new Error(`建模超时（${Math.round(options.timeoutMs / 1000)} 秒），请稍后重试`);
    }
    throw error;
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    unsubscribe?.();
    if (succeeded) {
      void client.deleteSession(sessionId).catch(() => undefined);
    } else {
      // 失败/超时先中止并保留现场，避免与消息落库竞争。
      void client.interrupt(sessionId).catch(() => undefined);
      options.onLog?.({
        level: 'warn',
        stage: runStage,
        text: `已保留本次会话 ${sessionId} 便于排查（未立即删除，避免与落库竞争）`
      });
    }
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, onTimeout: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          onTimeout();
          reject(new Error('timeout'));
        }, timeoutMs);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const STAGE_META: Array<{ stage: OntologyModelingStage; domainCode: string; domainName: string }> = [
  { stage: 'entities', domainCode: 'entities', domainName: '实体类' },
  { stage: 'attributes', domainCode: 'attributes', domainName: '属性' },
  { stage: 'relations', domainCode: 'relations', domainName: '关系' }
];

/** 各阶段默认超时：属性和实体输出大、回合多，给更长窗口；设置项 modelingTimeouts 可按阶段覆盖。 */
const DEFAULT_STAGE_TIMEOUT_MS: Record<OntologyModelingStage, number> = {
  entities: 600_000,
  attributes: 900_000,
  relations: 600_000
};

function resolveStageTimeoutMs(stage: OntologyModelingStage, override?: number): number {
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) {
    return Math.round(override);
  }
  const configured = readAgentConfig().modelingTimeouts?.[stage];
  if (typeof configured === 'number' && Number.isFinite(configured) && configured > 0) {
    return Math.round(configured * 1000);
  }
  return DEFAULT_STAGE_TIMEOUT_MS[stage];
}

/**
 * 规划建模阶段：固定为「实体类 → 属性 → 关系」。
 * 阶段内部的 unit 由 kit 的 onto-stage-plan 按需规划，前端不预先切表。
 */
export async function planOntologyModelingBatches(context: DdlContext): Promise<OntologyModelingPlan> {
  const tableAssetIds = context.tables.map(table => table.tableAssetId);
  return {
    batches: STAGE_META.map((meta, index) => ({
      index: index + 1,
      ...meta,
      tableAssetIds
    }))
  };
}

/** 执行一个建模阶段。Agent 通过 ddlDigest 按需加载上下文，返回合并后的完整 ModelSpec。 */
export async function runOntologyModeling(params: OntologyModelingRunParams): Promise<OntologyModelingRunResult> {
  const ddlDigest = params.ddlDigest?.trim();
  if (!ddlDigest) {
    throw new Error('缺少建模会话的 DDL 指纹，无法按阶段加载表上下文');
  }
  const modelKey = params.modelKey?.trim();
  if (!modelKey) {
    throw new Error('缺少 model_key，无法定位智能体建模工作空间');
  }
  const workspaceDirectory = await buildModelingWorkspace(modelKey, params.userName);
  try {
    await mkdir(workspaceDirectory, { recursive: true });
  } catch (error) {
    // 目录创建失败不直接阻断：opencode 侧仍可能创建；但必须把真实路径带入日志便于排查。
    params.onLog?.({
      level: 'warn',
      text: `建模工作空间创建失败：${workspaceDirectory}`,
      detail: error instanceof Error ? error.message : String(error)
    });
  }
  const stageLabel = STAGE_META.find(meta => meta.stage === params.stage)?.domainName ?? params.stage;
  const raw = await runAgent({
    title: `业务本体建模 · ${stageLabel} ${params.databaseName ?? ''}`.trim(),
    workspaceDirectory,
    payload: {
      task: 'model',
      stage: params.stage,
      modelKey,
      ddlDigest,
      ...(params.databaseName ? { databaseName: params.databaseName } : {}),
      ...(params.datasourceId !== undefined ? { datasourceId: params.datasourceId } : {}),
      currentModel: params.currentModel ?? emptyModelSpec(),
      ...(params.instruction?.trim() ? { instruction: params.instruction.trim() } : {})
    },
    schema: MODEL_SPEC_SCHEMA,
    timeoutMs: resolveStageTimeoutMs(params.stage, params.timeoutMs),
    onLog: params.onLog
  });
  return { model: normalizeModelSpec(raw), raw };
}
