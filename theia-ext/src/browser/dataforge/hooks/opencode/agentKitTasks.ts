/**
 * agentKitTasks — 「开发助手 / 数据探索」的 AgentKit 工作流入口定义与发送前校验。
 *
 * 这一层只负责：任务类型 ↔ command / agent 的映射，以及发送前检查产物文件是否存在。
 * 真正的路由在 useOpencodeChat：命中这里的工作流时走 session.command（而不是 session.prompt），
 * 请求里会显式带上 command 与 agent，确保落到 agentkit 的 primary agent。
 */

import { parseDevelopTarget, parseRequirementInput, serializeRequirementInput } from './requirementInput';

/** 任务下拉里的 AgentKit 工作流（经典内存子代理已下线）。 */
export const AGENTKIT_TASK_IDS = {
  REQ_DOC: 'AGENTKIT_REQ_DOC',
  DW_DEV: 'AGENTKIT_DW_DEV',
  DIAG: 'AGENTKIT_DIAG',
  ANALYSIS: 'AGENTKIT_ANALYSIS',
  QA: 'AGENTKIT_QA'
} as const;

export type AgentKitTaskId = (typeof AGENTKIT_TASK_IDS)[keyof typeof AGENTKIT_TASK_IDS];

export interface AgentKitTaskDef {
  id: AgentKitTaskId;
  /** 下拉框展示名 */
  label: string;
  /** opencode command 名（不含前导 /） */
  command: string;
  /** agentkit primary agent 名（与 command frontmatter 一致，显式传入做双保险） */
  agent: string;
  /** 输入框占位提示 */
  inputHint: string;
  /**
   * 输入的性质：决定「这句话要不要发成命令模板」。
   * - businessName：输入是业务专名（需求编写 / 数仓开发），一句话/一个提问都不是它；
   * - freeform：输入本来就是自然语言（现象、分析问题），只有寒暄和元问题才改走对话。
   */
  inputKind: 'businessName' | 'freeform';
  /**
   * 产物文件后缀（用于发送前校验与候选文档提示）。
   * 诊断不依赖工作区里已有的产物文件，因此该字段可选。
   */
  artifactSuffix?: '_开发需求.md' | '_数仓设计.md';
}

export const AGENTKIT_TASKS: Record<AgentKitTaskId, AgentKitTaskDef> = {
  [AGENTKIT_TASK_IDS.REQ_DOC]: {
    id: AGENTKIT_TASK_IDS.REQ_DOC,
    label: '需求编写',
    command: 'write-req',
    agent: 'doc-orchestrator',
    inputHint: '输入业务名称或需求描述（业务名只作元数据）。默认先 probe 数据，按数据划分主题域，生成 requirement-docs/{域}/{域}_开发需求.md（9 章）',
    inputKind: 'businessName',
    artifactSuffix: '_开发需求.md'
  },
  [AGENTKIT_TASK_IDS.DW_DEV]: {
    id: AGENTKIT_TASK_IDS.DW_DEV,
    label: '数仓开发',
    command: 'dw-build',
    agent: 'dw-orchestrator',
    inputHint: '输入主题域目录，例如：requirement-docs/销售渠道（需已由「需求编写」生成该域的 {域}_开发需求.md）',
    inputKind: 'businessName',
    artifactSuffix: '_开发需求.md'
  },
  [AGENTKIT_TASK_IDS.DIAG]: {
    id: AGENTKIT_TASK_IDS.DIAG,
    label: '任务智能诊断',
    command: 'diag-task',
    agent: 'diag-orchestrator',
    inputHint: '输入任务实例 ID / applicationId / jobId，或一段现象描述（例如：订单同步任务今天比平时慢 3 倍）',
    inputKind: 'freeform'
  },
  [AGENTKIT_TASK_IDS.ANALYSIS]: {
    id: AGENTKIT_TASK_IDS.ANALYSIS,
    label: '数据分析',
    command: 'ana-analyze',
    agent: 'ana-orchestrator',
    inputHint: '输入分析问题与目标，例如：订单表最近 7 天分区是否完整（可带数据源、库表、时间窗）',
    inputKind: 'freeform'
  },
  [AGENTKIT_TASK_IDS.QA]: {
    id: AGENTKIT_TASK_IDS.QA,
    label: '问数',
    command: 'qa-ask',
    agent: 'qa-orchestrator',
    inputHint: '输入数据/指标问题，例如：bs-9 最近 30 天各区域销售额（命中口径 → 只读 SQL → 可解释答案）',
    inputKind: 'freeform'
  }
};

/** 判断任务类型是否为 AgentKit 工作流；旧任务类型返回 undefined。 */
export function resolveAgentKitTask(taskType: string | null | undefined): AgentKitTaskDef | undefined {
  if (!taskType) return undefined;
  return AGENTKIT_TASKS[taskType as AgentKitTaskId];
}

export type AgentKitPreflightResult = { ok: true; args: string } | { ok: false; message: string };

interface DirEntry {
  name: string;
  isFile?: boolean;
  isDirectory?: boolean;
}

/**
 * 读取工作区 docs/ 下的文件；目录不存在或读取失败时返回空数组（由调用方给出引导）。
 * Theia 渲染进程没有 Electron 文件系统桥时同样返回空数组（调用方会给出引导文案）。
 */
async function listDocFiles(workspacePath: string): Promise<DirEntry[]> {
  try {
    const bridge = (window as unknown as { dataforge?: { fs?: (op: string, args: Record<string, unknown>) => Promise<unknown> } })
      .dataforge;
    if (typeof bridge?.fs !== 'function') return [];
    const entries = await bridge.fs('readDir', {
      path: `${workspacePath.replace(/[\\/]+$/, '')}/docs`
    });
    return Array.isArray(entries) ? (entries as DirEntry[]) : [];
  } catch {
    return [];
  }
}

/** 把用户输入规整成业务名：去掉误填的产物后缀，拒绝路径分隔符与上跳。 */
function normalizeBusinessName(raw: string, suffix?: string): string {
  let name = raw.trim();
  if (suffix && name.endsWith(suffix)) name = name.slice(0, -suffix.length);
  name = name.trim();
  return name;
}

function invalidName(name: string): string | null {
  if (!name) return '请输入业务名称';
  if (name.includes('/') || name.includes('\\') || name.includes('..')) {
    return '业务名称不能包含路径分隔符或 ".."';
  }
  return null;
}

/**
 * 发送前校验：保证用户点下去时已经具备该工作流的输入/产物，避免只看到一句失败。
 * 返回 ok 时 args 为最终传给 command 的 arguments（可能是去掉后缀后的业务名）。
 */
export async function validateAgentKitTaskInput(
  task: AgentKitTaskDef,
  rawArgs: string,
  workspacePath: string | undefined
): Promise<AgentKitPreflightResult> {
  // 任务智能诊断：输入是任务引用或现象描述，不依赖工作区里已有的产物文件。
  if (task.id === AGENTKIT_TASK_IDS.DIAG) {
    const value = rawArgs.trim();
    if (!value) {
      return { ok: false, message: '请输入任务引用（任务实例 ID / applicationId / jobId）或一段现象描述' };
    }
    return { ok: true, args: value };
  }

  // 数据分析：输入是分析问题与目标，不依赖工作区里已有的产物文件。
  if (task.id === AGENTKIT_TASK_IDS.ANALYSIS) {
    const value = rawArgs.trim();
    if (!value) {
      return { ok: false, message: '请输入分析问题与目标（可带数据源、库表、时间窗）' };
    }
    return { ok: true, args: value };
  }

  // 问数：输入是自然语言的数据/指标问题，同样不依赖工作区产物。
  if (task.id === AGENTKIT_TASK_IDS.QA) {
    const value = rawArgs.trim();
    if (!value) {
      return { ok: false, message: '请输入要问的数据/指标问题（可带发布版号，如 bs-9、时间窗与筛选条件）' };
    }
    return { ok: true, args: value };
  }

  const parsed = parseRequirementInput(rawArgs);

  // 需求文档编写：首行业务名 + 其余需求描述；业务名可省略，由 req-dataset 生成占位名。
  if (task.id === AGENTKIT_TASK_IDS.REQ_DOC) {
    const rawFirst = normalizeBusinessName(parsed.businessName, task.artifactSuffix);
    // 首行是整句指令/含标点/明显写作意图时，不作为业务名，整段进 requestText。
    const looksLikeName =
      rawFirst.length > 0
      && rawFirst.length <= 30
      && !/[?？。！!；;，,\s]/.test(rawFirst)
      && !/(编写|撰写|写[一]?[份个篇]?|生成|整理|输出|产出|需求文档|开发需求)/.test(rawFirst);
    const businessName = looksLikeName ? rawFirst : '';
    if (businessName) {
      const nameError = invalidName(businessName);
      if (nameError) return { ok: false, message: nameError };
    }
    const requestText = businessName
      ? parsed.requestText
      : [parsed.businessName, parsed.requestText].filter(Boolean).join('\n').trim();
    if (!businessName && !requestText) {
      return { ok: false, message: '请输入业务名称或需求描述' };
    }
    return {
      ok: true,
      args: serializeRequirementInput({ businessName, requestText })
    };
  }

  // 数仓开发：reqPath 现在是主题域目录 `requirement-docs/{domain}`，不是业务名称。
  // 目标抽取与路由共用 parseDevelopTarget，避免把「业务名称：销售渠道」整串拼进路径。
  const target = parseDevelopTarget(rawArgs)
  if (!target) return { ok: false, message: '请输入主题域目录（如 requirement-docs/销售渠道）或开发指令' }
  const normalizedPath = target
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .replace(/^\.\//, '')
  if (!normalizedPath) return { ok: false, message: '请输入主题域目录（如 requirement-docs/销售渠道）' };

  if (!workspacePath) {
    return { ok: false, message: '尚未打开工作区，无法校验需求目录。请先在开发助手中打开项目。' };
  }

  const docs = await listDocFiles(workspacePath);

  // 旧扁平文档仍可作为迁移输入：docs/{业务}_开发需求.md
  if (normalizedPath.startsWith('docs/')) {
    if (!/_开发需求\.md$/.test(normalizedPath)) {
      return { ok: false, message: '旧格式需求文档需为 docs/{业务}_开发需求.md' };
    }
    const fileName = normalizedPath.slice('docs/'.length);
    if (docs.some(d => d.isFile !== false && d.name === fileName)) {
      return { ok: true, args: `--req ${normalizedPath}` };
    }
    return { ok: false, message: `未找到 ${normalizedPath}` };
  }

  // 域名可带 requirement-docs/ 前缀，也可只给域名；两者都只允许单层。
  const rawDomain = normalizedPath.startsWith('requirement-docs/')
    ? normalizedPath.slice('requirement-docs/'.length)
    : normalizedPath;
  if (rawDomain.includes('/')) {
    return { ok: false, message: '请输入单个主题域目录：requirement-docs/{domain}' };
  }
  const domainName = rawDomain.endsWith(task.artifactSuffix ?? '')
    ? rawDomain.slice(0, -(task.artifactSuffix ?? '').length)
    : rawDomain;
  if (invalidName(domainName)) return { ok: false, message: '主题域目录名不能包含路径分隔符或 ".."' };

  const domains = await listRequirementDomains(workspacePath);
  if (domains.includes(domainName)) {
    return { ok: true, args: `--req requirement-docs/${domainName}` };
  }

  // 旧扁平文档兜底；新结构下优先提示可用的域目录。
  const legacyFile = `${domainName}${task.artifactSuffix ?? '_开发需求.md'}`;
  if (docs.some(d => d.isFile !== false && d.name === legacyFile)) {
    return { ok: true, args: `--req docs/${legacyFile}` };
  }

  const hint = domains.length
    ? `可用主题域：${domains.slice(0, 5).join('、')}${domains.length > 5 ? ' 等' : ''}。`
    : '还没有生成任何主题域目录，请先选择「需求编写」。';
  return {
    ok: false,
    message: `未找到 requirement-docs/${domainName}/${domainName}_开发需求.md。${hint}`
  };
}

/**
 * 列出 requirement-docs 下已生成的域目录。
 * 新版每域只产出一个 `{域}_开发需求.md`（9 章合并）；目录里只要存在该后缀文件即视为可用。
 */
export async function listRequirementDomains(workspacePath: string | undefined): Promise<string[]> {
  if (!workspacePath) return [];
  try {
    const bridge = (window as unknown as { dataforge?: { fs?: (op: string, args: Record<string, unknown>) => Promise<unknown> } })
      .dataforge;
    if (typeof bridge?.fs !== 'function') return [];
    const root = `${workspacePath.replace(/[\\/]+$/, '')}/requirement-docs`;
    const entries = await bridge.fs('readDir', { path: root });
    const names = Array.isArray(entries)
      ? (entries as DirEntry[]).filter(entry => entry.isDirectory !== false).map(entry => entry.name)
      : [];
    const domains: string[] = [];
    for (const name of names) {
      const children = await bridge.fs('readDir', { path: `${root}/${name}` });
      const files = Array.isArray(children) ? (children as DirEntry[]) : [];
      const hasRequirementDoc = files.some(
        entry => entry.isFile !== false && /_开发需求\.md$/.test(entry.name)
      );
      if (hasRequirementDoc) domains.push(name);
    }
    return domains;
  } catch {
    return [];
  }
}
