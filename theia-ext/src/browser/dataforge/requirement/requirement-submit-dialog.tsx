/**
 * 需求提案确认弹窗：文件浏览器右键与编辑器/文档视图右键共用。
 *
 * 弹窗让用户确认提交哪份文档；随后进入需求记录校验、上线和提案登记流程。
 */
import * as React from '@theia/core/shared/react';
import type { FileOpResult } from '../explorer/file-operations';
import { requirementTitleError } from './requirement-doc';

export interface RequirementSubmitDialogProps {
  /** 需求文档绝对路径 */
  docPath: string;
  /** 项目根：仅用于把文档路径显示成 requirement-docs/… 的相对形式 */
  rootPath: string;
  initialTitle: string;
  onConfirm: (title: string) => Promise<FileOpResult>;
  onCancel: () => void;
}

function relativeDocPath(rootPath: string, path: string): string {
  const root = rootPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const normalized = path.replace(/\\/g, '/');
  return root && normalized.startsWith(`${root}/`) ? normalized.slice(root.length + 1) : normalized;
}

export const RequirementSubmitDialog: React.FC<RequirementSubmitDialogProps> = ({
  docPath,
  rootPath,
  initialTitle,
  onConfirm,
  onCancel
}) => {
  const [title, setTitle] = React.useState(initialTitle);
  const [error, setError] = React.useState<string | undefined>(undefined);
  const [busy, setBusy] = React.useState(false);
  const inputRef = React.useRef<HTMLInputElement>(null);

  React.useEffect(() => {
    const timer = window.setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    }, 50);
    return () => window.clearTimeout(timer);
  }, []);

  const submit = async (): Promise<void> => {
    const invalid = requirementTitleError(title);
    if (invalid) {
      setError(invalid);
      inputRef.current?.focus();
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const result = await onConfirm(title.trim());
      if (!result.ok) {
        setError(result.error ?? '提交失败');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="df-modal-overlay"
      onMouseDown={() => {
        if (!busy) {
          onCancel();
        }
      }}
    >
      <div className="df-modal df-fs-dialog" onMouseDown={event => event.stopPropagation()}>
        <div className="df-modal__header">
          <h3>需求提案</h3>
          <button className="df-modal__close" onClick={onCancel} disabled={busy}>
            ×
          </button>
        </div>
        <div className="df-modal__body">
          <div className="df-fs-dialog__message">
            将文档保存为需求记录，经校验与删除影响检查后上线，并登记指标 / 清洗 / 质检条目为待审批提案。
          </div>
          <div className="df-fs-dialog__hint">
            文档：<code>{relativeDocPath(rootPath, docPath)}</code>
          </div>
          <label className="df-form__label">需求标题</label>
          <input
            ref={inputRef}
            className="df-form__input"
            value={title}
            placeholder="例如：支付对账月报需求"
            onChange={event => {
              setTitle(event.target.value);
              setError(undefined);
            }}
            onKeyDown={event => {
              if (event.key === 'Enter') {
                event.preventDefault();
                void submit();
              } else if (event.key === 'Escape') {
                onCancel();
              }
            }}
            disabled={busy}
          />
          <div className="df-fs-dialog__warning">缺少稳定资产/提议 ID、校验失败或存在删除影响时会停止自动上线；提案签核后资产进入工作区，仍需在发布中心全局发布。</div>
          {error && <div className="df-form__error">{error}</div>}
        </div>
        <div className="df-modal__footer">
          <button className="df-modal__btn" onClick={onCancel} disabled={busy}>
            取消
          </button>
          <button className="df-modal__btn df-modal__btn--primary" onClick={() => void submit()} disabled={busy || !title.trim()}>
            {busy ? '提交中…' : '提交提案'}
          </button>
        </div>
      </div>
    </div>
  );
};
