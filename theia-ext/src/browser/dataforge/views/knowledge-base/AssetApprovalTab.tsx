/**
 * 资产审批工作区：查看当前头（含草稿）、审批指定版本、删除已审批资产。
 * 这里的“已审批”只表示可进入全局发布候选，不代表已经发布。
 */
import React from 'react';
import { AlertCircle, CheckCircle2, RefreshCw, Search, ShieldCheck, Trash2 } from 'lucide-react';
import { ApiError } from '../../api';
import { workspaceAssetsApi } from '../../api/workspaceAssets';
import type { WorkspaceAssetDetail, WorkspaceAssetSummary } from '../../api/workspaceAssets';
import '../asset-catalog/OntologyPanel.css';
import './AssetApprovalTab.css';

const ENTITY_TYPES = [
  'BusinessEntity',
  'BusinessRelation',
  'BusinessTerm',
  'BusinessDomain',
  'Metric',
  'CleaningRule',
  'CleaningVersion',
  'QualityRule',
  'DeliveryObject',
  'AcceptanceItem'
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
  const [includeDeleted, setIncludeDeleted] = React.useState(false);
  const [keyword, setKeyword] = React.useState('');
  const [rows, setRows] = React.useState<WorkspaceAssetSummary[]>([]);
  const [total, setTotal] = React.useState(0);
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [detail, setDetail] = React.useState<WorkspaceAssetDetail | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [detailLoading, setDetailLoading] = React.useState(false);
  const [busyId, setBusyId] = React.useState<string | null>(null);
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
        const res = await workspaceAssetsApi.list({ entityType, includeDeleted, offset, limit: 200 });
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
      setSelectedId(prev => prev && all.some(row => row.assetId === prev) ? prev : all[0]?.assetId ?? null);
    } catch (err) {
      setRows([]);
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, [entityType, includeDeleted]);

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
    if (!selectedId) {
      return;
    }
    const res = await workspaceAssetsApi.detail(selectedId);
    setDetail(res.data);
    await load();
  };

  const approve = async (row: WorkspaceAssetSummary): Promise<void> => {
    setBusyId(row.assetId);
    setError(null);
    setNotice(null);
    try {
      const res = await workspaceAssetsApi.approve(row.assetId, row.assetVersion);
      setNotice(`${row.assetId} V${res.data.assetVersion} 已审批，可参与全局发布预检；尚未生成新的全局发布版本。`);
      await refreshSelected();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (row: WorkspaceAssetSummary): Promise<void> => {
    if (!window.confirm(`确认删除资产 ${row.assetId}？将写入墓碑，不物理删除历史。`)) {
      return;
    }
    setBusyId(row.assetId);
    setError(null);
    setNotice(null);
    try {
      await workspaceAssetsApi.remove(row.assetId, row.assetVersion);
      setNotice(`${row.assetId} 已写入删除墓碑；全局发布后才会从发布快照移除。`);
      setSelectedId(null);
      await load();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusyId(null);
    }
  };

  const needle = keyword.trim().toLowerCase();
  const visibleRows = rows.filter(row => !needle || row.assetId.toLowerCase().includes(needle));
  const selectedRow = rows.find(row => row.assetId === selectedId) ?? null;
  const canApprove = selectedRow?.state === 'draft' && selectedRow.deleteTag !== 1;
  const canDelete = selectedRow?.state === 'published' && selectedRow.deleteTag !== 1;

  return (
    <div className="ontology-panel asset-approval">
      <div className="ontology-panel__header">
        <div className="entity-relation__header-left">
          <h3 className="ontology-panel__title"><ShieldCheck size={14} /> 资产审批</h3>
          <span className="ontology-panel__stat">{entityType} · {total}</span>
        </div>
        <div className="entity-relation__header-right">
          <select className="entity-relation__select" value={entityType} onChange={event => setEntityType(event.target.value)} aria-label="资产类型">
            {ENTITY_TYPES.map(type => <option key={type} value={type}>{type}</option>)}
          </select>
          <div className="entity-relation__search">
            <Search size={12} className="entity-relation__search-icon" />
            <input className="entity-relation__search-input" value={keyword} placeholder="筛选 assetId" onChange={event => setKeyword(event.target.value)} />
          </div>
          <label className="aa-check">
            <input type="checkbox" checked={includeDeleted} onChange={event => setIncludeDeleted(event.target.checked)} />
            含墓碑
          </label>
          <button className="ontology-panel__btn" onClick={() => void load()} title="刷新"><RefreshCw size={13} className={loading ? 'ontology-panel__spin' : ''} /></button>
        </div>
      </div>

      <div className="aa-flow">草稿编辑 → 当前版本审批（state=published）→ 发布中心 precheck → 全局发布。审批不会自动生成 publishVersion。</div>
      {error && <div className="ontology-panel__notice ontology-panel__notice--error"><AlertCircle size={13} /><span>{error}</span></div>}
      {notice && <div className="ontology-panel__notice ontology-panel__notice--ok"><CheckCircle2 size={13} /><span>{notice}</span></div>}

      <div className="aa-body">
        <div className="aa-list">
          {loading && rows.length === 0 && <div className="ontology-panel__empty">加载中…</div>}
          {!loading && visibleRows.length === 0 && <div className="ontology-panel__empty">当前类型没有资产；可切换类型或先在需求/建模流程中生成草稿。</div>}
          {visibleRows.map(row => (
            <button
              type="button"
              key={row.assetId}
              className={`aa-row ${selectedId === row.assetId ? 'aa-row--active' : ''}`}
              onClick={() => setSelectedId(row.assetId)}
            >
              <span className="aa-row__title">{row.assetId}</span>
              <span className="aa-row__meta">
                V{row.assetVersion} · {STATE_LABEL[row.state] ?? row.state} · publishVersion {row.publishVersion ?? -1}
                {row.deleteTag === 1 ? ' · 墓碑' : ''}
              </span>
            </button>
          ))}
        </div>

        <div className="aa-detail">
          {!selectedRow && <div className="ontology-panel__empty">选择左侧资产查看当前头内容</div>}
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
                    disabled={!canApprove || busyId === selectedRow.assetId}
                    title={canApprove ? '审批当前草稿版本' : '只有草稿需要审批'}
                    onClick={() => void approve(selectedRow)}
                  >
                    <CheckCircle2 size={13} /> 审批当前版本
                  </button>
                  <button
                    type="button"
                    className="biz-model__btn biz-model__btn--danger"
                    disabled={!canDelete || busyId === selectedRow.assetId}
                    title={canDelete ? '删除已审批资产（写墓碑）' : '只有已审批且未删除资产可删除'}
                    onClick={() => void remove(selectedRow)}
                  >
                    <Trash2 size={13} /> 删除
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
