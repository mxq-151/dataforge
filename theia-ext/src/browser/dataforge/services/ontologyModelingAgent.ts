/**
 * 业务本体建模 Agent 调用适配层（前端驱动）。
 *
 * 建模逻辑在 dsh 的 df-onto-mode 插件里（后端不参与阶段划分）：
 * - 三个阶段固定为「实体类 → 属性 → 关系」，每次只处理一个阶段；
 * - 阶段内的 unit 规划（实体按表分组、属性按实体分组、关系按外键连通分量分组）→ onto_stagePlan；
 * - 阶段上下文（实体阶段只给表级信息、属性阶段只给实体字段、关系阶段只给外键约束）→ onto_stageContext；
 * - 阶段结果合并（属性回填、关系追加）→ onto_mergeModel；
 * - 提交前自检 → onto_checkModel，通过后 onto_finalize 落盘完整 ModelSpec。
 *
 * 本文件只做三件事：把 stage/modelKey/ddlDigest/当前模型写入模型工作区并启动 dsh 会话、
 * 订阅运行日志、把终态 ModelSpec 交给工作台。
 */

import { AgentClient, toEngineConfig } from '../agent/client';
import { getAuthToken } from '../api';
import { readAgentConfig } from './agent-config';
import { emptyModelSpec, normalizeModelSpec } from '../views/ontology-modeling/ontologyModelSpec';
import { mkdir, readFile, writeFile } from '../bridge/fs';
import { buildModelingWorkspace } from '../utils/modelingWorkspace';
import type { DdlContext, ModelSpec } from '../api/ontologyModeling';

export const ONTOLOGY_MODELING_AGENT = 'onto-agent';
export const ONTOLOGY_TASK_PROFILE = 'ontology';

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
  /** 阶段名称，展示用。 */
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
  /** 建模会话的 DDL 指纹；Agent 只凭它按阶段加载上下文。 */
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

const errorText = (error: unknown): string => {
  if (error instanceof Error) {
    return error.message;
  }
  if (error && typeof error === 'object' && 'message' in error) {
    return String((error as { message: unknown }).message);
  }
  return JSON.stringify(error);
};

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

const STAGE_META: Array<{ stage: OntologyModelingStage; domainCode: string; domainName: string }> = [
  { stage: 'entities', domainCode: 'entities', domainName: '实体类' },
  { stage: 'attributes', domainCode: 'attributes', domainName: '属性' },
  { stage: 'relations', domainCode: 'relations', domainName: '关系' }
];

const stageLabelOf = (stage: OntologyModelingStage | undefined): string =>
  STAGE_META.find(meta => meta.stage === stage)?.domainName ?? (stage || '建模');

const asRecord = (value: unknown): Record<string, unknown> | null => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
};

/** 工具输出是 JSON 字符串（dsh 统一信封），解析失败时按空对象处理。 */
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
  const toolLabel = tool.replace(/^onto[-_]/, '');
  if (status === 'running') {
    if (tool === 'onto_stagePlan') {
      return { level: 'info', stage, text: `规划${label}阶段的 unit…` };
    }
    if (tool === 'onto_stageContext') {
      const unitIndex = Number(input.unitIndex);
      return {
        level: 'info',
        stage,
        text: `加载第 ${Number.isFinite(unitIndex) ? unitIndex : '?'} 个 unit 上下文`,
      };
    }
    if (tool === 'onto_mergeModel') {
      return { level: 'info', stage, text: `合并本 unit 的${label}片段…` };
    }
    if (tool === 'onto_checkModel') {
      return { level: 'info', stage, text: '模型自检中…' };
    }
    if (tool === 'onto_finalize') {
      return { level: 'info', stage, text: '提交建模结果…' };
    }
    return null;
  }

  if (status === 'error') {
    if (/E_STATE_TOOL|E_ALREADY_PASSED|already.*finalize|只需调用 onto_finalize/i.test(errorText(error))) {
      return { level: 'info', stage, text: `${label}阶段已自检通过，等待提交结果` };
    }
    return { level: 'error', stage, text: `${label}阶段 ${toolLabel} 执行失败：${errorText(error)}` };
  }

  if (status !== 'completed') {
    return null;
  }
  // dsh 工具输出统一信封是 {ok, data}；业务字段在 data 下。
  const data = asRecord(output?.data) ?? output;
  if (data?.noop === true) {
    return { level: 'info', stage, text: '本阶段已自检通过，等待提交结果' };
  }

  if (tool === 'onto_stagePlan') {
    const counts = asRecord(data?.counts) ?? {};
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

  if (tool === 'onto_stageContext') {
    const tables = Array.isArray(data?.tables) ? data?.tables.length : 0;
    const names = tableNamesOf(data);
    if (stage === 'attributes') {
      const entityNames = entityNamesOf(data);
      return {
        level: 'success',
        stage,
        text: '已加载 unit 上下文',
        detail: `${entityNames ? `实体：${entityNames}` : ''}${entityNames && names ? '；' : ''}${names ? `表：${names}` : ''}` || `${tables} 张表`
      };
    }
    return {
      level: 'success',
      stage,
      text: '已加载 unit 上下文',
      detail: names ? `${tables} 张表：${names}` : `${tables} 张表`
    };
  }

  if (tool === 'onto_mergeModel') {
    const counts = asRecord(data?.counts) ?? {};
    return {
      level: 'success',
      stage,
      text: `合并完成：实体 ${Number(counts.entities ?? 0)} 个、关系 ${Number(counts.relations ?? 0)} 条`
    };
  }

  if (tool === 'onto_checkModel') {
    const issues = Array.isArray(data?.issues) ? (data?.issues as Array<Record<string, unknown>>) : [];
    const blocking = issues.filter(issue => issue?.severity === 'error').length;
    if (data?.passed === true) {
      return { level: 'success', stage, text: '模型自检通过' };
    }
    return {
      level: 'warn',
      stage,
      text: `模型自检发现 ${issues.length} 个问题`,
      ...(blocking > 0 ? { detail: `${blocking} 个阻断问题，仍需修正后重试` } : {})
    };
  }

  if (tool === 'onto_finalize') {
    const counts = asRecord(data?.counts) ?? {};
    return {
      level: 'success',
      stage,
      text: `建模结果已提交：实体 ${Number(counts.entities ?? 0)} 个、关系 ${Number(counts.relations ?? 0)} 条`
    };
  }

  return null;
}

/** 订阅 dsh 事件流，把当前会话的工具调用翻译成运行日志。 */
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
      if (
        tool !== 'onto_stagePlan' &&
        tool !== 'onto_stageContext' &&
        tool !== 'onto_mergeModel' &&
        tool !== 'onto_checkModel' &&
        tool !== 'onto_finalize'
      ) {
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
    const envelope = direct && typeof direct === 'object' ? (direct as Record<string, unknown>) : null;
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

const textEncoder = new TextEncoder();

/** 把本轮输入写到模型工作区；dsh 工具以它为缺省参数来源。 */
async function writeRunInput(workspaceDirectory: string, payload: Record<string, unknown>): Promise<void> {
  const file = `${workspaceDirectory.replace(/[\\/]+$/, '')}/.vds/onto/run.json`;
  await writeFile(file, textEncoder.encode(`${JSON.stringify(payload, null, 2)}\n`));
}

/** 读取 onto_finalize 落盘结果；runId 不匹配时视为旧文件，避免误收上一阶段/重试结果。 */
async function readFinalResult(workspaceDirectory: string, modelKey: string, runId?: string): Promise<unknown> {
  const safe = modelKey.replace(/[^a-zA-Z0-9_.-]/g, '_');
  const file = `${workspaceDirectory.replace(/[\\/]+$/, '')}/.vds/onto/${safe}.model.json`;
  try {
    const bytes = await readFile(file);
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as { model?: unknown; runId?: string };
    if (runId && parsed.runId && parsed.runId !== runId) return null;
    return looksLikeModelSpec(parsed?.model) ? parsed.model : null;
  } catch {
    return null;
  }
}

interface AgentRunOptions {
  title: string;
  /** 本模型专属工作目录；dsh 会话、运行输入与结果文件都落在这里。 */
  workspaceDirectory: string;
  modelKey: string;
  payload: Record<string, unknown>;
  timeoutMs: number;
  onLog?: (log: ModelingRunLog) => void;
}

/** 一次 DSH 会话：投递 payload，等待本轮结束后取终态模型。 */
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
        taskProfile: ONTOLOGY_TASK_PROFILE,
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
    // 优先读工具落盘的终态模型，避免从被裁剪的工具日志里提取到不完整模型。
    const runId = typeof options.payload.runId === 'string' ? options.payload.runId : undefined;
    let structured = await readFinalResult(options.workspaceDirectory, options.modelKey, runId);
    if (!structured) {
      const messages = await client.getMessages(sessionId, { limit: 200 });
      structured = extractModelResult(messages);
    }
    if (!structured) {
      throw new Error('建模 agent 已结束但未返回完整 ModelSpec；请检查 dsh 运行日志中的 onto_finalize 是否成功');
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
 * 阶段内部的 unit 由插件的 onto_stagePlan 按需规划，前端不预先切表。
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
    params.onLog?.({
      level: 'warn',
      text: `建模工作空间创建失败：${workspaceDirectory}`,
      detail: error instanceof Error ? error.message : String(error)
    });
  }
  const payload = {
    task: 'model',
    stage: params.stage,
    modelKey,
    runId: `${params.stage}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
    ddlDigest,
    ...(params.databaseName ? { databaseName: params.databaseName } : {}),
    ...(params.datasourceId !== undefined ? { datasourceId: params.datasourceId } : {}),
    currentModel: params.currentModel ?? emptyModelSpec(),
    ...(params.instruction?.trim() ? { instruction: params.instruction.trim() } : {})
  };
  try {
    await writeRunInput(workspaceDirectory, payload);
  } catch (error) {
    params.onLog?.({
      level: 'warn',
      text: '建模运行输入未能写入工作区，模型需要显式传参给建模工具',
      detail: error instanceof Error ? error.message : String(error)
    });
  }
  const stageLabel = STAGE_META.find(meta => meta.stage === params.stage)?.domainName ?? params.stage;
  const raw = await runAgent({
    title: `业务本体建模 · ${stageLabel} ${params.databaseName ?? ''}`.trim(),
    workspaceDirectory,
    modelKey,
    payload,
    timeoutMs: resolveStageTimeoutMs(params.stage, params.timeoutMs),
    onLog: params.onLog
  });
  return { model: normalizeModelSpec(raw), raw };
}
