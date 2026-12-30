/**
 * Agent UI 的共享视图模型。
 *
 * 从 legacy opencode hooks 抽出：界面只依赖这个接口，引擎是 DSH 还是其他实现
 * 不再影响组件。迁移期沿用 `AgentChatBackend` 名称，避免触碰大量组件。
 */
import type { AgentApiClient, Part, Session, Todo } from '../types/agent-view';
import type { DataExploreSessionService } from './data-explore-session';
import { AGENTKIT_TASK_IDS, normalizeTaskType, type AgentKitTaskId } from './task-routing';
import type {
  FileChange,
  LogEntry,
  MessageEntry,
  ModalRequest,
  RetryState,
} from '../types/agent-backend';

/** 数据探索模块标识（与 App.tsx 里 Provider 的 moduleId 一致） */
export const DATA_EXPLORE_MODULE_ID = 'data-explore';

/** 智能问数模块标识（左侧对话 + 右侧问数结果看板） */
export const ASK_DATA_MODULE_ID = 'ask-data';

/** 开发助手模块标识 */
export const DEV_ASSISTANT_MODULE_ID = 'dev-assistant';

/**
 * 各模块默认任务类型。
 * 开发助手默认数仓设计（docs-agent）；数据探索默认且仅支持智能问数（data-agent）。
 */
export const DEFAULT_TASK_TYPE_BY_MODULE: Record<string, string> = {
  [DATA_EXPLORE_MODULE_ID]: AGENTKIT_TASK_IDS.DATA,
  [ASK_DATA_MODULE_ID]: AGENTKIT_TASK_IDS.DATA,
  [DEV_ASSISTANT_MODULE_ID]: AGENTKIT_TASK_IDS.DOCS,
};

/**
 * 各模块可选的 agent 任务类型：
 * 数据探索仅智能问数（data-agent）；开发助手仅数仓设计（docs-agent）与数据开发（code-agent）。
 */
export function taskIdsForModule(moduleId: string): AgentKitTaskId[] {
  return moduleId === DATA_EXPLORE_MODULE_ID || moduleId === ASK_DATA_MODULE_ID
    ? [AGENTKIT_TASK_IDS.DATA]
    : [AGENTKIT_TASK_IDS.DOCS, AGENTKIT_TASK_IDS.CODE];
}

/** 归一化模块任务类型，并收敛到该模块可选的 agent 范围。 */
export function normalizeTaskTypeForModule(
  moduleId: string,
  value: string | null | undefined,
  fallback: string,
): string {
  const allowed: string[] = taskIdsForModule(moduleId);
  const candidate = normalizeTaskType(value, fallback);
  if (allowed.includes(candidate)) return candidate;
  const fallbackNormalized = normalizeTaskType(fallback, AGENTKIT_TASK_IDS.DOCS);
  return allowed.includes(fallbackNormalized) ? fallbackNormalized : allowed[0];
}

/** 任务历史记录（从引擎 Session 映射） */
export interface TaskRecord {
  /** 引擎 session ID */
  sessionId: string;
  /** 任务名称 */
  title: string;
  /** 创建时间戳（ms） */
  createdAt: number;
  /** 最后更新时间戳（ms） */
  updatedAt: number;
}

/**
 * 当前引擎/链路实际支持的能力。界面按此隐藏或禁用入口，
 * 避免「按钮点了没反应」式的假支持。
 */
export interface ClientCapabilities {
  rollback?: boolean;
  fileReview?: boolean;
  todo?: boolean;
  question?: boolean;
}

export interface ContextUsage {
  /**
   * 当前实际上下文大小 = 原始 input + cache.read + cache.write。
   * cache 读/写同样是 prompt 的一部分，必须计入上下文占用。
   */
  input: number;
  /** 最近一次 step 的输出 token */
  output: number;
  /** 最近一次 step 的推理 token */
  reasoning: number;
  /** 最近一次 step 的缓存读/写（原始值，已计入 input，此处仅供明细展示） */
  cache: { read: number; write: number };
  /** 累计总 token（所有 step-finish 之和，含缓存） */
  total: number;
  /** 模型 context 限制（如 128000），用于计算使用率 */
  contextLimit: number;
  /** 使用率（0-1）= 当前实际上下文大小（含缓存） / contextLimit */
  ratio: number;
}

export interface AgentChatBackend {
  messages: MessageEntry[];
  busy: boolean;
  busyLabel: string | undefined;
  retry: RetryState | null;
  ready: boolean;
  connected: boolean;
  error: string | null;
  /** 非错误类提示（如回滚结果摘要）；由面板顶部提示条展示。 */
  notice?: string | null;
  dismissNotice?: () => void;
  modals: ModalRequest[];
  logs: LogEntry[];
  currentSessionId: string | null;
  /** 当前链路支持的能力（缺省视为支持，兼容旧实现） */
  capabilities?: ClientCapabilities;
  currentSessionIsSubagent: boolean;
  lastFileChangeSeq: number;
  lastFileChangePaths: string[];
  todos: Todo[];
  fileChanges: FileChange[];
  approveFileChange: (partID: string) => void;
  rejectFileChange: (
    filePath: string,
    change: { type: 'edit' | 'write' | 'apply_patch'; messageID?: string; partID?: string }
  ) => void | Promise<void>;
  approveAllFileChanges: () => void;
  contextUsage: ContextUsage;
  tasks: TaskRecord[];

  dataExploreDirs?: Array<{ dir: string; filePath: string }>;
  dataExploreDirsVersion?: number;
  dataExploreDeleteSession?: (dir: string) => Promise<void>;
  dataExploreTaskFiles?: Array<{ sessionId: string; dir: string; filePath: string; title: string }>;
  dataExploreToggleSession?: (sessionId: string) => void;
  dataExploreCloseFile?: (dir: string) => void;

  sendMessage: (line: string) => Promise<void>;
  sendInterrupt: () => Promise<void>;
  sendRollback: (messageId: string) => Promise<{ success: boolean }>;
  sendPermissionResponse: (requestId: string, response: 'once' | 'always' | 'reject') => void;
  sendQuestionReply: (requestId: string, answers: string[][]) => void;
  sendQuestionReject: (requestId: string) => void;
  clearLogs: () => void;

  newSession: () => Promise<void>;
  loadSession: (sessionId: string) => Promise<void>;
  loadSessionMessages: (sessionId: string) => Promise<MessageEntry[]>;
  listSessions: () => Promise<Session[]>;
  deleteSession: (sessionId: string) => Promise<void>;
  renameTask: (sessionId: string, newTitle: string) => Promise<void>;

  start: (cwd?: string) => Promise<void>;
  connect: (serverUrl?: string) => Promise<void>;
  disconnect: () => void;

  setWorkingDirectory: (cwd: string | undefined | null) => Promise<void>;
  currentDirectory: string | null;
  starting: boolean;
  setActiveLLMModel: (model: { providerID: string; modelID: string } | null) => void;
  activeLLMModel: { providerID: string; modelID: string } | null;

  taskType: string;
  setTaskType: (t: string) => void;

  client: AgentApiClient | null;
  readPartText: (partID: string, part: Part) => string;
  subscribePartText: (partID: string, listener: () => void) => () => void;

  /** 仅 legacy 引擎使用：数据探索会话目录服务。 */
  dataExploreService?: DataExploreSessionService | null;
}

export type { DataExploreSessionService } from './data-explore-session';
