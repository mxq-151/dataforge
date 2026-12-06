/**
 * 任务类型 → agent 的纯路由。
 *
 * 从 legacy opencode hooks 抽出：任务 ID、agent 映射与输入性质判定都属于
 * 产品契约，与具体引擎无关。
 */

export const AGENTKIT_TASK_IDS = {
  DOCS: 'AGENT_DOCS',
  CODE: 'AGENT_CODE',
  ONTO: 'AGENT_ONTO',
  TASK: 'AGENT_TASK',
  DATA: 'AGENT_DATA',
} as const;

export type AgentKitTaskId = (typeof AGENTKIT_TASK_IDS)[keyof typeof AGENTKIT_TASK_IDS];

export interface AgentKitTaskDef {
  id: AgentKitTaskId;
  /** 下拉框展示名 */
  label: string;
  /** 对应 DSH coded agent ID */
  agent: 'docs-agent' | 'code-agent' | 'onto-agent' | 'task-agent' | 'data-agent';
  /** 输入框占位提示 */
  inputHint: string;
  /**
   * 输入性质：businessName 仍走发送前提示；freeform 只拒绝寒暄。
   * 不再影响命令模板选择。
   */
  inputKind: 'businessName' | 'freeform';
  artifactSuffix?: '_开发需求.md';
}

export const AGENTKIT_TASKS: Record<AgentKitTaskId, AgentKitTaskDef> = {
  [AGENTKIT_TASK_IDS.DOCS]: {
    id: AGENTKIT_TASK_IDS.DOCS,
    label: '开发需求/设计文档',
    agent: 'docs-agent',
    inputHint: '输入业务名称或需求描述；docs-agent 会探索数据并生成 9 章开发需求文档',
    inputKind: 'businessName',
    artifactSuffix: '_开发需求.md',
  },
  [AGENTKIT_TASK_IDS.CODE]: {
    id: AGENTKIT_TASK_IDS.CODE,
    label: '数仓编码',
    agent: 'code-agent',
    inputHint: '输入已生成的开发需求文档路径，例如 requirement-docs/销售渠道/销售渠道_开发需求.md',
    inputKind: 'businessName',
  },
  [AGENTKIT_TASK_IDS.ONTO]: {
    id: AGENTKIT_TASK_IDS.ONTO,
    label: '本体建模',
    agent: 'onto-agent',
    inputHint: '输入建模指令；完整三阶段建模请在「本体建模」工作台中选择 DDL 上下文后执行',
    inputKind: 'freeform',
  },
  [AGENTKIT_TASK_IDS.TASK]: {
    id: AGENTKIT_TASK_IDS.TASK,
    label: '任务诊断',
    agent: 'task-agent',
    inputHint: '输入任务实例 ID / applicationId / jobId，或一段现象描述（例如：订单同步任务今天比平时慢 3 倍）',
    inputKind: 'freeform',
  },
  [AGENTKIT_TASK_IDS.DATA]: {
    id: AGENTKIT_TASK_IDS.DATA,
    label: '问数',
    agent: 'data-agent',
    inputHint: '输入数据/指标问题，例如：最近 30 天各区域销售额',
    inputKind: 'freeform',
  },
};

/** 判断任务类型是否为内置智能体任务；旧任务类型返回 undefined。 */
export function resolveAgentKitTask(taskType: string | null | undefined): AgentKitTaskDef | undefined {
  if (!taskType) return undefined;
  return AGENTKIT_TASKS[taskType as AgentKitTaskId];
}

/**
 * 归一化持久化的任务类型。
 *
 * 旧版本可能把已下线的任务 ID（如 AGENTKIT_REQ_DOC 或 opencode 时代的值）写进
 * localStorage。直接使用会让 resolveAgentKitTask 返回 undefined，后续所有输入
 * 都落到 generic 简报，用户看到的就是“切换任务类型不起作用”。非法值回退默认任务。
 */
export function normalizeTaskType(value: string | null | undefined, fallback: string): string {
  return value && resolveAgentKitTask(value) ? value : fallback;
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
    if (task.id === AGENTKIT_TASK_IDS.DOCS) return { ok: false, message: '请输入业务名称或需求描述' };
    if (task.id === AGENTKIT_TASK_IDS.CODE) return { ok: false, message: '请输入开发需求文档路径' };
    return { ok: false, message: `请输入${task.label}的输入` };
  }
  if (task.id === AGENTKIT_TASK_IDS.CODE && (value.includes('..') || value.startsWith('/'))) {
    return { ok: false, message: '文档路径必须是工作区内的相对路径' };
  }
  return { ok: true, args: value };
}

/** 读取 requirement-docs 下已生成文档的主题域目录；只供输入提示使用。 */
export async function listRequirementDomains(workspacePath: string | undefined): Promise<string[]> {
  if (!workspacePath) return [];
  try {
    const bridge = (
      window as unknown as { dataforge?: { fs?: (op: string, args: Record<string, unknown>) => Promise<unknown> } }
    ).dataforge;
    if (typeof bridge?.fs !== 'function') return [];
    const root = `${workspacePath.replace(/[\\/]+$/, '')}/requirement-docs`;
    const entries = await bridge.fs('readDir', { path: root });
    const names = Array.isArray(entries)
      ? (entries as DirEntry[]).filter((entry) => entry.isDirectory !== false).map((entry) => entry.name)
      : [];
    const domains: string[] = [];
    for (const name of names) {
      const children = await bridge.fs('readDir', { path: `${root}/${name}` });
      const files = Array.isArray(children) ? (children as DirEntry[]) : [];
      if (files.some((entry) => entry.isFile !== false && /_开发需求\.md$/.test(entry.name))) {
        domains.push(name);
      }
    }
    return domains;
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
  _options: { requirementDomains?: string[] } = {},
): TaskInputRoute {
  const text = (raw ?? '').trim();
  if (!text) return { command: true };
  if (isMetaChat(text)) return { command: false, reason: '是寒暄或元问题' };
  return { command: true };
}
