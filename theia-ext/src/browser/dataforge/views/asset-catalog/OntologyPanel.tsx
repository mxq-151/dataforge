/**
 * 数据资产面板（资产管理 → 数据资产）
 *
 * 只读「库表资源」，按需加载：
 * - 清单：GET /api/ontology/v2/assets?entityType=SourceEntity&scope=published 分页取发布版表；
 * - 详情：选中/展开某张表时再 GET /api/ontology/v2/assets?assetId=… 取 payload + 内联字段；
 * - 发布状态：GET /api/ontology/v2/publish/current 展示当前发布版（只读）；
 *   发布动作已移至知识库「发布历史」页签，本面板不再提供发布入口。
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
  ChevronDown,
  ChevronRight
} from 'lucide-react';
import { ontologyApi } from '../../api/ontology';
import type { AssetSummaryVO, AssetDetailVO, PublishVersionVO } from '../../api/ontology';
import { ApiError } from '../../api';
import { contentOf, relList } from './ontologyAssetModel';
import TableEntityExtractionPanel from './TableEntityExtractionPanel';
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

const OntologyPanel: React.FC = () => {
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [assets, setAssets] = useState<AssetSummaryVO[]>([]);
  const [assetTotal, setAssetTotal] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState('');
  /** 当前发布版（v2 publish/current）；智能体读面的版本口径，只读展示。 */
  const [publishState, setPublishState] = useState<PublishVersionVO | null>(null);

  /** 表详情缓存：只有被选中/展开的表才按需拉取。 */
  const [details, setDetails] = useState<Record<string, AssetDetailVO>>({});
  const [detailLoading, setDetailLoading] = useState<Record<string, boolean>>({});
  const [detailErrors, setDetailErrors] = useState<Record<string, string>>({});
  const detailsRef = useRef<Record<string, AssetDetailVO>>({});
  const inFlightRef = useRef<Set<string>>(new Set());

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
          size: PAGE_SIZE,
          // 抽取需要表级业务域：随清单带回 payload/relations，避免逐表详情请求。
          includePayload: true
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

  /** 表资产 → 业务域 code（belongsToBusinessDomain 权威关系 + payload.businessDomains 冗余）。 */
  const tableDomainsById = useMemo(() => {
    const map = new Map<string, string[]>();
    tableRows.forEach(row => {
      const content = contentOf(row as never);
      const values = [
        ...relList(content.relations, 'belongsToBusinessDomain'),
        ...toTextList(content.payload.businessDomains)
      ];
      const codes = [...new Set(values.map(value => value.trim().replace(/^domain:/, '')).filter(Boolean))].sort();
      map.set(row.assetId, codes);
    });
    return map;
  }, [tableRows]);

  /** 表名（不含库）→ 承载表资产与业务域：占位实体按外键目标表解析时使用。 */
  const tableInfoByName = useMemo(() => {
    const map: Record<string, { assetId: string; domains: string[] }> = {};
    tableRows.forEach(row => {
      map[row.table.toLowerCase()] = {
        assetId: row.assetId,
        domains: tableDomainsById.get(row.assetId) || []
      };
    });
    return map;
  }, [tableRows, tableDomainsById]);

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
    void ensureDetail(assetId);
  };

  const selectTable = (assetId: string) => {
    setSelectedId(assetId);
    void ensureDetail(assetId);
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

  /** 本表物理外键（fields/refFields 同序），抽取证据提交前逐列校验。 */
  const selectedForeignKeys = useMemo(
    () =>
      foreignKeysOf(selectedPayload).map(foreignKey => ({
        fields: foreignKey.fields,
        refFields: foreignKey.refFields
      })),
    [selectedPayload]
  );

  /** 外键目标表业务域：让 agent 给实体/关系补全域且不编造。 */
  const relatedTables = useMemo(() => {
    const names = [...new Set(foreignKeysOf(selectedPayload).map(foreignKey => foreignKey.refTable).filter(Boolean))];
    return names.map(name => ({
      name,
      domains: tableInfoByName[name.toLowerCase()]?.domains || []
    }));
  }, [selectedPayload, tableInfoByName]);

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
                                  })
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
            <div className="ontology-panel__detail-split">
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
              <TableEntityExtractionPanel
                tableAssetId={selectedAsset.assetId}
                tableName={selectedAsset.table}
                db={selectedAsset.db === DB_UNFILED ? undefined : selectedAsset.db}
                domains={tableDomainsById.get(selectedAsset.assetId) || []}
                relatedTables={relatedTables}
                tableInfoByName={tableInfoByName}
                foreignKeys={selectedForeignKeys}
                fields={selectedTableFields.map(field => {
                  const fieldPayload = unwrap(field).payload;
                  const fk = fkOf(fieldPayload, selectedPayload);
                  return {
                    assetId: field.assetId,
                    name: assetLeaf(field.assetId),
                    type: asText(fieldPayload, 'type'),
                    comment: asText(fieldPayload, 'comment'),
                    primaryKey: asText(fieldPayload, 'isPrimaryKey') === 'true',
                    foreignKey: fk ? { table: fk.table, column: fk.column } : undefined
                  };
                })}
              />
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
