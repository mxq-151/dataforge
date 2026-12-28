/**
 * 版本管理面板（模态弹窗）：分支 / 同步状态、变更列表（勾选 + 行内 diff）、
 * 提交前检查、提交区、提交历史（单提交详情 / 两提交对比）。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  CheckCircle,
  Download,
  GitBranch,
  GitCommit,
  GitCompare,
  History,
  Info,
  Loader2,
  RefreshCw,
  Upload,
  X,
  XCircle
} from 'lucide-react';
import type { GitChange, GitCommitDetailResponse, GitRepoState } from '../../../../common/git-types';
import { projectBranchName } from '../../../../common/git-types';
import { useAuth } from '../../contexts/AuthContext';
import { getGitCommitDetail, getGitDiff } from '../../git/git-client';
import { resolveGitAuthor } from '../../git/git-context';
import {
  formatGitFileSize,
  formatGitTime,
  gitRepoStateLabel,
  shortGitHash,
  statusLabel,
  statusTone,
  suggestCommitMessage
} from '../../git/git-format';
import { gitStore } from '../../git/git-store';
import { useGitStore } from '../../git/use-git-store';
import { GitCommitDetailView } from './GitCommitDetailView';
import { GitCommitDialog } from './GitCommitDialog';
import { GitDiffView } from './GitDiffView';
import './GitPanel.css';

type DetailState =
  | { kind: 'commit'; loading: boolean; error?: string; hash: string; data?: GitCommitDetailResponse }
  | { kind: 'compare'; loading: boolean; error?: string; base: string; target: string; data?: GitCommitDetailResponse };

interface WorktreeDiffState {
  loading: boolean;
  error?: string;
  diff?: string;
  truncated?: boolean;
  binary?: boolean;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function stateTone(state: GitRepoState | undefined): 'ok' | 'warn' | 'error' | 'muted' {
  if (!state) {
    return 'muted';
  }
  if (state === 'error') {
    return 'error';
  }
  if (state === 'ready') {
    return 'ok';
  }
  return 'warn';
}

export const GitPanel: React.FC = () => {
  const snapshot = useGitStore();
  const { user } = useAuth();
  const author = useMemo(() => resolveGitAuthor(undefined, user ?? undefined), [user]);

  const projectRoot = snapshot.projectRoot;
  const projectCode = snapshot.projectCode;
  const status = snapshot.status;
  const repoState = status?.state;
  const changes = useMemo<GitChange[]>(() => status?.changes ?? [], [status]);
  const ensuring = snapshot.phase === 'ensuring';
  const busy = snapshot.busy;

  const statusError = repoState === 'error' ? status?.error || snapshot.lastError : undefined;
  const refreshError = repoState !== 'error' ? snapshot.lastError : undefined;

  // ── 变更选择：默认全选；新增项默认选中，消失项移除，保留已有取消选择 ──
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const knownPathsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const known = knownPathsRef.current;
    setSelected(prev => {
      const next = new Set<string>();
      for (const change of changes) {
        if (!known.has(change.path) || prev.has(change.path)) {
          next.add(change.path);
        }
      }
      return next;
    });
    knownPathsRef.current = new Set(changes.map(change => change.path));
  }, [changes]);

  const selectedPaths = useMemo(() => changes.filter(change => selected.has(change.path)).map(change => change.path), [changes, selected]);
  const allSelected = changes.length > 0 && selectedPaths.length === changes.length;

  const toggleSelect = (path: string): void => {
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(path)) {
        next.delete(path);
      } else {
        next.add(path);
      }
      return next;
    });
  };

  const selectAll = (): void => setSelected(new Set(changes.map(change => change.path)));
  const clearAll = (): void => setSelected(new Set());

  // ── 提交信息：未编辑时随变更数更新 ──
  const [message, setMessage] = useState('');
  const [messageEdited, setMessageEdited] = useState(false);
  useEffect(() => {
    if (!messageEdited) {
      setMessage(suggestCommitMessage(projectCode ?? '', changes));
    }
  }, [projectCode, changes, messageEdited]);

  // ── 提交前检查（选择变化防抖 300ms；空选择清空结果） ──
  const selectedKey = selectedPaths.join('\n');
  useEffect(() => {
    if (!projectRoot || !projectCode) {
      return;
    }
    if (selectedPaths.length === 0) {
      gitStore.resetCheck();
      return;
    }
    const timer = setTimeout(() => {
      void gitStore.runCheck(selectedPaths);
    }, 300);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectRoot, projectCode, selectedKey]);

  const check = snapshot.check;
  const blocked = useMemo(() => check?.blocked ?? [], [check]);
  const blockedMap = useMemo(() => new Map(blocked.map(item => [item.path, item])), [blocked]);
  const warnings = check?.warnings ?? [];

  // ── 变更行内 diff（工作区 vs HEAD） ──
  const [expandedPath, setExpandedPath] = useState<string | undefined>(undefined);
  const [worktreeDiff, setWorktreeDiff] = useState<WorktreeDiffState>({ loading: false });
  const worktreeDiffSeq = useRef(0);

  useEffect(() => {
    worktreeDiffSeq.current++;
    setExpandedPath(undefined);
    setWorktreeDiff({ loading: false });
  }, [projectRoot]);

  const toggleWorktreeDiff = useCallback(
    async (path: string): Promise<void> => {
      if (!projectRoot) {
        return;
      }
      if (expandedPath === path) {
        worktreeDiffSeq.current++;
        setExpandedPath(undefined);
        setWorktreeDiff({ loading: false });
        return;
      }
      setExpandedPath(path);
      const seq = ++worktreeDiffSeq.current;
      setWorktreeDiff({ loading: true });
      try {
        const res = await getGitDiff({ projectRoot, from: 'HEAD', to: 'WORKTREE', path });
        if (seq !== worktreeDiffSeq.current) {
          return;
        }
        setWorktreeDiff({
          loading: false,
          diff: res.diff,
          truncated: res.truncated,
          binary: res.binary,
          error: res.ok ? undefined : res.error || '加载 diff 失败'
        });
      } catch (error) {
        if (seq !== worktreeDiffSeq.current) {
          return;
        }
        setWorktreeDiff({ loading: false, error: errorMessage(error) });
      }
    },
    [projectRoot, expandedPath]
  );

  // ── 历史：进入面板 / logVersion 变化时加载 ──
  const lastLoadedLogVersion = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!projectRoot || snapshot.phase === 'ensuring') {
      return;
    }
    if (lastLoadedLogVersion.current === snapshot.logVersion) {
      return;
    }
    lastLoadedLogVersion.current = snapshot.logVersion;
    void gitStore.loadLog();
  }, [projectRoot, snapshot.phase, snapshot.logVersion]);

  // 打开面板时刷新一次状态（ensure 进行中则由 ensure 结果驱动）
  const openedRef = useRef(false);
  useEffect(() => {
    if (openedRef.current) {
      return;
    }
    openedRef.current = true;
    if (projectRoot && snapshot.phase !== 'ensuring') {
      void gitStore.refresh();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── 历史详情 / 两提交对比 ──
  const [compareSelection, setCompareSelection] = useState<string[]>([]);
  const [detail, setDetail] = useState<DetailState | undefined>(undefined);
  const detailSeq = useRef(0);

  useEffect(() => {
    detailSeq.current++;
    setDetail(undefined);
    setCompareSelection([]);
  }, [projectRoot]);

  const loadCommitDetail = async (hash: string): Promise<void> => {
    if (!projectRoot) {
      return;
    }
    const seq = ++detailSeq.current;
    setDetail({ kind: 'commit', loading: true, hash });
    try {
      const res = await getGitCommitDetail({ projectRoot, hash });
      if (seq !== detailSeq.current) {
        return;
      }
      if (!res.ok) {
        setDetail({ kind: 'commit', loading: false, hash, error: res.error || '加载提交详情失败' });
        return;
      }
      setDetail({ kind: 'commit', loading: false, hash, data: res });
    } catch (error) {
      if (seq === detailSeq.current) {
        setDetail({ kind: 'commit', loading: false, hash, error: errorMessage(error) });
      }
    }
  };

  const toggleCompare = (hash: string): void => {
    setCompareSelection(prev => {
      if (prev.includes(hash)) {
        return prev.filter(item => item !== hash);
      }
      const next = [...prev, hash];
      return next.length > 2 ? next.slice(next.length - 2) : next;
    });
  };

  const loadCompare = async (): Promise<void> => {
    if (!projectRoot || compareSelection.length !== 2) {
      return;
    }
    const [base, target] = compareSelection;
    const seq = ++detailSeq.current;
    setDetail({ kind: 'compare', loading: true, base, target });
    try {
      const res = await getGitCommitDetail({ projectRoot, hash: target, base });
      if (seq !== detailSeq.current) {
        return;
      }
      if (!res.ok) {
        setDetail({ kind: 'compare', loading: false, base, target, error: res.error || '加载提交对比失败' });
        return;
      }
      setDetail({ kind: 'compare', loading: false, base, target, data: res });
    } catch (error) {
      if (seq === detailSeq.current) {
        setDetail({ kind: 'compare', loading: false, base, target, error: errorMessage(error) });
      }
    }
  };

  const closeDetail = (): void => {
    detailSeq.current++;
    setDetail(undefined);
  };

  // ── 提交确认弹窗 ──
  const [dialog, setDialog] = useState<{ push: boolean } | undefined>(undefined);

  // Esc 关闭面板（提交弹窗打开时由弹窗自己处理）
  useEffect(() => {
    const handler = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || dialog) {
        return;
      }
      if (!snapshot.busy) {
        gitStore.closePanel();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [dialog, snapshot.busy]);

  if (!projectCode) {
    return null;
  }

  const branchLabel = status?.branch?.trim() || projectBranchName(projectCode);
  const canRemote = !!status && !ensuring && repoState !== 'not-initialized' && repoState !== 'no-remote' && repoState !== 'error';
  const canCommit =
    !busy &&
    !ensuring &&
    !!status &&
    repoState !== 'not-initialized' &&
    repoState !== 'error' &&
    changes.length > 0 &&
    selectedPaths.length > 0 &&
    message.trim().length > 0 &&
    blocked.length === 0;

  const pullDisabled = busy || ensuring || !canRemote || changes.length > 0;
  const pullTitle =
    changes.length > 0 ? '工作区有未提交改动，请先提交后再拉取' : !canRemote ? '当前仓库不可拉取（未配置远端或状态异常）' : '从远端拉取（快进）';
  const pushDisabled = busy || ensuring || !canRemote;
  const pushTitle = !canRemote ? '当前仓库不可推送（未配置远端或状态异常）' : '推送到远端';

  const handleRefresh = (): void => {
    void gitStore.refresh();
    void gitStore.loadLog();
  };

  const handleReinitialize = (): void => {
    if (!projectRoot) {
      return;
    }
    void gitStore.ensureForProject(projectRoot, projectCode, author);
  };

  const handleSelectionFromDialog = (files: string[]): void => {
    setSelected(prev => {
      if (prev.size === files.length && files.every(file => prev.has(file))) {
        return prev;
      }
      return new Set(files);
    });
  };

  const commitDisabledTitle = !message.trim()
    ? '请填写提交信息'
    : selectedPaths.length === 0
      ? '请先勾选要提交的文件'
      : blocked.length > 0
        ? '存在被拦截的文件，无法提交'
        : busy
          ? '正在执行 Git 操作'
          : '';

  return (
    <div
      className="df-git-overlay"
      onMouseDown={() => {
        if (!busy) {
          gitStore.closePanel();
        }
      }}
    >
      <div className="df-git-modal" onMouseDown={event => event.stopPropagation()}>
        {/* 头部：标题 + 分支/同步状态 + 操作按钮 */}
        <div className="df-git-header">
          <div className="df-git-header__title">
            <GitBranch size={16} />
            <span>版本管理</span>
          </div>
          <div className="df-git-header__info">
            <span className="df-git-branch" title={status?.upstream ? `上游：${status.upstream}` : branchLabel}>
              <GitBranch size={12} />
              {branchLabel}
            </span>
            {status && (
              <span className="df-git-sync" title="领先 / 落后远端提交数">
                ↑{status.ahead} ↓{status.behind}
              </span>
            )}
            <span className={`df-git-chip df-git-chip--${stateTone(repoState)}`}>{ensuring ? '初始化中…' : gitRepoStateLabel(repoState)}</span>
            {status?.upstream && (
              <span className="df-git-upstream" title={status.upstream}>
                {status.upstream}
              </span>
            )}
            {status?.operation && <span className="df-git-chip df-git-chip--warn">进行中：{status.operation}</span>}
          </div>
          <div className="df-git-header__actions">
            <button
              type="button"
              className="df-git-btn df-git-btn--small"
              onClick={handleRefresh}
              disabled={busy || ensuring}
              title="刷新仓库状态与提交历史"
            >
              {busy && snapshot.busyAction === 'refresh' ? <Loader2 size={12} className="df-git-spin" /> : <RefreshCw size={12} />}
              刷新
            </button>
            <button type="button" className="df-git-btn df-git-btn--small" onClick={() => void gitStore.pull()} disabled={pullDisabled} title={pullTitle}>
              {busy && snapshot.busyAction === 'pull' ? <Loader2 size={12} className="df-git-spin" /> : <Download size={12} />}
              拉取
            </button>
            <button type="button" className="df-git-btn df-git-btn--small" onClick={() => void gitStore.push()} disabled={pushDisabled} title={pushTitle}>
              {busy && snapshot.busyAction === 'push' ? <Loader2 size={12} className="df-git-spin" /> : <Upload size={12} />}
              推送
            </button>
            <button type="button" className="df-git-iconbtn" onClick={() => gitStore.closePanel()} disabled={busy} title="关闭">
              <X size={16} />
            </button>
          </div>
        </div>

        <div className="df-git-body">
          {/* 引导 / 异常 / 结果提示 */}
          {ensuring && (
            <div className="df-git-banner df-git-banner--info">
              <Loader2 size={14} className="df-git-spin" />
              <span className="df-git-banner__text">正在初始化 / 校验项目仓库…</span>
            </div>
          )}
          {!ensuring && repoState === 'not-initialized' && (
            <div className="df-git-banner df-git-banner--warn">
              <AlertTriangle size={14} />
              <span className="df-git-banner__text">当前项目尚未初始化 Git 仓库。</span>
              <button type="button" className="df-git-btn df-git-btn--small" onClick={handleReinitialize} disabled={busy}>
                重新初始化
              </button>
            </div>
          )}
          {!ensuring && repoState === 'no-remote' && (
            <div className="df-git-banner df-git-banner--info">
              <Info size={14} />
              <span className="df-git-banner__text">
                未配置远端仓库，仅本地提交可用；前往「设置 → Git 仓库配置」填写仓库地址后即可推送 / 拉取。
              </span>
            </div>
          )}
          {snapshot.actionMessage && (
            <div className={`df-git-banner df-git-banner--${snapshot.actionTone === 'error' ? 'error' : 'ok'}`}>
              {snapshot.actionTone === 'error' ? <XCircle size={14} /> : <CheckCircle size={14} />}
              <span className="df-git-banner__text">{snapshot.actionMessage}</span>
              <button type="button" className="df-git-iconbtn" onClick={() => gitStore.dismissActionMessage()} title="关闭提示">
                <X size={12} />
              </button>
            </div>
          )}
          {statusError && (
            <div className="df-git-banner df-git-banner--error">
              <AlertCircle size={14} />
              <span className="df-git-banner__text">{statusError}</span>
            </div>
          )}
          {refreshError && (
            <div className="df-git-banner df-git-banner--error">
              <AlertCircle size={14} />
              <span className="df-git-banner__text">{refreshError}</span>
            </div>
          )}
          {(status?.messages ?? []).map((msg, index) => (
            <div key={`msg-${index}`} className="df-git-banner df-git-banner--warn">
              <AlertTriangle size={14} />
              <span className="df-git-banner__text">{msg}</span>
            </div>
          ))}
          {(status?.conflicts?.length ?? 0) > 0 && (
            <div className="df-git-banner df-git-banner--error">
              <AlertCircle size={14} />
              <span className="df-git-banner__text">存在冲突文件：{(status?.conflicts ?? []).join('、')}</span>
            </div>
          )}

          {/* 变更区 */}
          <section className="df-git-section">
            <div className="df-git-section__header">
              <span>变更（{changes.length}）</span>
              {blocked.length > 0 && <span className="df-git-chip df-git-chip--error">拦截 {blocked.length}</span>}
              <span className="df-git-section__actions">
                <button type="button" className="df-git-link" onClick={selectAll} disabled={changes.length === 0 || allSelected}>
                  全选
                </button>
                <button type="button" className="df-git-link" onClick={clearAll} disabled={selectedPaths.length === 0}>
                  清空
                </button>
              </span>
            </div>
            {changes.length === 0 ? (
              <div className="df-git-empty">{ensuring ? '正在读取变更…' : '工作区干净，没有未提交的变更'}</div>
            ) : (
              <div className="df-git-changes">
                {changes.map(change => {
                  const checked = selected.has(change.path);
                  const blockedItem = blockedMap.get(change.path);
                  const expanded = expandedPath === change.path;
                  const fullPath = change.origPath ? `${change.origPath} → ${change.path}` : change.path;
                  return (
                    <div key={change.path} className={`df-git-change ${blockedItem ? 'df-git-change--blocked' : ''}`}>
                      <div className="df-git-change__row">
                        <input
                          type="checkbox"
                          className="df-git-check"
                          checked={checked}
                          onChange={() => toggleSelect(change.path)}
                          title={checked ? '取消选择' : '选择提交此文件'}
                        />
                        <span className={`df-git-badge df-git-badge--${statusTone(change.status)}`} title={statusLabel(change.status)}>
                          {change.status}
                        </span>
                        <span className="df-git-change__path" title={fullPath}>
                          {change.origPath ? (
                            <>
                              {change.origPath} <span className="df-git-arrow">→</span> {change.path}
                            </>
                          ) : (
                            change.path
                          )}
                        </span>
                        {change.size !== undefined && <span className="df-git-change__size">{formatGitFileSize(change.size)}</span>}
                        <button type="button" className="df-git-link" onClick={() => void toggleWorktreeDiff(change.path)}>
                          {expanded ? '收起 diff' : '查看 diff'}
                        </button>
                      </div>
                      {blockedItem && (
                        <div className="df-git-change__blocked">
                          <AlertCircle size={12} />
                          <span>{blockedItem.reason}</span>
                        </div>
                      )}
                      {expanded && (
                        <div className="df-git-change__diff">
                          <GitDiffView
                            loading={worktreeDiff.loading}
                            error={worktreeDiff.error}
                            diff={worktreeDiff.diff}
                            truncated={worktreeDiff.truncated}
                            binary={worktreeDiff.binary}
                            title={`工作区 vs HEAD：${change.path}`}
                          />
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* 提交前检查结果 */}
          {selectedPaths.length > 0 && (snapshot.checkLoading || check) && (
            <section className="df-git-section">
              <div className="df-git-section__header">
                <span>提交前检查</span>
                {snapshot.checkLoading && <Loader2 size={12} className="df-git-spin" />}
                {!snapshot.checkLoading && blocked.length === 0 && warnings.length === 0 && !check?.error && (
                  <span className="df-git-chip df-git-chip--ok">
                    <Check size={10} />
                    通过
                  </span>
                )}
                {blocked.length > 0 && <span className="df-git-chip df-git-chip--error">拦截 {blocked.length}</span>}
                {warnings.length > 0 && <span className="df-git-chip df-git-chip--warn">警告 {warnings.length}</span>}
              </div>
              {check?.error && (
                <div className="df-git-banner df-git-banner--error">
                  <AlertCircle size={12} />
                  <span className="df-git-banner__text">{check.error}</span>
                </div>
              )}
              {blocked.map(item => (
                <div key={`blocked-${item.path}`} className="df-git-checkmsg df-git-checkmsg--blocked">
                  <AlertCircle size={12} />
                  <span className="df-git-checkmsg__path">{item.path}</span>
                  <span>{item.reason}</span>
                </div>
              ))}
              {warnings.map((warning, index) => (
                <div key={`warn-${index}`} className="df-git-checkmsg df-git-checkmsg--warn">
                  <AlertTriangle size={12} />
                  <span>{warning}</span>
                </div>
              ))}
              {blocked.length > 0 && <div className="df-git-hint">存在被拦截的文件：取消勾选对应文件或调整内容后再提交。</div>}
            </section>
          )}

          {/* 提交区 */}
          <section className="df-git-section">
            <div className="df-git-section__header">
              <span>提交</span>
              <span className="df-git-muted">
                已选 {selectedPaths.length} / {changes.length} 个文件
              </span>
            </div>
            <textarea
              className="df-git-textarea"
              rows={2}
              value={message}
              onChange={event => {
                setMessage(event.target.value);
                setMessageEdited(true);
              }}
              placeholder="输入提交信息"
            />
            {!message.trim() && <div className="df-git-hint df-git-hint--warn">提交信息不能为空</div>}
            <div className="df-git-commit-actions">
              <button
                type="button"
                className="df-git-btn df-git-btn--primary"
                disabled={!canCommit}
                title={commitDisabledTitle}
                onClick={() => setDialog({ push: false })}
              >
                <GitCommit size={13} />
                仅提交
              </button>
              <button
                type="button"
                className="df-git-btn"
                disabled={!canCommit || !canRemote}
                title={!canRemote ? '未配置远端仓库，无法推送' : commitDisabledTitle}
                onClick={() => setDialog({ push: true })}
              >
                <Upload size={13} />
                提交并推送
              </button>
              {changes.length === 0 && <span className="df-git-hint">没有可提交的变更</span>}
              {changes.length > 0 && selectedPaths.length === 0 && <span className="df-git-hint">请先勾选要提交的文件</span>}
              {blocked.length > 0 && <span className="df-git-hint df-git-hint--error">存在被拦截的文件，无法提交</span>}
            </div>
          </section>

          {/* 历史区 */}
          <section className="df-git-section">
            <div className="df-git-section__header">
              <History size={13} />
              <span>提交历史</span>
              {snapshot.logLoading && <Loader2 size={12} className="df-git-spin" />}
              <span className="df-git-section__actions">
                {compareSelection.length > 0 && <span className="df-git-muted">已选 {compareSelection.length}/2 个提交</span>}
                <button
                  type="button"
                  className="df-git-btn df-git-btn--small"
                  disabled={compareSelection.length !== 2 || busy}
                  onClick={() => void loadCompare()}
                  title="依次勾选两个提交：第一个为基准（base），第二个为目标（target）"
                >
                  <GitCompare size={12} />
                  对比所选提交
                </button>
              </span>
            </div>
            {snapshot.logError && (
              <div className="df-git-banner df-git-banner--error">
                <AlertCircle size={12} />
                <span className="df-git-banner__text">{snapshot.logError}</span>
              </div>
            )}
            {snapshot.commits.length === 0 ? (
              <div className="df-git-empty">{snapshot.logLoading ? '加载中…' : '暂无提交历史'}</div>
            ) : (
              <div className="df-git-commits">
                {snapshot.commits.map(commit => {
                  const compareChecked = compareSelection.includes(commit.hash);
                  const active = detail?.kind === 'commit' && detail.hash === commit.hash && !detail.loading;
                  return (
                    <div key={commit.hash} className={`df-git-commit ${active ? 'df-git-commit--active' : ''}`}>
                      <input
                        type="checkbox"
                        className="df-git-check"
                        checked={compareChecked}
                        onChange={() => toggleCompare(commit.hash)}
                        title="勾选两个提交进行对比"
                      />
                      <button type="button" className="df-git-commit__main" onClick={() => void loadCommitDetail(commit.hash)} title="点击查看提交详情">
                        <span className="df-git-commit__hash">{commit.shortHash || shortGitHash(commit.hash)}</span>
                        <span className="df-git-commit__subject" title={commit.subject}>
                          {commit.subject || '(无提交信息)'}
                        </span>
                        <span className="df-git-commit__meta">
                          {commit.author} · {formatGitTime(commit.date) || commit.date}
                        </span>
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
            <div className="df-git-hint">点击某条提交查看详情（默认与父提交对比）；勾选两个提交后可对比两者差异（先选基准，再选目标）。</div>
          </section>

          {/* 提交详情 / 对比 */}
          {detail && (
            <section className="df-git-section df-git-section--detail">
              {detail.loading && (
                <div className="df-git-empty">
                  <Loader2 size={14} className="df-git-spin" />
                  <span>加载中…</span>
                </div>
              )}
              {!detail.loading && detail.error && (
                <div className="df-git-banner df-git-banner--error">
                  <AlertCircle size={14} />
                  <span className="df-git-banner__text">{detail.error}</span>
                </div>
              )}
              {!detail.loading && !detail.error && detail.data && (
                <GitCommitDetailView
                  projectRoot={projectRoot ?? ''}
                  detail={detail.data}
                  mode={detail.kind === 'compare' ? 'compare' : 'single'}
                  baseHash={detail.kind === 'compare' ? detail.base : undefined}
                  targetHash={detail.kind === 'compare' ? detail.target : detail.hash}
                  onClose={closeDetail}
                />
              )}
              {!detail.loading && detail.error && (
                <div className="df-git-detail__foot">
                  <button type="button" className="df-git-btn df-git-btn--small" onClick={closeDetail}>
                    关闭详情
                  </button>
                </div>
              )}
            </section>
          )}
        </div>
      </div>

      {dialog && projectRoot && (
        <GitCommitDialog
          projectRoot={projectRoot}
          projectCode={projectCode}
          author={author}
          initialMessage={message}
          selectedFiles={selectedPaths}
          changes={changes}
          pushIntent={dialog.push}
          onSelectionChange={handleSelectionFromDialog}
          onClose={() => setDialog(undefined)}
        />
      )}
    </div>
  );
};

export default GitPanel;
