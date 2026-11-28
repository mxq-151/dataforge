/**
 * 数据资产面板（资产管理 → 数据资产）
 *
 * 只读「库表资源」，按需加载：
 * - 清单：GET /api/ontology/v1/assets?entityType=SourceEntity&scope=published 分页取已发布表；
 * - 详情：选中/展开某张表时再 GET /api/ontology/v1/assets?assetId=… 取 payload + 内联字段。
 *
 * 2026-11-28 起后端不再提供 /instances/load 全量实例读面：本面板不再一次性拉全部实体，
 * 也不再加载业务建模（术语/过程/域）等与库表无关的资源。
 *
 * 样式与知识库「规范词表 / 形状约束」共用 OntologyPanel.css（同一套 .ontology-panel 视觉）。
 */

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  Table2,
  Database,
  Hash,
  RefreshCw,
  Search,
  KeyRound,
  AlertCircle,
  Link2,
  Activity,
  Camera,
  ChevronDown,
  ChevronRight
} from 'lucide-react';
import { ontologyApi } from '../../api/ontology';
import type { AssetSummaryVO, AssetDetailVO, DatasetSnapshotVO } from '../../api/ontology';
import { ApiError } from '../../api';
import './OntologyPanel.css';

/** 资产生命周期态（后端 AssetSummaryVO.state）：published=在册、deleted=已删除、draft=草稿。 */
const STATUS_LABEL: Record<string, string> = {
  published: '已发布',
  deleted: '已删除',
  draft: '草稿'
};

/** 无库信息的表在树里归入的分组名。 */
const DB_UNFILED = '__unfiled__';

/** 分页参数：单页 200（后端上限 500），最多 10 页，超出显式提示截断。 */
const PAGE_SIZE = 200;
const MAX_PAGES = 10;

interface TableRow extends AssetSummaryVO {
  db: string;
  table: string;
}

/** 资产 id：table:{cluster}/{catalog}/{db}/{table}；末两段即库与表。 */
const parseTableAsset = (assetId: string): { db: string; table: string } => {
  const raw = assetId.startsWith('table:') ? assetId.slice('table:'.length) : assetId;
  const parts = raw.split('/').filter(Boolean);
  if (parts.length === 0) {
    return { db: DB_UNFILED, table: assetId };
  }
  const table = parts[parts.length - 1];
  const db = parts.length >= 2 ? parts[parts.length - 2] : DB_UNFILED;
  return { db, table };
};

const assetLeaf = (assetId: string): string => {
  const slash = assetId.lastIndexOf('/');
  return slash >= 0 ? assetId.slice(slash + 1) : assetId;
};

/** 读 payload 文本字段：null/undefined 归一为空串。 */
const asText = (payload: Record<string, unknown> | null | undefined, key: string): string => {
  const value = payload?.[key];
  return value === undefined || value === null ? '' : String(value);
};

const OntologyPanel: React.FC = () => {
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [assets, setAssets] = useState<AssetSummaryVO[]>([]);
  const [assetTotal, setAssetTotal] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState('');
  const [snapshots, setSnapshots] = useState<DatasetSnapshotVO[]>([]);
  /** 旧后端没有 GET /dataset-snapshots：降级成"只显示本次会话发布出来的数据集快照"。 */
  const [snapshotListSupported, setSnapshotListSupported] = useState(true);
  const [publishing, setPublishing] = useState(false);
  const [publishNotice, setPublishNotice] = useState<string | null>(null);

  /** 表详情缓存：只有被选中/展开的表才按需拉取。 */
  const [details, setDetails] = useState<Record<string, AssetDetailVO>>({});
  const [detailLoading, setDetailLoading] = useState<Record<string, boolean>>({});
  const [detailErrors, setDetailErrors] = useState<Record<string, string>>({});
  const detailsRef = useRef<Record<string, AssetDetailVO>>({});
  const inFlightRef = useRef<Set<string>>(new Set());

  /**
   * 数据集快照目录。这是「智能体能不能读」的唯一判据：
   * 生成管线会自己建数据集快照，但当前态变化后仍需显式发布一次，智能体才读得到。
   */
  const loadSnapshots = useCallback(async () => {
    try {
      const res = await ontologyApi.listDatasetSnapshots({ limit: 5 });
      if (res.code === 200) {
        setSnapshots(res.data ?? []);
        setSnapshotListSupported(true);
        return;
      }
      setSnapshots([]);
    } catch (error) {
      const code = error instanceof ApiError ? error.code : 0;
      // 404/405 = 后端还没部署列表接口（不影响发布按钮本身）。
      // 这种降级下不清空数据集快照列表：保留本次会话「发布」返回的那条，避免刚发布就消失。
      if (code === 404 || code === 405) {
        setSnapshotListSupported(false);
        return;
      }
      setSnapshotListSupported(true);
      setSnapshots([]);
    }
  }, []);

  /** 只读已发布的库表清单（SourceEntity），分页拉取，业务建模资源不进入本面板。 */
  const loadAssets = useCallback(async () => {
    setLoading(true);
    setErrorMessage(null);
    try {
      const collected: AssetSummaryVO[] = [];
      let total = 0;
      for (let page = 1; page <= MAX_PAGES; page += 1) {
        const res = await ontologyApi.listAssets({
          entityType: 'SourceEntity',
          scope: 'published',
          current: page,
          size: PAGE_SIZE
        });
        // /assets 返回 Result<Page>，data 是裸分页对象（不套 OntologyEnvelope）。
        const data = res.data;
        if (res.code !== 200 || !data) {
          throw new Error(`库表清单读取失败: HTTP ${res.code}`);
        }
        total = data.total ?? data.records.length;
        collected.push(...(data.records ?? []));
        if (collected.length >= total || (data.records ?? []).length === 0) {
          break;
        }
      }
      setAssets(collected);
      setAssetTotal(total);
      setSelectedId(prev => (prev && collected.some(item => item.assetId === prev) ? prev : null));
    } catch (error) {
      console.error('库表清单读取失败:', error);
      setErrorMessage(`库表清单读取失败：${error instanceof Error ? error.message : '后端不可达或未授权'}`);
      setAssets([]);
      setAssetTotal(0);
    } finally {
      setLoading(false);
    }
  }, []);

  /** 按需取单表详情；已缓存或请求中则跳过。 */
  const ensureDetail = useCallback(async (assetId: string) => {
    if (detailsRef.current[assetId] || inFlightRef.current.has(assetId)) {
      return;
    }
    inFlightRef.current.add(assetId);
    setDetailLoading(prev => ({ ...prev, [assetId]: true }));
    setDetailErrors(prev => {
      const next = { ...prev };
      delete next[assetId];
      return next;
    });
    try {
      const res = await ontologyApi.getAssetDetail(assetId);
      // 统一信封已由 api 层拆开，res.data 直接是 AssetDetailVO。
      if (res.code === 200 && res.data) {
        detailsRef.current = { ...detailsRef.current, [assetId]: res.data };
        setDetails(detailsRef.current);
      } else {
        setDetailErrors(prev => ({ ...prev, [assetId]: `详情读取失败: HTTP ${res.code}` }));
      }
    } catch (error) {
      setDetailErrors(prev => ({ ...prev, [assetId]: '详情读取失败：后端不可达或未授权' }));
    } finally {
      inFlightRef.current.delete(assetId);
      setDetailLoading(prev => {
        const next = { ...prev };
        delete next[assetId];
        return next;
      });
    }
  }, []);

  useEffect(() => {
    loadAssets();
    loadSnapshots();
  }, [loadAssets, loadSnapshots]);

  /**
   * 发布数据集快照：把当前态固化成不可变数据集快照（purpose=manual）。
   *
   * 直连播种绕过生成管线，不会留下 generation 记录；req-dataset 只认
   * 「succeeded generation + snapshotId」或显式 snapshotId，所以这里是
   * 「面板看得到 → 智能体读得到」之间的那一步。
   */
  const handlePublish = async () => {
    setPublishing(true);
    setPublishNotice(null);
    setErrorMessage(null);
    try {
      const res = await ontologyApi.createDatasetSnapshot({});
      const vo = res.data;
      if (res.code === 200 && vo) {
        setPublishNotice(
          `已发布数据集快照 ${vo.snapshotId}（${vo.entityCount ?? 0} 个实体，实例版本 v${vo.instanceVersion ?? '-'}）`
        );
        setSnapshots(prev => [vo, ...prev.filter(item => item.snapshotId !== vo.snapshotId)].slice(0, 5));
        await loadSnapshots();
      } else {
        setErrorMessage(`发布失败: HTTP ${res.code}`);
      }
    } catch (error) {
      console.error('发布失败:', error);
      setErrorMessage(`发布失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setPublishing(false);
    }
  };

  const copySnapshotId = async (snapshotId: string) => {
    try {
      await navigator.clipboard.writeText(snapshotId);
      setPublishNotice(`已复制 snapshotId：${snapshotId}`);
    } catch {
      setPublishNotice(`snapshotId：${snapshotId}`);
    }
  };

  // ---------- 派生结构 ----------
  const tableRows = useMemo<TableRow[]>(
    () =>
      assets
        .map(asset => ({ ...asset, ...parseTableAsset(asset.assetId) }))
        .sort((a, b) =>
          a.db === b.db ? a.table.localeCompare(b.table) : a.db.localeCompare(b.db)
        ),
    [assets]
  );

  const tablesByDb = useMemo(() => {
    const map = new Map<string, TableRow[]>();
    tableRows.forEach(row => {
      if (!map.has(row.db)) {
        map.set(row.db, []);
      }
      map.get(row.db)!.push(row);
    });
    return map;
  }, [tableRows]);

  const dbNames = useMemo(() => [...tablesByDb.keys()], [tablesByDb]);

  const selectedAsset = useMemo(
    () => tableRows.find(row => row.assetId === selectedId) ?? null,
    [tableRows, selectedId]
  );

  /** 字段被选中时，父表详情一定已加载（字段列表就来自该详情）。 */
  const selectedField = useMemo(() => {
    if (selectedId) {
      const parentId = selectedId.substring(0, selectedId.lastIndexOf('/'));
      const parent = details[parentId];
      const hit = parent?.fields?.find(field => field.assetId === selectedId);
      if (hit) {
        return hit;
      }
    }
    return null;
  }, [selectedId, details]);

  const selectedTableId = selectedAsset?.assetId
    ?? (selectedField ? selectedField.assetId.substring(0, selectedField.assetId.lastIndexOf('/')) : null);
  const selectedDetail = selectedTableId ? details[selectedTableId] : undefined;
  const selectedTableFields = selectedDetail?.fields ?? [];

  const keyword = search.trim().toLowerCase();
  const visibleTables = useMemo(
    () =>
      keyword
        ? tableRows.filter(row =>
            row.table.toLowerCase().includes(keyword) ||
            row.db.toLowerCase().includes(keyword) ||
            row.assetId.toLowerCase().includes(keyword))
        : tableRows,
    [tableRows, keyword]
  );

  const toggleExpanded = (assetId: string) => {
    setExpandedIds(prev => {
      const next = new Set(prev);
      if (next.has(assetId)) {
        next.delete(assetId);
      } else {
        next.add(assetId);
      }
      return next;
    });
    void ensureDetail(assetId);
  };

  const selectTable = (assetId: string) => {
    setSelectedId(assetId);
    void ensureDetail(assetId);
  };

  const relList = (relations: Record<string, string | string[]> | null | undefined, relation: string): string[] => {
    if (!relations) {
      return [];
    }
    const value = relations[relation];
    if (Array.isArray(value)) {
      return value;
    }
    return value ? [String(value)] : [];
  };

  /** 字段级外键映射（payload.referencedTable / referencedColumn，播种器由列注释推断）。 */
  const fkOf = (payload: Record<string, unknown> | null | undefined): { table: string; column: string } | null => {
    const table = asText(payload, 'referencedTable');
    if (!table) {
      return null;
    }
    return { table, column: asText(payload, 'referencedColumn') };
  };

  /** 表级主键列（payload.pkColumns，来自 DSGen 建表脚本的 primary key 约束）。 */
  const pkColumnsOf = (payload: Record<string, unknown> | null | undefined): string[] => {
    const value = payload?.pkColumns;
    return Array.isArray(value) ? value.map(String) : [];
  };

  const findTableRow = useCallback(
    (tableName: string): TableRow | null =>
      tableRows.find(row => row.table.toLowerCase() === tableName.toLowerCase()) ?? null,
    [tableRows]
  );

  const jumpToTable = useCallback(
    (tableName: string) => {
      const target = findTableRow(tableName);
      if (target) {
        selectTable(target.assetId);
        setExpandedIds(prev => new Set(prev).add(target.assetId));
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [findTableRow]
  );

  const latestSnapshot = snapshots[0] ?? null;
  const formatSnapshotTime = (value: string | null | undefined): string => {
    if (!value) {
      return '';
    }
    const at = new Date(value);
    if (Number.isNaN(at.getTime())) {
      return value;
    }
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
  };

  const detailError = selectedTableId ? detailErrors[selectedTableId] : undefined;
  const isDetailLoading = selectedTableId ? !!detailLoading[selectedTableId] : false;

  return (
    <div className="ontology-panel">
      <div className="ontology-panel__release">
        <span
          className="ontology-panel__release-item"
          title="按需读取已发布的库表资源（SourceEntity），业务建模资源不在本页加载"
        >
          <Activity size={12} />
          已发布库表 {assets.length}
          {assetTotal > assets.length ? ` / ${assetTotal}` : ''} 张
        </span>
        {latestSnapshot ? (
          <button
            className="ontology-panel__release-item ontology-panel__release-item--snapshot"
            onClick={() => copySnapshotId(latestSnapshot.snapshotId)}
            title={`点击复制 snapshotId（智能体侧用 --snapshot ${latestSnapshot.snapshotId}）`}
          >
            <Camera size={12} />
            最近数据集快照 {latestSnapshot.snapshotId.slice(0, 13)}… · {latestSnapshot.entityCount ?? 0} 实体
            {formatSnapshotTime(latestSnapshot.createdAt) && ` · ${formatSnapshotTime(latestSnapshot.createdAt)}`}
          </button>
        ) : (
          <span
            className="ontology-panel__release-item ontology-panel__release-item--missing"
            title={
              snapshotListSupported
                ? '还没有发布过数据集快照：智能体只能读数据集快照，点右侧「发布数据集快照」固化当前态'
                : '后端未提供数据集快照列表接口（需升级 dataforge-server），此状态下仍可直接发布'
            }
          >
            <Camera size={12} />
            无发布数据集快照，智能体读不到（需先发布）
          </span>
        )}
        <span className="ontology-panel__release-spacer" />
        <button
          className="ontology-panel__btn"
          onClick={() => {
            loadAssets();
            loadSnapshots();
          }}
          disabled={loading}
          title="刷新库表清单与数据集快照"
        >
          <RefreshCw size={13} className={loading ? 'ontology-panel__spin' : ''} />
        </button>
        <button
          className="ontology-panel__btn ontology-panel__btn--primary"
          onClick={handlePublish}
          disabled={publishing || assets.length === 0}
          title={
            assets.length === 0
              ? '当前没有已发布库表，先导入或触发生成'
              : '把当前态固化成不可变数据集快照，供 req-dataset 只读（不改动实体）'
          }
        >
          <Camera size={13} />
          {publishing ? '发布中...' : '发布数据集快照'}
        </button>
      </div>

      {publishNotice && (
        <div className="ontology-panel__notice ontology-panel__notice--ok">
          <Camera size={13} />
          <span>{publishNotice}</span>
        </div>
      )}

      {errorMessage && (
        <div className="ontology-panel__notice ontology-panel__notice--error">
          <AlertCircle size={13} />
          <span>{errorMessage}</span>
        </div>
      )}

      {assetTotal > assets.length && (
        <div className="ontology-panel__notice ontology-panel__notice--warn">
          <AlertCircle size={13} />
          <span>库表共 {assetTotal} 张，本次只加载前 {assets.length} 张；请用搜索或缩小范围后再查看</span>
        </div>
      )}

      <div className="ontology-panel__content">
        <div className="ontology-panel__tree">
          <div className="ontology-panel__search">
            <Search size={13} className="ontology-panel__search-icon" />
            <input
              type="text"
              placeholder="搜索库 / 表..."
              value={search}
              onChange={e => setSearch(e.target.value)}
              className="ontology-panel__search-input"
            />
          </div>
          <div className="ontology-panel__tree-body">
            {loading && <div className="ontology-panel__empty">加载中...</div>}
            {!loading && tableRows.length === 0 && (
              <div className="ontology-panel__empty">暂无已发布库表</div>
            )}
            {!loading && tableRows.length > 0 && visibleTables.length === 0 && (
              <div className="ontology-panel__empty">没有匹配「{search.trim()}」的库表</div>
            )}
            {!loading && visibleTables.length > 0 && (
              <div className="ontology-panel__asset-group">
                <div className="ontology-panel__group-title">库表 · {visibleTables.length}</div>
                {dbNames.map(db => {
                  const dbTables = tablesByDb.get(db) || [];
                  const visibleDbTables = keyword
                    ? dbTables.filter(row => visibleTables.some(item => item.assetId === row.assetId))
                    : dbTables;
                  if (visibleDbTables.length === 0) {
                    return null;
                  }
                  const dbLabel = db === DB_UNFILED ? '未分库' : db;
                  const dbCollapsed = expandedIds.has(`db:${db}`) && !keyword;
                  return (
                    <div key={db} className="ontology-panel__req-group">
                      <div
                        className="ontology-panel__group-subtitle"
                        onClick={() => {
                          setExpandedIds(prev => {
                            const next = new Set(prev);
                            const key = `db:${db}`;
                            if (next.has(key)) {
                              next.delete(key);
                            } else {
                              next.add(key);
                            }
                            return next;
                          });
                        }}
                        title={`点击${dbCollapsed ? '展开' : '折叠'}数据库 ${dbLabel}`}
                      >
                        <Database size={11} className="ontology-panel__icon ontology-panel__icon--muted" />
                        <span className="ontology-panel__node-label">{dbLabel}</span>
                        <span className="ontology-panel__count">{visibleDbTables.length}</span>
                      </div>
                      {!dbCollapsed &&
                        visibleDbTables.map(table => {
                          const detail = details[table.assetId];
                          const tableExpanded = keyword ? false : expandedIds.has(table.assetId);
                          const fields = detail?.fields ?? [];
                          const className = `ontology-panel__node ontology-panel__node--table ${selectedId === table.assetId ? 'ontology-panel__node--active' : ''}`;
                          return (
                            <div key={table.assetId} className="ontology-panel__table-branch">
                              <div
                                className={className}
                                onClick={() => selectTable(table.assetId)}
                                title={table.db === DB_UNFILED ? table.table : `${table.db}.${table.table}`}
                              >
                                <button
                                  type="button"
                                  className="ontology-panel__caret"
                                  aria-label={tableExpanded ? '折叠字段' : '展开字段'}
                                  aria-expanded={tableExpanded}
                                  disabled={!!keyword}
                                  title={keyword ? '搜索时先清空搜索再展开字段' : `${tableExpanded ? '折叠' : '展开'} ${table.table} 的字段`}
                                  onClick={event => {
                                    event.stopPropagation();
                                    toggleExpanded(table.assetId);
                                  }}
                                >
                                  {tableExpanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                                </button>
                                <Table2 size={12} className="ontology-panel__icon" />
                                <span className="ontology-panel__node-label">{table.table}</span>
                                {detail && <span className="ontology-panel__count">{fields.length}</span>}
                              </div>
                              {tableExpanded && (
                                detailLoading[table.assetId] ? (
                                  <div className="ontology-panel__node ontology-panel__node--field ontology-panel__icon--muted">
                                    字段加载中...
                                  </div>
                                ) : detailErrors[table.assetId] ? (
                                  <div className="ontology-panel__node ontology-panel__node--field">
                                    {detailErrors[table.assetId]}
                                  </div>
                                ) : (
                                  fields.map(field => (
                                    <div
                                      key={field.assetId}
                                      className={`ontology-panel__node ontology-panel__node--field ${selectedId === field.assetId ? 'ontology-panel__node--active' : ''}`}
                                      onClick={() => setSelectedId(field.assetId)}
                                    >
                                      <Hash size={11} className="ontology-panel__icon ontology-panel__icon--muted" />
                                      <span className="ontology-panel__node-label">{assetLeaf(field.assetId)}</span>
                                      <span className="ontology-panel__type">{asText(field.payload, 'type')}</span>
                                    </div>
                                  ))
                                )
                              )}
                            </div>
                          );
                        })}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        <div className="ontology-panel__detail">
          {!selectedAsset && !selectedField && (
            <div className="ontology-panel__detail-empty">从左侧选择表 / 字段查看本体详情</div>
          )}

          {selectedAsset && (
            <div className="ontology-panel__detail-body">
              <h3 className="ontology-panel__detail-title">
                <Table2 size={15} />
                {selectedAsset.table}
              </h3>
              {isDetailLoading && !selectedDetail && (
                <div className="ontology-panel__empty">详情加载中...</div>
              )}
              {detailError && !selectedDetail && (
                <div className="ontology-panel__notice ontology-panel__notice--error">
                  <AlertCircle size={13} />
                  <span>{detailError}</span>
                </div>
              )}
              {selectedDetail && (
                <>
                  <div className="ontology-panel__badges">
                    <span className={`ontology-panel__badge ontology-panel__badge--status-${selectedDetail.state}`}>
                      {STATUS_LABEL[selectedDetail.state] || selectedDetail.state}
                    </span>
                    <span className={`ontology-panel__badge ${asText(selectedDetail.payload, 'tableKind') === 'fact' ? 'ontology-panel__badge--fact' : 'ontology-panel__badge--dim'}`}>
                      {asText(selectedDetail.payload, 'tableKind') === 'fact' ? '事实表' : '维度表'}
                    </span>
                    <span className="ontology-panel__badge">{asText(selectedDetail.payload, 'db') || selectedAsset.db}</span>
                    <span className="ontology-panel__badge">版本 v{selectedDetail.versionNo}</span>
                    {pkColumnsOf(selectedDetail.payload).length > 0 && (
                      <span
                        className="ontology-panel__badge ontology-panel__badge--pk"
                        title="来自 DSGen 建表脚本（tpcds.sql）的 primary key 约束"
                      >
                        <KeyRound size={10} />
                        主键 {pkColumnsOf(selectedDetail.payload).join(', ')}
                      </span>
                    )}
                  </div>
                  {asText(selectedDetail.payload, 'comment') && (
                    <p className="ontology-panel__description">{asText(selectedDetail.payload, 'comment')}</p>
                  )}
                  {relList(selectedDetail.relations, 'refersTo').length > 0 && (
                    <>
                      <div className="ontology-panel__section-title">
                        <Link2 size={11} /> 引用维表（refersTo）
                      </div>
                      <div className="ontology-panel__chips">
                        {relList(selectedDetail.relations, 'refersTo').map(targetId => {
                          const target = tableRows.find(row => row.assetId === targetId);
                          const targetName = target ? target.table : assetLeaf(targetId);
                          const fkMaps = selectedTableFields
                            .map(field => ({
                              name: assetLeaf(field.assetId),
                              fk: fkOf(field.payload)
                            }))
                            .filter(item => item.fk && item.fk.table === targetName.toLowerCase())
                            .map(item => `${item.name} → ${item.fk!.column || '?'}`);
                          return (
                            <button
                              key={targetId}
                              className="ontology-panel__chip"
                              onClick={() => {
                                if (target) {
                                  selectTable(target.assetId);
                                }
                              }}
                              title={fkMaps.length > 0 ? `外键：${fkMaps.join(', ')}` : targetId}
                            >
                              <Table2 size={11} />
                              {targetName}
                            </button>
                          );
                        })}
                      </div>
                    </>
                  )}
                  <div className="ontology-panel__section-title">字段（{selectedTableFields.length}）</div>
                  <table className="ontology-panel__columns">
                    <thead>
                      <tr>
                        <th>#</th>
                        <th>字段</th>
                        <th>类型</th>
                        <th>外键</th>
                        <th>说明</th>
                      </tr>
                    </thead>
                    <tbody>
                      {selectedTableFields.map(field => {
                        const fk = fkOf(field.payload);
                        const fkTarget = fk ? findTableRow(fk.table) : null;
                        const fkLabel = fk ? (fkTarget?.table || fk.table) : '';
                        return (
                          <tr key={field.assetId} onClick={() => setSelectedId(field.assetId)}>
                            <td className="ontology-panel__td-ordinal">{asText(field.payload, 'ordinal')}</td>
                            <td>
                              {asText(field.payload, 'isPrimaryKey') === 'true' && (
                                <KeyRound size={10} className="ontology-panel__pk" />
                              )}
                              {assetLeaf(field.assetId)}
                            </td>
                            <td className="ontology-panel__td-type">{asText(field.payload, 'type')}</td>
                            <td className="ontology-panel__td-fk">
                              {fk ? (
                                <button
                                  className="ontology-panel__fk-link"
                                  onClick={e => {
                                    e.stopPropagation();
                                    jumpToTable(fk.table);
                                  }}
                                  title={fk.column
                                    ? `外键 → ${fkLabel}.${fk.column}，点击跳转`
                                    : `外键 → ${fkLabel}（目标列未知），点击跳转`}
                                >
                                  <Link2 size={10} />
                                  {fkLabel}{fk.column ? `.${fk.column}` : ''}
                                </button>
                              ) : (
                                <span className="ontology-panel__td-none">—</span>
                              )}
                            </td>
                            <td className="ontology-panel__td-comment">{asText(field.payload, 'comment')}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </>
              )}
            </div>
          )}

          {selectedField && (
            <div className="ontology-panel__detail-body">
              <h3 className="ontology-panel__detail-title">
                <Hash size={15} />
                {assetLeaf(selectedField.assetId)}
              </h3>
              <div className="ontology-panel__badges">
                <span className={`ontology-panel__badge ontology-panel__badge--status-${selectedField.state}`}>
                  {STATUS_LABEL[selectedField.state] || selectedField.state}
                </span>
                <span className="ontology-panel__badge ontology-panel__badge--type">{asText(selectedField.payload, 'type')}</span>
                {asText(selectedField.payload, 'isPrimaryKey') === 'true' && (
                  <span className="ontology-panel__badge ontology-panel__badge--pk">主键</span>
                )}
                {fkOf(selectedField.payload) && (
                  <span className="ontology-panel__badge ontology-panel__badge--fk">
                    <Link2 size={10} />
                    外键
                  </span>
                )}
                <span className="ontology-panel__badge">序号 {asText(selectedField.payload, 'ordinal')}</span>
              </div>
              {asText(selectedField.payload, 'comment') && (
                <p className="ontology-panel__description">{asText(selectedField.payload, 'comment')}</p>
              )}
              {fkOf(selectedField.payload) && (
                <>
                  <div className="ontology-panel__section-title">
                    <Link2 size={11} /> 外键引用（join 键映射）
                  </div>
                  <div className="ontology-panel__chips">
                    {(() => {
                      const fk = fkOf(selectedField.payload)!;
                      const target = findTableRow(fk.table);
                      return (
                        <button
                          className="ontology-panel__chip"
                          onClick={() => jumpToTable(fk.table)}
                          title={fk.column
                            ? `${fk.table}.${fk.column}，点击跳转到被引用表`
                            : `${fk.table}，点击跳转到被引用表`}
                        >
                          <Table2 size={11} />
                          {target?.table || fk.table}
                          {fk.column ? `.${fk.column}` : ''}
                        </button>
                      );
                    })()}
                  </div>
                </>
              )}
              <div className="ontology-panel__section-title">所属表</div>
              <div className="ontology-panel__chips">
                {(() => {
                  const parentId = selectedField.assetId.substring(0, selectedField.assetId.lastIndexOf('/'));
                  const parent = tableRows.find(row => row.assetId === parentId);
                  return (
                    <button className="ontology-panel__chip" onClick={() => selectTable(parentId)}>
                      <Table2 size={11} />
                      {parent?.table || assetLeaf(parentId)}
                    </button>
                  );
                })()}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default OntologyPanel;
