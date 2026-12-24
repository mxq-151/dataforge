/** 编辑器右键「回写语义规约」确认框；与文件树共用同一手动写入服务。 */
import * as React from '@theia/core/shared/react';
import type { AssetsProposalPreview, AssetsProposalResult } from './assets-proposal-service';

export interface AssetsProposalDialogProps {
  preview: AssetsProposalPreview;
  onConfirm: () => Promise<AssetsProposalResult>;
  onCancel: () => void;
}

export const AssetsProposalDialog: React.FC<AssetsProposalDialogProps> = ({ preview, onConfirm, onCancel }) => {
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | undefined>();

  const submit = async (): Promise<void> => {
    setBusy(true);
    setError(undefined);
    try {
      const result = await onConfirm();
      if (!result.ok) setError(result.error ?? '部分资产写入失败');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="df-modal-overlay" onMouseDown={() => { if (!busy) onCancel(); }}>
      <div className="df-modal df-fs-dialog" onMouseDown={event => event.stopPropagation()}>
        <div className="df-modal__header">
          <h3>回写语义规约</h3>
          <button className="df-modal__close" onClick={onCancel} disabled={busy}>×</button>
        </div>
        <div className="df-modal__body">
          <div className="df-fs-dialog__message">
            将当前设计文档的 {preview.total} 项条目写入语义规约：写入/更新 {preview.writes} 项，removed 删除 {preview.removals} 项，
            批次内已消失资产删除 {preview.stale} 项。
          </div>
          <div className="df-fs-dialog__hint">batchId：<code>{preview.batchId}</code></div>
          <div className="df-fs-dialog__warning">
            仅写入待审批草稿与删除墓碑；请在「知识库 → 资产审批」中人工处理，系统不会自动审批或全局发布。
          </div>
          {preview.removals > 0 && <div className="df-fs-dialog__warning">removed 条目会写删除墓碑，请再次确认。</div>}
          {error && <div className="df-form__error" style={{ whiteSpace: 'pre-wrap' }}>{error}</div>}
        </div>
        <div className="df-modal__footer">
          <button className="df-modal__btn" onClick={onCancel} disabled={busy}>取消</button>
          <button className="df-modal__btn df-modal__btn--primary" onClick={() => void submit()} disabled={busy}>
            {busy ? '提交中…' : preview.removals > 0 ? '确认写入并删除' : '确认写入草稿'}
          </button>
        </div>
      </div>
    </div>
  );
};
