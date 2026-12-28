/**
 * Git 前端状态 store（模块级单例，不依赖 React）。
 *
 * 职责：
 * - 当前项目的 git 上下文（projectRoot / projectCode）与 ensure 生命周期
 * - status / 提交前检查 / 提交历史 的快照
 * - commit / push / pull 写动作的统一 busy 串行保护
 * - 面板开关与操作反馈消息
 *
 * React 侧通过 use-git-store 的 useSyncExternalStore 订阅；快照只在变更时换新引用。
 */
import type {
  GitAuthor,
  GitCheckResponse,
  GitCommitResponse,
  GitCommitSummary,
  GitEnsureResponse,
  GitPullResponse,
  GitPushResponse,
  GitStatus
} from '../../../common/git-types';
import * as gitClient from './git-client';
import { buildGitContext } from './git-context';

export type GitPhase = 'idle' | 'ensuring' | 'ready' | 'error';
export type GitBusyAction = 'ensure' | 'refresh' | 'commit' | 'push' | 'pull';
export type GitActionTone = 'ok' | 'error';

export interface GitCommitInput {
  message: string;
  files: string[];
  push?: boolean;
}

export interface GitSnapshot {
  projectRoot?: string;
  projectCode?: string;
  phase: GitPhase;
  status?: GitStatus;
  busy: boolean;
  busyAction?: GitBusyAction;
  panelOpen: boolean;
  lastError?: string;
  logVersion: number;
  actionMessage?: string;
  actionTone?: GitActionTone;
  /** 最近一次提交前检查结果（针对面板当前选中的文件） */
  check?: GitCheckResponse;
  checkLoading: boolean;
  commits: GitCommitSummary[];
  logLoading: boolean;
  logError?: string;
}

const DEFAULT_LOG_LIMIT = 30;
const DEFAULT_REFRESH_DEBOUNCE = 600;

function initialState(): GitSnapshot {
  return {
    phase: 'idle',
    busy: false,
    panelOpen: false,
    logVersion: 0,
    checkLoading: false,
    commits: [],
    logLoading: false
  };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return typeof error === 'string' ? error : String(error);
}

export class GitStore {
  protected snapshot: GitSnapshot = initialState();
  protected readonly listeners = new Set<() => void>();
  protected refreshTimer: ReturnType<typeof setTimeout> | undefined;
  protected refreshSeq = 0;
  protected checkSeq = 0;
  protected logSeq = 0;
  protected ensureSeq = 0;

  /** 稳定引用，直接传给 useSyncExternalStore */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getSnapshot = (): GitSnapshot => this.snapshot;

  protected set(patch: Partial<GitSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of Array.from(this.listeners)) {
      try {
        listener();
      } catch (error) {
        console.error('[git-store] 订阅回调执行失败:', error);
      }
    }
  }

  protected clearTimers(): void {
    if (this.refreshTimer !== undefined) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = undefined;
    }
  }

  // ============================== 生命周期 ==============================

  /**
   * 进入项目后初始化/校验仓库（不阻塞页面切换）。
   * 过期响应丢弃：await 之后校验 projectRoot 仍是当前项目。
   */
  async ensureForProject(projectRoot: string, projectCode: string, author?: GitAuthor): Promise<GitEnsureResponse | undefined> {
    const seq = ++this.ensureSeq;
    this.clearTimers();
    this.refreshSeq++;
    this.checkSeq++;
    this.logSeq++;
    this.set({
      projectRoot,
      projectCode,
      phase: 'ensuring',
      status: undefined,
      busy: true,
      busyAction: 'ensure',
      lastError: undefined,
      actionMessage: undefined,
      actionTone: undefined,
      check: undefined,
      checkLoading: false,
      commits: [],
      logLoading: false,
      logError: undefined
    });
    const context = buildGitContext(projectRoot, projectCode, author ? { author } : undefined);
    const isStale = (): boolean => seq !== this.ensureSeq || this.snapshot.projectRoot !== projectRoot;
    try {
      const res = await gitClient.ensureProjectRepo(context);
      if (isStale()) {
        return undefined;
      }
      const statusError = res.status?.state === 'error' ? res.status.error : undefined;
      if (res.ok) {
        const hasError = res.status?.state === 'error';
        this.set({
          phase: hasError ? 'error' : 'ready',
          status: res.status,
          lastError: hasError ? res.error || statusError || '项目仓库状态异常' : undefined,
          busy: false,
          busyAction: undefined,
          logVersion: this.snapshot.logVersion + 1
        });
      } else {
        this.set({
          phase: 'error',
          status: res.status,
          lastError: res.error || res.message || '初始化项目仓库失败',
          busy: false,
          busyAction: undefined
        });
      }
      return res;
    } catch (error) {
      if (isStale()) {
        return undefined;
      }
      this.set({ phase: 'error', lastError: errorMessage(error), busy: false, busyAction: undefined });
      return undefined;
    }
  }

  /** 清空当前项目的 git 状态并关闭面板（返回项目列表 / 切换项目时调用） */
  reset(): void {
    this.clearTimers();
    this.ensureSeq++;
    this.refreshSeq++;
    this.checkSeq++;
    this.logSeq++;
    this.set(initialState());
  }

  // ============================== 面板开关 ==============================

  openPanel(): void {
    if (this.snapshot.panelOpen) {
      return;
    }
    this.set({ panelOpen: true, actionMessage: undefined, actionTone: undefined });
  }

  closePanel(): void {
    if (!this.snapshot.panelOpen) {
      return;
    }
    this.clearTimers();
    this.set({ panelOpen: false });
  }

  dismissActionMessage(): void {
    if (this.snapshot.actionMessage === undefined) {
      return;
    }
    this.set({ actionMessage: undefined, actionTone: undefined });
  }

  // ============================== 状态刷新 ==============================

  /** 对外刷新：写动作进行中时跳过（写动作结束后内部会自行刷新） */
  async refresh(): Promise<GitStatus | undefined> {
    if (this.snapshot.busy) {
      return this.snapshot.status;
    }
    return this.doRefresh();
  }

  protected async doRefresh(): Promise<GitStatus | undefined> {
    const { projectRoot, projectCode } = this.snapshot;
    if (!projectRoot || !projectCode) {
      return undefined;
    }
    const seq = ++this.refreshSeq;
    const context = buildGitContext(projectRoot, projectCode);
    const isStale = (): boolean => seq !== this.refreshSeq || this.snapshot.projectRoot !== projectRoot;
    try {
      const res = await gitClient.getGitStatus({
        projectRoot,
        projectCode,
        repoUrl: context.repoUrl,
        branchPrefix: context.branchPrefix
      });
      if (isStale()) {
        return undefined;
      }
      if (!res.ok) {
        this.set({ lastError: res.error || '获取 Git 状态失败', phase: 'error' });
        return undefined;
      }
      const status = res.status;
      const stateError = status.state === 'error' ? status.error || '项目仓库状态异常' : undefined;
      this.set({
        status,
        phase: stateError ? 'error' : 'ready',
        lastError: stateError
      });
      return status;
    } catch (error) {
      if (isStale()) {
        return undefined;
      }
      this.set({ lastError: errorMessage(error), phase: 'error' });
      return undefined;
    }
  }

  /** 文件树刷新等场景的防抖刷新（不覆盖进行中的写动作） */
  scheduleRefresh(delay = DEFAULT_REFRESH_DEBOUNCE): void {
    if (!this.snapshot.projectRoot) {
      return;
    }
    if (this.refreshTimer !== undefined) {
      clearTimeout(this.refreshTimer);
    }
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      if (!this.snapshot.projectRoot || this.snapshot.busy || this.snapshot.phase === 'ensuring') {
        return;
      }
      void this.refresh();
    }, delay);
  }

  // ============================== 提交前检查 ==============================

  /** 检查选中的文件（密钥 / 大文件拦截）；过期响应丢弃 */
  async runCheck(files: string[]): Promise<GitCheckResponse | undefined> {
    const { projectRoot, projectCode } = this.snapshot;
    if (!projectRoot || !projectCode) {
      return undefined;
    }
    const seq = ++this.checkSeq;
    const isStale = (): boolean => seq !== this.checkSeq || this.snapshot.projectRoot !== projectRoot;
    this.set({ checkLoading: true });
    try {
      const res = await gitClient.checkGitFiles({ projectRoot, projectCode, files });
      if (isStale()) {
        return undefined;
      }
      if (!res.ok) {
        const failed: GitCheckResponse = {
          ok: false,
          blocked: res.blocked ?? [],
          warnings: res.warnings ?? [],
          error: res.error || '提交前检查失败'
        };
        this.set({ check: failed, checkLoading: false });
        return failed;
      }
      this.set({ check: res, checkLoading: false });
      return res;
    } catch (error) {
      if (isStale()) {
        return undefined;
      }
      const failed: GitCheckResponse = { ok: false, blocked: [], warnings: [], error: errorMessage(error) };
      this.set({ check: failed, checkLoading: false });
      return undefined;
    }
  }

  /** 清空检查结果（未选中任何文件时） */
  resetCheck(): void {
    this.checkSeq++;
    if (this.snapshot.check === undefined && !this.snapshot.checkLoading) {
      return;
    }
    this.set({ check: undefined, checkLoading: false });
  }

  // ============================== 写动作（串行 busy 保护） ==============================

  async commit(input: GitCommitInput, author?: GitAuthor): Promise<GitCommitResponse | undefined> {
    const { projectRoot, projectCode } = this.snapshot;
    if (!projectRoot || !projectCode || this.snapshot.busy) {
      return undefined;
    }
    this.set({ busy: true, busyAction: 'commit', actionMessage: undefined, actionTone: undefined });
    const context = buildGitContext(projectRoot, projectCode, author ? { author } : undefined);
    const isStale = (): boolean => this.snapshot.projectRoot !== projectRoot;
    try {
      const res = await gitClient.commitGitFiles({
        projectRoot,
        projectCode,
        repoUrl: context.repoUrl,
        sshKeyPath: context.sshKeyPath,
        branchPrefix: context.branchPrefix,
        message: input.message,
        files: input.files,
        push: !!input.push,
        author: context.author
      });
      if (isStale()) {
        return res;
      }
      if (res.ok) {
        const shortHash = res.hash ? res.hash.slice(0, 7) : '';
        const pushed = res.pushed === true;
        let message = `已提交 ${shortHash || '新提交'}`;
        if (input.push) {
          message += pushed ? ' 并已推送到远端' : '，但推送未完成，请稍后重试推送';
        }
        const warnings = res.warnings?.length ? `（${res.warnings.join('；')}）` : '';
        this.set({
          actionMessage: `${message}${warnings}`,
          actionTone: input.push && !pushed ? 'error' : 'ok',
          lastError: undefined
        });
        await this.doRefresh();
        this.set({ logVersion: this.snapshot.logVersion + 1 });
      } else {
        const blocked = res.blocked?.length ? `（${res.blocked.length} 个文件被提交前检查拦截）` : '';
        this.set({ actionMessage: `提交失败：${res.error || '未知错误'}${blocked}`, actionTone: 'error' });
      }
      return res;
    } catch (error) {
      if (!isStale()) {
        this.set({ actionMessage: `提交失败：${errorMessage(error)}`, actionTone: 'error' });
      }
      return undefined;
    } finally {
      if (!isStale()) {
        this.set({ busy: false, busyAction: undefined });
      }
    }
  }

  async pull(): Promise<GitPullResponse | undefined> {
    const { projectRoot, projectCode } = this.snapshot;
    if (!projectRoot || !projectCode || this.snapshot.busy) {
      return undefined;
    }
    this.set({ busy: true, busyAction: 'pull', actionMessage: undefined, actionTone: undefined });
    const context = buildGitContext(projectRoot, projectCode);
    const isStale = (): boolean => this.snapshot.projectRoot !== projectRoot;
    try {
      const res = await gitClient.pullGit(context);
      if (isStale()) {
        return res;
      }
      if (res.ok) {
        if (res.conflicts && res.conflicts.length > 0) {
          this.set({
            actionMessage: `拉取中止，存在冲突文件：${res.conflicts.join('、')}`,
            actionTone: 'error'
          });
        } else {
          this.set({
            actionMessage: res.message || (res.updated ? '拉取成功，已更新工作区' : '已是最新，无需拉取'),
            actionTone: 'ok',
            lastError: undefined
          });
        }
        await this.doRefresh();
        this.set({ logVersion: this.snapshot.logVersion + 1 });
      } else {
        this.set({ actionMessage: `拉取失败：${res.error || res.message || '未知错误'}`, actionTone: 'error' });
      }
      return res;
    } catch (error) {
      if (!isStale()) {
        this.set({ actionMessage: `拉取失败：${errorMessage(error)}`, actionTone: 'error' });
      }
      return undefined;
    } finally {
      if (!isStale()) {
        this.set({ busy: false, busyAction: undefined });
      }
    }
  }

  async push(): Promise<GitPushResponse | undefined> {
    const { projectRoot, projectCode } = this.snapshot;
    if (!projectRoot || !projectCode || this.snapshot.busy) {
      return undefined;
    }
    this.set({ busy: true, busyAction: 'push', actionMessage: undefined, actionTone: undefined });
    const context = buildGitContext(projectRoot, projectCode);
    const isStale = (): boolean => this.snapshot.projectRoot !== projectRoot;
    try {
      const res = await gitClient.pushGit(context);
      if (isStale()) {
        return res;
      }
      if (res.ok) {
        this.set({
          actionMessage: res.message || '推送成功',
          actionTone: 'ok',
          lastError: undefined
        });
        await this.doRefresh();
      } else if (res.rejected) {
        this.set({
          actionMessage: `推送被拒绝：${res.message || '远端有新提交，请先拉取后再推送'}`,
          actionTone: 'error'
        });
      } else {
        this.set({ actionMessage: `推送失败：${res.error || res.message || '未知错误'}`, actionTone: 'error' });
      }
      return res;
    } catch (error) {
      if (!isStale()) {
        this.set({ actionMessage: `推送失败：${errorMessage(error)}`, actionTone: 'error' });
      }
      return undefined;
    } finally {
      if (!isStale()) {
        this.set({ busy: false, busyAction: undefined });
      }
    }
  }

  // ============================== 提交历史 ==============================

  async loadLog(limit = DEFAULT_LOG_LIMIT): Promise<GitCommitSummary[]> {
    const { projectRoot } = this.snapshot;
    if (!projectRoot) {
      return [];
    }
    const seq = ++this.logSeq;
    const isStale = (): boolean => seq !== this.logSeq || this.snapshot.projectRoot !== projectRoot;
    this.set({ logLoading: true, logError: undefined });
    try {
      const res = await gitClient.getGitLog({ projectRoot, limit });
      if (isStale()) {
        return [];
      }
      if (!res.ok) {
        this.set({ logLoading: false, logError: res.error || '加载提交历史失败' });
        return [];
      }
      const commits = res.commits ?? [];
      this.set({ logLoading: false, commits, logError: undefined });
      return commits;
    } catch (error) {
      if (isStale()) {
        return [];
      }
      this.set({ logLoading: false, logError: errorMessage(error) });
      return [];
    }
  }
}

/** 模块级单例（与 Theia DI 解耦，非 React 场景可直接调用） */
export const gitStore = new GitStore();
