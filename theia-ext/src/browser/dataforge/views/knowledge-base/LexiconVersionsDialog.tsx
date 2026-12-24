/**
 * 术语词典版本历史对话框：分页版本列表、指定版本内容、结构化 diff 与「载入此版本到编辑器」。
 *
 * - 版本列表：GET /api/semspec/lexicon/versions（倒序，offset/limit 分页）；
 * - 版本内容：GET /api/semspec/lexicon/versions/{assetVersion}；
 * - 对比：结构化 diff 支持「与上一版本对比」或「与当前编辑内容对比」，未变更条目默认折叠；
 * - 回滚：不直接改发布指针，把历史版本内容填回编辑表单，保存后按草稿规则派生新版本。
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertCircle, History, RotateCcw, X } from 'lucide-react';
import { lexiconApi } from '../../api/lexicon';
import type {
  LexiconContent,
  LexiconFieldMapping,
  LexiconVersionDetail,
  LexiconVersionSummary
} from '../../api/lexicon';
import {
  cloneLexiconContent,
  diffLexiconContent,
  formatLexiconTime
} from './lexiconModel';
import type { FieldMappingDiff, LexiconDiff, LexiconDiffStatus, SynonymGroupDiff } from './lexiconModel';

const PAGE_SIZE = 20;

interface LexiconVersionsDialogProps {
  assetId: string;
  businessDomain: string;
  headVersion: number;
  currentContent: LexiconContent;
  onClose: () => void;
  onRestore: (content: LexiconContent, assetVersion: number) => void;
}

const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const versionStateLabel = (state: string, publishVersions: number[]): string => {
  if (state === 'draft') {
    return '草稿';
  }
  return publishVersions.length > 0 ? '已发布' : '已审批';
};

const statusLabel: Record<LexiconDiffStatus, string> = {
  added: '新增',
  removed: '删除',
  modified: '修改',
  unchanged: '未变更'
};

const StatusBadge: React.FC<{ status: LexiconDiffStatus }> = ({ status }) => (
  <span className={`lex-diff-badge lex-diff-badge--${status}`}>{statusLabel[status]}</span>
);

const SynonymDiffItem: React.FC<{ item: SynonymGroupDiff }> = ({ item }) => (
  <div className={`lex-diff-item lex-diff-item--${item.status}`}>
    <div className="lex-diff-item__head">
      <StatusBadge status={item.status} />
      <span className="lex-diff-item__name">{item.name || '（未命名）'}</span>
    </div>
    {item.status === 'added' && (
      <div className="lex-diff-tags">
        {(item.after?.terms ?? []).map((term, index) => (
          <span key={`${term}-${index}`} className="lex-chip lex-chip--add">+ {term}</span>
        ))}
      </div>
    )}
    {item.status === 'removed' && (
      <div className="lex-diff-tags">
        {(item.before?.terms ?? []).map((term, index) => (
          <span key={`${term}-${index}`} className="lex-chip lex-chip--remove">- {term}</span>
        ))}
      </div>
    )}
    {item.status === 'modified' && (
      <div className="lex-diff-tags">
        {item.removedTerms.map((term, index) => (
          <span key={`rm-${term}-${index}`} className="lex-chip lex-chip--remove">- {term}</span>
        ))}
        {item.addedTerms.map((term, index) => (
          <span key={`add-${term}-${index}`} className="lex-chip lex-chip--add">+ {term}</span>
        ))}
        {item.addedTerms.length === 0 && item.removedTerms.length === 0 && (
          <span className="lex-diff-note">词条集合未变（同义词顺序调整）</span>
        )}
      </div>
    )}
  </div>
);

const FieldDiffItem: React.FC<{ item: FieldMappingDiff }> = ({ item }) => {
  const renderSnapshot = (mapping: LexiconFieldMapping | undefined, label: string) => {
    if (!mapping) {
      return null;
    }
    const canonical = mapping.canonicalFields ?? [];
    const auxiliary = mapping.auxiliaryFields ?? [];
    return (
      <div className="lex-diff-field__snapshot">
        <span className="lex-diff-field__snapshot-label">{label}</span>
        <span className="lex-diff-field__snapshot-value">
          {canonical.length > 0 ? canonical.join('、') : '（空）'}
          {auxiliary.length > 0 ? `（辅助：${auxiliary.join('、')}）` : ''}
        </span>
      </div>
    );
  };
  return (
    <div className={`lex-diff-item lex-diff-item--${item.status}`}>
      <div className="lex-diff-item__head">
        <StatusBadge status={item.status} />
        <span className="lex-diff-item__name">{item.concept || '（未命名概念）'}</span>
      </div>
      {item.status === 'added' && renderSnapshot(item.after, '字段映射')}
      {item.status === 'removed' && renderSnapshot(item.before, '字段映射')}
      {item.status === 'modified' && (
        <>
          {renderSnapshot(item.before, '原')}
          {renderSnapshot(item.after, '新')}
          <div className="lex-diff-tags">
            {item.removedCanonical.map((field, index) => (
              <span key={`rm-c-${field}-${index}`} className="lex-chip lex-chip--remove">- {field}</span>
            ))}
            {item.addedCanonical.map((field, index) => (
              <span key={`add-c-${field}-${index}`} className="lex-chip lex-chip--add">+ {field}</span>
            ))}
            {item.removedAuxiliary.map((field, index) => (
              <span key={`rm-a-${field}-${index}`} className="lex-chip lex-chip--remove">辅助 - {field}</span>
            ))}
            {item.addedAuxiliary.map((field, index) => (
              <span key={`add-a-${field}-${index}`} className="lex-chip lex-chip--add">辅助 + {field}</span>
            ))}
            {item.addedCanonical.length === 0
              && item.removedCanonical.length === 0
              && item.addedAuxiliary.length === 0
              && item.removedAuxiliary.length === 0 && (
              <span className="lex-diff-note">字段集合未变（规范字段顺序或概念写法调整）</span>
            )}
          </div>
        </>
      )}
    </div>
  );
};

interface LexiconDiffViewProps {
  diff: LexiconDiff;
  baselineLabel: string;
  targetLabel: string;
  showUnchanged: boolean;
  onToggleUnchanged: () => void;
}

const LexiconDiffView: React.FC<LexiconDiffViewProps> = ({
  diff,
  baselineLabel,
  targetLabel,
  showUnchanged,
  onToggleUnchanged
}) => {
  const changedSynonyms = diff.synonyms.filter(item => item.status !== 'unchanged');
  const unchangedSynonyms = diff.synonyms.filter(item => item.status === 'unchanged');
  const changedFields = diff.fields.filter(item => item.status !== 'unchanged');
  const unchangedFields = diff.fields.filter(item => item.status === 'unchanged');
  return (
    <div className="lex-diff">
      <div className="lex-diff__summary">
        <span className="lex-diff__range">{baselineLabel} → {targetLabel}</span>
        <span className="lex-diff__count lex-diff__count--added">新增 {diff.addedCount}</span>
        <span className="lex-diff__count lex-diff__count--modified">修改 {diff.modifiedCount}</span>
        <span className="lex-diff__count lex-diff__count--removed">删除 {diff.removedCount}</span>
        <span className="lex-diff__count">未变更 {diff.unchangedCount}</span>
        {diff.unchangedCount > 0 && (
          <button type="button" className="lex-link-btn" onClick={onToggleUnchanged}>
            {showUnchanged ? '收起未变更' : `展开未变更（${diff.unchangedCount}）`}
          </button>
        )}
      </div>
      {!diff.changed && <div className="lex-empty-hint">两侧内容一致，无差异</div>}
      {diff.changed && (
        <>
          <div className="lex-diff__section">
            <div className="lex-diff__section-title">同义词表 <span>{changedSynonyms.length} 项变更</span></div>
            {changedSynonyms.length === 0 && <div className="lex-diff-note">同义词表无变更</div>}
            {changedSynonyms.map((item, index) => <SynonymDiffItem key={`${item.name}-${index}`} item={item} />)}
            {showUnchanged && unchangedSynonyms.length > 0 && (
              <div className="lex-diff__unchanged">
                {unchangedSynonyms.map((item, index) => (
                  <div key={`u-${item.name}-${index}`} className="lex-diff-unchanged-row">
                    <StatusBadge status="unchanged" />
                    <span className="lex-diff-item__name">{item.name || '（未命名）'}</span>
                    <span className="lex-diff-unchanged-row__terms">{(item.after?.terms ?? []).join('、')}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
          <div className="lex-diff__section">
            <div className="lex-diff__section-title">字段名映射 <span>{changedFields.length} 项变更</span></div>
            {changedFields.length === 0 && <div className="lex-diff-note">字段名映射无变更</div>}
            {changedFields.map((item, index) => <FieldDiffItem key={`${item.concept}-${index}`} item={item} />)}
            {showUnchanged && unchangedFields.length > 0 && (
              <div className="lex-diff__unchanged">
                {unchangedFields.map((item, index) => (
                  <div key={`uf-${item.concept}-${index}`} className="lex-diff-unchanged-row">
                    <StatusBadge status="unchanged" />
                    <span className="lex-diff-item__name">{item.concept || '（未命名概念）'}</span>
                    <span className="lex-diff-unchanged-row__terms">
                      {(item.after?.canonicalFields ?? []).join('、')}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
};

const LexiconVersionsDialog: React.FC<LexiconVersionsDialogProps> = ({
  assetId,
  businessDomain,
  headVersion,
  currentContent,
  onClose,
  onRestore
}) => {
  const [versions, setVersions] = useState<LexiconVersionSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [selectedVersion, setSelectedVersion] = useState<number | null>(null);
  const [detail, setDetail] = useState<LexiconVersionDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [compareMode, setCompareMode] = useState<'current' | 'previous'>('current');
  const [previousDetail, setPreviousDetail] = useState<LexiconVersionDetail | null>(null);
  const [previousLoading, setPreviousLoading] = useState(false);
  const [showUnchanged, setShowUnchanged] = useState(false);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  const loadFirstPage = useCallback(async () => {
    setLoading(true);
    setListError(null);
    try {
      const res = await lexiconApi.versions(0, PAGE_SIZE, businessDomain);
      const list = res.data ?? [];
      setVersions(list);
      setHasMore(list.length >= PAGE_SIZE);
      setSelectedVersion(prev => (
        prev !== null && list.some(version => version.assetVersion === prev)
          ? prev
          : list[0]?.assetVersion ?? null
      ));
    } catch (error) {
      setVersions([]);
      setListError(describeError(error));
    } finally {
      setLoading(false);
    }
  }, [businessDomain]);

  useEffect(() => {
    void loadFirstPage();
  }, [loadFirstPage]);

  const loadMore = async (): Promise<void> => {
    setLoadingMore(true);
    setListError(null);
    try {
      const res = await lexiconApi.versions(versions.length, PAGE_SIZE, businessDomain);
      const page = res.data ?? [];
      setVersions(prev => {
        const seen = new Set(prev.map(version => version.assetVersion));
        return [...prev, ...page.filter(version => !seen.has(version.assetVersion))];
      });
      setHasMore(page.length >= PAGE_SIZE);
    } catch (error) {
      setListError(describeError(error));
    } finally {
      setLoadingMore(false);
    }
  };

  useEffect(() => {
    if (selectedVersion === null) {
      setDetail(null);
      setDetailError(null);
      return;
    }
    let alive = true;
    setDetailLoading(true);
    setDetailError(null);
    setPreviousDetail(null);
    setCompareMode('current');
    setShowUnchanged(false);
    void lexiconApi.versionDetail(selectedVersion, businessDomain)
      .then(res => {
        if (alive) {
          setDetail(res.data);
        }
      })
      .catch(error => {
        if (alive) {
          setDetail(null);
          setDetailError(describeError(error));
        }
      })
      .finally(() => {
        if (alive) {
          setDetailLoading(false);
        }
      });
    return () => {
      alive = false;
    };
  }, [selectedVersion, businessDomain]);

  const previousVersion = useMemo(() => {
    if (selectedVersion === null || selectedVersion <= 1) {
      return null;
    }
    const index = versions.findIndex(version => version.assetVersion === selectedVersion);
    if (index >= 0 && versions[index + 1]) {
      return versions[index + 1].assetVersion;
    }
    return selectedVersion - 1;
  }, [selectedVersion, versions]);

  useEffect(() => {
    if (compareMode !== 'previous' || detail === null || previousVersion === null) {
      return;
    }
    if (previousDetail?.assetVersion === previousVersion) {
      return;
    }
    let alive = true;
    setPreviousLoading(true);
    void lexiconApi.versionDetail(previousVersion, businessDomain)
      .then(res => {
        if (alive) {
          setPreviousDetail(res.data);
        }
      })
      .catch(error => {
        if (alive) {
          setCompareMode('current');
          setDetailError(`上一版本读取失败：${describeError(error)}`);
        }
      })
      .finally(() => {
        if (alive) {
          setPreviousLoading(false);
        }
      });
    return () => {
      alive = false;
    };
  }, [compareMode, detail, previousVersion, previousDetail, businessDomain]);

  const diff = useMemo(() => {
    if (!detail) {
      return null;
    }
    if (compareMode === 'previous') {
      if (!previousDetail) {
        return null;
      }
      return diffLexiconContent(previousDetail.content, detail.content);
    }
    return diffLexiconContent(detail.content, currentContent);
  }, [detail, previousDetail, compareMode, currentContent]);

  const baselineLabel = compareMode === 'previous' && previousDetail
    ? `V${previousDetail.assetVersion}`
    : detail ? `V${detail.assetVersion}` : '历史版本';
  const targetLabel = compareMode === 'previous'
    ? detail ? `V${detail.assetVersion}` : '当前版本'
    : '当前编辑内容';

  return (
    <div
      className="lex-modal__overlay"
      role="presentation"
      onMouseDown={event => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="lex-modal" role="dialog" aria-modal="true" aria-label="术语词典版本历史">
        <div className="lex-modal__header">
          <div className="lex-modal__title-wrap">
            <div className="lex-modal__title"><History size={14} /> 版本历史 · 术语词典</div>
            <div className="lex-modal__subtitle">{assetId} · 当前头 V{headVersion}</div>
          </div>
          <button type="button" className="lex-icon-btn" onClick={onClose} title="关闭 (Esc)" aria-label="关闭">
            <X size={15} />
          </button>
        </div>
        <div className="lex-modal__body">
          <aside className="lex-modal__list">
            {loading && versions.length === 0 && <div className="lex-empty-hint">版本加载中…</div>}
            {listError && (
              <div className="lex-inline-error">
                <AlertCircle size={13} />
                <span>{listError}</span>
                <button type="button" className="lex-link-btn" onClick={() => void loadFirstPage()}>重试</button>
              </div>
            )}
            {!loading && !listError && versions.length === 0 && (
              <div className="lex-empty-hint">暂无版本记录</div>
            )}
            {versions.map(version => (
              <button
                key={version.assetVersion}
                type="button"
                className={`lex-version-row ${selectedVersion === version.assetVersion ? 'lex-version-row--active' : ''}`}
                onClick={() => setSelectedVersion(version.assetVersion)}
              >
                <div className="lex-version-row__top">
                  <span className="lex-version-row__ver">V{version.assetVersion}</span>
                  <span className={`lex-badge ${version.state === 'draft' ? 'lex-badge--draft' : 'lex-badge--approved'}`}>
                    {versionStateLabel(version.state, version.publishVersions ?? [])}
                  </span>
                  {(version.publishVersions ?? []).map(publish => (
                    <span key={publish} className="lex-badge lex-badge--published">P{publish}</span>
                  ))}
                </div>
                <div className="lex-version-row__meta">
                  {formatLexiconTime(version.createTime)} · 创建人 {version.createBy ?? '—'} · {(version.contentHash ?? '—').slice(0, 10)}
                </div>
              </button>
            ))}
            {hasMore && (
              <button
                type="button"
                className="lex-modal__more"
                disabled={loadingMore}
                onClick={() => void loadMore()}
              >
                {loadingMore ? '加载中…' : '加载更多版本'}
              </button>
            )}
          </aside>
          <section className="lex-modal__detail">
            {selectedVersion === null && <div className="lex-empty-hint">选择左侧版本查看详情与差异</div>}
            {selectedVersion !== null && detailLoading && <div className="lex-empty-hint">版本详情加载中…</div>}
            {detailError && (
              <div className="lex-inline-error">
                <AlertCircle size={13} />
                <span>{detailError}</span>
              </div>
            )}
            {detail && !detailLoading && (
              <>
                <div className="lex-version-detail__head">
                  <div>
                    <div className="lex-version-detail__ver">
                      V{detail.assetVersion}
                      <span className={`lex-badge ${detail.state === 'draft' ? 'lex-badge--draft' : 'lex-badge--approved'}`}>
                        {versionStateLabel(detail.state, detail.publishVersions ?? [])}
                      </span>
                      {(detail.publishVersions ?? []).map(publish => (
                        <span key={publish} className="lex-badge lex-badge--published">P{publish}</span>
                      ))}
                    </div>
                    <div className="lex-version-detail__meta">
                      业务域 {detail.businessDomain} · 指纹 {(detail.contentHash ?? '—').slice(0, 16)} · {formatLexiconTime(detail.createTime)} · 创建人 {detail.createBy ?? '—'}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="lex-btn lex-btn--primary"
                    title="把该版本内容填回编辑表单，保存后按规则更新草稿或派生新草稿（需重新校验与审批）"
                    onClick={() => onRestore(cloneLexiconContent(detail.content), detail.assetVersion)}
                  >
                    <RotateCcw size={13} /> 载入此版本到编辑器
                  </button>
                </div>
                <div className="lex-compare-bar">
                  <span className="lex-compare-bar__label">对比：</span>
                  <button
                    type="button"
                    className={`lex-seg ${compareMode === 'current' ? 'lex-seg--active' : ''}`}
                    onClick={() => setCompareMode('current')}
                  >
                    与当前编辑内容对比（V{detail.assetVersion} → 当前）
                  </button>
                  <button
                    type="button"
                    className={`lex-seg ${compareMode === 'previous' ? 'lex-seg--active' : ''}`}
                    disabled={previousVersion === null}
                    title={previousVersion === null ? '没有更早的版本' : `对比 V${previousVersion} → V${detail.assetVersion}`}
                    onClick={() => setCompareMode('previous')}
                  >
                    与上一版本对比{previousVersion !== null ? `（V${previousVersion} → V${detail.assetVersion}）` : ''}
                  </button>
                </div>
                {compareMode === 'previous' && previousLoading && (
                  <div className="lex-empty-hint">上一版本加载中…</div>
                )}
                {diff && !(compareMode === 'previous' && previousLoading) && (
                  <LexiconDiffView
                    diff={diff}
                    baselineLabel={baselineLabel}
                    targetLabel={targetLabel}
                    showUnchanged={showUnchanged}
                    onToggleUnchanged={() => setShowUnchanged(prev => !prev)}
                  />
                )}
              </>
            )}
          </section>
        </div>
      </div>
    </div>
  );
};

export default LexiconVersionsDialog;
