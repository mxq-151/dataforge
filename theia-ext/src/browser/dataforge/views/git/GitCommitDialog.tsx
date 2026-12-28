/**
 * 提交确认弹窗：文件清单（可增删选择，与面板选择同步）+ 提交信息 + 只读作者 + 提交前检查结果。
 * 确认后经 gitStore.commit 提交（成功后由 store 刷新状态/历史并提示结果）。
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, AlertTriangle, Check, GitCommit, Loader2, Upload, X } from 'lucide-react';
import type { GitAuthor, GitBlockedFile, GitChange, GitCheckResponse, GitCommitResponse } from '../../../../common/git-types';
import { checkGitFiles } from '../../git/git-client';
import { formatGitFileSize, statusLabel, statusTone } from '../../git/git-format';
import { gitStore } from '../../git/git-store';
import { useGitStore } from '../../git/use-git-store';

export interface GitCommitDialogProps {
  projectRoot: string;
  projectCode: string;
  author: GitAuthor;
  initialMessage: string;
  /** 面板当前选中的文件（相对项目根路径） */
  selectedFiles: string[];
  changes: GitChange[];
  pushIntent: boolean;
  /** 弹窗内取消/勾选文件时同步回面板 */
  onSelectionChange?: (files: string[]) => void;
  onClose: () => void;
  onCommitted?: (res: GitCommitResponse) => void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const GitCommitDialog: React.FC<GitCommitDialogProps> = ({
  projectRoot,
  projectCode,
  author,
  initialMessage,
  selectedFiles,
  changes,
  pushIntent,
  onSelectionChange,
  onClose,
  onCommitted
}) => {
  const snapshot = useGitStore();
  const [selected, setSelected] = useState<Set<string>>(() => new Set(selectedFiles));
  const [message, setMessage] = useState(initialMessage);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [check, setCheck] = useState<GitCheckResponse | undefined>(undefined);
  const [checkLoading, setCheckLoading] = useState(false);
  const checkSeq = useRef(0);

  const busy = submitting || snapshot.busy;
  const selectedList = useMemo(() => changes.filter(change => selected.has(change.path)).map(change => change.path), [changes, selected]);

  // 与面板选择同步（回调走 ref，避免父组件内联函数导致重复触发）
  const onSelectionChangeRef = useRef(onSelectionChange);
  onSelectionChangeRef.current = onSelectionChange;
  useEffect(() => {
    onSelectionChangeRef.current?.(selectedList);
  }, [selectedList]);

  // 提交前检查（选择变化防抖 200ms）
  useEffect(() => {
    if (selectedList.length === 0) {
      checkSeq.current++;
      setCheck(undefined);
      setCheckLoading(false);
      return;
    }
    const seq = ++checkSeq.current;
    setCheckLoading(true);
    const timer = setTimeout(async () => {
      try {
        const res = await checkGitFiles({ projectRoot, projectCode, files: selectedList });
        if (seq !== checkSeq.current) {
          return;
        }
        setCheck(res);
      } catch (err) {
        if (seq !== checkSeq.current) {
          return;
        }
        setCheck({ ok: false, blocked: [], warnings: [], error: errorMessage(err) });
      } finally {
        if (seq === checkSeq.current) {
          setCheckLoading(false);
        }
      }
    }, 200);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectRoot, projectCode, selectedList.join('\n')]);

  // Esc 关闭（busy 时禁止）
  useEffect(() => {
    const handler = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !busy) {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', handler, true);
    return () => window.removeEventListener('keydown', handler, true);
  }, [busy, onClose]);

  const blocked = useMemo<GitBlockedFile[]>(() => check?.blocked ?? [], [check]);
  const blockedMap = useMemo(() => new Map(blocked.map(item => [item.path, item])), [blocked]);
  const warnings = check?.warnings ?? [];
  const trimmedMessage = message.trim();
  const canSubmit = !busy && selectedList.length > 0 && trimmedMessage.length > 0 && blocked.length === 0;

  const toggle = (path: string): void => {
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

  const submit = async (push: boolean): Promise<void> => {
    if (!canSubmit) {
      return;
    }
    setSubmitting(true);
    setError(undefined);
    try {
      const res = await gitStore.commit({ message: trimmedMessage, files: selectedList, push }, author);
      if (!res) {
        setError('提交请求失败，请稍后重试');
        return;
      }
      if (res.ok) {
        onCommitted?.(res);
        onClose();
        return;
      }
      setError(res.error || '提交失败');
      if (res.blocked && res.blocked.length > 0) {
        setCheck(prev => ({ ok: false, blocked: res.blocked ?? [], warnings: res.warnings ?? prev?.warnings ?? [] }));
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="df-git-overlay df-git-dialog-overlay"
      onMouseDown={event => {
        // 阻止冒泡到 GitPanel 的遮罩（否则点遮罩关闭弹窗时会把整个面板一起关掉）
        event.stopPropagation();
        if (!busy) {
          onClose();
        }
      }}
    >
      <div className="df-git-modal df-git-dialog" onMouseDown={event => event.stopPropagation()}>
        <div className="df-git-header">
          <div className="df-git-header__title">
            <GitCommit size={15} />
            <span>确认提交</span>
          </div>
          <button type="button" className="df-git-iconbtn" onClick={onClose} disabled={busy} title="关闭">
            <X size={15} />
          </button>
        </div>

        <div className="df-git-body">
          <div className="df-git-dialog__summary">
            将提交 <strong>{selectedList.length}</strong> 个文件
            <span className="df-git-muted">（未勾选的文件保留在工作区，继续显示为未提交）</span>
          </div>

          {changes.length === 0 ? (
            <div className="df-git-empty">没有可提交的变更</div>
          ) : (
            <div className="df-git-dialog__files">
              {changes.map(change => {
                const checked = selected.has(change.path);
                const blockedItem = blockedMap.get(change.path);
                const fullPath = change.origPath ? `${change.origPath} → ${change.path}` : change.path;
                return (
                  <div key={change.path} className={`df-git-dialog__file ${blockedItem ? 'df-git-dialog__file--blocked' : ''}`}>
                    <label className="df-git-dialog__file-row">
                      <input type="checkbox" className="df-git-check" checked={checked} onChange={() => toggle(change.path)} disabled={busy} />
                      <span className={`df-git-badge df-git-badge--${statusTone(change.status)}`} title={statusLabel(change.status)}>
                        {change.status}
                      </span>
                      <span className="df-git-dialog__path" title={fullPath}>
                        {fullPath}
                      </span>
                      {change.size !== undefined && <span className="df-git-change__size">{formatGitFileSize(change.size)}</span>}
                    </label>
                    {blockedItem && (
                      <div className="df-git-change__blocked">
                        <AlertCircle size={12} />
                        <span>{blockedItem.reason}</span>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          <div className="df-git-field">
            <label className="df-git-field__label">提交信息</label>
            <textarea
              className="df-git-textarea"
              rows={3}
              value={message}
              onChange={event => setMessage(event.target.value)}
              placeholder="输入提交信息（必填）"
              disabled={busy}
            />
            {!trimmedMessage && <div className="df-git-hint df-git-hint--warn">提交信息不能为空</div>}
          </div>

          <div className="df-git-field">
            <label className="df-git-field__label">作者（只读）</label>
            <div className="df-git-author">
              {author.name} <span className="df-git-muted">&lt;{author.email}&gt;</span>
            </div>
            <div className="df-git-hint">作者取自设置页 Git 作者配置或当前登录用户，可在「设置 → Git 仓库配置」中修改。</div>
          </div>

          <div className="df-git-check-panel">
            <div className="df-git-section__header">
              <span>提交前检查</span>
              {checkLoading && <Loader2 size={12} className="df-git-spin" />}
              {!checkLoading && blocked.length === 0 && warnings.length === 0 && !check?.error && selectedList.length > 0 && (
                <span className="df-git-chip df-git-chip--ok">
                  <Check size={10} />
                  通过
                </span>
              )}
              {blocked.length > 0 && (
                <span className="df-git-chip df-git-chip--error">
                  拦截 {blocked.length}
                </span>
              )}
            </div>
            {checkLoading && <div className="df-git-hint">正在检查所选文件…</div>}
            {check?.error && (
              <div className="df-git-banner df-git-banner--error">
                <AlertCircle size={12} />
                <span className="df-git-banner__text">{check.error}</span>
              </div>
            )}
            {blocked.map(item => (
              <div key={item.path} className="df-git-checkmsg df-git-checkmsg--blocked">
                <AlertCircle size={12} />
                <span className="df-git-checkmsg__path">{item.path}</span>
                <span>{item.reason}</span>
              </div>
            ))}
            {warnings.map((warning, index) => (
              <div key={index} className="df-git-checkmsg df-git-checkmsg--warn">
                <AlertTriangle size={12} />
                <span>{warning}</span>
              </div>
            ))}
            {!checkLoading && !check?.error && blocked.length === 0 && warnings.length === 0 && selectedList.length === 0 && (
              <div className="df-git-hint">未选择任何文件</div>
            )}
          </div>

          {error && (
            <div className="df-git-banner df-git-banner--error">
              <AlertCircle size={13} />
              <span className="df-git-banner__text">{error}</span>
            </div>
          )}
        </div>

        <div className="df-git-footer">
          <button type="button" className="df-git-btn" onClick={onClose} disabled={busy}>
            <X size={12} />
            取消
          </button>
          <div className="df-git-footer__right">
            <button
              type="button"
              className={`df-git-btn ${!pushIntent ? 'df-git-btn--primary' : ''}`}
              onClick={() => void submit(false)}
              disabled={!canSubmit}
            >
              {submitting && !pushIntent ? <Loader2 size={12} className="df-git-spin" /> : <GitCommit size={12} />}
              确认提交
            </button>
            <button
              type="button"
              className={`df-git-btn ${pushIntent ? 'df-git-btn--primary' : ''}`}
              onClick={() => void submit(true)}
              disabled={!canSubmit}
            >
              {submitting && pushIntent ? <Loader2 size={12} className="df-git-spin" /> : <Upload size={12} />}
              确认并推送
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default GitCommitDialog;
