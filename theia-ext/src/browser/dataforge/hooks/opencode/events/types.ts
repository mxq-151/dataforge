/**
 * EventContext — SSE 事件分发上下文
 *
 * 把 useOpencodeEvents 中 handleEvent 各分支所需的 setter / ref / 辅助函数
 * 显式收集起来，供 events/* 下的分类处理器共享。
 */

import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import type { MessageEntry, Todo, ModalRequest, LogEntry, RetryState } from '../../../types/opencode-backend';
import type { ContextUsage } from '../useOpencodeEvents';

export interface EventContext {
  // ── 状态 setter ──
  setMessages: Dispatch<SetStateAction<MessageEntry[]>>;
  setBusy: Dispatch<SetStateAction<boolean>>;
  setBusyLabel: Dispatch<SetStateAction<string | undefined>>;
  setRetry: Dispatch<SetStateAction<RetryState | null>>;
  setModals: Dispatch<SetStateAction<ModalRequest[]>>;
  setTodos: Dispatch<SetStateAction<Todo[]>>;
  setContextUsage: Dispatch<SetStateAction<ContextUsage>>;
  setLastFileChangeSeq: Dispatch<SetStateAction<number>>;
  setLastFileChangePaths: Dispatch<SetStateAction<string[]>>;
  addLog: (entry: LogEntry) => void;

  // ── 会话归属判定 ──
  belongsToCurrentSession: (sessionID: unknown) => boolean;

  // ── 流式 delta 合并 / part 文本订阅 ──
  flushDeltas: (force?: boolean) => void;
  scheduleDeltaFlush: () => void;
  schedulePartTextNotify: (partID: string) => void;
  deltaFlushTimerRef: MutableRefObject<ReturnType<typeof setTimeout> | null>;
  dirtyDeltaMessagesRef: MutableRefObject<Set<string>>;
  partTextAccumDelta: MutableRefObject<Map<string, string>>;
  knownMessageIdsRef: MutableRefObject<Set<string>>;
  knownPartIdsRef: MutableRefObject<Set<string>>;

  // ── 内部 user 消息过滤 ──
  checkAndFilterInternalUserMessage: (messageId: string) => void;
  internalMessageIds: MutableRefObject<Set<string>>;
  confirmedUserMessageIds: MutableRefObject<Set<string>>;
  userMessageRoles: MutableRefObject<Map<string, 'user' | 'assistant'>>;
  userMessageTextMap: MutableRefObject<Map<string, string>>;
  internalCheckTimers: MutableRefObject<Map<string, ReturnType<typeof setTimeout>>>;

  // ── 压缩步骤的 step-finish 跳过标志 ──
  skipNextStepFinish: MutableRefObject<boolean>;
}
