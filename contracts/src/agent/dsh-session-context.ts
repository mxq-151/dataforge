/**
 * DataForge → dsh 插件的 ACP 会话绑定（线协议 v3）。
 *
 * 上下文文件只保存非机密路由信息；后端 JWT 仅通过带能力 token 的本机
 * Context Bridge 按 DataForge session + turn 读取。Theia 与 dsh-agent 共用
 * 此类型和纯函数，避免两侧字段漂移。
 */
export const DATAFORGE_SESSION_CONTEXT_VERSION = 3;

/** DataForge 业务模式：文档设计 / 数仓编码 / 数据分析（data-agent）/ 只读变更审查（review）。 */
export type DshAgentMode = 'docs' | 'code' | 'data' | 'review';

/** 数据探索当前选中的数据源（名称 + 执行引擎类型），随 data 模式会话上下文下发。 */
export interface DshDatasourceContext {
  /** 数据源记录 id，仅用于后端名称一致性校验。 */
  id?: number;
  /** 数据源名称：validate 的 datasource 与 /execute 的 datasources[] 同源。 */
  name: string;
  /** 执行引擎类型：/execute 的 engineType，与编辑器执行路径同一计算口径。 */
  engineType: string;
}

export interface DshSessionContext {
  schemaVersion: typeof DATAFORGE_SESSION_CONTEXT_VERSION;
  acpSessionId: string;
  dataforgeSessionId: string;
  turnId: string;
  mode: DshAgentMode;
  workspace: string;
  taskProfile: string;
  bridgeUrl: string;
  /** 数据源上下文：data 模式用于 SQL 执行；code 模式用于代码头 @数据源（缺省时不写）。 */
  datasource?: DshDatasourceContext;
  /** code 模式：项目编码，用于 @依赖 完整调度任务名拼接（缺省时不写）。 */
  projectCode?: string;
  /** code 模式：部署环境（prod/test/gray），用于 @依赖 完整调度任务名拼接（缺省时不写）。 */
  deployEnv?: 'prod' | 'test' | 'gray';
  /** 仅 data 模式：调用方显式固定的发布版本（实验/回放），缺省走检索钉版。 */
  publishVersion?: number;
  /** 仅用于受控评测：schema_only 只暴露物理表字段与 SQL 执行，不注册语义规约工具。 */
  experimentArm?: 'schema_only';
  /** 仅元问题身份说明或 diag/analysis 专用提示；docs/code 业务提示由对应模式插件提供。 */
  taskPrompt?: string;
  outputContract?: string;
}

export interface DshModeInput {
  agent?: string;
  taskProfile?: string;
}

/**
 * 会话模式判定：docs/code/data 三种业务模式。
 * 当前轮次的 taskProfile 优先于 agent 身份，避免 agent 与 profile 不一致时落错模式；
 * 元问题跟随当前 agent 的模式（默认 docs），但不会拿到业务工作流工具与提示。
 */
export function resolveDshAgentMode(input: DshModeInput): DshAgentMode {
  // 只有 data-agent 的 analysis 轮次进入 data 模式；其余 analysis（如历史 code 入口）仍映射 code。
  if (input.taskProfile === 'analysis' && input.agent === 'data-agent') return 'data';
  // 变更一致性审查：独立只读 review 会话（taskProfile=change-review 或 review-agent），不影响 docs/code/data 映射。
  if (input.taskProfile === 'change-review' || input.agent === 'review-agent') return 'review';
  if (
    input.taskProfile === 'dw-dev' ||
    input.taskProfile === 'diag' ||
    input.taskProfile === 'analysis' ||
    input.agent === 'code-agent'
  ) {
    return 'code';
  }
  if (input.taskProfile === 'req-doc' || input.agent === 'docs-agent') return 'docs';
  return 'docs';
}

/** ACP id 只作为编码后的文件名；文件内仍保存原始 id 供一致性校验。 */
export function sessionContextFileName(acpSessionId: string): string {
  return `s-${encodeURIComponent(acpSessionId)}.json`;
}
