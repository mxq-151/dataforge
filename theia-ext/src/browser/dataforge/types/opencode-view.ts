/**
 * 应用对话视图使用的 OpenCode 风格 wire 形状。
 *
 * 这些类型沿用 1.x 时代的 info + parts 视图形状。2.4.3 的消息结构已改为
 * assistant.content[]，但 dsh 4096 兼容桥和现有时间线仍使用 info + parts。
 * 因此把视图契约保留在应用内：原生 opencode 适配器负责 v2 -> 这里的映射，
 * UI 不再依赖任何第三方 SDK 版本。
 */

export interface SnapshotFileDiff {
  file?: string;
  patch?: string;
  additions: number;
  deletions: number;
  status?: 'added' | 'deleted' | 'modified';
}

export interface PermissionRule {
  permission: string;
  pattern: string;
  action: 'allow' | 'deny' | 'ask';
}

export interface Session {
  id: string;
  slug?: string;
  projectID?: string;
  workspaceID?: string;
  directory?: string;
  path?: string;
  parentID?: string;
  title: string;
  agent?: string;
  model?: { id: string; providerID: string; variant?: string };
  version?: string;
  metadata?: Record<string, unknown>;
  cost?: number;
  tokens?: {
    input: number;
    output: number;
    reasoning: number;
    cache: { read: number; write: number };
  };
  time: { created: number; updated: number; compacting?: number; archived?: number };
  permission?: PermissionRule[];
  revert?: { messageID: string; partID?: string; snapshot?: string; diff?: string };
}

export interface MessageError {
  name?: string;
  data?: { message?: unknown; [key: string]: unknown };
  [key: string]: unknown;
}

export interface UserMessage {
  id: string;
  sessionID: string;
  role: 'user';
  time?: { created?: number; updated?: number };
  agent?: string;
  model?: { providerID: string; modelID: string };
  summary?: { additions?: number; deletions?: number; files?: number; diffs?: SnapshotFileDiff[] };
  [key: string]: unknown;
}

export interface AssistantMessage {
  id: string;
  sessionID: string;
  role: 'assistant';
  time: { created: number; completed?: number };
  error?: MessageError;
  parentID?: string;
  modelID?: string;
  providerID?: string;
  mode?: string;
  agent?: string;
  path?: { cwd: string; root: string };
  summary?: boolean;
  cost?: number;
  tokens?: {
    total?: number;
    input: number;
    output: number;
    reasoning: number;
    cache: { read: number; write: number };
  };
  structured?: unknown;
  variant?: string;
  finish?: string;
  [key: string]: unknown;
}

export type Message = UserMessage | AssistantMessage;

export interface TextPart {
  id: string;
  sessionID: string;
  messageID: string;
  type: 'text';
  text: string;
  synthetic?: boolean;
  ignored?: boolean;
  time?: { start: number; end?: number };
  metadata?: Record<string, unknown>;
}

export interface SubtaskPart {
  id: string;
  sessionID: string;
  messageID: string;
  type: 'subtask';
  prompt: string;
  description: string;
  agent: string;
  model?: { providerID: string; modelID: string };
  command?: string;
}

export interface ReasoningPart {
  id: string;
  sessionID: string;
  messageID: string;
  type: 'reasoning';
  text: string;
  metadata?: Record<string, unknown>;
  time?: { start: number; end?: number };
}

export interface FilePart {
  id: string;
  sessionID: string;
  messageID: string;
  type: 'file';
  mime: string;
  filename?: string;
  url: string;
  source?: unknown;
}

export interface ToolStatePending {
  status: 'pending';
  input: Record<string, unknown>;
  raw?: string;
}

export interface ToolStateRunning {
  status: 'running';
  input: Record<string, unknown>;
  title?: string;
  metadata?: Record<string, unknown>;
  time: { start: number };
}

export interface ToolStateCompleted {
  status: 'completed';
  input: Record<string, unknown>;
  output: string;
  title?: string;
  metadata?: Record<string, unknown>;
  time: { start: number; end: number; compacted?: number };
  attachments?: FilePart[];
}

export interface ToolStateError {
  status: 'error';
  input: Record<string, unknown>;
  error: string;
  metadata?: Record<string, unknown>;
  time: { start: number; end: number };
}

export type ToolState = ToolStatePending | ToolStateRunning | ToolStateCompleted | ToolStateError;

export interface ToolPart {
  id: string;
  sessionID: string;
  messageID: string;
  type: 'tool';
  callID?: string;
  tool: string;
  state: ToolState;
  metadata?: Record<string, unknown>;
}

export interface StepStartPart {
  id: string;
  sessionID: string;
  messageID: string;
  type: 'step-start';
  snapshot?: string;
}

export interface StepFinishPart {
  id: string;
  sessionID: string;
  messageID: string;
  type: 'step-finish';
  reason?: string;
  snapshot?: string;
  cost?: number;
  tokens?: AssistantMessage['tokens'];
}

export interface SnapshotPart {
  id: string;
  sessionID: string;
  messageID: string;
  type: 'snapshot';
  snapshot: string;
}

export interface PatchPart {
  id: string;
  sessionID: string;
  messageID: string;
  type: 'patch';
  hash: string;
  files: string[];
}

export interface AgentPart {
  id: string;
  sessionID: string;
  messageID: string;
  type: 'agent';
  name: string;
  source?: { value: string; start: number; end: number };
}

export interface RetryPart {
  id: string;
  sessionID: string;
  messageID: string;
  type: 'retry';
  attempt: number;
  error: unknown;
  time: { created: number };
}

export interface CompactionPart {
  id: string;
  sessionID: string;
  messageID: string;
  type: 'compaction';
  auto: boolean;
  overflow?: boolean;
  tail_start_id?: string;
}

export type Part =
  | TextPart
  | SubtaskPart
  | ReasoningPart
  | FilePart
  | ToolPart
  | StepStartPart
  | StepFinishPart
  | SnapshotPart
  | PatchPart
  | AgentPart
  | RetryPart
  | CompactionPart;

export interface Todo {
  content: string;
  status: string;
  priority: string;
}

export type SessionStatus =
  | { type: 'idle' }
  | {
      type: 'retry';
      attempt: number;
      message: string;
      action?: {
        reason: string;
        provider: string;
        title: string;
        message: string;
        label: string;
        link?: string;
      };
      next: number;
    }
  | { type: 'busy' };

/**
 * 旧 opencode React hooks 的协议客户端形状。
 * 仅作为待删除兼容层保留；新代码必须使用 AgentClient。
 */
export interface LegacyOpencodeClient {
  [group: string]: any;
}
export type OpencodeClient = LegacyOpencodeClient;
