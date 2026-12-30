/**
 * 批量提交调度的纯逻辑层（不依赖 React / Theia）。
 *
 * 从 `folder-schedule-dialog.tsx` 抽出，使「文件清单 → 任务节点 → 依赖图 → 校验 →
 * 提交结果映射」这条主链路可以在 Node 单测里用真实数据完整验证。
 * 界面只负责收集输入、展示这里的返回值。
 */
import { DSDataSource, DSWorkflowEdge, DSWorkflowGlobalParam, DSWorkflowTaskNode, ExecutionType } from '../types/dolphinscheduler';
import { ScheduleFile, buildTaskNode, deriveSingleTaskName, sanitizeDsName, stripFileHeader } from './task-node';
import { composeTaskName, dirNameOf, scheduleScopeOf } from './name-rules';
import { firstPackageOf } from '../services/projectLayout';
import type { DeployEnv } from '../utils/deployEnv';
import {
  ResolvedDependency,
  buildDependentTaskNode,
  dependentNodeName,
  findDependencyCycle,
  layoutByDependency,
  parseDependencyHeader
} from './workflow-dependencies';
import { parseFileHeader } from '../utils/fileHeader';
import { unresolvedProgramVariables } from '../utils/programArgs';
import { findNonProdDatabases, prodDatabaseViolationMessage } from '../utils/prodDatabaseGuard';
import { PROD_SCHEDULE_ROLE_DENIED_MESSAGE, SCHEDULE_ROLE_DENIED_MESSAGE } from '../utils/roleAccess';

export interface TaskNodePreview {
  relativePath: string;
  taskName: string;
  taskType: string;
  dependencies: string[];
  unresolved: string[];
}

export interface UnresolvedDependency {
  from: string;
  label: string;
  reason: string;
}

export interface ScheduleGraph {
  nodes: DSWorkflowTaskNode[];
  edges: DSWorkflowEdge[];
  preview: TaskNodePreview[];
  unresolved: UnresolvedDependency[];
  /** @程序参数 中无法映射到调度内置时间变量的变量（保留 ${变量}，需人工对齐调度任务参数） */
  programArgWarnings: UnresolvedDependency[];
  cycle: string[] | null;
  /** 文件绝对路径 → 任务名 */
  taskNameByPath: Map<string, string>;
  /** 文件相对路径 → 任务名（逐项结果回填用） */
  taskNameByRelativePath: Map<string, string>;
}

/** 跨项目/跨文件夹依赖的解析器；由界面用调度 API 实现 */
export interface ExternalDependencyResolver {
  resolve(dep: { projectCode: string; taskName: string }): Promise<ResolvedDependency | undefined>;
}

export interface BuildGraphOptions {
  selectedFiles: ScheduleFile[];
  /** 文件绝对路径 → 正文（调用方已读取） */
  contents: ReadonlyMap<string, string>;
  datasource?: DSDataSource;
  workerGroup: string;
  environmentCode: number;
  description: string;
  /** 部署环境：参与任务名 `{项目编码}_{中段}_{环境}_{类名}` 的环境段 */
  deployEnv: DeployEnv;
  /** 当前调度项目名，用于判断 @依赖 是否指向同项目 */
  projectName?: string;
  /** 当前调度项目 code，用于判断 @依赖 是否指向同项目 */
  projectCode?: string | number;
  externalResolver?: ExternalDependencyResolver;
  /** 节点 code 基数，默认 Date.now()；单测传固定值保证可断言 */
  codeBase?: number;
}

/** 与 DS 名称规范一致的依赖匹配键 */
const depKey = (name: string): string => sanitizeDsName(name);

/** 同名文件去重：base、base_2、base_3… */
function nextTaskName(base: string, used: Map<string, number>): string {
  const seen = used.get(base) ?? 0;
  used.set(base, seen + 1);
  return seen === 0 ? base : `${base}_${seen + 1}`;
}

export async function buildScheduleGraph(options: BuildGraphOptions): Promise<ScheduleGraph> {
  const { selectedFiles, contents } = options;
  const codeBase = options.codeBase ?? Date.now();
  const used = new Map<string, number>();
  const nodes: DSWorkflowTaskNode[] = [];
  const taskNameByPath = new Map<string, string>();
  const taskNameByRelativePath = new Map<string, string>();
  const nodeByKey = new Map<string, DSWorkflowTaskNode>();
  /** 末段（类名 / sql 文件名）→ 节点：兼容代码头 @依赖 只写作业名的旧口径 */
  const nodeByLeaf = new Map<string, DSWorkflowTaskNode>();
  const depsByTask = new Map<string, ReturnType<typeof parseDependencyHeader>>();
  const programArgWarnings: UnresolvedDependency[] = [];

  /** 任务命名的中段：Java/Scala 取 package（去 groupId），其余按 sql/python 目录 */
  const scopeOf = (file: ScheduleFile, text: string): string =>
    scheduleScopeOf({
      dirPath: dirNameOf(file.relativePath),
      packageName: file.ext === 'java' || file.ext === 'scala' ? firstPackageOf(text) : undefined
    });

  selectedFiles.forEach((file, index) => {
    const text = contents.get(file.path) ?? '';
    const taskName = nextTaskName(
      composeTaskName({
        projectCode: options.projectCode === undefined || options.projectCode === null ? '' : String(options.projectCode),
        scope: scopeOf(file, text),
        env: options.deployEnv,
        leaf: deriveSingleTaskName(file)
      }),
      used
    );
    const node = buildTaskNode(file, text, index, {
      datasource: options.datasource,
      workerGroup: options.workerGroup || 'default',
      environmentCode: options.environmentCode,
      description: options.description,
      name: taskName,
      codeBase
    });
    nodes.push(node);
    taskNameByPath.set(file.path, taskName);
    taskNameByRelativePath.set(file.relativePath, taskName);
    if (!nodeByKey.has(depKey(taskName))) {
      nodeByKey.set(depKey(taskName), node);
    }
    const leafKey = depKey(deriveSingleTaskName(file));
    if (!nodeByLeaf.has(leafKey)) {
      nodeByLeaf.set(leafKey, node);
    }
    const header = parseFileHeader(text);
    depsByTask.set(taskName, parseDependencyHeader(header?.dependency));
    for (const variable of unresolvedProgramVariables(header?.programArgs)) {
      programArgWarnings.push({
        from: taskName,
        label: `\${${variable}}`,
        reason: '未映射到调度内置时间变量，请在调度任务参数中人工对齐'
      });
    }
  });

  const edges: DSWorkflowEdge[] = [];
  const edgeKeys = new Set<string>();
  const addEdge = (sourceCode: number, targetCode: number): void => {
    const key = `${sourceCode}_${targetCode}`;
    if (edgeKeys.has(key)) {
      return;
    }
    edgeKeys.add(key);
    edges.push({ id: `e_${key}`, sourceCode, targetCode });
  };

  const unresolved: UnresolvedDependency[] = [];
  const previewDeps = new Map<string, string[]>();
  const previewUnresolved = new Map<string, string[]>();
  const externalCandidates: { target: DSWorkflowTaskNode; dep: { projectCode: string; taskName: string }; label: string }[] = [];
  const currentProjectName = (options.projectName ?? '').trim().toLowerCase();
  const currentProjectCode = String(options.projectCode ?? '').trim();

  for (const file of selectedFiles) {
    const taskName = taskNameByPath.get(file.path)!;
    const node = nodeByKey.get(depKey(taskName));
    if (!node) {
      continue;
    }
    const resolvedLocal: string[] = [];
    const unresolvedLocal: string[] = [];
    for (const dep of depsByTask.get(taskName) ?? []) {
      const sameProject =
        !dep.projectCode ||
        dep.projectCode.toLowerCase() === currentProjectName ||
        (!!currentProjectCode && dep.projectCode === currentProjectCode);
      const source = sameProject
        ? (nodeByKey.get(depKey(dep.taskName)) ?? nodeByLeaf.get(depKey(dep.taskName)))
        : undefined;
      if (source && source.code !== node.code) {
        addEdge(source.code, node.code);
        resolvedLocal.push(dep.taskName);
        continue;
      }
      if (dep.projectCode) {
        // 本地（当前勾选文件）未命中：交给调度任务索引解析；同项目跨文件夹/跨工作流依赖同样走索引生成前置依赖节点
        externalCandidates.push({ target: node, dep, label: `${dep.projectCode}.${dep.taskName}` });
        continue;
      }
      unresolvedLocal.push(dep.taskName);
      unresolved.push({
        from: taskName,
        label: dep.taskName,
        reason: '同文件夹内没有同名任务文件'
      });
    }
    previewDeps.set(taskName, resolvedLocal);
    previewUnresolved.set(taskName, unresolvedLocal);
  }

  if (externalCandidates.length > 0) {
    const grouped = new Map<number, { target: DSWorkflowTaskNode; deps: ResolvedDependency[] }>();
    for (const candidate of externalCandidates) {
      const hit = options.externalResolver ? await options.externalResolver.resolve(candidate.dep) : undefined;
      if (!hit) {
        unresolved.push({
          from: candidate.target.name,
          label: candidate.label,
          reason: options.externalResolver ? '调度系统中未找到同名任务' : '未配置调度 API，无法解析前置依赖任务'
        });
        previewUnresolved.get(candidate.target.name)?.push(candidate.label);
        continue;
      }
      const entry = grouped.get(candidate.target.code) ?? { target: candidate.target, deps: [] };
      entry.deps.push(hit);
      grouped.set(candidate.target.code, entry);
    }
    let dependentIndex = 0;
    const usedNodeNames = new Set(nodes.map(node => node.name));
    for (const [, group] of grouped) {
      dependentIndex += 1;
      let depName = dependentNodeName(group.target.name);
      let suffix = 1;
      while (usedNodeNames.has(depName)) {
        suffix += 1;
        depName = `${dependentNodeName(group.target.name)}_${suffix}`;
      }
      usedNodeNames.add(depName);
      const depNode = buildDependentTaskNode(group.deps, codeBase + nodes.length + dependentIndex, 0, 0, depName);
      nodes.push(depNode);
      addEdge(depNode.code, group.target.code);
      previewDeps.get(group.target.name)?.push(...group.deps.map(dep => dep.label));
    }
  }

  const cycle = findDependencyCycle(nodes, edges);
  if (!cycle) {
    layoutByDependency(nodes, edges);
  }

  return {
    nodes,
    edges,
    preview: selectedFiles.map(file => {
      const taskName = taskNameByPath.get(file.path)!;
      return {
        relativePath: file.relativePath,
        taskName,
        taskType: file.taskType ?? '',
        dependencies: previewDeps.get(taskName) ?? [],
        unresolved: previewUnresolved.get(taskName) ?? []
      };
    }),
    unresolved,
    programArgWarnings,
    cycle,
    taskNameByPath,
    taskNameByRelativePath
  };
}

export interface WorkflowPayload {
  name: string;
  description: string;
  executionType: ExecutionType;
  timeout: number;
  globalParams: DSWorkflowGlobalParam[];
  nodes: DSWorkflowTaskNode[];
  edges: DSWorkflowEdge[];
}

export interface WorkflowPayloadOptions {
  name: string;
  description: string;
  executionType: ExecutionType;
  timeoutFlag: boolean;
  timeoutMinutes: number;
  globalParams: DSWorkflowGlobalParam[];
  graph: Pick<ScheduleGraph, 'nodes' | 'edges'>;
}

/** 组装 createWithTasks / update 的请求体 */
export function buildWorkflowPayload(options: WorkflowPayloadOptions): WorkflowPayload {
  return {
    name: options.name,
    description: options.description,
    executionType: options.executionType,
    timeout: options.timeoutFlag ? options.timeoutMinutes : 0,
    globalParams: options.globalParams,
    nodes: options.graph.nodes,
    edges: options.graph.edges
  };
}

export interface FileSubmitResult {
  relativePath: string;
  taskName: string;
  state: 'success' | 'failed';
  message: string;
}

/** 逐项结果：成功/失败共用，任务名取图里的实际名称，缺失时退回文件名 */
export function buildSubmitResults(
  files: ScheduleFile[],
  state: FileSubmitResult['state'],
  message: string,
  taskNames?: ReadonlyMap<string, string>
): FileSubmitResult[] {
  return files.map(file => ({
    relativePath: file.relativePath,
    taskName: taskNames?.get(file.relativePath) ?? deriveSingleTaskName(file),
    state,
    message
  }));
}

/** DolphinScheduler 失败响应统一文案：真实 code 与 msg 原样保留 */
export function formatDsError(response: { code: number; msg?: string }): string {
  return `code=${response.code}，msg=${response.msg || '(空)'}`;
}

export interface ValidationInput {
  canSubmitSchedule: boolean;
  canSubmitProd: boolean;
  deployEnv: 'prod' | 'gray' | 'test';
  configError?: string;
  hasApi: boolean;
  submittableCount: number;
  selectedFiles: ScheduleFile[];
  loading: boolean;
  selectedProjectCode?: number;
  baseWorkflowName: string;
  workflowName: string;
  timeoutFlag: boolean;
  timeoutMinutes: number;
  globalParams: DSWorkflowGlobalParam[];
  needDatasource: boolean;
  datasourceCount: number;
  datasourceId?: number;
  /** 文件绝对路径 → 正文（已成功读取的文件） */
  contents: ReadonlyMap<string, string>;
}

/** 提交前校验（角色闸门、配置、内容、生产库闸门）；返回空数组表示可提交 */
export function collectValidationErrors(input: ValidationInput): string[] {
  const next: string[] = [];
  if (!input.canSubmitSchedule) {
    next.push(SCHEDULE_ROLE_DENIED_MESSAGE);
  }
  if (input.deployEnv === 'prod' && !input.canSubmitProd) {
    next.push(PROD_SCHEDULE_ROLE_DENIED_MESSAGE);
  }
  if (input.configError) {
    next.push(input.configError);
  } else if (!input.hasApi) {
    next.push('未配置 DolphinScheduler API 地址或 Token');
  }
  if (input.submittableCount === 0) {
    next.push('该文件夹下没有可提交调度的代码文件（支持 .sql / .py / .sh / .bash / .java / .scala）');
  }
  if (input.selectedFiles.length === 0) {
    next.push('请至少勾选一个待提交文件');
  }
  if (input.loading) {
    next.push('正在加载 DolphinScheduler 项目信息，请稍后再试');
  }
  if (!input.selectedProjectCode) {
    next.push('请选择目标调度项目');
  }
  if (!input.baseWorkflowName.trim()) {
    next.push('工作流名称不能为空');
  }
  if (input.workflowName.length > 200) {
    next.push('工作流名称不能超过 200 个字符');
  }
  if (input.timeoutFlag && (!Number.isFinite(input.timeoutMinutes) || input.timeoutMinutes <= 0)) {
    next.push('启用超时告警时，超时时间必须为正整数');
  }
  for (const param of input.globalParams) {
    if (!param.key.trim()) {
      next.push('全局参数的参数名不能为空');
    }
  }
  if (input.needDatasource) {
    if (input.datasourceCount === 0) {
      next.push('调度系统中暂无数据源，勾选的 SQL 文件需要先在 DolphinScheduler 数据源管理中创建数据源');
    } else if (!input.datasourceId || input.datasourceId <= 0) {
      next.push('勾选的 SQL 文件需要选择数据源');
    }
  }

  for (const file of input.selectedFiles) {
    const text = input.contents.get(file.path);
    if (text === undefined) {
      next.push(`${file.relativePath} 读取失败：没有读到文件内容`);
    } else if (!text.trim()) {
      next.push(`${file.relativePath} 内容为空，无法生成任务节点`);
    } else if (!stripFileHeader(text)) {
      next.push(`${file.relativePath} 去除文件头注释后没有可执行内容`);
    }
  }

  if (input.deployEnv === 'prod') {
    const violations = findNonProdDatabases(
      input.selectedFiles.map(file => ({
        file: file.name,
        content: input.contents.get(file.path) ?? ''
      }))
    );
    violations.slice(0, 5).forEach(violation => next.push(prodDatabaseViolationMessage(violation, true)));
    if (violations.length > 5) {
      next.push(`另有 ${violations.length - 5} 处非生产库引用，请修正后重试`);
    }
  }

  return next;
}
