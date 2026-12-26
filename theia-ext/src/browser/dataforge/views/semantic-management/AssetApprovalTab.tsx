/**
 * 资产审批工作区：只展示未审批的草稿资产，支持单条审批与多选批量审批（单批上限 200 个）。
 * 这里的“已审批”只表示可进入全局发布候选，不代表已经发布。
 */
import React from 'react';
import { AlertCircle, CheckCircle2, RefreshCw, Search, ShieldCheck } from 'lucide-react';
import { ApiError } from '../../api';
import { MAX_BATCH_APPROVALS, workspaceAssetsApi } from '../../api/workspaceAssets';
import type { WorkspaceAssetDetail, WorkspaceAssetSummary } from '../../api/workspaceAssets';
import '../asset-catalog/SemspecPanel.css';
import './AssetApprovalTab.css';

const ENTITY_TYPES = [
  'SourceEntity',
  'SourceField',
  'BusinessDomain',
  'Metric',
  'CleaningRule',
  'QualityRule'
];

const STATE_LABEL: Record<string, string> = {
  draft: '草稿',
  published: '已审批',
  deleted: '已删除'
};

const errorText = (error: unknown): string => {
  if (error instanceof ApiError && error.code === 409) {
    return `状态或版本冲突：${error.message}。请刷新最新版本后再操作，系统不会自动覆盖。`;
  }
  return error instanceof Error ? error.message : String(error);
};

const displayName = (detail: WorkspaceAssetDetail | null, row: WorkspaceAssetSummary): string => {
  const payload = detail?.payload?.payload && typeof detail.payload.payload === 'object'
    ? detail.payload.payload as Record<string, unknown>
    : detail?.payload ?? {};
  return String(payload.name ?? payload.canonicalName ?? payload.ruleCode ?? payload.code ?? row.assetId);
};

const AssetApprovalTab: React.FC = () => {
  const [entityType, setEntityType] = React.useState('Metric');
  const [keyword, setKeyword] = React.useState('');
  const [rows, setRows] = React.useState<WorkspaceAssetSummary[]>([]);
  const [total, setTotal] = React.useState(0);
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [checkedIds, setCheckedIds] = React.useState<string[]>([]);
  const [detail, setDetail] = React.useState<WorkspaceAssetDetail | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [detailLoading, setDetailLoading] = React.useState(false);
  const [busyId, setBusyId] = React.useState<string | null>(null);
  const [batchBusy, setBatchBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);

  const load = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const all: WorkspaceAssetSummary[] = [];
      let offset = 0;
      let totalCount = 0;
      for (;;) {
        const res = await workspaceAssetsApi.unpublished({ entityType, offset, limit: 200 });
        const page = res.data;
        const batch = page.records ?? [];
        all.push(...batch);
        totalCount = page.total ?? all.length;
        if (batch.length === 0 || all.length >= totalCount) {
          break;
        }
        offset += batch.length;
      }
      setRows(all);
      setTotal(totalCount);
      setCheckedIds(prev => prev.filter(id => all.some(row => row.assetId === id)));
      setSelectedId(prev => prev && all.some(row => row.assetId === prev) ? prev : all[0]?.assetId ?? null);
    } catch (err) {
      setRows([]);
      setTotal(0);
      setCheckedIds([]);
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, [entityType]);

  React.useEffect(() => {
    void load();
  }, [load]);

  React.useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      return;
    }
    let alive = true;
    setDetailLoading(true);
    void workspaceAssetsApi.detail(selectedId)
      .then(res => {
        if (alive) {
          setDetail(res.data);
        }
      })
      .catch(err => {
        if (alive) {
          setError(errorText(err));
          setDetail(null);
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
  }, [selectedId]);

  const refreshSelected = async (): Promise<void> => {
    setError(null);
    setNotice(null);
    try {
      if (selectedId) {
        const res = await workspaceAssetsApi.detail(selectedId);
        setDetail(res.data);
      }
      await load();
    } catch (err) {
      setError(errorText(err));
    }
  };

  const approve = async (row: WorkspaceAssetSummary): Promise<void> => {
    setBusyId(row.assetId);
    setError(null);
    setNotice(null);
    try {
      const res = await workspaceAssetsApi.approve(row.assetId, row.assetVersion);
      setNotice(`${row.assetId} V${res.data.assetVersion} 已审批，可参与全局发布；尚未生成新的全局发布版本。`);
      setCheckedIds(prev => prev.filter(id => id !== row.assetId));
      await load();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusyId(null);
    }
  };

  const selectedSet = React.useMemo(() => new Set(checkedIds), [checkedIds]);
  const needle = keyword.trim().toLowerCase();
  const visibleRows = rows.filter(row => !needle || row.assetId.toLowerCase().includes(needle));
  const selectedRow = rows.find(row => row.assetId === selectedId) ?? null;
  const canApprove = selectedRow?.state === 'draft' && selectedRow.deleteTag !== 1;
  const allVisibleChecked = visibleRows.length > 0 && visibleRows.every(row => selectedSet.has(row.assetId));
  const limitReached = checkedIds.length >= MAX_BATCH_APPROVALS;

  const toggleChecked = (assetId: string): void => {
    setError(null);
    setNotice(null);
    if (checkedIds.includes(assetId)) {
      setCheckedIds(checkedIds.filter(id => id !== assetId));
      return;
    }
    if (checkedIds.length >= MAX_BATCH_APPROVALS) {
      setError(`单次批量审批最多选择 ${MAX_BATCH_APPROVALS} 个资产，请先取消部分已选项。`);
      return;
    }
    setCheckedIds([...checkedIds, assetId]);
  };

  const toggleAllVisible = (): void => {
    setError(null);
    setNotice(null);
    if (allVisibleChecked) {
      const visibleIds = new Set(visibleRows.map(row => row.assetId));
      setCheckedIds(checkedIds.filter(id => !visibleIds.has(id)));
      return;
    }
    const remaining = visibleRows.filter(row => !selectedSet.has(row.assetId));
    const available = MAX_BATCH_APPROVALS - checkedIds.length;
    if (available <= 0) {
      setError(`单次批量审批最多选择 ${MAX_BATCH_APPROVALS} 个资产，请先取消部分已选项。`);
      return;
    }
    const additions = remaining.slice(0, available).map(row => row.assetId);
    setCheckedIds([...checkedIds, ...additions]);
    if (additions.length < remaining.length) {
      setNotice(`单次批量审批最多选择 ${MAX_BATCH_APPROVALS} 个资产，已选择当前列表的前 ${MAX_BATCH_APPROVALS} 个。`);
    }
  };

  const approveChecked = async (): Promise<void> => {
    const targets = rows.filter(row => selectedSet.has(row.assetId));
    if (targets.length === 0) {
      return;
    }
    if (targets.length > MAX_BATCH_APPROVALS) {
      setError(`单次批量审批不能超过 ${MAX_BATCH_APPROVALS} 个资产。`);
      return;
    }
    setBatchBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await workspaceAssetsApi.approveBatch(
        targets.map(row => ({ assetId: row.assetId, assetVersion: row.assetVersion }))
      );
      const approved = res.data?.approved ?? [];
      const failed = res.data?.failed ?? [];
      setCheckedIds([]);
      await load();
      if (failed.length === 0) {
        setNotice(`已批量审批 ${approved.length} 个资产，可参与全局发布；尚未生成新的全局发布版本。`);
      } else {
        const firstFailures = failed.slice(0, 3)
          .map(item => `${item.assetId}（${item.message}）`)
          .join('；');
        setError(
          `批量审批完成：成功 ${approved.length} 个，失败 ${failed.length} 个。${firstFailures}`
          + (failed.length > 3 ? '；其余失败项请刷新后查看' : '')
        );
      }
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBatchBusy(false);
    }
  };

  return (
    <div className="semspec-panel asset-approval">
      <div className="semspec-panel__header">
        <div className="aa-head-left">
          <h3 className="semspec-panel__title"><ShieldCheck size={14} /> 资产审批</h3>
          <span className="semspec-panel__stat">{entityType} · 未审批 {total}</span>
        </div>
        <div className="aa-toolbar">
          <select
            className="aa-select"
            value={entityType}
            onChange={event => {
              setEntityType(event.target.value);
              setCheckedIds([]);
              setSelectedId(null);
            }}
            aria-label="资产类型"
          >
            {ENTITY_TYPES.map(type => <option key={type} value={type}>{type}</option>)}
          </select>
          <div className="aa-search">
            <Search size={12} className="aa-search__icon" />
            <input className="aa-search__input" value={keyword} placeholder="筛选 assetId" onChange={event => setKeyword(event.target.value)} />
          </div>
          <button className="semspec-panel__btn" onClick={() => void load()} title="刷新"><RefreshCw size={13} className={loading ? 'semspec-panel__spin' : ''} /></button>
        </div>
      </div>

      <div className="aa-flow">本页只展示未审批资产（草稿）→ 勾选后批量审批（单次最多 {MAX_BATCH_APPROVALS} 个）或单条审批 → 发布中心全局发布。审批不会自动生成 publishVersion。</div>
      {error && <div className="semspec-panel__notice semspec-panel__notice--error"><AlertCircle size={13} /><span>{error}</span></div>}
      {notice && <div className="semspec-panel__notice semspec-panel__notice--ok"><CheckCircle2 size={13} /><span>{notice}</span></div>}

      <div className="aa-batch-bar">
        <label className="aa-check">
          <input
            type="checkbox"
            checked={allVisibleChecked}
            disabled={visibleRows.length === 0 || loading || batchBusy || busyId !== null}
            onChange={toggleAllVisible}
          />
          全选当前列表（{visibleRows.length}）
        </label>
        <span className="aa-batch-bar__hint">已选 {checkedIds.length} / 单批上限 {MAX_BATCH_APPROVALS}</span>
        <button
          type="button"
          className="biz-model__btn biz-model__btn--primary"
          disabled={checkedIds.length === 0 || batchBusy || loading || busyId !== null}
          title={checkedIds.length === 0 ? '请先勾选待审批资产' : `批量审批已选的 ${checkedIds.length} 个资产`}
          onClick={() => void approveChecked()}
        >
          <CheckCircle2 size={13} /> {batchBusy ? '审批中…' : `批量审批（${checkedIds.length}）`}
        </button>
      </div>

      <div className="aa-body">
        <div className="aa-list">
          {loading && rows.length === 0 && <div className="semspec-panel__empty">加载中…</div>}
          {!loading && visibleRows.length === 0 && <div className="semspec-panel__empty">当前类型没有未审批资产；可切换类型或先在需求/建模流程中生成草稿。</div>}
          {visibleRows.map(row => {
            const checked = selectedSet.has(row.assetId);
            const checkDisabled = !checked && (batchBusy || busyId !== null || limitReached);
            return (
              <div key={row.assetId} className={`aa-row ${selectedId === row.assetId ? 'aa-row--active' : ''}`}>
                <input
                  type="checkbox"
                  className="aa-row__check"
                  checked={checked}
                  disabled={checkDisabled}
                  title={checkDisabled && limitReached ? `单次批量审批最多选择 ${MAX_BATCH_APPROVALS} 个资产` : '勾选用于批量审批'}
                  aria-label={`选择 ${row.assetId}`}
                  onChange={() => toggleChecked(row.assetId)}
                />
                <button type="button" className="aa-row__main" onClick={() => setSelectedId(row.assetId)}>
                  <span className="aa-row__title">{row.assetId}</span>
                  <span className="aa-row__meta">
                    V{row.assetVersion} · {STATE_LABEL[row.state] ?? row.state} · publishVersion {row.publishVersion ?? -1}
                  </span>
                </button>
              </div>
            );
          })}
        </div>

        <div className="aa-detail">
          {!selectedRow && <div className="semspec-panel__empty">选择左侧资产查看当前头内容</div>}
          {selectedRow && (
            <>
              <div className="aa-detail__head">
                <div>
                  <div className="aa-detail__id">{selectedRow.assetId}</div>
                  <div className="aa-detail__meta">
                    {detail ? displayName(detail, selectedRow) : '读取名称中…'} · V{selectedRow.assetVersion} · {STATE_LABEL[selectedRow.state] ?? selectedRow.state}
                  </div>
                </div>
                <div className="aa-detail__actions">
                  <button
                    type="button"
                    className="biz-model__btn biz-model__btn--primary"
                    disabled={!canApprove || busyId === selectedRow.assetId || batchBusy}
                    title={canApprove ? '审批当前草稿版本' : '只有未审批草稿需要审批'}
                    onClick={() => void approve(selectedRow)}
                  >
                    <CheckCircle2 size={13} /> 审批当前版本
                  </button>
                  <button type="button" className="biz-model__btn" onClick={() => void refreshSelected()} title="刷新详情与版本">
                    <RefreshCw size={13} /> 刷新
                  </button>
                </div>
              </div>
              <div className="aa-version-grid">
                <span>assetVersion <b>{selectedRow.assetVersion}</b></span>
                <span>state <b>{selectedRow.state}</b></span>
                <span>deleteTag <b>{selectedRow.deleteTag}</b></span>
                <span>publishVersion <b>{selectedRow.publishVersion ?? -1}</b></span>
                <span title={selectedRow.contentHash ?? ''}>contentHash <b>{(selectedRow.contentHash ?? '—').slice(0, 24)}</b></span>
              </div>
              {detailLoading && <div className="aa-detail__loading">内容加载中…</div>}
              {detail && <pre className="aa-json">{JSON.stringify({ payload: detail.payload, relations: detail.relations }, null, 2)}</pre>}
            </>
          )}
        </div>
      </div>
    </div>
  );
};

export default AssetApprovalTab;
