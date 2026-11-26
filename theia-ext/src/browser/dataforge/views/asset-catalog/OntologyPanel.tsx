/**
 * 本体模型面板（资产管理 → 本体模型）
 *
 * 展示后端本体实例图（当前态 + 快照）：
 * - 当前态：POST /api/ontology/v1/instances/load 读 published 实体，按「库表 / 需求」分组；
 *   2026-11-26 后端把 status 从「实体确认态 confirmed」改成「资产生命周期态 published/deleted」，
 *   本面板统一读 published，并把 truncated / stale / partial / warnings 等降级信号显式提示出来。
 * - 快照：智能体只读快照，seed 直连写入后必须显式「发布快照」才能在智能体侧读到。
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
  Flag,
  Activity,
  Camera,
  ChevronDown,
  ChevronRight
} from 'lucide-react';
import { ontologyApi } from '../../api/ontology';
import type { OntologyEntity, OntologyMeta, SnapshotVO } from '../../api/ontology';
import { ApiError } from '../../api';
import './OntologyPanel.css';

const REQ_TYPE_LABEL: Record<string, string> = {
  BusinessGoal: '业务目标',
  AnalyticScene: '分析场景',
  Metric: '指标',
  Dimension: '维度',
  QualityRule: '质量规则',
  AcceptanceItem: '验收项',
  OpenQuestion: '待确认问题',
  TimeRequirement: '时效要求',
  ExternalIndicator: '外部指标',
  DeliveryObject: '交付对象',
  EvidenceArtifact: '证据条目',
  ReviewFinding: '审查发现',
  ArchiveArtifact: '历史归档',
  // v1.7 起的 L1 业务建模实体（业务域 / 术语 / 过程），实例图里出现时按中文名展示
  BusinessDomain: '业务域',
  BusinessTerm: '业务术语',
  TermAlias: '术语别名',
  BusinessProcess: '业务过程',
  // 其余词表实体（治理/质量/数据任务侧），避免回落到英文类名
  SensitivityLabel: '敏感等级',
  QualityConclusion: '质量结论',
  CleaningVersion: '清洗版本',
  CleaningRule: '清洗规则',
  DataTask: '数据任务',
  DimensionLevel: '维度层级',
  DimensionValueMap: '维度值映射',
  CompositeRule: '组合规则',
  RuleTemplate: '规则模板',
  RuleSet: '规则集',
  CustomAction: '自定义动作',
  OperatorRegistry: '算子注册表',
  EngineCapability: '引擎能力',
  ExternalRuleArtifact: '外部规则工件'
};

/** 需求实体在树里的分组展示顺序（词汇 v1.0 需求侧类）。 */
const REQ_ORDER = ['BusinessGoal', 'AnalyticScene', 'Metric', 'Dimension', 'QualityRule', 'AcceptanceItem', 'OpenQuestion'];

/** 资产生命周期态（后端 EntityVO.status）：published=在册、deleted=已删除、draft=草稿。 */
const STATUS_LABEL: Record<string, string> = {
  published: '已发布',
  deleted: '已删除',
  draft: '草稿'
};

type AssetFilter = 'all' | 'tables' | 'requirements';

const ASSET_FILTERS: Array<{ key: AssetFilter; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'tables', label: '库表' },
  { key: 'requirements', label: '需求' }
];

/** 无库信息的表在树里归入的分组名。 */
const DB_UNFILED = '__unfiled__';

/** 读 payload 文本字段：null/undefined 归一为空串。 */
const asText = (payload: Record<string, unknown> | null | undefined, key: string): string => {
  const value = payload?.[key];
  return value === undefined || value === null ? '' : String(value);
};

/**
 * 把后端 meta 的降级信号翻成一句人话。
 * 后端在 stale/partial/degraded 时仍然返回 200 + outcome=ok，只看 outcome 会把
 * 「不完整/过期」的数据当成最新态展示，所以这里必须显式提示。
 */
const buildMetaWarnings = (meta: OntologyMeta | null | undefined, truncated: boolean): string[] => {
  const messages: string[] = [];
  if (truncated || meta?.partial) {
    messages.push('实例图结果被截断（超过单次拉取上限），树可能不完整');
  }
  if (meta?.stale) {
    messages.push('实例图落后于最新模型版本，展示的可能是旧态');
  }
  if (meta?.degraded) {
    messages.push('后端图存储/推理处于降级状态，结果可能不完整');
  }
  (meta?.warnings ?? []).forEach(warning => {
    if (warning && !messages.includes(warning)) {
      messages.push(warning);
    }
  });
  return messages;
};

const OntologyPanel: React.FC = () => {
  const [assetFilter, setAssetFilter] = useState<AssetFilter>('all');
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [entities, setEntities] = useState<OntologyEntity[]>([]);
  const [instanceVersion, setInstanceVersion] = useState<number | null>(null);
  /** 后端 meta 的降级信号（truncated / stale / partial / degraded / warnings）。 */
  const [metaWarnings, setMetaWarnings] = useState<string[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState('');
  const [snapshots, setSnapshots] = useState<SnapshotVO[]>([]);
  /** 旧后端没有 GET /snapshots：降级成"只显示本次会话发布出来的快照"。 */
  const [snapshotListSupported, setSnapshotListSupported] = useState(true);
  const [publishing, setPublishing] = useState(false);
  const [publishNotice, setPublishNotice] = useState<string | null>(null);

  /**
   * 快照目录。这是「智能体能不能读」的唯一判据：
   * 生成管线会自己建快照，但当前态变化后仍需显式发布一次，智能体才读得到。
   */
  const loadSnapshots = useCallback(async () => {
    try {
      const res = await ontologyApi.listSnapshots({ limit: 5 });
      const envelope = res.data;
      if (res.code === 200 && envelope && envelope.outcome === 'ok') {
        setSnapshots(envelope.data ?? []);
        setSnapshotListSupported(true);
        return;
      }
      setSnapshots([]);
    } catch (error) {
      const code = error instanceof ApiError ? error.code : 0;
      // 404/405 = 后端还没部署列表接口（不影响发布按钮本身）。
      // 这种降级下不清空快照列表：保留本次会话「发布」返回的那条，避免刚发布就消失。
      if (code === 404 || code === 405) {
        setSnapshotListSupported(false);
        return;
      }
      setSnapshotListSupported(true);
      setSnapshots([]);
    }
  }, []);

  /** 本体为全局单图：无 projectKey，读 published（生命周期态）实体即可。 */
  const loadOntology = useCallback(async () => {
    setLoading(true);
    setErrorMessage(null);
    try {
      const res = await ontologyApi.loadInstances({ status: 'published' });
      const envelope = res.data;
      if (res.code === 200 && envelope && envelope.outcome === 'ok' && envelope.data) {
        setEntities(envelope.data.entities);
        setInstanceVersion(envelope.data.instanceVersion);
        setMetaWarnings(buildMetaWarnings(envelope.meta, envelope.data.truncated));
      } else {
        const detail = envelope?.error ? `${envelope.error.code} ${envelope.error.message}` : `HTTP ${res.code}`;
        setErrorMessage(`本体读取失败: ${detail}`);
        setEntities([]);
        setMetaWarnings([]);
      }
    } catch (error) {
      console.error('本体读取失败:', error);
      setErrorMessage('本体读取失败：后端不可达或未授权');
      setEntities([]);
      setMetaWarnings([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadOntology();
    loadSnapshots();
  }, [loadOntology, loadSnapshots]);

  /**
   * 发布快照：把当前态固化成不可变快照（purpose=manual）。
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
      const res = await ontologyApi.publishSnapshot({});
      const envelope = res.data;
      if (res.code === 200 && envelope && envelope.outcome === 'ok' && envelope.data) {
        const vo = envelope.data;
        setPublishNotice(
          `已发布快照 ${vo.snapshotId}（${vo.entityCount ?? 0} 个实体，实例版本 v${vo.instanceVersion ?? '-'}）`
        );
        setSnapshots(prev => [vo, ...prev.filter(item => item.snapshotId !== vo.snapshotId)].slice(0, 5));
        await loadSnapshots();
      } else {
        const detail = envelope?.error ? `${envelope.error.code} ${envelope.error.message}` : `HTTP ${res.code}`;
        setErrorMessage(`发布失败: ${detail}`);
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
  // 2026-11-25 起库表不按域划分：树分「库表 / 需求」两组，库表按库（payload.db）分层，
  // 表可见性由数据权限决定。
  const { tables, tablesByDb, fieldsByTable, requirementsByType } = useMemo(() => {
    const tableList = entities
      .filter(e => e.entityType === 'SourceEntity')
      .sort((a, b) => {
        const dbA = asText(a.payload, 'db');
        const dbB = asText(b.payload, 'db');
        return dbA === dbB
          ? a.name.localeCompare(b.name)
          : dbA.localeCompare(dbB);
      });
    const fields = entities.filter(e => e.entityType === 'SourceField');
    // 需求侧实体：词汇里除库表两类型之外的所有实体（目标/场景/指标/维度/质量规则/验收项/问题…）
    const requirement = entities.filter(e =>
      e.entityType !== 'SourceEntity' && e.entityType !== 'SourceField');

    const byType = new Map<string, OntologyEntity[]>();
    requirement.forEach(r => {
      const type = r.entityType;
      if (!byType.has(type)) {
        byType.set(type, []);
      }
      byType.get(type)!.push(r);
    });
    byType.forEach(list => list.sort((a, b) => a.name.localeCompare(b.name)));

    const byDb = new Map<string, OntologyEntity[]>();
    tableList.forEach(t => {
      const db = asText(t.payload, 'db') || DB_UNFILED;
      if (!byDb.has(db)) {
        byDb.set(db, []);
      }
      byDb.get(db)!.push(t);
    });

    const byTable = new Map<string, OntologyEntity[]>();
    fields.forEach(f => {
      const parentId = f.entityId.substring(0, f.entityId.lastIndexOf('/'));
      if (!byTable.has(parentId)) {
        byTable.set(parentId, []);
      }
      byTable.get(parentId)!.push(f);
    });
    byTable.forEach(list => list.sort((a, b) => Number(a.payload?.ordinal ?? 0) - Number(b.payload?.ordinal ?? 0)));

    return {
      tables: tableList,
      tablesByDb: byDb,
      fieldsByTable: byTable,
      requirementsByType: byType
    };
  }, [entities]);

  const selected = useMemo(() => entities.find(e => e.entityId === selectedId) || null, [entities, selectedId]);

  const dbNames = useMemo(() => [...tablesByDb.keys()], [tablesByDb]);

  const requirementTypes = useMemo(() => {
    const ordered = REQ_ORDER.filter(type => requirementsByType.has(type));
    const extra = [...requirementsByType.keys()].filter(type => !REQ_ORDER.includes(type)).sort();
    return [...ordered, ...extra];
  }, [requirementsByType]);

  /**
   * 2026-11-26 起实例图只返回库表资产（需求侧实体改走各自模块接口），
   * 没有需求实体时不再展示「需求」筛选与分组，避免点进去一片空白。
   */
  const hasRequirements = requirementTypes.length > 0;

  useEffect(() => {
    if (!hasRequirements) {
      setAssetFilter(prev => (prev === 'requirements' ? 'all' : prev));
    }
  }, [hasRequirements]);

  const keyword = search.trim().toLowerCase();
  const matches = useCallback(
    (entity: OntologyEntity) => {
      if (!keyword) {
        return true;
      }
      const payloadText = JSON.stringify(entity.payload || {}).toLowerCase();
      return entity.name.toLowerCase().includes(keyword) || payloadText.includes(keyword);
    },
    [keyword]
  );

  const toggleExpanded = (id: string) => {
    setExpandedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const relList = (entity: OntologyEntity | null, relation: string): string[] => {
    if (!entity?.relations) {
      return [];
    }
    const value = entity.relations[relation];
    if (Array.isArray(value)) {
      return value;
    }
    return value ? [String(value)] : [];
  };

  /** 字段级外键映射（payload.referencedTable / referencedColumn，播种器由列注释推断）。 */
  const fkOf = (field: OntologyEntity): { table: string; column: string } | null => {
    const table = asText(field.payload, 'referencedTable');
    if (!table) {
      return null;
    }
    return { table, column: asText(field.payload, 'referencedColumn') };
  };

  /** 表级主键列（payload.pkColumns，来自 DSGen 建表脚本的 primary key 约束）。 */
  const pkColumnsOf = (entity: OntologyEntity): string[] => {
    const value = entity.payload?.pkColumns;
    return Array.isArray(value) ? value.map(String) : [];
  };

  /** 按表名（payload.table 或实体名，忽略大小写）解析表实体。 */
  const findTableEntity = useCallback(
    (tableName: string): OntologyEntity | null =>
      entities.find(e =>
        e.entityType === 'SourceEntity' &&
        (asText(e.payload, 'table').toLowerCase() === tableName.toLowerCase() ||
          String(e.name).toLowerCase() === tableName.toLowerCase())) || null,
    [entities]
  );

  /** 跳转到被引用表（外键链接点击），并在树上展开该表分支。 */
  const jumpToTable = useCallback(
    (tableName: string) => {
      const target = findTableEntity(tableName);
      if (target) {
        setSelectedId(target.entityId);
        setExpandedIds(prev => new Set(prev).add(target.entityId));
      }
    },
    [findTableEntity]
  );

  const selectedTableFields = selected && selected.entityType === 'SourceEntity'
    ? fieldsByTable.get(selected.entityId) || []
    : [];

  const visibleTables = keyword ? tables.filter(matches) : tables;
  const allRequirements = requirementTypes.flatMap(type => requirementsByType.get(type) || []);
  const visibleRequirements = keyword ? allRequirements.filter(matches) : allRequirements;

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

  return (
    <div className="ontology-panel">
      <div className="ontology-panel__release">
        <span className="ontology-panel__release-item" title="当前态：读 published（在册）实例，表可见性由数据权限决定">
          <Activity size={12} />
          当前态 {instanceVersion !== null ? `v${instanceVersion}` : '—'} · {entities.length} 个实体
        </span>
        {latestSnapshot ? (
          <button
            className="ontology-panel__release-item ontology-panel__release-item--snapshot"
            onClick={() => copySnapshotId(latestSnapshot.snapshotId)}
            title={`点击复制 snapshotId（智能体侧用 --snapshot ${latestSnapshot.snapshotId}）`}
          >
            <Camera size={12} />
            最近快照 {latestSnapshot.snapshotId.slice(0, 13)}… · {latestSnapshot.entityCount ?? 0} 实体
            {formatSnapshotTime(latestSnapshot.createdAt) && ` · ${formatSnapshotTime(latestSnapshot.createdAt)}`}
          </button>
        ) : (
          <span
            className="ontology-panel__release-item ontology-panel__release-item--missing"
            title={
              snapshotListSupported
                ? '还没有发布过快照：智能体只能读快照，点右侧「发布快照」固化当前态'
                : '后端未提供快照列表接口（需升级 dataforge-server），此状态下仍可直接发布'
            }
          >
            <Camera size={12} />
            无发布快照，智能体读不到（需先发布）
          </span>
        )}
        <span className="ontology-panel__release-spacer" />
        <button
          className="ontology-panel__btn"
          onClick={() => {
            loadOntology();
            loadSnapshots();
          }}
          disabled={loading}
          title="刷新当前态与快照"
        >
          <RefreshCw size={13} className={loading ? 'ontology-panel__spin' : ''} />
        </button>
        <button
          className="ontology-panel__btn ontology-panel__btn--primary"
          onClick={handlePublish}
          disabled={publishing || entities.length === 0}
          title={
            entities.length === 0
              ? '当前态没有实体，先导入或触发生成'
              : '把当前态固化成不可变快照，供 req-dataset 只读（不改动实体）'
          }
        >
          <Camera size={13} />
          {publishing ? '发布中...' : '发布快照'}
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

      {metaWarnings.length > 0 && (
        <div className="ontology-panel__notice ontology-panel__notice--warn">
          <AlertCircle size={13} />
          <span>{metaWarnings.join('；')}</span>
        </div>
      )}

      <div className="ontology-panel__content">
        <div className="ontology-panel__tree">
          <div className="ontology-panel__search">
            <Search size={13} className="ontology-panel__search-icon" />
            <input
              type="text"
              placeholder="搜索表 / 字段 / 注释..."
              value={search}
              onChange={e => setSearch(e.target.value)}
              className="ontology-panel__search-input"
            />
          </div>
          <div className="ontology-panel__filters">
            {ASSET_FILTERS.filter(filter => filter.key !== 'requirements' || hasRequirements).map(filter => (
              <button
                key={filter.key}
                className={`ontology-panel__filter-chip ${assetFilter === filter.key ? 'ontology-panel__filter-chip--active' : ''}`}
                onClick={() => setAssetFilter(filter.key)}
              >
                {filter.label}
              </button>
            ))}
          </div>
          <div className="ontology-panel__tree-body">
            {loading && <div className="ontology-panel__empty">加载中...</div>}
            {!loading && entities.length === 0 && (
              <div className="ontology-panel__empty">暂无本体数据</div>
            )}
            {!loading && assetFilter !== 'requirements' && visibleTables.length > 0 && (
              <div className="ontology-panel__asset-group">
                <div className="ontology-panel__group-title">库表 · {visibleTables.length}</div>
                {dbNames.map(db => {
                  const dbTables = keyword
                    ? (tablesByDb.get(db) || []).filter(matches)
                    : tablesByDb.get(db) || [];
                  if (dbTables.length === 0) {
                    return null;
                  }
                  const dbLabel = db === DB_UNFILED ? '未分库' : db;
                  const dbCollapsed = expandedIds.has(`db:${db}`) && !keyword;
                  return (
                    <div key={db} className="ontology-panel__req-group">
                      <div
                        className="ontology-panel__group-subtitle"
                        onClick={() => toggleExpanded(`db:${db}`)}
                        title={`点击${dbCollapsed ? '展开' : '折叠'}数据库 ${dbLabel}`}
                      >
                        <Database size={11} className="ontology-panel__icon ontology-panel__icon--muted" />
                        <span className="ontology-panel__node-label">{dbLabel}</span>
                        <span className="ontology-panel__count">{dbTables.length}</span>
                      </div>
                      {!dbCollapsed &&
                        dbTables.map(table => {
                          const fieldCountOfTable = (fieldsByTable.get(table.entityId) || []).length;
                          const visibleFields = keyword
                            ? (fieldsByTable.get(table.entityId) || []).filter(matches)
                            : fieldsByTable.get(table.entityId) || [];
                          /**
                           * 选中表只负责「看详情」，不再顺带展开字段：
                           * 展开/折叠只由左侧 caret 或搜索（命中字段时自动展开）驱动。
                           */
                          const tableExpanded = keyword ? visibleFields.length > 0 : expandedIds.has(table.entityId);
                          const tableDb = asText(table.payload, 'db');
                          return (
                            <div key={table.entityId} className="ontology-panel__table-branch">
                              <div
                                className={`ontology-panel__node ontology-panel__node--table ${selectedId === table.entityId ? 'ontology-panel__node--active' : ''}`}
                                onClick={() => setSelectedId(table.entityId)}
                                title={tableDb ? `${tableDb}.${table.name}` : table.entityId}
                              >
                                <button
                                  type="button"
                                  className="ontology-panel__caret"
                                  aria-label={tableExpanded ? '折叠字段' : '展开字段'}
                                  aria-expanded={tableExpanded}
                                  disabled={!!keyword}
                                  title={keyword ? '搜索时按命中字段自动展开' : `${tableExpanded ? '折叠' : '展开'} ${table.name} 的字段`}
                                  onClick={event => {
                                    event.stopPropagation();
                                    toggleExpanded(table.entityId);
                                  }}
                                >
                                  {tableExpanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                                </button>
                                <Table2 size={12} className="ontology-panel__icon" />
                                <span className="ontology-panel__node-label">{table.name}</span>
                                <span className="ontology-panel__count">{fieldCountOfTable}</span>
                              </div>
                              {tableExpanded &&
                                visibleFields.map(field => (
                                  <div
                                    key={field.entityId}
                                    className={`ontology-panel__node ontology-panel__node--field ${selectedId === field.entityId ? 'ontology-panel__node--active' : ''}`}
                                    onClick={() => setSelectedId(field.entityId)}
                                  >
                                    <Hash size={11} className="ontology-panel__icon ontology-panel__icon--muted" />
                                    <span className="ontology-panel__node-label">{field.name}</span>
                                    <span className="ontology-panel__type">{asText(field.payload, 'type')}</span>
                                  </div>
                                ))}
                            </div>
                          );
                        })}
                    </div>
                  );
                })}
              </div>
            )}
            {!loading && assetFilter !== 'tables' && visibleRequirements.length > 0 && (
              <div className="ontology-panel__asset-group">
                <div className="ontology-panel__group-title">需求 · {visibleRequirements.length}</div>
                {requirementTypes.map(type => {
                  const list = (requirementsByType.get(type) || []).filter(matches);
                  if (list.length === 0) {
                    return null;
                  }
                  return (
                    <div key={type} className="ontology-panel__req-group">
                      <div className="ontology-panel__group-subtitle">
                        {REQ_TYPE_LABEL[type] || type} · {list.length}
                      </div>
                      {list.map(req => (
                        <div
                          key={req.entityId}
                          className={`ontology-panel__node ontology-panel__node--requirement ${selectedId === req.entityId ? 'ontology-panel__node--active' : ''}`}
                          onClick={() => setSelectedId(req.entityId)}
                          title={req.entityId}
                        >
                          <Flag size={11} className="ontology-panel__icon ontology-panel__icon--requirement" />
                          <span className="ontology-panel__node-label">{req.name}</span>
                          <span className="ontology-panel__type">{asText(req.payload, 'code')}</span>
                        </div>
                      ))}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        <div className="ontology-panel__detail">
          {!selected && (
            <div className="ontology-panel__detail-empty">从左侧选择表 / 字段 / 需求实体查看本体详情</div>
          )}
          {selected?.entityType === 'SourceEntity' && (
            <div className="ontology-panel__detail-body">
              <h3 className="ontology-panel__detail-title">
                <Table2 size={15} />
                {selected.name}
              </h3>
              <div className="ontology-panel__badges">
                <span className={`ontology-panel__badge ontology-panel__badge--status-${selected.status}`}>
                  {STATUS_LABEL[selected.status] || selected.status}
                </span>
                <span className={`ontology-panel__badge ${asText(selected.payload, 'tableKind') === 'fact' ? 'ontology-panel__badge--fact' : 'ontology-panel__badge--dim'}`}>
                  {asText(selected.payload, 'tableKind') === 'fact' ? '事实表' : '维度表'}
                </span>
                <span className="ontology-panel__badge">{asText(selected.payload, 'db')}</span>
                <span className="ontology-panel__badge">修订 r{selected.revision}</span>
                {pkColumnsOf(selected).length > 0 && (
                  <span
                    className="ontology-panel__badge ontology-panel__badge--pk"
                    title="来自 DSGen 建表脚本（tpcds.sql）的 primary key 约束"
                  >
                    <KeyRound size={10} />
                    主键 {pkColumnsOf(selected).join(', ')}
                  </span>
                )}
              </div>
              {asText(selected.payload, 'comment') && (
                <p className="ontology-panel__description">{asText(selected.payload, 'comment')}</p>
              )}
              {relList(selected, 'refersTo').length > 0 && (
                <>
                  <div className="ontology-panel__section-title">
                    <Link2 size={11} /> 引用维表（refersTo）
                  </div>
                  <div className="ontology-panel__chips">
                    {relList(selected, 'refersTo').map(targetId => {
                      const target = entities.find(e => e.entityId === targetId);
                      const targetName = target ? String(target.name) : targetId;
                      // 该表指向目标表的外键列（字段 payload.referencedTable 推断），hover 展示 join 键映射
                      const fkMaps = selectedTableFields
                        .map(f => ({ name: String(f.name), fk: fkOf(f) }))
                        .filter(item => item.fk && item.fk.table === String(target?.name || '').toLowerCase())
                        .map(item => `${item.name} → ${item.fk!.column || '?'}`);
                      return (
                        <button
                          key={targetId}
                          className="ontology-panel__chip"
                          onClick={() => setSelectedId(targetId)}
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
                    const fk = fkOf(field);
                    const fkTarget = fk ? findTableEntity(fk.table) : null;
                    const fkLabel = fk ? (fkTarget?.name || fk.table) : '';
                    return (
                      <tr key={field.entityId} onClick={() => setSelectedId(field.entityId)}>
                        <td className="ontology-panel__td-ordinal">{asText(field.payload, 'ordinal')}</td>
                        <td>
                          {asText(field.payload, 'isPrimaryKey') === 'true' && (
                            <KeyRound size={10} className="ontology-panel__pk" />
                          )}
                          {field.name}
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
            </div>
          )}
          {selected?.entityType === 'SourceField' && (
            <div className="ontology-panel__detail-body">
              <h3 className="ontology-panel__detail-title">
                <Hash size={15} />
                {selected.name}
              </h3>
              <div className="ontology-panel__badges">
                <span className={`ontology-panel__badge ontology-panel__badge--status-${selected.status}`}>
                  {STATUS_LABEL[selected.status] || selected.status}
                </span>
                <span className="ontology-panel__badge ontology-panel__badge--type">{asText(selected.payload, 'type')}</span>
                {asText(selected.payload, 'isPrimaryKey') === 'true' && (
                  <span className="ontology-panel__badge ontology-panel__badge--pk">主键</span>
                )}
                {fkOf(selected) && (
                  <span className="ontology-panel__badge ontology-panel__badge--fk">
                    <Link2 size={10} />
                    外键
                  </span>
                )}
                <span className="ontology-panel__badge">序号 {asText(selected.payload, 'ordinal')}</span>
              </div>
              {asText(selected.payload, 'comment') && (
                <p className="ontology-panel__description">{asText(selected.payload, 'comment')}</p>
              )}
              {fkOf(selected) && (
                <>
                  <div className="ontology-panel__section-title">
                    <Link2 size={11} /> 外键引用（join 键映射）
                  </div>
                  <div className="ontology-panel__chips">
                    {(() => {
                      const fk = fkOf(selected)!;
                      const target = findTableEntity(fk.table);
                      return (
                        <button
                          className="ontology-panel__chip"
                          onClick={() => jumpToTable(fk.table)}
                          title={fk.column
                            ? `${fk.table}.${fk.column}，点击跳转到被引用表`
                            : `${fk.table}，点击跳转到被引用表`}
                        >
                          <Table2 size={11} />
                          {target?.name || fk.table}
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
                  const parentId = selected.entityId.substring(0, selected.entityId.lastIndexOf('/'));
                  const parent = entities.find(e => e.entityId === parentId);
                  return (
                    <button className="ontology-panel__chip" onClick={() => setSelectedId(parentId)}>
                      <Table2 size={11} />
                      {parent?.name || parentId}
                    </button>
                  );
                })()}
              </div>
            </div>
          )}
          {selected && !['SourceEntity', 'SourceField'].includes(selected.entityType) && (
            <div className="ontology-panel__detail-body">
              <h3 className="ontology-panel__detail-title">
                <Flag size={15} className="ontology-panel__icon--requirement" />
                {selected.name}
              </h3>
              <div className="ontology-panel__badges">
                <span className={`ontology-panel__badge ontology-panel__badge--status-${selected.status}`}>
                  {STATUS_LABEL[selected.status] || selected.status}
                </span>
                <span className="ontology-panel__badge ontology-panel__badge--domain">
                  {REQ_TYPE_LABEL[selected.entityType] || selected.entityType}
                </span>
                <span className="ontology-panel__badge">修订 r{selected.revision}</span>
                {asText(selected.payload, 'ruleType') && (
                  <span className="ontology-panel__badge ontology-panel__badge--type">
                    {asText(selected.payload, 'ruleType')}
                  </span>
                )}
                {asText(selected.payload, 'unit') && (
                  <span className="ontology-panel__badge">单位 {asText(selected.payload, 'unit')}</span>
                )}
                {asText(selected.payload, 'category') && (
                  <span className="ontology-panel__badge">分类 {asText(selected.payload, 'category')}</span>
                )}
              </div>
              {Object.entries(selected.payload || {})
                .filter(([key]) => !['code'].includes(key))
                .map(([key, value]) => {
                  const text = value === null || value === undefined ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
                  if (!text) {
                    return null;
                  }
                  return (
                    <p key={key} className="ontology-panel__description">
                      <span className="ontology-panel__payload-key">{key}</span>
                      {text}
                    </p>
                  );
                })}
              {Object.entries(selected.relations || {}).length > 0 && (
                <>
                  <div className="ontology-panel__section-title">
                    <Link2 size={11} /> 关系（沿边跳转）
                  </div>
                  {Object.entries(selected.relations || {}).map(([relation, targets]) => {
                    const list = Array.isArray(targets) ? targets : [String(targets)];
                    if (list.length === 0) {
                      return null;
                    }
                    return (
                      <div key={relation} className="ontology-panel__edge-row">
                        <span className="ontology-panel__edge-name">{relation}</span>
                        <div className="ontology-panel__chips">
                          {list.map(targetId => {
                            const target = entities.find(e => e.entityId === targetId);
                            return (
                              <button
                                key={targetId}
                                className="ontology-panel__chip"
                                onClick={() => setSelectedId(targetId)}
                                title={targetId}
                              >
                                {target?.entityType === 'SourceEntity' && <Table2 size={11} />}
                                {target?.name || targetId}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default OntologyPanel;
