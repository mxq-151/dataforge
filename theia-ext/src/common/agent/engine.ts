/**
 * 统一引擎接口。opencode / dsh 的适配器都实现这一份契约。
 *
 * 约定：
 * - prompt 是长请求，返回时这一轮已结束；流式内容通过 subscribe 推送。
 * - 适配器不自行重启进程，生命周期由 SidecarSupervisor 管理。
 * - 会话逻辑 ID 由适配器分配并稳定保存；engineSessionId 只用于与引擎通信。
 */
import type {
  AgentEvent,
  AgentMessage,
  AgentModelRef,
  AgentSession,
  EngineCapabilities,
  EngineKind,
  EngineStatus
} from './domain.js';

export interface EngineModelConnection {
  provider: string;
  id: string;
  apiKey?: string;
  baseUrl?: string;
}

export interface EngineRuntimeConfig {
  engine: EngineKind;
  model: {
    provider: string;
    id: string;
    apiKey?: string;
    baseUrl?: string;
    reasoningEffort?: 'off' | 'low' | 'high' | 'max';
    /** 设置页中的全局连接；与当前模型自己的 apiKey/baseUrl 分开保存。 */
    global?: Pick<EngineModelConnection, 'apiKey' | 'baseUrl'>;
    /** 直连模式下的模型连接表； coded agent 切换会话模型时按 provider+id 精确匹配。 */
    connections?: EngineModelConnection[];
  };
  /** AgentKit 专用执行配置；不影响普通会话使用的引擎。 */
  agentKit?: {
    /** opencode=沿用隐藏会话；openai-compatible=runner 直接调用 Chat Completions。 */
    llm?: 'opencode' | 'openai-compatible';
    /** coded agent 执行底座；缺省 opencode，DSH 试点验收后再改默认。 */
    codedRuntime?: 'dsh' | 'opencode';
    timeoutMs?: number;
  };
  cwd?: string;
  permissionMode: 'auto' | 'ask' | 'reject';
  maxTurns?: number;
  /** DataForge 后端上下文，供业务工具插件使用 */
  backend?: { host?: string; authToken?: string; marquezApiUrl?: string };
  /** 恢复候选的安全身份；userKey 无法确定时留空，agentkit 会关闭跨 session 自动恢复。 */
  identity?: {
    userKey?: string;
    tenantId?: string;
    hostKey?: string;
    projectCode?: string;
    projectRoot?: string;
  };
  engines?: {
    opencode?: { binPath?: string; port?: number; extraEnv?: Record<string, string> };
    dsh?: { appPath?: string; binPath?: string; home?: string; profile?: string };
  };
}

export interface CreateSessionInput {
  title?: string;
  directory: string;
  model?: AgentModelRef;
  parentId?: string;
  metadata?: Record<string, unknown>;
}

export interface PromptInput {
  text: string;
  parts?: Array<{ type: 'text'; text: string } | { type: 'file'; path: string; mime?: string }>;
  model?: AgentModelRef;
  /** 引擎无关的任务模板 ID；由适配器决定怎么用 */
  taskProfile?: string;
  /** opencode 专用：命令模板名 */
  command?: string;
  /** opencode 专用：agent 预设名 */
  agent?: string;
  /** 结构化输入（供支持结构化输入的适配器使用；opencode 走 text）。 */
  input?: Record<string, unknown>;
  /**
   * 本轮最新后端上下文。登录令牌可能在引擎启动后刷新，prompt 时覆盖一次，
   * 避免长驻适配器继续使用旧 token；不写入会话、事件或轨迹。
   */
  backend?: { host?: string; authToken?: string };
  identity?: {
    userKey?: string;
    tenantId?: string;
    hostKey?: string;
    projectCode?: string;
    projectRoot?: string;
  };
  noResume?: boolean;
}

export type PromptResult =
  | { messageId: string; status: 'completed' }
  | { messageId: string; status: 'aborted' }
  | { messageId: string; status: 'error'; error: { code: string; message: string } };

export interface HistoryQuery {
  limit?: number;
  before?: string;
}

export interface AgentEngine {
  readonly kind: EngineKind;
  readonly capabilities: EngineCapabilities;

  start(config: EngineRuntimeConfig): Promise<EngineStatus>;
  stop(): Promise<void>;
  status(): EngineStatus;

  createSession(input: CreateSessionInput): Promise<AgentSession>;
  listSessions(filter?: { directory?: string }): Promise<AgentSession[]>;
  getSession(id: string): Promise<AgentSession | null>;
  updateSession(id: string, patch: { title?: string }): Promise<AgentSession>;
  deleteSession(id: string): Promise<void>;
  getMessages(id: string, query?: HistoryQuery): Promise<AgentMessage[]>;

  prompt(sessionId: string, input: PromptInput): Promise<PromptResult>;
  interrupt(sessionId: string): Promise<void>;
  respondPermission(requestId: string, decision: 'once' | 'always' | 'reject'): Promise<void>;
  respondQuestion?(requestId: string, answers: string[][], cancelled?: boolean): Promise<void>;
  compact?(sessionId: string): Promise<void>;
  revert?(sessionId: string, messageId: string, partId?: string): Promise<void>;
  setModel?(sessionId: string, model: AgentModelRef): Promise<void>;

  subscribe(listener: (event: AgentEvent) => void): () => void;
}

export const ALL_CAPABILITIES: EngineCapabilities = {
  agentPresets: true,
  commands: true,
  questions: true,
  todos: true,
  subagents: true,
  fileReview: true,
  revert: true,
  compact: true,
  modelSwitch: true,
  structuredOutput: true
};

export const DSH_CAPABILITIES: EngineCapabilities = {
  agentPresets: false,
  commands: false,
  questions: false,
  todos: false,
  subagents: false,
  fileReview: false,
  revert: false,
  compact: false,
  modelSwitch: true,
  structuredOutput: false
};
