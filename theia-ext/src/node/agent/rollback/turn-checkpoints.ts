/**
 * 每轮 prompt 的检查点生命周期：
 * - 开始前：扫描受管目录 → CAS + manifest + turns.json 初始记录；
 * - prompt 结束（成功/中断/错误）：捕获 post 清单与 agentChangedPaths，
 *   并从 DSH 会话日志定位新轮次的 dshTurn/startSeq/endSeq 与回滚边界。
 *
 * 检查点失败绝不阻塞正常对话：降级为仅上下文回滚并记录原因。
 */
import { sha256Text } from './fs-utils.js';
import {
  appendTurnRecord,
  blobsDir,
  createBaseManifest,
  ensureRollbackDirs,
  newCheckpointId,
  updateTurnRecord,
  writeManifest,
  type CheckpointManifest,
  type TurnRecord
} from './rollback-store.js';
import {
  captureWorkspaceState,
  captureWorkspaceStateReadOnly,
  computeAgentChangedPaths,
  type WorkspaceHashCache
} from './workspace-checkpoint.js';
import {
  computeRollbackBoundary,
  locateDshSessionLog,
  parseDshLogFile
} from './dsh-session-log.js';

export interface TurnCheckpointInit {
  workspace: string;
  dshHome?: string;
  dataforgeSessionId: string;
  userMessageId: string;
  turnId: string;
  promptText: string;
  cache?: WorkspaceHashCache;
}

export class TurnCheckpointTracker {
  private record: TurnRecord;
  private manifest?: CheckpointManifest;
  private readonly workspace: string;
  private readonly sessionId: string;
  private readonly dshHome?: string;
  private readonly cache?: WorkspaceHashCache;

  constructor(private readonly init: TurnCheckpointInit) {
    this.workspace = init.workspace;
    this.sessionId = init.dataforgeSessionId;
    this.dshHome = init.dshHome;
    this.cache = init.cache;
    const checkpointId = newCheckpointId();
    this.record = {
      userMessageId: init.userMessageId,
      turnId: init.turnId,
      checkpointId,
      promptHash: sha256Text(init.promptText),
      createdAt: Date.now(),
      checkpointStatus: 'complete'
    };
  }

  get userMessageId(): string {
    return this.init.userMessageId;
  }

  /** 生成 prompt 前检查点（失败降级，不抛错）。 */
  async begin(acpSessionId?: string): Promise<void> {
    try {
      if (!this.init.workspace) {
        throw new Error('工作区目录为空');
      }
      ensureRollbackDirs(this.workspace);
      const state = await captureWorkspaceState(this.workspace, blobsDir(this.workspace), {
        cache: this.cache
      });
      const manifest = createBaseManifest({
        checkpointId: this.record.checkpointId!,
        dataforgeSessionId: this.sessionId,
        turnId: this.init.turnId,
        userMessageId: this.init.userMessageId,
        createdAt: this.record.createdAt,
        files: state.files,
        vds: state.vds
      });
      writeManifest(this.workspace, this.sessionId, manifest);
      this.manifest = manifest;
      this.record.acpSessionId = acpSessionId;
      this.record.logEndSeqBefore = this.readLogEndSeq(acpSessionId);
      appendTurnRecord(this.workspace, this.sessionId, { ...this.record });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn('[dsh-rollback] 创建检查点失败，降级为仅上下文回滚:', message);
      this.record = {
        ...this.record,
        checkpointId: undefined,
        checkpointStatus: 'degraded',
        degradedReason: message,
        acpSessionId: acpSessionId ?? undefined,
        logEndSeqBefore: this.readLogEndSeq(acpSessionId)
      };
      try {
        appendTurnRecord(this.workspace, this.sessionId, { ...this.record });
      } catch (recordError) {
        console.warn('[dsh-rollback] 写入轮次记录失败:', recordError);
      }
    }
  }

  /** ensureAcpSession 解析/重建 ACP 会话后同步绑定。 */
  bindAcpSession(acpSessionId: string | undefined): void {
    if (!acpSessionId) return;
    if (this.record.acpSessionId === acpSessionId && typeof this.record.logEndSeqBefore === 'number') {
      return;
    }
    this.record.acpSessionId = acpSessionId;
    this.record.logEndSeqBefore = this.readLogEndSeq(acpSessionId);
    try {
      updateTurnRecord(this.workspace, this.sessionId, this.init.turnId, {
        acpSessionId,
        logEndSeqBefore: this.record.logEndSeqBefore
      });
    } catch (error) {
      console.warn('[dsh-rollback] 更新轮次 ACP 绑定失败:', error);
    }
  }

  /** prompt 结束收尾：捕获 post 清单并补全轮次映射（失败仅告警）。 */
  async finish(): Promise<void> {
    const updates: Partial<TurnRecord> = {};
    if (this.manifest) {
      try {
        const post = captureWorkspaceStateReadOnly(this.workspace, { cache: this.cache });
        const agentChangedPaths = computeAgentChangedPaths(
          this.manifest.files,
          post.files,
          this.manifest.vds.files,
          post.vdsFiles
        );
        this.manifest.post = {
          recordedAt: Date.now(),
          files: post.files,
          vdsFiles: post.vdsFiles,
          agentChangedPaths
        };
        writeManifest(this.workspace, this.sessionId, this.manifest);
      } catch (error) {
        console.warn('[dsh-rollback] 捕获 post 文件清单失败:', error);
      }
    }
    try {
      const acpSessionId = this.record.acpSessionId;
      const logEndBefore =
        typeof this.record.logEndSeqBefore === 'number' ? this.record.logEndSeqBefore : -1;
      if (this.dshHome && acpSessionId) {
        const located = locateDshSessionLog(this.dshHome, acpSessionId);
        if (located) {
          const parsed = parseDshLogFile(located.filePath);
          const events = parsed.events;
          const startIdx = events.findIndex(
            event => event.seq > logEndBefore && event.type === 'turn/start'
          );
          if (startIdx >= 0) {
            const startEvent = events[startIdx];
            const dshTurn =
              typeof startEvent.data?.turn === 'number' ? startEvent.data.turn : undefined;
            const startSeq = startEvent.seq;
            const endEvent = events
              .slice(startIdx + 1)
              .find(
                event =>
                  event.type === 'turn/end' &&
                  (dshTurn === undefined || event.data?.turn === dshTurn)
              );
            const boundary = computeRollbackBoundary(events, { dshTurn, startSeq });
            updates.dshTurn = dshTurn;
            updates.startSeq = startSeq;
            if (endEvent) updates.endSeq = endEvent.seq;
            updates.rollbackThroughSeq = boundary.throughSeq;
          } else {
            const boundary = computeRollbackBoundary(events, {
              fallbackThroughSeq: logEndBefore
            });
            updates.rollbackThroughSeq = boundary.throughSeq;
          }
        }
      }
    } catch (error) {
      console.warn('[dsh-rollback] 定位 DSH 轮次信息失败:', error);
    }
    if (Object.keys(updates).length > 0) {
      Object.assign(this.record, updates);
      try {
        const updated = updateTurnRecord(
          this.workspace,
          this.sessionId,
          this.init.turnId,
          updates
        );
        if (updated) this.record = updated;
      } catch (error) {
        console.warn('[dsh-rollback] 补全轮次记录失败:', error);
      }
    }
  }

  private readLogEndSeq(acpSessionId: string | undefined): number {
    if (!this.dshHome || !acpSessionId) return -1;
    try {
      const located = locateDshSessionLog(this.dshHome, acpSessionId);
      if (!located) return -1;
      const parsed = parseDshLogFile(located.filePath);
      return parsed.events.length > 0 ? parsed.events[parsed.events.length - 1].seq : -1;
    } catch {
      return -1;
    }
  }
}
