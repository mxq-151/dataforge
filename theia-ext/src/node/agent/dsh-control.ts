/**
 * Theia 控制面契约：DSH 会话绑定、运行锁、活动标记与 turn outcome。
 *
 * 这些类型与 dsh-kit/shared/lib/dsh-control-store.ts 保持结构兼容；
 * 宿主不 import kit 源码，运行时仍通过 agents-core bundle 调用同一实现。
 */
export interface DshRunLock {
  dataforgeSessionId: string;
  turnId: string;
  engine: 'dsh';
  ownerId: string;
  startedAt: string;
  heartbeatAt: string;
  writeOccurred: boolean;
  childCount: number;
}

export interface DshRunOutcome {
  dataforgeSessionId: string;
  turnId: string;
  status: string;
  state: string;
  output?: unknown;
  question?: string;
  errorCode?: string;
  message?: string;
  unresolvedIssues?: unknown[];
  [key: string]: unknown;
}

export interface DshRootBinding {
  dshAgentSessionId: string;
  acpSessionId: string;
  turnId: string;
  agentId?: string;
  workspace?: string;
}

export interface DshSessionMark {
  dataforgeSessionId?: string;
  writeOccurred: boolean;
  childCount: number;
  lastTurnId?: string;
}

export interface DshRecoveryBlock {
  dispatchId: string;
  target: string;
  childSessionId: string;
  reason: string;
  updatedAt: string;
}
