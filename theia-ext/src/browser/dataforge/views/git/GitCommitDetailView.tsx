/**
 * 提交详情 / 两提交对比：元信息 + 统计 + 变更文件列表 + 单文件 diff。
 *
 * - 单提交（mode='single'）：与父提交对比（from = commit.parents[0]，to = hash）；根提交无父提交 → 提示
 * - 两提交（mode='compare'）：与 baseHash 对比（from = baseHash，to = targetHash）
 */
import React, { useEffect, useRef, useState } from 'react';
import { AlertCircle, ChevronDown, ChevronRight, GitCommit, GitCompare, X } from 'lucide-react';
import type { GitCommitDetailResponse, GitCommitFileChange } from '../../../../common/git-types';
import { getGitDiff } from '../../git/git-client';
import { formatGitTime, shortGitHash, statusLabel, statusTone } from '../../git/git-format';
import { GitDiffView } from './GitDiffView';

export interface GitCommitDetailViewProps {
  projectRoot: string;
  detail: GitCommitDetailResponse;
  mode: 'single' | 'compare';
  /** 两提交对比时的基准提交 hash */
  baseHash?: string;
  /** 两提交对比时的目标提交 hash（缺省取 detail.commit.hash） */
  targetHash?: string;
  onClose?: () => void;
}

interface FileDiffState {
  loading: boolean;
  error?: string;
  diff?: string;
  truncated?: boolean;
  binary?: boolean;
}

const EMPTY_DIFF: FileDiffState = { loading: false };

/**
 * Git 空树对象 hash（SHA-1）。根提交没有父提交，与空树对比即可得到"全部为新增"的 diff；
 * git 内置识别该对象，无需它实际存在于对象库。
 */
const EMPTY_TREE_HASH = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

function combineHashes(detail: GitCommitDetailResponse): { from?: string; to?: string } {
  const commit = detail.commit;
  const parent = commit?.parents && commit.parents.length > 0 ? commit.parents[0] : undefined;
  return { from: parent, to: commit?.hash };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const GitCommitDetailView: React.FC<GitCommitDetailViewProps> = ({ projectRoot, detail, mode, baseHash, targetHash, onClose }) => {
  const commit = detail.commit;
  const files = detail.files ?? [];
  const stats = detail.stats ?? {
    additions: files.reduce((sum, file) => sum + (file.additions ?? 0), 0),
    deletions: files.reduce((sum, file) => sum + (file.deletions ?? 0), 0),
    files: files.length
  };

  const isRootCommit = mode === 'single' && (!commit?.parents || commit.parents.length === 0);
  const singleRange = combineHashes(detail);
  // 根提交无父提交：对比空树，文件级 diff 仍可展示（全部为新增）
  const fromHash = mode === 'compare' ? baseHash : singleRange.from ?? (isRootCommit ? EMPTY_TREE_HASH : undefined);
  const toHash = mode === 'compare' ? targetHash || commit?.hash : singleRange.to || commit?.hash;

  const [activePath, setActivePath] = useState<string | undefined>(undefined);
  const [diffState, setDiffState] = useState<FileDiffState>(EMPTY_DIFF);
  const diffSeq = useRef(0);

  useEffect(() => {
    diffSeq.current++;
    setActivePath(undefined);
    setDiffState(EMPTY_DIFF);
  }, [detail]);

  const toggleFile = async (file: GitCommitFileChange): Promise<void> => {
    if (activePath === file.path) {
      diffSeq.current++;
      setActivePath(undefined);
      setDiffState(EMPTY_DIFF);
      return;
    }
    setActivePath(file.path);
    if (!fromHash || !toHash) {
      diffSeq.current++;
      setDiffState(EMPTY_DIFF);
      return;
    }
    const seq = ++diffSeq.current;
    setDiffState({ loading: true });
    try {
      const res = await getGitDiff({ projectRoot, from: fromHash, to: toHash, path: file.path });
      if (seq !== diffSeq.current) {
        return;
      }
      setDiffState({
        loading: false,
        diff: res.diff,
        truncated: res.truncated,
        binary: res.binary,
        error: res.ok ? undefined : res.error || '加载 diff 失败'
      });
    } catch (error) {
      if (seq !== diffSeq.current) {
        return;
      }
      setDiffState({ loading: false, error: errorMessage(error) });
    }
  };

  const title =
    mode === 'compare'
      ? `对比所选提交：${shortGitHash(baseHash) || '?'} → ${shortGitHash(toHash || targetHash) || '?'}`
      : '提交详情';

  return (
    <div className="df-git-detail">
      <div className="df-git-detail__head">
        <div className="df-git-detail__title">
          {mode === 'compare' ? <GitCompare size={14} /> : <GitCommit size={14} />}
          <span>{title}</span>
        </div>
        {onClose && (
          <button type="button" className="df-git-iconbtn" onClick={onClose} title="关闭详情">
            <X size={14} />
          </button>
        )}
      </div>

      {commit && (
        <div className="df-git-detail__meta">
          <div className="df-git-detail__subject">{commit.subject || '(无提交信息)'}</div>
          {commit.body && <pre className="df-git-detail__body">{commit.body}</pre>}
          <div className="df-git-detail__meta-row">
            <span className="df-git-muted">提交</span>
            <code title={commit.hash}>{commit.shortHash || shortGitHash(commit.hash)}</code>
            <span className="df-git-muted">作者</span>
            <span>
              {commit.author}
              {commit.email ? ` <${commit.email}>` : ''}
            </span>
            <span className="df-git-muted">时间</span>
            <span title={commit.date}>{formatGitTime(commit.date) || commit.date}</span>
          </div>
          {mode === 'single' && isRootCommit && (
            <div className="df-git-hint">初始提交：与空树对比（文件均为新增）</div>
          )}
        </div>
      )}

      <div className="df-git-detail__stats">
        <span>
          {stats.files} 个文件
        </span>
        <span className="df-git-plus">+{stats.additions}</span>
        <span className="df-git-minus">-{stats.deletions}</span>
        {mode === 'compare' && detail.commit && (
          <span className="df-git-muted">
            基准 {shortGitHash(baseHash)} → 目标 {shortGitHash(detail.commit.hash || targetHash)}
          </span>
        )}
      </div>

      {files.length === 0 ? (
        <div className="df-git-empty">无文件变更</div>
      ) : (
        <div className="df-git-filelist">
          {files.map(file => {
            const expanded = activePath === file.path;
            const fullPath = file.origPath ? `${file.origPath} → ${file.path}` : file.path;
            return (
              <div key={`${file.status}:${file.path}`} className={`df-git-file ${expanded ? 'df-git-file--open' : ''}`}>
                <button type="button" className="df-git-file__row" onClick={() => void toggleFile(file)}>
                  {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                  <span className={`df-git-badge df-git-badge--${statusTone(file.status)}`} title={statusLabel(file.status)}>
                    {file.status}
                  </span>
                  <span className="df-git-file__path" title={fullPath}>
                    {file.origPath ? (
                      <>
                        {file.origPath} <span className="df-git-arrow">→</span> {file.path}
                      </>
                    ) : (
                      file.path
                    )}
                  </span>
                  {file.binary && <span className="df-git-tag">二进制</span>}
                  <span className="df-git-file__stat">
                    {file.additions > 0 && <span className="df-git-plus">+{file.additions}</span>}
                    {file.deletions > 0 && <span className="df-git-minus">-{file.deletions}</span>}
                  </span>
                </button>
                {expanded && (
                  <div className="df-git-file__diff">
                    {!fromHash || !toHash ? (
                      <GitDiffView notice={isRootCommit ? '初始提交，无父提交可对比' : '缺少对比基准，无法加载 diff'} />
                    ) : (
                      <GitDiffView
                        loading={diffState.loading}
                        error={diffState.error}
                        diff={diffState.diff}
                        truncated={diffState.truncated}
                        binary={diffState.binary}
                        title={`${shortGitHash(fromHash)} → ${shortGitHash(toHash)}：${file.path}`}
                      />
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {!commit && files.length > 0 && (
        <div className="df-git-hint">
          <AlertCircle size={12} /> 未返回提交元信息，仅展示文件变更
        </div>
      )}
    </div>
  );
};

export default GitCommitDetailView;
