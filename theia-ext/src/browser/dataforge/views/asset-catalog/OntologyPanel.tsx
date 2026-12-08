/**
 * 数据资产面板（资产管理 → 数据资产）
 *
 * 只读「库表资源」，清单一次拉全、详情本地组装：
 * - 清单：GET /api/ontology/v2/releases/assets?entityType=SourceEntity 分页取发布版表，
 *   includePayload=true 内容（{ payload, relations }）随行带回；
 * - 字段：同一接口 entityType=SourceField 取发布版全部字段资产，按父表 assetId
 *   （table:{cluster}/{db}/{table}/{column} → 父段）本地分组内联到表详情——新读面
 *   不再提供按 assetId 的单表详情，字段内联由前端拼装；
 * - 发布状态：GET /api/ontology/v2/releases/current 展示当前发布版（只读）；
 *   发布动作已移至知识库「发布历史」页签，本面板不再提供发布入口。
 *
 * 2026-12 起旧 /api/ontology/v2/assets 清单/详情读面已下线，本面板整体切换到
 * /releases/assets 偏移分页读面（collectPublishedAssets 累加，超页数上限显式提示）。
 *
 * 样式与知识库「规范词表 / 形状约束」共用 OntologyPanel.css（同一套 .ontology-panel 视觉）。
 */

import React, { useState, useEffect, useCallback, useMemo } from 'react';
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
  ChevronDown,
  ChevronRight
} from 'lucide-react';
import { ontologyApi } from '../../api/ontology';
import type { AssetDetailVO, AssetFieldVO, PublishedAssetVO, PublishVersionVO } from '../../api/ontology';
import { ApiError } from '../../api';
import { contentOf, collectPublishedAssets, parentTableId } from './ontologyAssetModel';
import './OntologyPanel.css';

/** 资产生命周期态（发布版只含已发布资产，固定 published）。 */
const STATUS_LABEL: Record<string, string> = {
  published: '已发布',
  deleted: '已删除',
  draft: '草稿'
};

/** 无库信息的表在树里归入的分组名。 */
const DB_UNFILED = '__unfiled__';

/** 分页参数：单页 100（/releases/assets 后端上限）；表最多 10 页，字段最多 50 页，超出显式提示截断。 */
const PAGE_SIZE = 100;
const MAX_PAGES = 10;
const FIELDS_MAX_PAGES = 50;

interface TableRow extends PublishedAssetVO {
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

/** 文本数组兼容：后端可能给数组、单值或缺失。 */
const toTextList = (value: unknown): string[] => {
  if (Array.isArray(value)) {
    return value.map(String);
  }
  return value === null || value === undefined || value === '' ? [] : [String(value)];
};

/**
 * 表级外键声明：payload.foreignKeys（v2 机器资产按 table_constraint_metadata 落库）。
 * 每条含 fields / refTable / refFields，复合键两端列序一一对应。
 */
interface ForeignKeyRef {
  fields: string[];
  refTable: string;
  refFields: string[];
}

const foreignKeysOf = (payload: Record<string, unknown> | null | undefined): ForeignKeyRef[] => {
  const value = payload?.foreignKeys;
  if (!Array.isArray(value)) {
    return [];
  }
  const out: ForeignKeyRef[] = [];
  for (const item of value) {
    const record = (item ?? {}) as Record<string, unknown>;
    const refTable = asText(record, 'refTable');
    if (!refTable) {
      continue;
    }
    out.push({ fields: toTextList(record.fields), refTable, refFields: toTextList(record.refFields) });
  }
  return out;
};

/**
 * 字段级外键映射：优先读字段 payload 的 referencedTable / referencedColumn（v2 机器资产
 * 按列摊平写入）；老资产没有这两个键时回落到表级 foreignKeys——按 fields 匹配本列，
 * refFields 同序取被引用列。
 */
const fkOf = (
  payload: Record<string, unknown> | null | undefined,
  tablePayload?: Record<string, unknown> | null
): { table: string; column: string } | null => {
  const table = asText(payload, 'referencedTable');
  if (table) {
    return { table, column: asText(payload, 'referencedColumn') };
  }
  const columnName = asText(payload, 'column') || asText(payload, 'name');
  if (!columnName || !tablePayload) {
    return null;
  }
  for (const fk of foreignKeysOf(tablePayload)) {
    const index = fk.fields.findIndex(field => field.toLowerCase() === columnName.toLowerCase());
    if (index >= 0) {
      return { table: fk.refTable, column: fk.refFields[index] ?? '' };
    }
  }
  return null;
};

/** 表级主键列：v2 落 keyFields，旧读面用 pkColumns（两者同源同值，优先保留旧键）。 */
const pkColumnsOf = (payload: Record<string, unknown> | null | undefined): string[] => {
  const value = payload?.pkColumns ?? payload?.keyFields;
  return Array.isArray(value) ? value.map(String) : [];
};

/** 字段序号（payload.ordinal），缺失排最后；用于字段列表按建表列序展示。 */
const ordinalOf = (payload: Record<string, unknown> | null | undefined): number => {
  const value = payload?.ordinal;
  const num = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(num) ? num : Number.MAX_SAFE_INTEGER;
};

/**
 * 发布版表 + 字段清单 → 表详情（AssetDetailVO 形态，替代旧按 assetId 的单表详情接口）：
 * 字段资产按父表 assetId（table:{cluster}/{db}/{table}/{column} → 前 4 段）分组内联，
 * 先按 payload.ordinal 排序再分组，保证字段表按建表列序展示。
 */
const buildDetails = (
  tables: PublishedAssetVO[],
  fields: PublishedAssetVO[]
): Record<string, AssetDetailVO> => {
  const sortedFields = [...fields].sort(
    (a, b) =>
      ordinalOf(a.payload as Record<string, unknown>) - ordinalOf(b.payload as Record<string, unknown>) ||
      a.assetId.localeCompare(b.assetId)
  );
  const byTable = new Map<string, AssetFieldVO[]>();
  for (const field of sortedFields) {
    const parentId = parentTableId(field.assetId);
    // parentId 等于自身说明是表资产本身（4 段 body），非字段引用，跳过。
    if (!parentId || parentId === field.assetId) {
      continue;
    }
    const list = byTable.get(parentId) ?? [];
    list.push({
      assetId: field.assetId,
      entityType: field.entityType,
      assetVersion: field.assetVersion,
      state: 'published',
      contentHash: field.contentHash,
      payload: field.payload ?? {}
    });
    byTable.set(parentId, list);
  }
  const out: Record<string, AssetDetailVO> = {};
  for (const table of tables) {
    out[table.assetId] = {
      assetId: table.assetId,
      entityType: table.entityType,
      assetVersion: table.assetVersion,
      state: 'published',
      contentHash: table.contentHash,
      deleteTag: 0,
      publishVersion: null,
      payload: table.payload ?? {},
      relations: null,
      fields: byTable.get(table.assetId) ?? []
    };
  }
  return out;
};

const OntologyPanel: React.FC = () => {
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [assets, setAssets] = useState<PublishedAssetVO[]>([]);
  const [assetTotal, setAssetTotal] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState('');
  /** 当前发布版（v2 publish/current）；智能体读面的版本口径，只读展示。 */
  const [publishState, setPublishState] = useState<PublishVersionVO | null>(null);

  /** 表详情（payload/relations + 内联字段）：清单加载后本地组装，展开/选中即时可读。 */
  const [details, setDetails] = useState<Record<string, AssetDetailVO>>({});
  /** 字段清单超过页数上限时提示（被截断的字段所在表展开后看不到字段）。 */
  const [fieldsTruncated, setFieldsTruncated] = useState(false);

  /** 当前发布版：这是「智能体能不能读」的唯一判据；没有发布版时清单为空。 */
  const loadPublishState = useCallback(async () => {
    try {
      const res = await ontologyApi.getPublishCurrent();
      if (res.code === 200 && res.data) {
        setPublishState(res.data);
      } else {
        setPublishState(null);
      }
    } catch (error) {
      const code = error instanceof ApiError ? error.code : 0;
      // 404 = 还没有任何成功发布版本；这不是面板错误，保持「未发布」提示即可。
      if (code !== 404) {
        console.warn('发布状态读取失败:', error);
      }
      setPublishState(null);
    }
  }, []);

  /** 只读已发布的库表（SourceEntity）与字段（SourceField），offset 分页累加；字段失败降级为无字段。 */
  const loadAssets = useCallback(async () => {
    setLoading(true);
    setErrorMessage(null);
    setFieldsTruncated(false);
    try {
      const fetchType = (entityType: string, failLabel: string, maxPages: number) =>
        collectPublishedAssets<PublishedAssetVO>(async (offset, limit) => {
          const res = await ontologyApi.listPublishedAssets({
            entityType,
            offset,
            limit,
            includePayload: true
          });
          if (res.code !== 200 || !res.data) {
            throw new Error(`${failLabel}读取失败: HTTP ${res.code}`);
          }
          return { assets: res.data.assets ?? [], total: res.data.total ?? 0 };
        }, { pageSize: PAGE_SIZE, maxPages });

      const [tables, fields] = await Promise.all([
        fetchType('SourceEntity', '库表清单', MAX_PAGES),
        fetchType('SourceField', '字段清单', FIELDS_MAX_PAGES).catch(error => {
          // 字段清单失败不阻断表清单：表仍可浏览，展开看不到字段。
          console.warn('字段清单读取失败（表清单不受影响）:', error);
          return { rows: [] as PublishedAssetVO[], total: 0, truncated: false };
        })
      ]);
      setAssets(tables.rows);
      setAssetTotal(tables.total);
      setFieldsTruncated(fields.truncated);
      setDetails(buildDetails(tables.rows, fields.rows));
      setSelectedId(prev => (prev && tables.rows.some(item => item.assetId === prev) ? prev : null));
    } catch (error) {
      console.error('库表清单读取失败:', error);
      setErrorMessage(`库表清单读取失败：${error instanceof Error ? error.message : '后端不可达或未授权'}`);
      setAssets([]);
      setAssetTotal(0);
      setDetails({});
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAssets();
    loadPublishState();
  }, [loadAssets, loadPublishState]);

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

  const tablesByDb = useMemo(() => {    const map = new Map<string, TableRow[]>();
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

  /**
   * 内容根解包：后端 assets 的 payload 存在两种形态——
   * 播种器/通用写路径可能是属性包直接在根上，资产写接口（drafts/commit）则是
   * `{ payload: {...}, relations: {...} }` 包一层。contentOf 两种都兼容，
   * 读任何 payload 字段前必须先过它（详情与内联字段都是）。
   */
  const unwrap = useCallback((source: { payload: unknown; relations?: unknown }) =>
    contentOf(source as never), []);

  const selectedContent = selectedDetail ? unwrap(selectedDetail) : null;
  const selectedPayload = selectedContent?.payload ?? null;
  const selectedFieldContent = selectedField ? unwrap(selectedField) : null;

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
  };

  const selectTable = (assetId: string) => {
    setSelectedId(assetId);
  };

  const referencedTables = useMemo(() => {
    const byTable = new Map<string, Array<{ field: string; column: string }>>();
    for (const fk of foreignKeysOf(selectedPayload)) {
      const mappings = byTable.get(fk.refTable) ?? [];
      fk.fields.forEach((field, index) => mappings.push({ field, column: fk.refFields[index] ?? '' }));
      byTable.set(fk.refTable, mappings);
    }
    return Array.from(byTable, ([table, mappings]) => ({ table, mappings }));
  }, [selectedPayload]);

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

  const formatPublishTime = (value: string | null | undefined): string => {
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

  return (
    <div className="ontology-panel">
      <div className="ontology-panel__release">
        <span
          className="ontology-panel__release-item"
          title="读取已发布的库表资源（SourceEntity + SourceField），业务建模资源不在本页加载"
        >
          <Activity size={12} />
          已发布库表 {assets.length}
          {assetTotal > assets.length ? ` / ${assetTotal}` : ''} 张
        </span>
        {publishState ? (
          <span
            className="ontology-panel__release-item ontology-panel__release-item--snapshot"
            title={`当前发布版 publishVersion=${publishState.publishVersion}，contentHash=${publishState.contentHash ?? '-'}；智能体按该版本读取`}
          >
            <Activity size={12} />
            当前发布版 v{publishState.publishVersion} · {publishState.assetCount} 资产
            {publishState.contentHash && ` · ${publishState.contentHash.slice(0, 12)}`}
            {formatPublishTime(publishState.publishedAt) && ` · ${formatPublishTime(publishState.publishedAt)}`}
          </span>
        ) : (
          <span
            className="ontology-panel__release-item ontology-panel__release-item--missing"
            title="还没有任何成功发布版本：到知识库「发布历史」页签点「发布本体」固化当前工作区，智能体才读得到"
          >
            <Activity size={12} />
            未发布：智能体读不到资产
          </span>
        )}
        <span className="ontology-panel__release-spacer" />
        <button
          className="ontology-panel__btn"
          onClick={() => {
            loadAssets();
            loadPublishState();
          }}
          disabled={loading}
          title="刷新库表清单与发布状态"
        >
          <RefreshCw size={13} className={loading ? 'ontology-panel__spin' : ''} />
        </button>
      </div>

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

      {fieldsTruncated && (
        <div className="ontology-panel__notice ontology-panel__notice--warn">
          <AlertCircle size={13} />
          <span>字段清单超过装载上限，部分表的字段未加载；请减少发布资产后重新发布，或联系管理员清理历史版本</span>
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
                              {tableExpanded &&
                                fields.map(field => {
                                  const fieldPayload = unwrap(field).payload;
                                  return (
                                    <div
                                      key={field.assetId}
                                      className={`ontology-panel__node ontology-panel__node--field ${selectedId === field.assetId ? 'ontology-panel__node--active' : ''}`}
                                      onClick={() => setSelectedId(field.assetId)}
                                    >
                                      <Hash size={11} className="ontology-panel__icon ontology-panel__icon--muted" />
                                      <span className="ontology-panel__node-label">{assetLeaf(field.assetId)}</span>
                                      <span className="ontology-panel__type">{asText(fieldPayload, 'type')}</span>
                                    </div>
                                  );
                                })}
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
              {selectedDetail && (
                <>
                  <div className="ontology-panel__badges">
                    <span className={`ontology-panel__badge ontology-panel__badge--status-${selectedDetail.state}`}>
                      {STATUS_LABEL[selectedDetail.state] || selectedDetail.state}
                    </span>
                    <span className={`ontology-panel__badge ${asText(selectedPayload, 'tableKind') === 'fact' ? 'ontology-panel__badge--fact' : 'ontology-panel__badge--dim'}`}>
                      {asText(selectedPayload, 'tableKind') === 'fact' ? '事实表' : '维度表'}
                    </span>
                    <span className="ontology-panel__badge">{asText(selectedPayload, 'db') || selectedAsset.db}</span>
                    <span className="ontology-panel__badge">版本 v{selectedDetail.assetVersion}</span>
                    {pkColumnsOf(selectedPayload).length > 0 && (
                      <span
                        className="ontology-panel__badge ontology-panel__badge--pk"
                        title="来自 DSGen 建表脚本（tpcds.sql）的 primary key 约束"
                      >
                        <KeyRound size={10} />
                        主键 {pkColumnsOf(selectedPayload).join(', ')}
                      </span>
                    )}
                  </div>
                  {asText(selectedPayload, 'comment') && (
                    <p className="ontology-panel__description">{asText(selectedPayload, 'comment')}</p>
                  )}
                  {referencedTables.length > 0 && (
                    <>
                      <div className="ontology-panel__section-title">
                        <Link2 size={11} /> 引用维表（{referencedTables.length}）
                      </div>
                      <div className="ontology-panel__chips">
                        {referencedTables.map(entry => {
                          const target = findTableRow(entry.table);
                          const fkMaps = entry.mappings.map(mapping =>
                            `${mapping.field} → ${mapping.column || '?'}`
                          );
                          return (
                            <button
                              key={entry.table}
                              className="ontology-panel__chip"
                              onClick={() => {
                                if (target) {
                                  selectTable(target.assetId);
                                }
                              }}
                              title={fkMaps.length > 0
                                ? `外键：${fkMaps.join(', ')}`
                                : `引用表：${entry.table}`}
                            >
                              <Table2 size={11} />
                              {target?.table || entry.table}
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
                        const fieldPayload = unwrap(field).payload;
                        const fk = fkOf(fieldPayload, selectedPayload);
                        const fkTarget = fk ? findTableRow(fk.table) : null;
                        const fkLabel = fk ? (fkTarget?.table || fk.table) : '';
                        return (
                          <tr key={field.assetId} onClick={() => setSelectedId(field.assetId)}>
                            <td className="ontology-panel__td-ordinal">{asText(fieldPayload, 'ordinal')}</td>
                            <td>
                              {asText(fieldPayload, 'isPrimaryKey') === 'true' && (
                                <KeyRound size={10} className="ontology-panel__pk" />
                              )}
                              {assetLeaf(field.assetId)}
                            </td>
                            <td className="ontology-panel__td-type">{asText(fieldPayload, 'type')}</td>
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
                            <td className="ontology-panel__td-comment">{asText(fieldPayload, 'comment')}</td>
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
                <span className="ontology-panel__badge ontology-panel__badge--type">{asText(selectedFieldContent?.payload, 'type')}</span>
                {asText(selectedFieldContent?.payload, 'isPrimaryKey') === 'true' && (
                  <span className="ontology-panel__badge ontology-panel__badge--pk">主键</span>
                )}
                {fkOf(selectedFieldContent?.payload, selectedPayload) && (
                  <span className="ontology-panel__badge ontology-panel__badge--fk">
                    <Link2 size={10} />
                    外键
                  </span>
                )}
                <span className="ontology-panel__badge">序号 {asText(selectedFieldContent?.payload, 'ordinal')}</span>
              </div>
              {asText(selectedFieldContent?.payload, 'comment') && (
                <p className="ontology-panel__description">{asText(selectedFieldContent?.payload, 'comment')}</p>
              )}
              {fkOf(selectedFieldContent?.payload, selectedPayload) && (
                <>
                  <div className="ontology-panel__section-title">
                    <Link2 size={11} /> 外键引用（join 键映射）
                  </div>
                  <div className="ontology-panel__chips">
                    {(() => {
                      const fk = fkOf(selectedFieldContent?.payload, selectedPayload)!;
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
