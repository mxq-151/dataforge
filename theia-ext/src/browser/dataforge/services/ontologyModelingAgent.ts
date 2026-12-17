/**
 * 业务本体建模 v2 前端控制器。
 *
 * 确定性步骤（事实抽取、蓝图校验、单元规划、合并、补丁应用、最终校验）在浏览器端
 * 通过 @dataforge/contracts/ontology 执行；LLM 只通过 dsh 会话完成受限任务：
 * 全局蓝图 → 单元细化 → 语义校对。每次运行使用独立 runs/<runId>/ 目录，
 * 成功后才原子切换 current.json。
 */

import { AgentClient, toEngineConfig } from '../agent/client';
import { getAuthToken } from '../api';
import { readAgentConfig } from './agent-config';
import { mkdir, readFile, rename, writeFile } from '../bridge/fs';
import { buildModelingWorkspace } from '../utils/modelingWorkspace';
import {
  applyDataProfileResults,
  applySemanticPatch,
  buildBlueprintTaskInput,
  buildReconcileTaskInput,
  buildUnitTaskInput,
  compileModel,
  createTaskRecord,
  emptyRunState,
  extractFactBase,
  makeEmptyPatch,
  planDataProfileQueries,
  planUnits,
  taskFileKey,
  taskInputFilePayload,
  validateBlueprint,
  validateModel,
  WORKSPACE_SCHEMA_VERSION
} from '@dataforge/contracts/ontology';
import type {
  Blueprint,
  BlueprintAmendment,
  BuildReport,
  BusinessModel,
  DataProfileSummary,
  DdlContext,
  FactBase,
  OntologyIssue,
  ReconciliationPatch,
  RunState,
  TaskRecord,
  UnitOutput,
  ValidationResult
} from '@dataforge/contracts/ontology';
import { runDataProfileQueries } from './dataProfileRunner';

export const ONTOLOGY_MODELING_AGENT = 'onto-agent';
export const ONTOLOGY_TASK_PROFILE = 'ontology';

export type ModelingLogLevel = 'info' | 'success' | 'warn' | 'error';

export interface ModelingRunLog {
  level: ModelingLogLevel;
  stage?: string;
  text: string;
  detail?: string;
}

export interface OntologyModelingOptions {
  /** auto（默认）：仅当存在阻断问题/冲突/修订建议时运行语义校对；true 总是运行；false 不运行。 */
  enableReconciliation?: boolean | 'auto';
  /** auto（默认）：编译后对开放问题执行只读数据画像查询；false 关闭；true 同 auto。 */
  enableDataProfile?: boolean | 'auto';
  maxProfileQueries?: number;
  dataProfileTimeoutMs?: number;
  dataProfileConcurrency?: number;
  maxUnitConcurrency?: number;
  maxColumnsPerUnit?: number;
  blueprintTimeoutMs?: number;
  unitTimeoutMs?: number;
  reconcileTimeoutMs?: number;
  /** 测试熔断用：整体超时（毫秒），缺省不设整体上限。 */
  totalTimeoutMs?: number;
}

export interface OntologyModelingRunParams {
  modelKey: string;
  userName?: string;
  context: DdlContext;
  ddlDigest?: string;
  databaseName?: string;
  instruction?: string;
  runId?: string;
  onLog?: (log: ModelingRunLog) => void;
  /** 蓝图生成并通过确定性校验后回调：返回用户确认/编辑后的蓝图，取消则返回 null。 */
  confirmBlueprint?: (blueprint: Blueprint, validation: ValidationResult) => Promise<Blueprint | null>;
  options?: OntologyModelingOptions;
  signal?: AbortSignal;
}

export interface OntologyModelingRunResult {
  runId: string;
  model: BusinessModel;
  blueprint: Blueprint;
  report: BuildReport;
}

export class OntologyPipelineError extends Error {
  code: string;
  issues?: OntologyIssue[];
  constructor(code: string, message: string, issues?: OntologyIssue[]) {
    super(message);
    this.code = code;
    this.issues = issues;
  }
}

const encoder = new TextEncoder();

const errorText = (error: unknown): string => {
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object' && 'message' in error) return String((error as { message: unknown }).message);
  return JSON.stringify(error);
};

function joinPath(...parts: string[]): string {
  return parts.join('/').replace(/\/+/g, '/');
}

async function ensureDir(dir: string): Promise<void> {
  try {
    await mkdir(dir, { recursive: true });
  } catch {
    // 已存在忽略
  }
}

async function writeJson(file: string, value: unknown): Promise<void> {
  const dir = file.slice(0, file.lastIndexOf('/'));
  if (dir) await ensureDir(dir);
  const tmp = `${file}.${Date.now()}.tmp`;
  await writeFile(tmp, encoder.encode(`${JSON.stringify(value, null, 2)}\n`));
  await rename(tmp, file);
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    const bytes = await readFile(file);
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  } catch {
    return null;
  }
}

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
    gatewayPromise.catch(() => { gatewayPromise = null; });
  }
  return gatewayPromise;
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

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

interface TaskRunContext {
  client: AgentClient;
  workspaceDirectory: string;
  runRoot: string;
  runId: string;
  taskRecord: TaskRecord;
  taskFile: string;
  outputFile: string;
  prompt: string;
  timeoutMs: number;
  onLog?: (log: ModelingRunLog) => void;
  signal?: AbortSignal;
}

async function runTaskSession(args: TaskRunContext): Promise<unknown> {
  const { client, workspaceDirectory, runId, taskRecord, outputFile, timeoutMs } = args;
  let sessionId: string | undefined;
  try {
    const created = await client.createSession({
      title: `业务本体建模 v2 · ${taskRecord.taskId}`,
      directory: workspaceDirectory,
      engine: 'dsh',
      agent: ONTOLOGY_MODELING_AGENT
    });
    sessionId = created.id;
    if (!sessionId) throw new Error('创建建模会话失败：网关未返回 sessionId');
    const result = await withTimeout(
      client.prompt(sessionId, {
        text: args.prompt,
        agent: ONTOLOGY_MODELING_AGENT,
        taskProfile: ONTOLOGY_TASK_PROFILE,
        input: { task: 'onto-v2', runId, taskId: taskRecord.taskId, taskType: taskRecord.taskType }
      }),
      timeoutMs,
      () => { void client.interrupt(sessionId!).catch(() => undefined); }
    );
    if (result?.status === 'error') {
      throw new Error(`建模任务 ${taskRecord.taskId} 调用失败：${result.error?.message ?? '未知错误'}`);
    }
    // 等待工具落盘（个别引擎 prompt 返回时工具结果可能刚 flush）
    for (let i = 0; i < 10; i += 1) {
      const output = await readJson<unknown>(outputFile);
      if (output !== null) return output;
      await sleep(250);
    }
    throw new Error(`建模任务 ${taskRecord.taskId} 已完成但未提交合法结果`);
  } finally {
    if (sessionId) {
      void client.deleteSession(sessionId).catch(() => undefined);
    }
  }
}

function taskPrompt(runId: string, taskId: string, taskType: string, input: unknown): string {
  const tool = taskType === 'unit' ? 'onto_submitUnit' : taskType === 'reconcile' ? 'onto_submitReconciliation' : 'onto_submitBlueprint';
  // 输入直接内联到提示词，省去一次 onto_getTaskInput 往返与重复 system/tool 上下文（同时避免大工具结果 spill）
  return `${JSON.stringify({ task: 'onto-v2', runId, taskId, taskType, input })}\n\n以上为你的任务输入（input 内含 outputContract）。请直接生成结果并调用 ${tool} 提交 payload（runId/taskId/payload）。不要调用 onto_getTaskInput/bash/read/grep。若提交返回 accepted:false，按 issues 修正并在同一会话重新提交（最多 3 次）；成功后直接结束。`;
}

async function runTaskWithRetries(args: {
  client: AgentClient;
  workspaceDirectory: string;
  runRoot: string;
  runId: string;
  taskId: string;
  taskType: TaskRecord['taskType'];
  blueprintRevision: number;
  input: unknown;
  timeoutMs: number;
  maxAttempts: number;
  onLog?: (log: ModelingRunLog) => void;
  signal?: AbortSignal;
  stage: string;
}): Promise<unknown> {
  const taskRecord = createTaskRecord({
    taskId: args.taskId,
    taskType: args.taskType,
    runId: args.runId,
    blueprintRevision: args.blueprintRevision,
    ...(args.taskId.startsWith('unit:') ? { unitId: args.taskId.slice(5) } : {}),
    input: args.input
  });
  const taskFile = joinPath(args.runRoot, 'tasks', `${taskFileKey(args.taskId)}.json`);
  const outputFile = joinPath(args.runRoot, 'tasks', `${taskFileKey(args.taskId)}.output.json`);
  // 清理旧输出，避免误读上一轮结果
  try {
    const existing = await readJson(outputFile);
    if (existing !== null) {
      // 通过写入临时标记覆盖：直接重命名一个新文件前先删除旧文件（bridge 无 unlink 时用空写 + 忽略）
      const { remove } = await import('../bridge/fs');
      await remove(outputFile);
    }
  } catch {
    // ignore
  }
  await writeJson(taskFile, taskInputFilePayload(taskRecord, args.input));
  let lastError: unknown;
  for (let attempt = 1; attempt <= args.maxAttempts; attempt += 1) {
    if (args.signal?.aborted) throw new OntologyPipelineError('E_RUN_CANCELLED', '建模已取消');
    args.onLog?.({
      level: 'info',
      stage: args.stage,
      text: `执行任务 ${args.taskId}${attempt > 1 ? `（第 ${attempt} 次尝试）` : ''}`
    });
    try {
      taskRecord.attempts = attempt;
      const output = await runTaskSession({
        client: args.client,
        workspaceDirectory: args.workspaceDirectory,
        runRoot: args.runRoot,
        runId: args.runId,
        taskRecord,
        taskFile,
        outputFile,
        prompt: taskPrompt(args.runId, args.taskId, args.taskType, args.input),
        timeoutMs: args.timeoutMs,
        onLog: args.onLog,
        signal: args.signal
      });
      return output;
    } catch (error) {
      lastError = error;
      const message = errorText(error);
      const timedOut = /timeout/i.test(message);
      args.onLog?.({
        level: 'warn',
        stage: args.stage,
        text: `任务 ${args.taskId} 第 ${attempt} 次执行失败`,
        detail: timedOut ? `超时（${Math.round(args.timeoutMs / 1000)} 秒）` : message.slice(0, 500)
      });
      if (attempt >= args.maxAttempts) break;
      await sleep(500);
    }
  }
  const message = errorText(lastError);
  const code = /timeout/i.test(message) ? 'E_TASK_TIMEOUT' : args.taskType === 'unit' ? 'E_UNIT_FAILED' : args.taskType === 'blueprint' ? 'E_BLUEPRINT_INVALID' : 'E_TASK_FAILED';
  throw new OntologyPipelineError(code, `任务 ${args.taskId} 执行失败：${message}`);
}

async function runWithConcurrency<T, R>(items: T[], limit: number, worker: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

function failedValidation(error: unknown): ValidationResult {
  const issues = (error instanceof OntologyPipelineError && error.issues) || [];
  return {
    ok: false,
    issues,
    summary: {
      errors: issues.filter(item => item.severity === 'error').length,
      warnings: issues.filter(item => item.severity === 'warning').length,
      conflicts: issues.filter(item => item.severity === 'conflict').length
    }
  };
}

export async function runOntologyModelingV2(params: OntologyModelingRunParams): Promise<OntologyModelingRunResult> {
  const log = (entry: ModelingRunLog): void => params.onLog?.(entry);
  const modelKey = params.modelKey?.trim();
  if (!modelKey) throw new Error('缺少 model_key，无法定位智能体建模工作空间');
  const context = params.context;
  if (!context || !Array.isArray(context.tables) || context.tables.length === 0) {
    throw new Error('缺少 DDL 上下文或选定表为空，无法开始建模');
  }
  const options = params.options ?? {};
  const runId = params.runId?.trim() || `run_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const workspaceDirectory = await buildModelingWorkspace(modelKey, params.userName);
  const ontoRoot = joinPath(workspaceDirectory, '.vds', 'onto');
  const runRoot = joinPath(ontoRoot, 'runs', runId);
  await ensureDir(joinPath(runRoot, 'tasks'));
  await ensureDir(joinPath(runRoot, 'units'));

  const startedAt = Date.now();
  const checkBudget = (): void => {
    if (params.signal?.aborted) throw new OntologyPipelineError('E_RUN_CANCELLED', '建模已取消');
    if (options.totalTimeoutMs && Date.now() - startedAt > options.totalTimeoutMs) {
      throw new OntologyPipelineError('E_TASK_TIMEOUT', `建模整体超时（${Math.round(options.totalTimeoutMs / 1000)} 秒）`);
    }
  };

  const ddlDigest = params.ddlDigest?.trim() || context.digest || '';
  const runState: RunState = emptyRunState(runId, modelKey, ddlDigest);
  const writeRunState = async (patch: Partial<RunState>): Promise<void> => {
    Object.assign(runState, patch, { updatedAt: new Date().toISOString() });
    await writeJson(joinPath(runRoot, 'run-state.json'), runState);
  };
  await writeJson(joinPath(runRoot, 'run.json'), {
    runId,
    modelKey,
    ddlDigest,
    databaseName: params.databaseName || context.databaseName || '',
    selectedTableIds: context.tables.map(table => table.tableAssetId),
    createdAt: new Date().toISOString()
  });
  await writeJson(joinPath(runRoot, 'ddl-context.json'), context);
  await writeRunState({ status: 'facts_running' });

  // Phase 0
  const facts: FactBase = extractFactBase(context);
  await writeJson(joinPath(runRoot, 'facts.json'), facts);
  await writeRunState({ status: 'facts_ready' });
  log({
    level: 'success',
    stage: 'facts',
    text: `事实抽取完成：${facts.tables.length} 张表、${facts.relationCandidates.length} 条声明外键候选、${facts.catalog.reduce((sum, item) => sum + item.columnCount, 0)} 列`
  });

  const client = await getGateway();

  // Phase 1: blueprint
  checkBudget();
  await writeRunState({ status: 'blueprint_running', blueprintRevision: 1 });
  const blueprintInput = buildBlueprintTaskInput(facts, context, params.instruction);
  const rawBlueprint = await runTaskWithRetries({
    client,
    workspaceDirectory,
    runRoot,
    runId,
    taskId: 'blueprint',
    taskType: 'blueprint',
    blueprintRevision: 1,
    input: blueprintInput,
    timeoutMs: options.blueprintTimeoutMs ?? 180_000,
    maxAttempts: 3,
    onLog: log,
    signal: params.signal,
    stage: 'blueprint'
  });
  const draftBlueprint = rawBlueprint as Blueprint;
  const blueprintValidation = validateBlueprint(draftBlueprint, context, { facts });
  if (!blueprintValidation.ok) {
    throw new OntologyPipelineError('E_BLUEPRINT_INVALID', '蓝图确定性校验未通过', blueprintValidation.issues);
  }
  await writeRunState({ status: 'awaiting_confirmation' });
  log({ level: 'success', stage: 'blueprint', text: `全局蓝图生成完成：${draftBlueprint.entities.length} 个实体、${draftBlueprint.tableDispositions.length} 张表已处置、${draftBlueprint.relations.length} 条关系骨架` });

  // 人工确认节点
  let confirmedBlueprint: Blueprint = draftBlueprint;
  if (params.confirmBlueprint) {
    const confirmed = await params.confirmBlueprint(draftBlueprint, blueprintValidation);
    if (!confirmed) {
      await writeRunState({ status: 'cancelled' });
      throw new OntologyPipelineError('E_RUN_CANCELLED', '用户取消蓝图确认');
    }
    const recheck = validateBlueprint({ ...confirmed, schemaVersion: 'blueprint/v2', revision: Math.max(1, confirmed.revision || 1) }, context, { facts });
    if (!recheck.ok) {
      throw new OntologyPipelineError('E_BLUEPRINT_INVALID', '确认后的蓝图校验未通过', recheck.issues);
    }
    confirmedBlueprint = { ...confirmed, schemaVersion: 'blueprint/v2', status: 'confirmed', revision: Math.max(1, confirmed.revision || 1) };
  } else {
    confirmedBlueprint = { ...draftBlueprint, status: 'confirmed' };
  }
  await writeJson(joinPath(runRoot, 'blueprint.json'), confirmedBlueprint);
  await writeRunState({ status: 'blueprint_confirmed', blueprintRevision: confirmedBlueprint.revision });
  log({ level: 'info', stage: 'blueprint_confirm', text: '蓝图已确认，开始按实体连通组细化' });

  // Phase 2: units
  checkBudget();
  const plan = planUnits(confirmedBlueprint, context, facts, {
    runId,
    maxColumnsPerUnit: options.maxColumnsPerUnit ?? 200,
    instruction: params.instruction
  });
  log({
    level: 'info',
    stage: 'unit',
    text: `单元规划完成：${plan.units.length} 个单元`,
    detail: plan.units.map(unit => unit.unitId).join('、')
  });
  await writeRunState({ status: 'units_running' });
  const concurrency = Math.max(1, Math.min(8, options.maxUnitConcurrency ?? 4));
  const unitOutputs: UnitOutput[] = await runWithConcurrency(plan.units, concurrency, async (unit) => {
    checkBudget();
    const unitTaskId = `unit:${unit.unitId}`;
    const input = buildUnitTaskInput(unit.input);
    await writeJson(joinPath(runRoot, 'units', unit.unitId, 'input.json'), input);
    log({ level: 'info', stage: 'unit', text: `开始细化单元 ${unit.unitId}（${unit.entityCodes.join('、')}）` });
    const output = await runTaskWithRetries({
      client,
      workspaceDirectory,
      runRoot,
      runId,
      taskId: unitTaskId,
      taskType: 'unit',
      blueprintRevision: confirmedBlueprint.revision,
      input,
      timeoutMs: options.unitTimeoutMs ?? 120_000,
      maxAttempts: 3,
      onLog: log,
      signal: params.signal,
      stage: 'unit'
    });
    await writeJson(joinPath(runRoot, 'units', unit.unitId, 'output.json'), output);
    const record = output as UnitOutput;
    log({
      level: 'success',
      stage: 'unit',
      text: `单元 ${unit.unitId} 完成：属性 ${record.attributes?.length ?? 0} 个、关系 ${record.relations?.length ?? 0} 条`
    });
    return record;
  });

  // Compile
  checkBudget();
  await writeRunState({ status: 'merging' });
  const firstCompile = compileModel({
    runId,
    modelKey,
    context,
    blueprint: confirmedBlueprint,
    facts,
    units: unitOutputs
  });
  log({
    level: firstCompile.issues.length === 0 ? 'success' : 'warn',
    stage: 'compile',
    text: `确定性合并完成：实体 ${firstCompile.model.entities.length} 个、属性 ${firstCompile.model.meta.stats.attributes} 个、关系 ${firstCompile.model.meta.stats.relations} 条`,
    detail: firstCompile.issues.length > 0 ? `发现 ${firstCompile.issues.length} 个校验问题` : undefined
  });

  let finalModel = firstCompile.model;
  let finalIssues = firstCompile.issues;
  let dataProfileSummary: DataProfileSummary | undefined;
  // Phase 2.5: 对开放问题优先执行只读数据画像（失败自动降级，不影响主流程）
  const openQuestionCount = (firstCompile.model.openQuestions ?? []).filter(question => question.status === 'open').length;
  if (options.enableDataProfile !== false && openQuestionCount > 0) {
    checkBudget();
    await writeRunState({ status: 'profiling' });
    try {
      const profilePlan = planDataProfileQueries({
        model: firstCompile.model,
        context,
        facts,
        maxQueries: options.maxProfileQueries ?? 12
      });
      await writeJson(joinPath(runRoot, 'data-profile-plan.json'), profilePlan);
      if (profilePlan.queries.length === 0) {
        log({
          level: 'info',
          stage: 'profile',
          text: `数据画像：未生成可执行的只读查询（跳过 ${profilePlan.skipped.length} 个开放问题）`
        });
      } else {
        log({
          level: 'info',
          stage: 'profile',
          text: `数据画像：开始执行 ${profilePlan.queries.length} 条只读聚合查询`,
          detail: profilePlan.queries.map(query => `${query.profileId}:${query.template}`).join('、')
        });
        const profileRun = await runDataProfileQueries({
          context,
          queries: profilePlan.queries,
          datasourceId: context.datasourceId,
          timeoutMs: options.dataProfileTimeoutMs ?? 20_000,
          concurrency: options.dataProfileConcurrency ?? 2,
          signal: params.signal,
          onLog: event => {
            log({
              level: event.ok ? 'info' : 'warn',
              stage: 'profile',
              text: `画像查询 ${event.profileId}（${event.template}）${event.ok ? '完成' : '失败'}`,
              detail: event.ok ? undefined : event.error
            });
          }
        });
        const applied = applyDataProfileResults({
          model: firstCompile.model,
          context,
          facts,
          queries: profilePlan.queries,
          results: profileRun.results,
          meta: {
            ...(profileRun.datasource?.datasourceId !== undefined ? { datasourceId: profileRun.datasource.datasourceId } : {}),
            ...(profileRun.datasource?.datasourceName ? { datasourceName: profileRun.datasource.datasourceName } : {}),
            ...(profileRun.datasource?.databaseName || context.databaseName ? { databaseName: profileRun.datasource?.databaseName || context.databaseName } : {}),
            executedAt: new Date().toISOString()
          }
        });
        dataProfileSummary = applied.summary;
        await writeJson(joinPath(runRoot, 'data-profile.json'), {
          plan: profilePlan,
          datasource: profileRun.datasource,
          results: profileRun.results,
          summary: applied.summary
        });
        const profileValidation = validateModel(applied.model, context, { facts, allowDataProfileEvidence: true });
        const baseErrors = firstCompile.issues.filter(item => item.severity === 'error' || item.severity === 'conflict').length;
        const newErrors = profileValidation.issues.filter(item => item.severity === 'error' || item.severity === 'conflict').length;
        if (profileValidation.ok || newErrors <= baseErrors) {
          finalModel = applied.model;
          finalIssues = profileValidation.issues;
          log({
            level: 'success',
            stage: 'profile',
            text: `数据画像完成：成功 ${applied.summary.succeeded}/${applied.summary.queryCount} 条查询，解决 ${applied.summary.resolvedQuestionIds.length} 个开放问题，剩余 ${applied.summary.remainingQuestionIds.length} 个`,
            detail: applied.summary.resolvedQuestionIds.length > 0
              ? `已解决：${applied.summary.resolvedQuestionIds.join('、')}`
              : undefined
          });
        } else {
          log({
            level: 'warn',
            stage: 'profile',
            text: '数据画像结果未通过校验，已回退为画像前模型',
            detail: profileValidation.issues.slice(0, 5).map(item => item.message).join('; ')
          });
        }
      }
    } catch (error) {
      log({ level: 'warn', stage: 'profile', text: '数据画像失败，跳过并继续建模', detail: errorText(error) });
    }
  }
  const amendments: BlueprintAmendment[] = unitOutputs.flatMap(output => output.blueprintAmendments ?? []);
  let patch: ReconciliationPatch = makeEmptyPatch(runId, confirmedBlueprint.revision);
  const baseBlockingIssues = finalIssues.filter(issue => issue.severity === 'error' || issue.severity === 'conflict');
  const needReconcile = options.enableReconciliation === true ||
    (options.enableReconciliation !== false && (baseBlockingIssues.length > 0 || firstCompile.conflicts.length > 0 || amendments.length > 0));
  if (!needReconcile) {
    log({ level: 'info', stage: 'reconcile', text: '确定性校验无阻断/冲突/修订建议，跳过语义校对' });
  }
  const preReconcileModel = finalModel;
  const preReconcileIssues = finalIssues;
  if (needReconcile) {
    checkBudget();
    await writeRunState({ status: 'reconciling' });
    const reconcileInput = buildReconcileTaskInput({
      runId,
      blueprintRevision: confirmedBlueprint.revision,
      model: preReconcileModel,
      blueprint: confirmedBlueprint,
      issues: preReconcileIssues,
      conflicts: firstCompile.conflicts,
      amendments,
      instruction: params.instruction
    });
    try {
      const rawPatch = await runTaskWithRetries({
        client,
        workspaceDirectory,
        runRoot,
        runId,
        taskId: 'reconcile',
        taskType: 'reconcile',
        blueprintRevision: confirmedBlueprint.revision,
        input: reconcileInput,
        timeoutMs: options.reconcileTimeoutMs ?? 120_000,
        maxAttempts: 2,
        onLog: log,
        signal: params.signal,
        stage: 'reconcile'
      });
      patch = rawPatch as ReconciliationPatch;
      await writeJson(joinPath(runRoot, 'reconciliation.patch.json'), patch);
      if (Array.isArray(patch.operations) && patch.operations.length > 0) {
        const applied = applySemanticPatch(preReconcileModel, patch, context, { facts, amendments });
        if (applied.applied > 0 && applied.validation.ok) {
          finalModel = applied.model;
          finalIssues = applied.validation.issues;
          log({ level: 'success', stage: 'reconcile', text: `语义校对补丁已应用：${applied.applied} 项操作` });
        } else {
          log({ level: 'warn', stage: 'reconcile', text: '语义校对补丁未通过校验，已忽略补丁，沿用确定性合并结果', detail: applied.validation.issues.slice(0, 5).map(item => item.message).join('; ') });
          const baseBlocking = preReconcileIssues.filter(item => item.severity === 'error' || item.severity === 'conflict');
          // 补丁整体拒绝；若画像/确定性合并结果本身已合法，则保留基模型继续后续编译（不因可选语义优化失败阻断）
          finalModel = preReconcileModel;
          finalIssues = baseBlocking.length > 0
            ? [...preReconcileIssues, ...applied.validation.issues.filter(item => item.severity === 'error')]
            : preReconcileIssues.filter(item => item.severity === 'warning');
        }
      } else {
        log({ level: 'info', stage: 'reconcile', text: '语义校对无需修正' });
      }
    } catch (error) {
      log({ level: 'warn', stage: 'reconcile', text: '语义校对失败，沿用确定性合并结果', detail: errorText(error) });
    }
  }

  // Final validation & artifact
  checkBudget();
  await writeRunState({ status: 'validating' });
  const blocking = finalIssues.filter(item => item.severity === 'error' || item.severity === 'conflict');
  if (blocking.length > 0) {
    const validation = validateModel(finalModel, context, { facts });
    finalIssues = [...finalIssues, ...validation.issues];
    const errors = finalIssues.filter(item => item.severity === 'error' || item.severity === 'conflict');
    if (errors.length > 0) {
      await writeRunState({
        status: 'failed',
        errors: [{
          code: 'E_MODEL_INVALID',
          message: `最终校验未通过：${errors.length} 个阻断问题`,
          stage: 'validating',
          retryable: false,
          detail: errors.slice(0, 20)
        }],
        lastError: {
          code: 'E_MODEL_INVALID',
          message: `最终校验未通过：${errors.length} 个阻断问题`,
          stage: 'validating',
          retryable: false,
          detail: errors.slice(0, 20)
        }
      });
      log({ level: 'error', stage: 'validate', text: `最终校验未通过：${errors.length} 个阻断问题`, detail: errors.slice(0, 3).map(item => item.message).join('；') });
      throw new OntologyPipelineError('E_MODEL_INVALID', `最终校验未通过：${errors[0]?.message ?? ''}`, errors);
    }
  }
  await writeJson(joinPath(runRoot, 'model.json'), finalModel);
  const report = {
    ...firstCompile.report,
    validation: { ok: true, issues: finalIssues },
    ...(dataProfileSummary ? { dataProfile: dataProfileSummary } : {}),
    generatedAt: new Date().toISOString()
  };
  await writeJson(joinPath(runRoot, 'report.json'), report);
  await writeJson(joinPath(ontoRoot, 'current.json'), {
    pointerSchemaVersion: WORKSPACE_SCHEMA_VERSION,
    runId,
    modelKey,
    committedAt: new Date().toISOString()
  });
  await writeRunState({ status: 'succeeded' });
  log({
    level: 'success',
    stage: 'validate',
    text: `建模完成：${finalModel.entities.length} 个实体、${finalModel.meta.stats.attributes} 个属性、${finalModel.meta.stats.relations} 条关系、${finalModel.openQuestions.length} 个开放问题`
  });
  return { runId, model: finalModel, blueprint: confirmedBlueprint, report };
}

// 供旧测试/调用方兼容的轻量提取函数（v2 从工作区 output 文件读取，不再从文本解析模型）
export { failedValidation };
