/**
 * Agent 领域模型：渲染进程与后端共用的唯一内部契约。
 *
 * 这里不出现任何引擎 wire 类型。各引擎各自把原生事件映射成
 * 下面的 AgentEvent，UI 只依赖这一套模型。
 */

export type EngineKind = 'dsh';

export interface AgentModelRef {
  provider: string;
  id: string;
  variant?: string;
}

export interface TokenUsage {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  total?: number;
}

export interface AgentSession {
  /** 应用分配的逻辑 ID，跨引擎稳定 */
  id: string;
  engine: EngineKind;
  /** 引擎侧会话 ID，仅适配器内部使用 */
  engineSessionId?: string;
  title: string;
  directory: string;
  parentId?: string;
  createdAt: number;
  updatedAt: number;
  status: 'idle' | 'busy' | 'retrying';
  model?: AgentModelRef;
  /** 引擎不可用或已切换引擎时为 true，仅展示历史 */
  readonly?: boolean;
  metadata?: Record<string, unknown>;
}

export type AgentPart =
  | {
      type: 'text';
      id: string;
      sessionId: string;
      messageId: string;
      text: string;
    }
  | {
      type: 'reasoning';
      id: string;
      sessionId: string;
      messageId: string;
      text: string;
    }
  | {
      type: 'tool';
      id: string;
      sessionId: string;
      messageId: string;
      callId: string;
      name: string;
      input: Record<string, unknown>;
      status: 'pending' | 'running' | 'completed' | 'error';
      title?: string;
      output?: string;
      error?: string;
      /** 引擎/插件附加的展示与父子关联信息（dispatchId、childSessionId 等）。 */
      metadata?: Record<string, unknown>;
      startedAt?: number;
      endedAt?: number;
    }
  | {
      type: 'file';
      id: string;
      sessionId: string;
      messageId: string;
      path: string;
      mime?: string;
    }
  | {
      type: 'step';
      id: string;
      sessionId: string;
      messageId: string;
      tokens?: TokenUsage;
      cost?: number;
    }
  | {
      type: 'error';
      id: string;
      sessionId: string;
      messageId: string;
      message: string;
    };

export interface AgentMessage {
  id: string;
  sessionId: string;
  role: 'user' | 'assistant' | 'system';
  /**
   * 所属用户轮次（assistant 消息指向触发它的 user message）。
   * 时间线按 parentID 把助手回复挂到用户消息下；缺失会导致回复不可见，
   * 因此引擎返回时尽量透传，前端再做一次兜底归属。
   */
  parentId?: string;
  createdAt: number;
  completedAt?: number;
  status: 'streaming' | 'completed' | 'error' | 'aborted';
  model?: AgentModelRef;
  tokens?: TokenUsage;
  parts: AgentPart[];
}

export interface AgentError {
  code: string;
  message: string;
  detail?: string;
  retryable?: boolean;
}

export interface PermissionRequest {
  id: string;
  sessionId: string;
  toolName: string;
  permission: string;
  patterns: string[];
  metadata?: Record<string, unknown>;
}

export interface QuestionOption {
  label: string;
  description: string;
  /** 2.4.3 form option 的提交值；旧 dsh 桥没有该字段时回退 label。 */
  value?: string;
}

export interface QuestionInfo {
  question: string;
  header: string;
  options: QuestionOption[];
  multiple?: boolean;
  custom?: boolean;
}

export interface QuestionRequest {
  id: string;
  sessionId: string;
  questions: QuestionInfo[];
}

export interface EngineCapabilities {
  /** 每请求 agent 预设（coded agent ID） */
  agentPresets: boolean;
  /** 命令模板 */
  commands: boolean;
  /** 用户提问通道 */
  questions: boolean;
  /** todo 列表 */
  todos: boolean;
  /** 子代理子会话 */
  subagents: boolean;
  /** 文件变更审查 */
  fileReview: boolean;
  /** 会话回退 */
  revert: boolean;
  /** 运行时切模型 */
  modelSwitch: boolean;
  /** 结构化输出 */
  structuredOutput: boolean;
}

export interface EngineStatus {
  kind: EngineKind;
  state: 'stopped' | 'starting' | 'ready' | 'degraded' | 'failed';
  pid?: number;
  model?: AgentModelRef;
  cwd?: string;
  error?: AgentError;
  capabilities: EngineCapabilities;
}

export type RevertFileAction = 'restored' | 'deleted' | 'recreated' | 'conflict-skipped';

export interface RevertRestoredFile {
  /** 工作区相对路径（始终使用 `/` 分隔）。 */
  path: string;
  action: RevertFileAction;
  reason?: string;
}

/** 回滚（对话上下文 + 文件变更）结果。 */
export interface RevertResult {
  ok: boolean;
  mode: { context: boolean; files: boolean };
  removedMessageIds: string[];
  restoredFiles: RevertRestoredFile[];
  warnings?: string[];
}

/** 服务端 → 客户端。seq 由 EventBus 统一分配。 */
export type AgentEvent =
  | { type: 'snapshot'; sessions: AgentSession[] }
  | { type: 'engine.status'; status: EngineStatus }
  | { type: 'engine.error'; error: AgentError }
  | { type: 'session.created'; session: AgentSession }
  | { type: 'session.updated'; session: AgentSession }
  | { type: 'session.deleted'; sessionId: string }
  | { type: 'session.status'; sessionId: string; status: AgentSession['status'] }
  | {
      type: 'session.reverted';
      sessionId: string;
      messageId: string;
      removedMessageIds: string[];
      restoredFiles?: RevertRestoredFile[];
    }
  | { type: 'message.created'; message: AgentMessage }
  | { type: 'message.updated'; message: AgentMessage }
  | {
      type: 'part.delta';
      sessionId: string;
      messageId: string;
      partId: string;
      channel: 'text' | 'reasoning';
      delta: string;
    }
  | { type: 'part.updated'; part: AgentPart }
  | { type: 'part.removed'; sessionId: string; messageId: string; partId: string }
  | { type: 'permission.requested'; request: PermissionRequest }
  | { type: 'permission.resolved'; requestId: string; decision: 'once' | 'always' | 'reject' }
  | { type: 'question.requested'; request: QuestionRequest }
  | { type: 'question.resolved'; requestId: string }
  | { type: 'heartbeat'; at: number };

export type SequencedAgentEvent = AgentEvent & { seq: number };
