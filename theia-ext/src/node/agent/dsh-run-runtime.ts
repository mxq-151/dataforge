/**
 * Theia → agents-core 的 DSH 恢复/锁运行时边界。
 *
 * agents-core 与 DSH 插件共用同一份 SQLite 实现；宿主不跨 rootDir 引用源码，
 * 而是动态加载 resources/agent-core。测试可注入内存实现。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { findRepoRoot, moduleDir } from '../repo-root.js';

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

export interface DshRecoveryBlock {
  dispatchId: string;
  target: string;
  childSessionId: string;
  reason: string;
  updatedAt: string;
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

export interface DshRunRuntime {
  acquireRunLock(lock: DshRunLock, leaseMs?: number): { acquired: boolean; current: DshRunLock | null };
  renewRunLock(sessionId: string, turnId: string, ownerId: string): boolean;
  updateRunLockActivity(
    sessionId: string,
    turnId: string,
    ownerId: string,
    patch: { writeOccurred?: boolean; childStarted?: boolean },
  ): DshRunLock | null;
  releaseRunLock(sessionId: string, turnId: string, ownerId: string): void;
  getRunLock(sessionId: string): DshRunLock | null;
  getSessionMark(sessionId: string): { writeOccurred: boolean; childCount: number } | null;
  markSessionWrite(sessionId: string, turnId: string): void;
  getRootBinding(sessionId: string): { dshAgentSessionId: string; acpSessionId: string; turnId: string } | null;
  rebindRootSession(sessionId: string, dshSessionId: string, acpSessionId: string, turnId?: string): unknown;
  getOutcome(sessionId: string, turnId: string): DshRunOutcome | null;
  listRecoveryBlocks(sessionId: string): DshRecoveryBlock[];
  acknowledgeRecoveryTarget(sessionId: string, target: string): number;
  deleteSessionData(sessionId: string): void;
}

interface AgentsCoreBundle {
  acquireDshRunLock: DshRunRuntime['acquireRunLock'];
  renewDshRunLock: DshRunRuntime['renewRunLock'];
  updateDshRunLockActivity: DshRunRuntime['updateRunLockActivity'];
  releaseDshRunLock: DshRunRuntime['releaseRunLock'];
  getDshRunLock: DshRunRuntime['getRunLock'];
  getDshSessionMark: DshRunRuntime['getSessionMark'];
  markDshSessionWrite: DshRunRuntime['markSessionWrite'];
  getDshRootBinding: DshRunRuntime['getRootBinding'];
  rebindDshRootSession: DshRunRuntime['rebindRootSession'];
  getDshRunOutcome: DshRunRuntime['getOutcome'];
  listDshRecoveryBlocks: DshRunRuntime['listRecoveryBlocks'];
  acknowledgeDshRecoveryTarget: DshRunRuntime['acknowledgeRecoveryTarget'];
  deleteSessionData: DshRunRuntime['deleteSessionData'];
};

let cached: Promise<DshRunRuntime> | undefined;

function resolveBundleEntry(): string {
  const repo = findRepoRoot(moduleDir(import.meta.url) ?? process.cwd());
  const candidates = [
    process.env.DATAFORGE_RESOURCES_DIR
      ? path.join(process.env.DATAFORGE_RESOURCES_DIR, 'agent-core', 'index.mjs')
      : '',
    process.resourcesPath ? path.join(process.resourcesPath, 'agent-core', 'index.mjs') : '',
    repo ? path.join(repo, 'resources', 'agent-core', 'index.mjs') : ''
  ].filter(Boolean);
  const entry = candidates.find(candidate => fs.existsSync(candidate));
  if (!entry) throw new Error('E_AGENTS_CORE_UNAVAILABLE: 未找到 resources/agent-core/index.mjs');
  return entry;
}

export async function loadDshRunRuntime(): Promise<DshRunRuntime> {
  if (!cached) {
    cached = (async (): Promise<DshRunRuntime> => {
      const bundle = await import(pathToFileURL(resolveBundleEntry()).href) as AgentsCoreBundle;
      return {
        acquireRunLock: (lock, leaseMs) => bundle.acquireDshRunLock(lock, leaseMs),
        renewRunLock: (sessionId, turnId, ownerId) => bundle.renewDshRunLock(sessionId, turnId, ownerId),
        updateRunLockActivity: (sessionId, turnId, ownerId, patch) =>
          bundle.updateDshRunLockActivity(sessionId, turnId, ownerId, patch),
        releaseRunLock: (sessionId, turnId, ownerId) => bundle.releaseDshRunLock(sessionId, turnId, ownerId),
        getRunLock: sessionId => bundle.getDshRunLock(sessionId),
        getSessionMark: sessionId => bundle.getDshSessionMark(sessionId),
        markSessionWrite: (sessionId, turnId) => bundle.markDshSessionWrite(sessionId, turnId),
        getRootBinding: sessionId => bundle.getDshRootBinding(sessionId),
        rebindRootSession: (sessionId, dshSessionId, acpSessionId, turnId) =>
          bundle.rebindDshRootSession(sessionId, dshSessionId, acpSessionId, turnId),
        getOutcome: (sessionId, turnId) => bundle.getDshRunOutcome(sessionId, turnId),
        listRecoveryBlocks: sessionId => bundle.listDshRecoveryBlocks(sessionId),
        acknowledgeRecoveryTarget: (sessionId, target) => bundle.acknowledgeDshRecoveryTarget(sessionId, target),
        deleteSessionData: sessionId => bundle.deleteSessionData(sessionId)
      };
    })().catch(error => {
      cached = undefined;
      throw error;
    });
  }
  return cached;
}

/** 无 agents-core 时的安全实现：拒绝新 DSH 写入，不伪装成无锁运行。 */
export function unavailableDshRunRuntime(error: unknown): DshRunRuntime {
  const message = error instanceof Error ? error.message : String(error);
  const reject = (): never => {
    throw new Error(`E_DSH_RUNTIME_UNAVAILABLE: ${message}`);
  };
  return {
    acquireRunLock: reject,
    renewRunLock: () => false,
    updateRunLockActivity: () => null,
    releaseRunLock: () => undefined,
    getRunLock: () => null,
    getSessionMark: () => null,
    markSessionWrite: () => undefined,
    getRootBinding: () => null,
    rebindRootSession: reject,
    getOutcome: () => null,
    listRecoveryBlocks: () => [],
    acknowledgeRecoveryTarget: () => 0,
    deleteSessionData: () => undefined
  };
}
