import React from 'react';
import { GitMerge, X } from 'lucide-react';
import {
  BusinessOntologyRecord,
  ModelMergeAction,
  ModelMergeConflict,
  ModelMergePreview,
  ModelMergeResolution,
  ontologyModelingApi
} from '../../api/ontologyModeling';

interface Props {
  sourceModelKey: string;
  defaultTargetKey?: string;
  models: BusinessOntologyRecord[];
  onClose: () => void;
  onMerged: (targetModelKey: string) => void;
}

type ResolutionState = Record<string, { action?: ModelMergeAction; newCode?: string }>;

const conflictKey = (conflict: ModelMergeConflict): string => `${conflict.type}:${conflict.code}`;

const actionLabel: Record<ModelMergeAction, string> = {
  KEEP_TARGET: '保留目标',
  KEEP_SOURCE: '保留源',
  RENAME: '重命名源'
};

function summarize(conflict: ModelMergeConflict, side: 'target' | 'source'): string {
  const value = (side === 'target' ? conflict.target : conflict.source) as Record<string, unknown> | null;
  if (!value) {
    return '（空）';
  }
  if (conflict.type === 'ENTITY') {
    const attrs = Array.isArray(value.attributes) ? value.attributes : [];
    const names = attrs
      .map(attr => (attr && typeof attr === 'object' ? String((attr as Record<string, unknown>).attributeCode ?? '') : ''))
      .filter(Boolean);
    return `${attrs.length} 个属性${names.length ? `：${names.join('、')}` : ''}`;
  }
  if (conflict.type === 'RELATION') {
    return `${String(value.fromEntity ?? '?')} → ${String(value.toEntity ?? '?')}`;
  }
  return String(value.canonicalName ?? value.name ?? value.termCode ?? conflict.code);
}

const ModelMergeWizard: React.FC<Props> = ({
  sourceModelKey,
  defaultTargetKey,
  models,
  onClose,
  onMerged
}) => {
  const candidates = React.useMemo(
    () => models.filter(item => item.modelKey !== sourceModelKey && !item.mergedInto),
    [models, sourceModelKey]
  );
  const defaultTarget = React.useMemo(() => {
    if (defaultTargetKey && candidates.some(item => item.modelKey === defaultTargetKey)) {
      return defaultTargetKey;
    }
    const online = candidates.filter(item => item.hasOnline);
    online.sort((a, b) => String(a.onlineSince ?? a.createdAt ?? '').localeCompare(String(b.onlineSince ?? b.createdAt ?? '')));
    return online[0]?.modelKey ?? '';
  }, [candidates, defaultTargetKey]);

  const [targetKey, setTargetKey] = React.useState(defaultTarget);
  const [preview, setPreview] = React.useState<ModelMergePreview | null>(null);
  const [resolutions, setResolutions] = React.useState<ResolutionState>({});
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    setTargetKey(defaultTarget);
  }, [defaultTarget]);

  React.useEffect(() => {
    if (!targetKey) {
      setPreview(null);
      return;
    }
    let cancelled = false;
    setBusy(true);
    setError(null);
    setResolutions({});
    ontologyModelingApi.previewMerge({ targetModelKey: targetKey, sourceModelKey })
      .then(result => {
        if (!cancelled) {
          setPreview(result.data);
        }
      })
      .catch((e: unknown) => {
        if (!cancelled) {
          setError(e instanceof Error ? e.message : String(e));
          setPreview(null);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setBusy(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [sourceModelKey, targetKey]);

  const sourceModel = models.find(item => item.modelKey === sourceModelKey);
  const resolvedCount = (preview?.conflicts ?? []).filter(item => resolutions[conflictKey(item)]?.action).length;
  const allResolved = preview != null && preview.conflicts.every(item => {
    const state = resolutions[conflictKey(item)];
    return Boolean(state?.action) && (state?.action !== 'RENAME' || Boolean(state?.newCode?.trim()));
  });
  const canSubmit = preview != null && !preview.targetHasDraft && allResolved && !busy;

  const updateResolution = (conflict: ModelMergeConflict, patch: Partial<{ action: ModelMergeAction; newCode: string }>) => {
    const key = conflictKey(conflict);
    setResolutions(prev => ({
      ...prev,
      [key]: {
        ...prev[key],
        ...patch,
        ...(patch.action && patch.action !== 'RENAME' ? { newCode: undefined } : {})
      }
    }));
  };

  const submit = async () => {
    if (!preview || !canSubmit) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const payload: ModelMergeResolution[] = preview.conflicts.map(conflict => {
        const state = resolutions[conflictKey(conflict)];
        return {
          type: conflict.type,
          code: conflict.code,
          action: state.action as ModelMergeAction,
          ...(state.action === 'RENAME' ? { newCode: (state.newCode ?? '').trim() } : {})
        };
      });
      const result = await ontologyModelingApi.mergeModels({
        targetModelKey: preview.targetModelKey,
        sourceModelKey: preview.sourceModelKey,
        resolutions: payload
      });
      onMerged(result.data.targetModelKey);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="om-modal" role="dialog" aria-modal="true">
      <div className="om-modal__mask" onClick={() => !busy && onClose()} />
      <div className="om-modal__content">
        <div className="om-merge">
          <div className="om-merge__head">
            <GitMerge size={15} />
            <span>合并模型</span>
            <button type="button" className="om-btn om-btn--icon" onClick={onClose} disabled={busy}>
              <X size={12} />
            </button>
          </div>
          <div className="om-merge__body">
            <div className="om-merge__row">
              <span className="om-field__label">源模型</span>
              <span>{sourceModel?.modelName || sourceModelKey}</span>
            </div>
            <div className="om-merge__row">
              <span className="om-field__label">目标模型</span>
              <select className="om-select" value={targetKey} onChange={event => setTargetKey(event.target.value)}
                disabled={busy}>
                <option value="">选择目标模型…</option>
                {candidates.map(item => (
                  <option key={item.modelKey} value={item.modelKey} disabled={!item.hasOnline}>
                    {item.modelName}{item.hasOnline ? '' : '（无上线版本）'}
                  </option>
                ))}
              </select>
            </div>
            {preview?.warnings.map(warning => (
              <div key={warning} className="om-overlap__hint">⚠ {warning}</div>
            ))}
            {preview && (
              <div className="om-merge__meta">
                目标 V{preview.targetVersion} · 源 V{preview.sourceVersion}
                {preview.sourceFromDraft ? '（源草稿）' : ''} · 冲突 {preview.conflicts.length} 项
              </div>
            )}
            {error && <div className="om-merge__error">{error}</div>}
            {preview && !preview.targetHasDraft && preview.conflicts.length === 0 && (
              <div className="om-overlap__hint">没有冲突，合并将直接生成目标模型的新草稿。</div>
            )}
            {preview?.conflicts.map(conflict => {
              const key = conflictKey(conflict);
              const state = resolutions[key] ?? {};
              return (
                <div className="om-merge__conflict" key={key}>
                  <div className="om-merge__conflict-head">
                    <span className="om-merge__tag">{conflict.type}</span>
                    <span>{conflict.name || conflict.code}</span>
                    <span className="om-overlap__meta">{conflict.code}</span>
                  </div>
                  <div className="om-merge__compare">
                    <div><b>目标</b> {summarize(conflict, 'target')}</div>
                    <div><b>源</b> {summarize(conflict, 'source')}</div>
                  </div>
                  <div className="om-merge__actions">
                    {(['KEEP_TARGET', 'KEEP_SOURCE', 'RENAME'] as ModelMergeAction[]).map(action => (
                      <label key={action} className="om-merge__option">
                        <input type="radio" name={key} checked={state.action === action}
                          onChange={() => updateResolution(conflict, {
                            action,
                            ...(action === 'RENAME' && !state.newCode ? { newCode: conflict.suggestedCode } : {})
                          })} />
                        {actionLabel[action]}
                      </label>
                    ))}
                    {state.action === 'RENAME' && (
                      <input className="om-merge__code" value={state.newCode ?? ''}
                        placeholder="新编码" onChange={event => updateResolution(conflict, { newCode: event.target.value })} />
                    )}
                  </div>
                </div>
              );
            })}
          </div>
          <div className="om-merge__footer">
            <span className="om-overlap__meta">
              {preview ? `已处理 ${resolvedCount}/${preview.conflicts.length}` : ' '}
            </span>
            <button type="button" className="om-btn" onClick={onClose} disabled={busy}>取消</button>
            <button type="button" className="om-btn om-btn--primary" onClick={() => void submit()} disabled={!canSubmit}>
              {busy ? '处理中…' : '生成合并草稿'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default ModelMergeWizard;
