/**
 * 回滚元数据存储：`.vds/rollback/` 下的 turns 映射、检查点 manifest 与工作区级锁。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  atomicWriteFile,
  encodeSafeSegment,
  ensureDirInsideWorkspace,
  readJsonFile,
  resolveInsideWorkspace,
  sleep,
  writeJsonFile
} from './fs-utils.js';
import { RevertError, REVERT_ERROR_CODES } from './revert-error.js';
import type { FileState, IndexSnapshotRef } from './workspace-checkpoint.js';
import { MANAGED_ARTIFACT_ROOTS } from './workspace-checkpoint.js';

export interface TurnRecord {
  userMessageId: string;
  turnId: string;
  checkpointId?: string;
  acpSessionId?: string;
  dshTurn?: number;
  startSeq?: number;
  endSeq?: number;
  /** 回滚到该消息时，目标 ACP 日志应保留的最大 seq（-1 表示保留零条事件）。 */
  rollbackThroughSeq?: number;
  /** prompt 发送前日志已有的最后 seq（-1 表示此前无事件/无日志）。 */
  logEndSeqBefore?: number;
  promptHash: string;
  createdAt: number;
  checkpointStatus: 'complete' | 'degraded';
  degradedReason?: string;
}

export interface TurnsFile {
  version: 1;
  turns: TurnRecord[];
}

export interface CheckpointPostState {
  recordedAt: number;
  files: Record<string, FileState>;
  vdsFiles: Record<string, FileState>;
  agentChangedPaths: string[];
}

export interface CheckpointManifest {
  version: 1;
  checkpointId: string;
  dataforgeSessionId: string;
  turnId: string;
  userMessageId: string;
  createdAt: number;
  trackedRoots: string[];
  files: Record<string, FileState>;
  vds: {
    index: IndexSnapshotRef | null;
    files: Record<string, FileState>;
  };
  post?: CheckpointPostState;
}

const ROLLBACK_ROOT_REL = '.vds/rollback';

function relPath(...parts: string[]): string {
  return [ROLLBACK_ROOT_REL, ...parts].join('/');
}

function absPath(workspace: string, ...parts: string[]): string {
  return resolveInsideWorkspace(workspace, relPath(...parts));
}

export function blobsDir(workspace: string): string {
  return absPath(workspace, 'blobs');
}

export function operationsRoot(workspace: string): string {
  return absPath(workspace, 'operations');
}

export function operationDir(workspace: string, opId: string): string {
  return absPath(workspace, 'operations', encodeSafeSegment(opId));
}

export function sessionRollbackRel(sessionId: string): string {
  return relPath('sessions', encodeSafeSegment(sessionId));
}

function sessionDir(workspace: string, sessionId: string): string {
  return absPath(workspace, 'sessions', encodeSafeSegment(sessionId));
}

export function turnsFilePath(workspace: string, sessionId: string): string {
  return path.join(sessionDir(workspace, sessionId), 'turns.json');
}

export function manifestFilePath(
  workspace: string,
  sessionId: string,
  checkpointId: string
): string {
  return path.join(sessionDir(workspace, sessionId), 'checkpoints', encodeSafeSegment(checkpointId), 'manifest.json');
}

export function ensureRollbackDirs(workspace: string): void {
  ensureDirInsideWorkspace(workspace, '.vds/rollback');
  ensureDirInsideWorkspace(workspace, '.vds/rollback/blobs');
  ensureDirInsideWorkspace(workspace, '.vds/rollback/sessions');
  ensureDirInsideWorkspace(workspace, '.vds/rollback/operations');
}

// ── turns.json ───────────────────────────────────────────────────

export function readTurns(workspace: string, sessionId: string): TurnsFile {
  const file = turnsFilePath(workspace, sessionId);
  const parsed = readJsonFile<TurnsFile>(file);
  if (!parsed || !Array.isArray(parsed.turns)) {
    return { version: 1, turns: [] };
  }
  return { version: 1, turns: parsed.turns.filter(turn => turn && typeof turn.userMessageId === 'string') };
}

export function writeTurns(workspace: string, sessionId: string, turns: TurnsFile): void {
  ensureDirInsideWorkspace(workspace, `${sessionRollbackRel(sessionId)}`);
  writeJsonFile(turnsFilePath(workspace, sessionId), { version: 1, turns: turns.turns }, 0o600);
}

export function appendTurnRecord(workspace: string, sessionId: string, record: TurnRecord): void {
  const turns = readTurns(workspace, sessionId);
  const index = turns.turns.findIndex(turn => turn.turnId === record.turnId);
  if (index >= 0) turns.turns[index] = record;
  else turns.turns.push(record);
  writeTurns(workspace, sessionId, turns);
}

export function updateTurnRecord(
  workspace: string,
  sessionId: string,
  turnId: string,
  patch: Partial<TurnRecord>
): TurnRecord | null {
  const turns = readTurns(workspace, sessionId);
  const index = turns.turns.findIndex(turn => turn.turnId === turnId);
  if (index < 0) return null;
  const next = { ...turns.turns[index], ...patch };
  turns.turns[index] = next;
  writeTurns(workspace, sessionId, turns);
  return next;
}

export function removeTurnRecordsFrom(
  workspace: string,
  sessionId: string,
  userMessageId: string
): TurnRecord[] {
  const turns = readTurns(workspace, sessionId);
  const index = turns.turns.findIndex(turn => turn.userMessageId === userMessageId);
  if (index < 0) return [];
  const removed = turns.turns.slice(index);
  turns.turns = turns.turns.slice(0, index);
  writeTurns(workspace, sessionId, turns);
  return removed;
}

// ── 检查点 manifest ──────────────────────────────────────────────

export function newCheckpointId(): string {
  return `cp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function writeManifest(
  workspace: string,
  sessionId: string,
  manifest: CheckpointManifest
): void {
  const dirRel = relPath(
    'sessions',
    encodeSafeSegment(sessionId),
    'checkpoints',
    encodeSafeSegment(manifest.checkpointId)
  );
  ensureDirInsideWorkspace(workspace, dirRel);
  writeJsonFile(manifestFilePath(workspace, sessionId, manifest.checkpointId), manifest, 0o600);
}

export function readManifest(
  workspace: string,
  sessionId: string,
  checkpointId: string
): CheckpointManifest | null {
  const file = manifestFilePath(workspace, sessionId, checkpointId);
  const parsed = readJsonFile<CheckpointManifest>(file);
  if (!parsed || parsed.version !== 1 || parsed.checkpointId !== checkpointId) return null;
  if (!parsed.files || !parsed.vds || !parsed.vds.files) return null;
  return parsed;
}

export function createBaseManifest(input: {
  checkpointId: string;
  dataforgeSessionId: string;
  turnId: string;
  userMessageId: string;
  createdAt: number;
  files: Record<string, FileState>;
  vds: { index: IndexSnapshotRef | null; files: Record<string, FileState> };
}): CheckpointManifest {
  return {
    version: 1,
    checkpointId: input.checkpointId,
    dataforgeSessionId: input.dataforgeSessionId,
    turnId: input.turnId,
    userMessageId: input.userMessageId,
    createdAt: input.createdAt,
    trackedRoots: [...MANAGED_ARTIFACT_ROOTS],
    files: input.files,
    vds: input.vds
  };
}

/** 会话删除时清理该 DataForge 会话的检查点与轮次映射（CAS blob 由保留策略统一回收）。 */
export function cleanupSessionRollback(workspace: string, sessionId: string): void {
  try {
    fs.rmSync(sessionDir(workspace, sessionId), { recursive: true, force: true });
  } catch (error) {
    console.warn('[dsh-rollback] 清理会话回滚数据失败（忽略）', error);
  }
}

// ── 工作区级回滚锁 ───────────────────────────────────────────────

interface LockFileContent {
  opId: string;
  pid: number;
  createdAt: number;
}

export interface WorkspaceLock {
  release(): void;
}

const LOCK_TTL_MS = 15 * 60_000;

function lockFile(workspace: string): string {
  return absPath(workspace, 'lock');
}

function removeStaleLock(file: string): boolean {
  try {
    const stat = fs.statSync(file);
    if (Date.now() - stat.mtimeMs <= LOCK_TTL_MS) return false;
    fs.rmSync(file, { force: true });
    return true;
  } catch {
    return false;
  }
}

/** 获取工作区级回滚锁：原子独占创建；超时遗留锁按时间戳过期接管。 */
export function acquireWorkspaceLock(workspace: string, opId: string): WorkspaceLock {
  ensureDirInsideWorkspace(workspace, '.vds/rollback');
  const file = lockFile(workspace);
  const content: LockFileContent = { opId, pid: process.pid, createdAt: Date.now() };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(file, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, `${JSON.stringify(content)}\n`);
        try {
          fs.fsyncSync(fd);
        } catch {
          // ignore
        }
      } finally {
        fs.closeSync(fd);
      }
      return {
        release: () => {
          try {
            const current = readJsonFile<LockFileContent>(file);
            if (!current || current.opId === opId) fs.rmSync(file, { force: true });
          } catch {
            // ignore
          }
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error;
      if (attempt === 0 && removeStaleLock(file)) continue;
      throw new RevertError(
        REVERT_ERROR_CODES.LOCKED,
        '当前工作区已有另一个回滚操作正在进行，请稍后重试',
        409
      );
    }
  }
  throw new RevertError(
    REVERT_ERROR_CODES.LOCKED,
    '当前工作区已有另一个回滚操作正在进行，请稍后重试',
    409
  );
}

/** 供测试/异常恢复使用：删除锁文件（不校验 owner）。 */
export function forceClearRollbackLock(workspace: string): void {
  try {
    fs.rmSync(lockFile(workspace), { force: true });
  } catch {
    // ignore
  }
}

export async function waitForLockRelease(workspace: string, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!fs.existsSync(lockFile(workspace))) return;
    await sleep(25);
  }
}

export { atomicWriteFile };
