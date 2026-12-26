/**
 * 任务类型 → agent 的纯路由。
 *
 * 从 legacy opencode hooks 抽出：任务 ID、agent 映射与输入性质判定都属于
 * 产品契约，与具体引擎无关。
 */

interface AgentKitTaskIdMap {
  readonly DOCS: 'AGENT_DOCS';
  readonly CODE: 'AGENT_CODE';
  readonly DATA: 'AGENT_DATA';
  /** @deprecated 旧专用任务已下线；兼容引用指向 DOCS。 */
  readonly ONTO: 'AGENT_DOCS';
  /** @deprecated 旧专用任务已下线；兼容引用指向 DOCS。 */
  readonly TASK: 'AGENT_DOCS';
}

export const AGENTKIT_TASK_IDS = Object.defineProperties(
  {
    DOCS: 'AGENT_DOCS',
    CODE: 'AGENT_CODE',
    DATA: 'AGENT_DATA',
  },
  {
    ONTO: { value: 'AGENT_DOCS' },
    TASK: { value: 'AGENT_DOCS' },
  },
) as AgentKitTaskIdMap;

export type AgentKitTaskId = 'AGENT_DOCS' | 'AGENT_CODE' | 'AGENT_DATA';

export interface AgentKitTaskDef {
  id: AgentKitTaskId;
  /** 下拉框展示名 */
  label: string;
  /** 对应 DSH coded agent ID */
  agent: 'docs-agent' | 'code-agent' | 'data-agent';
  /** 输入框占位提示 */
  inputHint: string;
  /**
   * 输入性质：businessName 仍走发送前提示；freeform 只拒绝寒暄。
   * 不再影响命令模板选择。
   */
  inputKind: 'businessName' | 'freeform';
  artifactSuffix?: '_数仓设计.md';
}

export const AGENTKIT_TASKS: Record<AgentKitTaskId, AgentKitTaskDef> = {
  [AGENTKIT_TASK_IDS.DOCS]: {
    id: AGENTKIT_TASK_IDS.DOCS,
    label: '数仓设计',
    agent: 'docs-agent',
    inputHint: '输入业务名称；数仓设计会探索数据并生成单文档（分析需求 + 数仓设计）',
    inputKind: 'businessName',
    artifactSuffix: '_数仓设计.md',
  },
  [AGENTKIT_TASK_IDS.CODE]: {
    id: AGENTKIT_TASK_IDS.CODE,
    label: '数据开发',
    agent: 'code-agent',
    inputHint: '输入已生成的文档路径，例如 docs/销售渠道/销售渠道_数仓设计.md',
    inputKind: 'businessName',
  },
  [AGENTKIT_TASK_IDS.DATA]: {
    id: AGENTKIT_TASK_IDS.DATA,
    label: '智能问数',
    agent: 'data-agent',
    inputHint: '输入数据/指标问题，例如：最近 30 天各区域销售额',
    inputKind: 'freeform',
  },
};

/** 已下线专用任务的持久化 ID；只用于兼容解析，统一落到 docs。 */
const LEGACY_TASK_TYPE_ALIASES: Record<string, AgentKitTaskId> = {
  AGENT_ONTO: AGENTKIT_TASK_IDS.DOCS,
  AGENT_TASK: AGENTKIT_TASK_IDS.DOCS,
  AGENTKIT_ONTO: AGENTKIT_TASK_IDS.DOCS,
  AGENTKIT_TASK: AGENTKIT_TASK_IDS.DOCS,
  AGENTKIT_DATA: AGENTKIT_TASK_IDS.DATA,
  AGENTKIT_ANALYSIS: AGENTKIT_TASK_IDS.DOCS,
  'onto-agent': AGENTKIT_TASK_IDS.DOCS,
  'task-agent': AGENTKIT_TASK_IDS.DOCS,
  'data-agent': AGENTKIT_TASK_IDS.DATA,
};

function canonicalTaskId(value: string | null | undefined): AgentKitTaskId | undefined {
  const normalized = value?.trim();
  if (!normalized) return undefined;
  if (Object.prototype.hasOwnProperty.call(AGENTKIT_TASKS, normalized)) {
    return normalized as AgentKitTaskId;
  }
  if (Object.prototype.hasOwnProperty.call(LEGACY_TASK_TYPE_ALIASES, normalized)) {
    return LEGACY_TASK_TYPE_ALIASES[normalized];
  }
  return undefined;
}

/** 判断任务类型是否受支持；旧专用 ID 归一化为 docs 定义。 */
export function resolveAgentKitTask(taskType: string | null | undefined): AgentKitTaskDef | undefined {
  const canonical = canonicalTaskId(taskType);
  return canonical ? AGENTKIT_TASKS[canonical] : undefined;
}

/** 只向 DSH 发送受支持的 docs/code/data agent；旧专用 agent 名称返回 undefined。 */
export function resolveSupportedAgent(
  taskType: string | null | undefined,
  explicitAgent?: string,
): 'docs-agent' | 'code-agent' | 'data-agent' | undefined {
  const task = resolveAgentKitTask(taskType);
  const candidate = explicitAgent ?? task?.agent;
  return candidate === 'docs-agent' || candidate === 'code-agent' || candidate === 'data-agent'
    ? candidate
    : undefined;
}

/**
 * 归一化持久化的任务类型。
 *
 * ONTO/TASK/ANALYSIS 等旧 ID 统一落到 docs；AGENT_DATA 等问数 ID 归一化为智能问数（data）。
 * 其他无法识别的值回退到调用方默认任务；默认值也非法时使用 docs。
 */
export function normalizeTaskType(value: string | null | undefined, fallback: string): string {
  return canonicalTaskId(value) ?? canonicalTaskId(fallback) ?? AGENTKIT_TASK_IDS.DOCS;
}

export type AgentKitPreflightResult = { ok: true; args: string } | { ok: false; message: string };

interface DirEntry {
  name: string;
  isFile?: boolean;
  isDirectory?: boolean;
}

/**
 * 发送前校验：只做最小非空校验；业务校验由智能体工具在运行时完成，
 * 避免前端复制一份文档/路径规则。
 */
export async function validateAgentKitTaskInput(
  task: AgentKitTaskDef,
  rawArgs: string,
  _workspacePath: string | undefined,
): Promise<AgentKitPreflightResult> {
  const value = rawArgs.trim();
  if (!value) {
    if (task.id === AGENTKIT_TASK_IDS.DOCS) return { ok: false, message: '请输入业务名称' };
    if (task.id === AGENTKIT_TASK_IDS.CODE) return { ok: false, message: '请输入数仓设计文档路径' };
    if (task.id === AGENTKIT_TASK_IDS.DATA) return { ok: false, message: '请输入数据问题' };
    return { ok: false, message: `请输入${task.label}的输入` };
  }
  if (task.id === AGENTKIT_TASK_IDS.CODE) {
    // 只校验首个 token（文档路径），避免把正文里的 "INSERT ... SELECT" 之类误判成路径穿越。
    const pathToken = value.split(/\s+/)[0] ?? '';
    const looksLikePath = pathToken.includes('/') || /\.(md|sql)$/i.test(pathToken);
    if (looksLikePath && (pathToken.includes('..') || pathToken.startsWith('/'))) {
      return { ok: false, message: '文档路径必须是工作区内的相对路径' };
    }
  }
  return { ok: true, args: value };
}

/** 读取 docs 下已生成设计文档的主题域目录；只供输入提示使用。 */
export async function listDesignDocDomains(workspacePath: string | undefined): Promise<string[]> {
  if (!workspacePath) return [];
  try {
    const bridge = (
      window as unknown as { dataforge?: { fs?: (op: string, args: Record<string, unknown>) => Promise<unknown> } }
    ).dataforge;
    if (typeof bridge?.fs !== 'function') return [];
    const domains = new Set<string>();
    for (const directory of ['docs']) {
      try {
        const root = `${workspacePath.replace(/[\\/]+$/, '')}/${directory}`;
        const entries = await bridge.fs('readDir', { path: root });
        const names = Array.isArray(entries)
          ? (entries as DirEntry[]).filter((entry) => entry.isDirectory !== false).map((entry) => entry.name)
          : [];
        for (const name of names) {
          const children = await bridge.fs('readDir', { path: `${root}/${name}` });
          const files = Array.isArray(children) ? (children as DirEntry[]) : [];
          if (files.some((entry) => entry.isFile !== false && /_数仓设计\.md$/.test(entry.name))) {
            domains.add(name);
          }
        }
      } catch {
        // 目录不存在时跳过。
      }
    }
    return [...domains];
  } catch {
    return [];
  }
}

export interface TaskInputRoute {
  /** 兼容旧字段：true=按任务输入发送；false=按普通对话发送 */
  command: boolean;
  reason?: string;
}

const TAIL_PUNCT = /[\s!！。.,，?？~～…、]+$/g;
const TAIL_PARTICLE = /[啊呀呢嘛呗啦]+$/;

const META_EXACT: RegExp[] = [
  /^(你|您)(是|叫)(谁|什么)(东西|模型|助手|工具)?$/,
  /^(你|您)叫什么(名字)?$/,
  /^(你|您)(能|会)(做|干)(什么|啥)$/,
  /^(你|您)有什么(功能|能力)$/,
  /^(你|您)有哪些(功能|能力)$/,
  /^介绍一下(你|您)(自己)?$/,
  /^自我介绍$/,
  /^(你好|您好|hi|hello|hey|在吗|在不在|早上好|下午好|晚上好|早)$/i,
  /^(谢谢|多谢|感谢|再见|拜拜|好的|ok|嗯|哦)$/i,
  /^(这个|这个工具|它|你|您)?(怎么用|怎么使用|如何使用|使用说明|咋用)$/,
  /^(帮助|help)$/i,
  // 英文身份/能力类问题：不能当成业务输入去跑文档或诊断工作流。
  /^(who|what)\s+(are|is)\s+(you|u)(\s+.*)?$/i,
  /^what\s+(can|do)\s+(you|u)\s+do$/i,
  /^what\s+are\s+your\s+(capabilities|features|functions|abilities)$/i,
  /^(please\s+)?(introduce|tell\s+me\s+about)\s+(yourself|you)$/i,
  /^(who|what)\s+is\s+(this|this\s+tool)$/i,
];

export function isMetaChat(text: string): boolean {
  const trimmed = text.trim().replace(TAIL_PUNCT, '');
  if (!trimmed) return false;
  const candidates = [trimmed, trimmed.replace(TAIL_PARTICLE, '')];
  return META_EXACT.some((pattern) => candidates.some((candidate) => candidate.length > 0 && pattern.test(candidate)));
}

export function routeTaskInput(
  _task: AgentKitTaskDef,
  raw: string,
  _options: { designDocDomains?: string[] } = {},
): TaskInputRoute {
  const text = (raw ?? '').trim();
  if (!text) return { command: true };
  if (isMetaChat(text)) return { command: false, reason: '是寒暄或元问题' };
  return { command: true };
}
