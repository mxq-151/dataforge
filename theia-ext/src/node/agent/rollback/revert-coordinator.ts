/**
 * 回滚事务协调器：前置校验 → 工作区锁 → 停 sidecar → 备份 → 文件/VDS 恢复
 * → DSH 日志截断 → Transcript 裁剪 → 重启 sidecar + resume → SSE 事件。
 *
 * 任一步骤失败都会按 operations/<opId>/ 的备份恢复原状态并重启 sidecar，不留下半截状态。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type {
  AgentEvent,
  AgentMessage,
  AgentSession,
  RevertRestoredFile,
  RevertResult
} from '../../../common/agent/domain.js';
import type { RevertOptions } from '../../../common/agent/engine.js';
import type { TranscriptStore } from '../store.js';
import {
  atomicWriteFile,
  encodeSafeSegment,
  ensureDirInsideWorkspace,
  writeJsonFile
} from './fs-utils.js';
import { RevertError, REVERT_ERROR_CODES } from './revert-error.js';
import {
  acquireWorkspaceLock,
  blobsDir as rollbackBlobsDir,
  ensureRollbackDirs,
  operationDir,
  readManifest,
  readTurns,
  removeTurnRecordsFrom,
  turnsFilePath,
  type CheckpointManifest,
  type TurnRecord
} from './rollback-store.js';
import {
  fileStateOnDisk,
  restoreWorkspaceFile,
  sameFileState,
  snapshotIndexState,
  type FileState,
  type IndexSnapshotRef,
  type WorkspaceHashCache
} from './workspace-checkpoint.js';
import {
  IndexRestoreSession,
  listVdsKeysForArtifact,
  restoreVdsFilesForArtifact
} from './vds-state.js';
import {
  DshLogError,
  locateDshSessionLog,
  projectionCachePath,
  removeProjectionCache,
  truncateDshLogFile,
  type RollbackBoundaryTarget
} from './dsh-session-log.js';

export interface RevertHost {
  readonly store: TranscriptStore;
  readonly dshHome?: string;
  readonly hashCache?: WorkspaceHashCache;
  /** 检查所有会话是否活跃；存在活跃会话时抛 RevertError(E_ROLLBACK_ACTIVE_SESSIONS)。 */
  assertNoActiveSessions(): void;
  closeAcpSession(acpSessionId: string): Promise<void>;
  stopEngine(): Promise<void>;
  startEngine(): Promise<void>;
  resumeAcpSession(acpSessionId: string, cwd: string): Promise<void>;
  /** 更新会话元数据/ACP 绑定并通知适配器内部映射。 */
  applySessionState(
    sessionId: string,
    patch: { engineSessionId?: string; updatedAt?: number },
    activeAcpSessionId?: string
  ): void;
  emit(event: AgentEvent): void;
}

interface NormalizedOptions {
  restoreContext: boolean;
  restoreFiles: boolean;
}

function normalizeOptions(partIdOrOptions?: string | RevertOptions): NormalizedOptions {
  if (typeof partIdOrOptions === 'string' && partIdOrOptions.length > 0) {
    throw new RevertError(
      REVERT_ERROR_CODES.UNAVAILABLE,
      '不支持按消息分片（partId）回滚，请回滚到整条用户消息',
      409
    );
  }
  const options =
    partIdOrOptions && typeof partIdOrOptions === 'object' ? (partIdOrOptions as RevertOptions) : {};
  return {
    restoreContext: options.restoreContext !== false,
    restoreFiles: options.restoreFiles !== false
  };
}

interface FileRestoreEntry {
  path: string;
  action: 'restored' | 'deleted' | 'recreated' | 'conflict-skipped' | 'none';
  target: FileState | null;
  expected: FileState | null;
  current: FileState | null;
  conflictReason?: string;
}

interface FileRestorePlan {
  entries: FileRestoreEntry[];
  /** 需要执行文件/VDS 恢复的 artifact（不含冲突项）。 */
  restorableArtifacts: string[];
  conflicts: FileRestoreEntry[];
  /** 未映射到任何产物的 `.vds` 文件变更（如孤儿版本快照），直接按检查点状态清理。 */
  directVdsRestores: Array<{ path: string; target: FileState | null; expected: FileState | null }>;
  targetVdsFiles: Record<string, FileState>;
  targetVdsIndex: IndexSnapshotRef | null;
  warnings: string[];
}

interface LogRollbackPlan {
  acpSessionId: string;
  boundary: RollbackBoundaryTarget;
}

interface ContextRollbackPlan {
  targetAcpId?: string;
  logs: LogRollbackPlan[];
  warnings: string[];
}

function stateHash(state: FileState | null): string {
  return state ? state.sha256.slice(0, 12) : '(不存在)';
}

function buildFileRestorePlan(input: {
  workspace: string;
  sessionId: string;
  targetTurn: TurnRecord;
  rollbackTurns: TurnRecord[];
  targetManifest: CheckpointManifest;
}): FileRestorePlan {
  const { workspace, sessionId, targetTurn, rollbackTurns, targetManifest } = input;
  const warnings: string[] = [];
  const expectedByPath = new Map<string, FileState | null>();
  const completedManifests: CheckpointManifest[] = [];
  for (let i = 0; i < rollbackTurns.length; i++) {
    const turn = rollbackTurns[i];
    if (turn === targetTurn || turn.checkpointId === targetManifest.checkpointId) {
      // target 自身的 post 可直接取目标 manifest
      const manifest = targetManifest;
      if (!manifest.post) {
        warnings.push('目标轮次缺少收尾文件清单（post），本轮文件改动可能未完整回滚');
        continue;
      }
      completedManifests.push(manifest);
      for (const path of manifest.post.agentChangedPaths) {
        expectedByPath.set(path, manifest.post.files[path] ?? null);
      }
      continue;
    }
    if (!turn.checkpointId) {
      warnings.push(`第 ${i + 1} 轮回滚区间内缺少检查点，其文件改动未纳入恢复范围`);
      continue;
    }
    const manifest = readManifest(workspace, sessionId, turn.checkpointId);
    if (!manifest) {
      warnings.push(`第 ${i + 1} 轮检查点清单缺失，其文件改动未纳入恢复范围`);
      continue;
    }
    if (!manifest.post) {
      warnings.push(`第 ${i + 1} 轮缺少收尾文件清单（post），其文件改动可能未完整回滚`);
      continue;
    }
    completedManifests.push(manifest);
    for (const path of manifest.post.agentChangedPaths) {
      expectedByPath.set(path, manifest.post.files[path] ?? null);
    }
  }
  const entries: FileRestoreEntry[] = [];
  const restorableArtifacts: string[] = [];
  const conflicts: FileRestoreEntry[] = [];
  const affectedPaths = [...expectedByPath.keys()].sort();
  // 收集所有出现过的产物路径，用于识别能映射到产物的 .vds 文件变化
  const allArtifactPaths = new Set<string>([...Object.keys(targetManifest.files), ...affectedPaths]);
  for (const manifest of completedManifests) {
    for (const key of Object.keys(manifest.files)) allArtifactPaths.add(key);
    for (const key of Object.keys(manifest.post?.files ?? {})) allArtifactPaths.add(key);
  }
  const safeArtifactNames = new Set(
    [...allArtifactPaths].map(artifact => artifact.replaceAll('/', '__'))
  );
  const expectedVdsByKey = new Map<string, FileState | null>();
  for (const manifest of completedManifests) {
    const postVds = manifest.post?.vdsFiles ?? {};
    const allKeys = new Set([...Object.keys(manifest.vds.files), ...Object.keys(postVds)]);
    for (const key of allKeys) {
      if (sameFileState(manifest.vds.files[key], postVds[key])) continue;
      const versionMatch = /^\.vds\/versions\/([^/]+)\//.exec(key);
      if (versionMatch && safeArtifactNames.has(versionMatch[1])) continue;
      expectedVdsByKey.set(key, postVds[key] ?? null);
    }
  }
  const directVdsRestores: FileRestorePlan['directVdsRestores'] = [];
  for (const [key, expected] of expectedVdsByKey) {
    const target = targetManifest.vds.files[key] ?? null;
    if (sameFileState(target, expected)) continue;
    const disk = fileStateOnDisk(workspace, key);
    if (disk.kind === 'unsafe') {
      warnings.push(`VDS 内部文件路径异常，已跳过清理：${key} - ${disk.reason}`);
      continue;
    }
    const current = disk.kind === 'file' ? disk.state : null;
    if (!sameFileState(current, expected)) {
      warnings.push(`VDS 内部文件 ${key} 与预期状态不一致，已跳过清理`);
      continue;
    }
    directVdsRestores.push({ path: key, target, expected });
  }
  for (const artifactPath of affectedPaths) {
    const target = targetManifest.files[artifactPath] ?? null;
    const expected = expectedByPath.get(artifactPath) ?? null;
    const disk = fileStateOnDisk(workspace, artifactPath);
    if (disk.kind === 'unsafe') {
      const entry: FileRestoreEntry = {
        path: artifactPath,
        action: 'conflict-skipped',
        target,
        expected,
        current: null,
        conflictReason: `当前路径异常，已跳过：${disk.reason}`
      };
      entries.push(entry);
      conflicts.push(entry);
      continue;
    }
    const current = disk.kind === 'file' ? disk.state : null;
    if (!sameFileState(current, expected)) {
      const entry: FileRestoreEntry = {
        path: artifactPath,
        action: 'conflict-skipped',
        target,
        expected,
        current,
        conflictReason: `文件在回滚区间后被手动修改，已跳过（期望 ${stateHash(expected)}，实际 ${stateHash(current)}）`
      };
      entries.push(entry);
      conflicts.push(entry);
      continue;
    }
    let action: FileRestoreEntry['action'] = 'none';
    if (target === null && current !== null) action = 'deleted';
    else if (target !== null && current === null) action = 'recreated';
    else if (target !== null && current !== null && !sameFileState(target, current)) action = 'restored';
    const entry: FileRestoreEntry = { path: artifactPath, action, target, expected, current };
    entries.push(entry);
    restorableArtifacts.push(artifactPath);
  }
  return {
    entries,
    restorableArtifacts,
    conflicts,
    directVdsRestores,
    targetVdsFiles: targetManifest.vds.files,
    targetVdsIndex: targetManifest.vds.index,
    warnings
  };
}

function planContextRollback(input: {
  dshHome?: string;
  session: AgentSession;
  targetTurn: TurnRecord;
  rollbackTurns: TurnRecord[];
}): ContextRollbackPlan {
  const { dshHome, session, targetTurn, rollbackTurns } = input;
  const warnings: string[] = [];
  const logs: LogRollbackPlan[] = [];
  const targetAcpId = targetTurn.acpSessionId || session.engineSessionId || undefined;
  const groups = new Map<string, { boundary?: RollbackBoundaryTarget; order: number }>();
  for (let i = 0; i < rollbackTurns.length; i++) {
    const turn = rollbackTurns[i];
    const acpId = turn.acpSessionId || '';
    if (!acpId) continue;
    const existing = groups.get(acpId);
    if (!existing) {
      groups.set(acpId, { order: i, boundary: undefined });
    }
    const group = groups.get(acpId)!;
    if (group.boundary) continue;
    if (turn.dshTurn !== undefined || turn.startSeq !== undefined) {
      group.boundary = { dshTurn: turn.dshTurn, startSeq: turn.startSeq };
    } else if (typeof turn.rollbackThroughSeq === 'number') {
      group.boundary = { fallbackThroughSeq: turn.rollbackThroughSeq };
    } else if (typeof turn.logEndSeqBefore === 'number') {
      group.boundary = { fallbackThroughSeq: turn.logEndSeqBefore };
    }
  }
  const ordered = [...groups.entries()].sort((a, b) => a[1].order - b[1].order);
  for (const [acpId, group] of ordered) {
    if (!dshHome) {
      warnings.push('未确定 DSH_HOME，已跳过 DSH 会话日志截断');
      continue;
    }
    if (!group.boundary) {
      warnings.push(`ACP 会话 ${acpId} 缺少轮次映射信息，已跳过其日志截断`);
      continue;
    }
    try {
      const located = locateDshSessionLog(dshHome, acpId);
      if (!located) {
        warnings.push(`未找到 ACP 会话 ${acpId} 的日志文件，已跳过其日志截断`);
        continue;
      }
    } catch (error) {
      if (error instanceof DshLogError && error.code === 'E_UNSUPPORTED_VERSION') {
        throw new RevertError(
          REVERT_ERROR_CODES.UNAVAILABLE,
          `DSH 会话日志格式版本不受支持，拒绝回滚：${error.message}`,
          409
        );
      }
      warnings.push(
        `ACP 会话 ${acpId} 日志定位/版本检查失败：${error instanceof Error ? error.message : String(error)}`
      );
      continue;
    }
    logs.push({ acpSessionId: acpId, boundary: group.boundary });
  }
  return { targetAcpId, logs, warnings };
}

// ── operations 备份 ──────────────────────────────────────────────

interface BackupFileEntry {
  rel: string;
  existed: boolean;
  backupFile?: string;
}

class OperationBackup {
  readonly backupRoot: string;
  private readonly workspaceFiles = new Map<string, BackupFileEntry>();
  private readonly dshFiles = new Map<string, BackupFileEntry>();
  private readonly projcacheFiles = new Map<string, BackupFileEntry>();
  private indexBackup: { ref: IndexSnapshotRef | null } | null = null;
  private readonly backupsDir: string;
  private readonly workspace: string;
  private readonly blobsDir: string;

  constructor(workspace: string, opDir: string, blobsDir: string) {
    this.workspace = workspace;
    this.blobsDir = blobsDir;
    this.backupRoot = path.join(opDir, 'backup');
    this.backupsDir = this.backupRoot;
    fs.mkdirSync(this.backupsDir, { recursive: true });
  }

  private safeBackupPath(kind: string, rel: string): string {
    const normalized = rel.replaceAll('\\', '/').split('/').filter(part => part && part !== '.' && part !== '..');
    const target = path.join(this.backupRoot, kind, ...normalized);
    const root = path.resolve(this.backupRoot, kind);
    const resolved = path.resolve(target);
    if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
      throw new Error(`备份路径越界: ${rel}`);
    }
    return resolved;
  }

  backupWorkspaceFile(rel: string): void {
    if (this.workspaceFiles.has(rel)) return;
    const abs = path.join(this.workspace, rel);
    let stat: fs.Stats | undefined;
    try {
      stat = fs.lstatSync(abs);
    } catch {
      stat = undefined;
    }
    if (!stat) {
      this.workspaceFiles.set(rel, { rel, existed: false });
      return;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`拒绝备份非普通文件: ${rel}`);
    }
    const backupFile = this.safeBackupPath('workspace', rel);
    fs.mkdirSync(path.dirname(backupFile), { recursive: true });
    fs.copyFileSync(abs, backupFile);
    try {
      fs.chmodSync(backupFile, stat.mode & 0o777);
    } catch {
      // ignore
    }
    this.workspaceFiles.set(rel, { rel, existed: true, backupFile });
  }

  restoreWorkspaceFile(rel: string): void {
    const entry = this.workspaceFiles.get(rel);
    if (!entry) return;
    const abs = path.join(this.workspace, rel);
    if (!entry.existed || !entry.backupFile) {
      try {
        fs.rmSync(abs, { force: true });
      } catch {
        // ignore
      }
      return;
    }
    const data = fs.readFileSync(entry.backupFile);
    let mode = 0o644;
    try {
      mode = fs.statSync(entry.backupFile).mode & 0o777;
    } catch {
      // ignore
    }
    ensureDirInsideWorkspace(this.workspace, path.posix.dirname(rel.replaceAll('\\', '/')));
    atomicWriteFile(abs, data, mode);
  }

  backedUpWorkspaceFiles(): string[] {
    return [...this.workspaceFiles.keys()].sort();
  }

  backupDshFile(kind: 'log' | 'projcache', acpSessionId: string, sourcePath: string): void {
    const map = kind === 'log' ? this.dshFiles : this.projcacheFiles;
    const key = `${acpSessionId}:${sourcePath}`;
    if (map.has(key)) return;
    let stat: fs.Stats | undefined;
    try {
      stat = fs.lstatSync(sourcePath);
    } catch {
      stat = undefined;
    }
    if (!stat || !stat.isFile() || stat.isSymbolicLink()) {
      map.set(key, { rel: key, existed: false });
      return;
    }
    const backupFile = this.safeBackupPath(
      kind === 'log' ? 'dsh-logs' : 'projcache',
      `${encodeSafeSegment(acpSessionId)}__${path.basename(sourcePath)}`
    );
    fs.mkdirSync(path.dirname(backupFile), { recursive: true });
    fs.copyFileSync(sourcePath, backupFile);
    map.set(key, { rel: key, existed: true, backupFile });
  }

  restoreDshFiles(): void {
    const restoreMap = (map: Map<string, BackupFileEntry>): void => {
      for (const [key, entry] of map) {
        const sep = key.indexOf(':');
        const sourcePath = key.slice(sep + 1);
        if (!entry.existed || !entry.backupFile) {
          try {
            fs.rmSync(sourcePath, { force: true });
          } catch {
            // ignore
          }
          continue;
        }
        const data = fs.readFileSync(entry.backupFile);
        let mode = 0o600;
        try {
          mode = fs.statSync(entry.backupFile).mode & 0o777;
        } catch {
          // ignore
        }
        fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
        atomicWriteFile(sourcePath, data, mode);
      }
    };
    restoreMap(this.dshFiles);
    restoreMap(this.projcacheFiles);
  }

  async snapshotIndex(): Promise<void> {
    const ref = await snapshotIndexState(this.workspace, this.blobsDir);
    this.indexBackup = { ref };
  }

  restoreIndex(): void {
    if (!this.indexBackup) return;
    const vdsDir = path.join(this.workspace, '.vds');
    fs.mkdirSync(vdsDir, { recursive: true });
    const ref = this.indexBackup.ref;
    const removeSidecars = (): void => {
      for (const suffix of ['-wal', '-shm']) {
        fs.rmSync(path.join(vdsDir, `index.db${suffix}`), { force: true });
      }
    };
    if (!ref) {
      fs.rmSync(path.join(vdsDir, 'index.db'), { force: true });
      removeSidecars();
      fs.rmSync(path.join(vdsDir, 'index.json'), { force: true });
      return;
    }
    const blobFile = path.join(this.blobsDir, ref.snapshot.slice(0, 2), ref.snapshot);
    const data = fs.readFileSync(blobFile);
    if (ref.backend === 'sqlite') {
      removeSidecars();
      atomicWriteFile(path.join(vdsDir, 'index.db'), data, 0o644);
      fs.rmSync(path.join(vdsDir, 'index.json'), { force: true });
    } else {
      fs.rmSync(path.join(vdsDir, 'index.db'), { force: true });
      removeSidecars();
      atomicWriteFile(path.join(vdsDir, 'index.json'), data, 0o600);
    }
  }

  get indexSnapshotRef(): IndexSnapshotRef | null {
    return this.indexBackup?.ref ?? null;
  }
}

// ── 协调器 ───────────────────────────────────────────────────────

interface Journal {
  opId: string;
  sessionId: string;
  messageId: string;
  status: 'running' | 'completed' | 'reverted' | 'failed';
  phases: string[];
  startedAt: number;
  finishedAt?: number;
  error?: string;
  warnings?: string[];
}

export class RevertCoordinator {
  constructor(private readonly host: RevertHost) {}

  private journalFilePath(workspace: string, opId: string): string {
    return path.join(operationDir(workspace, opId), 'journal.json');
  }

  private writeJournal(workspace: string, journal: Journal): void {
    writeJsonFile(this.journalFilePath(workspace, journal.opId), journal, 0o600);
  }

  async revert(
    sessionId: string,
    messageId: string,
    partIdOrOptions?: string | RevertOptions
  ): Promise<RevertResult> {
    const options = normalizeOptions(partIdOrOptions);
    if (!messageId) {
      throw new RevertError(REVERT_ERROR_CODES.MESSAGE_NOT_FOUND, '缺少目标消息 ID', 400);
    }
    const session = this.host.store.getSession(sessionId);
    if (!session) {
      throw new RevertError(REVERT_ERROR_CODES.SESSION_NOT_FOUND, `会话不存在: ${sessionId}`, 404);
    }
    const allMessages = this.host.store.getMessages(sessionId, { limit: 1_000_000_000 });
    const targetIndex = allMessages.findIndex(message => message.id === messageId);
    if (targetIndex < 0) {
      throw new RevertError(REVERT_ERROR_CODES.MESSAGE_NOT_FOUND, '目标消息不存在或已被删除', 404);
    }
    if (allMessages[targetIndex].role !== 'user') {
      throw new RevertError(REVERT_ERROR_CODES.TARGET_NOT_USER, '只能回滚到用户消息', 400);
    }
    if (!options.restoreContext && !options.restoreFiles) {
      throw new RevertError(
        REVERT_ERROR_CODES.UNAVAILABLE,
        '至少需要开启对话上下文回滚或文件变更回滚',
        400
      );
    }
    // 前置检查：任一活跃会话即拒绝（不做任何修改）
    this.host.assertNoActiveSessions();

    const workspace = session.directory;
    const turns = readTurns(workspace, sessionId);
    const startTurnIndex = turns.turns.findIndex(turn => turn.userMessageId === messageId);
    if (startTurnIndex < 0) {
      throw new RevertError(
        REVERT_ERROR_CODES.UNAVAILABLE,
        '该消息没有可用的回滚检查点（旧会话或回滚功能启用前的历史消息）',
        409
      );
    }
    const rollbackTurns = turns.turns.slice(startTurnIndex);
    const targetTurn = rollbackTurns[0];
    const removedMessageIds = options.restoreContext ? allMessages.slice(targetIndex).map(m => m.id) : [];
    const remainingMessages = allMessages.slice(0, targetIndex);
    const warnings: string[] = [];

    // 文件恢复计划
    let filePlan: FileRestorePlan | null = null;
    let targetManifest: CheckpointManifest | null = null;
    if (options.restoreFiles) {
      if (targetTurn.checkpointStatus !== 'complete' || !targetTurn.checkpointId) {
        const reason = targetTurn.degradedReason ? `（${targetTurn.degradedReason}）` : '';
        warnings.push(`目标轮次检查点不完整${reason}，已跳过文件回滚，仅回滚对话上下文`);
      } else {
        targetManifest = readManifest(workspace, sessionId, targetTurn.checkpointId);
        if (!targetManifest) {
          warnings.push('目标轮次检查点清单缺失，已跳过文件回滚，仅回滚对话上下文');
        } else {
          try {
            filePlan = buildFileRestorePlan({
              workspace,
              sessionId,
              targetTurn,
              rollbackTurns,
              targetManifest
            });
            warnings.push(...filePlan.warnings);
          } catch (error) {
            warnings.push(
              `检查点读取/冲突判定失败，已跳过文件回滚：${error instanceof Error ? error.message : String(error)}`
            );
            filePlan = null;
          }
        }
      }
    }

    // 上下文回滚计划
    const contextPlan = options.restoreContext
      ? planContextRollback({
          dshHome: this.host.dshHome,
          session,
          targetTurn,
          rollbackTurns
        })
      : { targetAcpId: undefined, logs: [], warnings: [] };
    warnings.push(...contextPlan.warnings);

    ensureRollbackDirs(workspace);
    const blobs = rollbackBlobsDir(workspace);
    const opId = `op_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
    const opDir = operationDir(workspace, opId);
    const journal: Journal = {
      opId,
      sessionId,
      messageId,
      status: 'running',
      phases: [],
      startedAt: Date.now()
    };
    const lock = acquireWorkspaceLock(workspace, opId);
    const backup = new OperationBackup(workspace, opDir, blobs);
    let stopped = false;
    let mutated = false;
    let resumedTarget = false;
    const originalSession = { ...session };
    const originalTurnsRaw = this.readFileIfExists(turnsFilePath(workspace, sessionId));
    const originalAcpId = session.engineSessionId;

    this.writeJournal(workspace, journal);

    try {
      // ③ 关闭目标 ACP 会话并停止 sidecar（释放句柄，保证备份/恢复在静止状态进行）
      if (options.restoreContext && contextPlan.targetAcpId) {
        await this.host.closeAcpSession(contextPlan.targetAcpId).catch(error => {
          warnings.push(
            `关闭目标 ACP 会话失败（忽略）：${error instanceof Error ? error.message : String(error)}`
          );
        });
      }
      await this.host.stopEngine();
      stopped = true;
      journal.phases.push('stopped');
      this.writeJournal(workspace, journal);

      // ④ 备份（仅文件回滚会改动索引；仅回滚上下文时不要求索引可快照）
      if (filePlan) await backup.snapshotIndex();
      this.backupTranscript(opDir, sessionId, allMessages);
      if (originalTurnsRaw !== null) {
        fs.writeFileSync(path.join(opDir, 'turns.json.bak'), originalTurnsRaw);
      }
      if (filePlan) {
        for (const entry of filePlan.entries) {
          if (entry.action === 'restored' || entry.action === 'deleted' || entry.action === 'recreated') {
            backup.backupWorkspaceFile(entry.path);
          }
        }
        for (const artifact of filePlan.restorableArtifacts) {
          for (const key of listVdsKeysForArtifact(workspace, artifact, filePlan.targetVdsFiles)) {
            backup.backupWorkspaceFile(key);
          }
        }
        for (const item of filePlan.directVdsRestores) {
          backup.backupWorkspaceFile(item.path);
        }
      }
      for (const log of contextPlan.logs) {
        const located = locateDshSessionLog(this.host.dshHome!, log.acpSessionId);
        if (located) backup.backupDshFile('log', log.acpSessionId, located.filePath);
        const proj = projectionCachePath(this.host.dshHome!, log.acpSessionId);
        if (fs.existsSync(proj)) backup.backupDshFile('projcache', log.acpSessionId, proj);
      }
      journal.phases.push('backed-up');
      this.writeJournal(workspace, journal);

      // ⑤ 恢复文件与受影响 .vds 元数据（冲突跳过；单 artifact 失败回退该 artifact）
      const restoredFiles: RevertRestoredFile[] = [];
      mutated = true;
      if (filePlan) {
        this.applyFileRestore(workspace, blobs, filePlan, backup, restoredFiles);
        journal.phases.push('files-restored');
        this.writeJournal(workspace, journal);
      }

      // ⑥ 截断 DSH 日志 + 删除投影缓存
      if (options.restoreContext) {
        for (const log of contextPlan.logs) {
          this.truncateLog(log, warnings);
        }
        journal.phases.push('dsh-log-truncated');
        this.writeJournal(workspace, journal);

        // ⑦ 截断 TranscriptStore + 更新 turns.json
        this.host.store.replaceMessages(sessionId, remainingMessages as AgentMessage[]);
        removeTurnRecordsFrom(workspace, sessionId, messageId);
        journal.phases.push('transcript-truncated');
        this.writeJournal(workspace, journal);
      }

      // ⑧ 重启 sidecar + 恢复目标会话
      await this.host.startEngine();
      stopped = false;
      journal.phases.push('restarted');
      this.writeJournal(workspace, journal);

      if (options.restoreContext && contextPlan.targetAcpId) {
        const locatedAfter = this.host.dshHome
          ? locateDshSessionLog(this.host.dshHome, contextPlan.targetAcpId)
          : null;
        if (locatedAfter) {
          await this.host.resumeAcpSession(contextPlan.targetAcpId, workspace);
          resumedTarget = true;
          this.host.applySessionState(
            sessionId,
            { engineSessionId: contextPlan.targetAcpId, updatedAt: Date.now() },
            contextPlan.targetAcpId
          );
        } else {
          warnings.push('目标 ACP 会话日志不存在，跳过 resume；下次发送消息时将自动重建上下文');
          // 未真正 resume：不能写入进程内 ACP→会话映射，否则下一轮 prompt 会误以为已绑定
          this.host.applySessionState(sessionId, {
            ...(contextPlan.targetAcpId ? { engineSessionId: contextPlan.targetAcpId } : {}),
            updatedAt: Date.now()
          });
        }
      } else {
        this.host.applySessionState(sessionId, { updatedAt: Date.now() });
      }

      const result: RevertResult = {
        ok: true,
        mode: { context: options.restoreContext, files: Boolean(filePlan) },
        removedMessageIds,
        restoredFiles,
        ...(warnings.length > 0 ? { warnings } : {})
      };

      // ⑨ 事件通知：先更新会话元数据（applySessionState 已发 session.updated），再发回滚事件
      this.host.emit({
        type: 'session.reverted',
        sessionId,
        messageId,
        removedMessageIds,
        ...(restoredFiles.length > 0 ? { restoredFiles } : {})
      });

      journal.phases.push('completed');
      journal.status = 'completed';
      journal.finishedAt = Date.now();
      if (warnings.length > 0) journal.warnings = warnings;
      this.writeJournal(workspace, journal);
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // 执行失败：按备份恢复原状态（含重启 sidecar 并 resume 原会话）
      const recoveryErrors: string[] = [];
      try {
        if (!stopped) {
          try {
            await this.host.stopEngine();
            stopped = true;
          } catch {
            // ignore
          }
        }
        if (mutated) {
          for (const rel of backup.backedUpWorkspaceFiles()) {
            try {
              backup.restoreWorkspaceFile(rel);
            } catch (restoreError) {
              recoveryErrors.push(
                `恢复文件 ${rel} 失败：${restoreError instanceof Error ? restoreError.message : String(restoreError)}`
              );
            }
          }
          try {
            backup.restoreIndex();
          } catch (restoreError) {
            recoveryErrors.push(
              `恢复索引失败：${restoreError instanceof Error ? restoreError.message : String(restoreError)}`
            );
          }
          try {
            backup.restoreDshFiles();
          } catch (restoreError) {
            recoveryErrors.push(
              `恢复 DSH 日志失败：${restoreError instanceof Error ? restoreError.message : String(restoreError)}`
            );
          }
          try {
            this.host.store.replaceMessages(sessionId, allMessages);
          } catch (restoreError) {
            recoveryErrors.push(
              `恢复消息记录失败：${restoreError instanceof Error ? restoreError.message : String(restoreError)}`
            );
          }
          try {
            if (originalTurnsRaw === null) {
              fs.rmSync(turnsFilePath(workspace, sessionId), { force: true });
            } else {
              atomicWriteFile(turnsFilePath(workspace, sessionId), originalTurnsRaw, 0o600);
            }
          } catch (restoreError) {
            recoveryErrors.push(
              `恢复轮次映射失败：${restoreError instanceof Error ? restoreError.message : String(restoreError)}`
            );
          }
          try {
            this.host.applySessionState(
              sessionId,
              { engineSessionId: originalAcpId, updatedAt: originalSession.updatedAt },
              originalAcpId
            );
          } catch {
            // ignore
          }
        }
        // 重新拉起 sidecar 并尽量恢复原 ACP 会话
        if (stopped || mutated || resumedTarget) {
          try {
            await this.host.stopEngine();
          } catch {
            // ignore
          }
          try {
            await this.host.startEngine();
            stopped = false;
            if (originalAcpId) {
              const located = this.host.dshHome
                ? locateDshSessionLog(this.host.dshHome, originalAcpId)
                : null;
              if (located) {
                await this.host.resumeAcpSession(originalAcpId, workspace);
                this.host.applySessionState(
                  sessionId,
                  { engineSessionId: originalAcpId, updatedAt: originalSession.updatedAt },
                  originalAcpId
                );
              }
            }
          } catch (restartError) {
            recoveryErrors.push(
              `重启引擎/恢复原会话失败：${restartError instanceof Error ? restartError.message : String(restartError)}`
            );
          }
        }
      } catch (recoveryError) {
        recoveryErrors.push(
          `恢复流程异常：${recoveryError instanceof Error ? recoveryError.message : String(recoveryError)}`
        );
      }
      journal.status = 'reverted';
      journal.finishedAt = Date.now();
      journal.error = message;
      journal.phases.push('failed');
      try {
        this.writeJournal(workspace, journal);
      } catch {
        // ignore
      }
      if (error instanceof RevertError && !mutated) throw error;
      const detailParts = [
        `operations 备份目录：${opDir}`,
        ...(recoveryErrors.length > 0 ? [`恢复告警：${recoveryErrors.join('；')}`] : ['已恢复到回滚前状态'])
      ];
      throw new RevertError(
        REVERT_ERROR_CODES.FAILED,
        `回滚失败${mutated ? '，已尝试恢复原状态' : ''}：${message}`,
        500,
        detailParts.join('；')
      );
    } finally {
      lock.release();
    }
  }

  private readFileIfExists(file: string): string | null {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      return null;
    }
  }

  private backupTranscript(opDir: string, sessionId: string, messages: AgentMessage[]): void {
    writeJsonFile(
      path.join(opDir, 'transcript.bak.json'),
      { version: 1, sessionId, messages },
      0o600
    );
  }

  private applyFileRestore(
    workspace: string,
    blobs: string,
    plan: FileRestorePlan,
    backup: OperationBackup,
    restoredFiles: RevertRestoredFile[]
  ): void {
    // 冲突项直接报告
    for (const conflict of plan.conflicts) {
      restoredFiles.push({
        path: conflict.path,
        action: 'conflict-skipped',
        reason: conflict.conflictReason
      });
    }
    const entryByPath = new Map(plan.entries.map(entry => [entry.path, entry]));
    const indexSession = IndexRestoreSession.open(workspace, blobs, plan.targetVdsIndex);
    try {
      for (const artifact of plan.restorableArtifacts) {
        const entry = entryByPath.get(artifact);
        let pendingAction: RevertRestoredFile | null = null;
        try {
          if (entry && entry.action !== 'none' && entry.action !== 'conflict-skipped') {
            const outcome = restoreWorkspaceFile(workspace, blobs, artifact, entry.target);
            if (outcome.action !== 'noop') {
              pendingAction = { path: artifact, action: outcome.action };
            }
          }
          restoreVdsFilesForArtifact({
            workspace,
            blobsDir: blobs,
            artifact,
            targetVdsFiles: plan.targetVdsFiles
          });
          indexSession.replaceArtifact(artifact);
          if (pendingAction) restoredFiles.push(pendingAction);
        } catch (error) {
          // 单 artifact 失败：回退该 artifact 的文件与 VDS 文件，标记冲突跳过
          try {
            backup.restoreWorkspaceFile(artifact);
            for (const key of listVdsKeysForArtifact(workspace, artifact, plan.targetVdsFiles)) {
              backup.restoreWorkspaceFile(key);
            }
          } catch {
            // 回退失败交给外层整体恢复
            throw error;
          }
          restoredFiles.push({
            path: artifact,
            action: 'conflict-skipped',
            reason: `VDS 元数据/索引恢复失败，已回退该文件：${error instanceof Error ? error.message : String(error)}`
          });
        }
      }
      // 未映射到产物的 .vds 文件变更（如孤儿版本快照）直接按检查点状态清理
      for (const item of plan.directVdsRestores) {
        try {
          restoreWorkspaceFile(workspace, blobs, item.path, item.target);
        } catch (error) {
          try {
            backup.restoreWorkspaceFile(item.path);
          } catch {
            throw error;
          }
          restoredFiles.push({
            path: item.path,
            action: 'conflict-skipped',
            reason: `VDS 内部文件恢复失败，已回退：${error instanceof Error ? error.message : String(error)}`
          });
        }
      }
    } finally {
      indexSession.close();
    }
  }

  private truncateLog(plan: LogRollbackPlan, warnings: string[]): void {
    const dshHome = this.host.dshHome;
    if (!dshHome) return;
    const located = locateDshSessionLog(dshHome, plan.acpSessionId);
    if (!located) {
      warnings.push(`未找到 ACP 会话 ${plan.acpSessionId} 的日志文件，跳过日志截断`);
      return;
    }
    const result = truncateDshLogFile(located.filePath, plan.boundary);
    removeProjectionCache(dshHome, plan.acpSessionId);
    if (result.removedEvents === 0) {
      warnings.push(
        `ACP 会话 ${plan.acpSessionId} 日志已在目标边界（throughSeq=${result.throughSeq}），无需截断`
      );
    }
  }
}


