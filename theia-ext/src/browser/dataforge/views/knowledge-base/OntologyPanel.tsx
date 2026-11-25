import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  Layers,
  Table2,
  Hash,
  RefreshCw,
  Download,
  Search,
  KeyRound,
  AlertCircle,
  CheckCircle2,
  Link2,
  Boxes,
  ShieldCheck,
  Flag,
  Activity,
  Camera
} from 'lucide-react';
import { ontologyApi } from '../../api/ontology';
import type { OntologyEntity, ReleaseDetailVO, ReleaseConstraints, ReleaseVocabulary, SnapshotVO } from '../../api/ontology';
import { ApiError } from '../../api';
import { splitEntityClasses, formatRelationDomains } from './vocabulary-view';
import './OntologyPanel.css';

const DEFAULT_PROJECT_KEY = 'tpcds';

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
  ArchiveArtifact: '历史归档'
};

/** 需求实体在树里的分组展示顺序（词汇 v1.0 需求侧类）。 */
const REQ_ORDER = ['BusinessGoal', 'AnalyticScene', 'Metric', 'Dimension', 'QualityRule', 'AcceptanceItem', 'OpenQuestion'];

type AssetFilter = 'all' | 'tables' | 'requirements';

const ASSET_FILTERS: Array<{ key: AssetFilter; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'tables', label: '库表' },
  { key: 'requirements', label: '需求' }
];

/** 常用项目命名空间候选（projectKey 筛选下拉）。 */
const PROJECT_OPTIONS = ['tpcds', 'dataforge'];

const OntologyPanel: React.FC = () => {
  const [projectKey, setProjectKey] = useState(DEFAULT_PROJECT_KEY);
  const [projectDraft, setProjectDraft] = useState(DEFAULT_PROJECT_KEY);
  const [assetFilter, setAssetFilter] = useState<AssetFilter>('all');
  const [loading, setLoading] = useState(false);
  const [seeding, setSeeding] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [seedResult, setSeedResult] = useState<string | null>(null);
  const [entities, setEntities] = useState<OntologyEntity[]>([]);
  const [instanceVersion, setInstanceVersion] = useState<number | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [expandedDomains, setExpandedDomains] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState('');
  const [snapshots, setSnapshots] = useState<SnapshotVO[]>([]);
  /** 旧后端没有 GET /snapshots：降级成"只显示本次会话发布出来的快照"。 */
  const [snapshotListSupported, setSnapshotListSupported] = useState(true);
  const [publishing, setPublishing] = useState(false);
  const [publishNotice, setPublishNotice] = useState<string | null>(null);

  /**
   * 快照目录。这是「智能体能不能读」的唯一判据：
   * 生成管线会自己建快照，直连播种（seed）不会，所以播种后必须显式发布一次。
   */
  const loadSnapshots = useCallback(async (key: string) => {
    try {
      const res = await ontologyApi.listSnapshots({ projectKey: key, limit: 5 });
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

  const loadOntology = useCallback(async (key: string) => {
    setLoading(true);
    setErrorMessage(null);
    try {
      const res = await ontologyApi.loadInstances({ projectKey: key, includeShared: false, status: 'confirmed' });
      if (res.code === 200 && res.data && res.data.outcome === 'ok' && res.data.data) {
        setEntities(res.data.data.entities);
        setInstanceVersion(res.data.data.instanceVersion);
        setTruncated(res.data.data.truncated);
      } else {
        const detail = res.data?.error ? `${res.data.error.code} ${res.data.error.message}` : `HTTP ${res.code}`;
        setErrorMessage(`本体读取失败: ${detail}`);
        setEntities([]);
      }
    } catch (error) {
      console.error('本体读取失败:', error);
      setErrorMessage('本体读取失败：后端不可达或未授权');
      setEntities([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadOntology(projectKey);
    loadSnapshots(projectKey);
  }, [loadOntology, loadSnapshots, projectKey]);

  /** projectKey 筛选：草稿回车 / 失焦 / 点加载按钮才提交，避免逐键请求。 */
  const applyProject = () => {
    const key = projectDraft.trim();
    if (key && key !== projectKey) {
      setProjectKey(key);
    } else if (!key) {
      setProjectDraft(projectKey);
    }
  };

  const handleSeed = async () => {
    setSeeding(true);
    setSeedResult(null);
    setErrorMessage(null);
    try {
      const res = await ontologyApi.seedTpcds({ projectKey });
      // seed 返回外层 Result，data 直接就是 SeedResultVO（无内层 outcome 信封）
      if (res.code === 200 && res.data) {
        const r = res.data;
        const parts = [
          `表 ${r.tablesParsed}`,
          `字段 ${r.columnsParsed}`,
          `域 ${r.domainCount}`,
          `写入 ${r.applied}`,
          `跳过 ${r.skipped}`
        ];
        if (r.rejected > 0) {
          parts.push(`拒绝 ${r.rejected}`);
        }
        setSeedResult(`导入完成：${parts.join(' · ')}（${r.ddlPath}）· 当前态已更新，需「发布快照」后智能体才可读`);
        await loadOntology(projectKey);
      } else {
        setErrorMessage(`导入失败: ${res.message || `HTTP ${res.code}`}`);
      }
    } catch (error) {
      console.error('导入失败:', error);
      setErrorMessage('导入失败：后端不可达或未授权');
    } finally {
      setSeeding(false);
    }
  };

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
      const res = await ontologyApi.publishSnapshot({ projectKey });
      const envelope = res.data;
      if (res.code === 200 && envelope && envelope.outcome === 'ok' && envelope.data) {
        const vo = envelope.data;
        setPublishNotice(
          `已发布快照 ${vo.snapshotId}（${vo.entityCount ?? 0} 个实体，实例版本 v${vo.instanceVersion ?? '-'}）`
        );
        setSnapshots(prev => [vo, ...prev.filter(item => item.snapshotId !== vo.snapshotId)].slice(0, 5));
        await loadSnapshots(projectKey);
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
  const { domains, tablesByDomain, fieldsByTable, requirementsByDomain } = useMemo(() => {
    const domainList = entities
      .filter(e => e.entityType === 'SubjectDomain')
      .sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh-Hans-CN'));
    const tables = entities.filter(e => e.entityType === 'SourceEntity');
    const fields = entities.filter(e => e.entityType === 'SourceField');
    // 需求侧实体：词汇里除库表三类型之外的所有实体（目标/场景/指标/维度/质量规则/验收项/问题…）
    const requirement = entities.filter(e =>
      e.entityType !== 'SourceEntity' && e.entityType !== 'SourceField' && e.entityType !== 'SubjectDomain');

    const byDomain = new Map<string, OntologyEntity[]>();
    tables.forEach(t => {
      const code = t.domainCode || '__other__';
      if (!byDomain.has(code)) {
        byDomain.set(code, []);
      }
      byDomain.get(code)!.push(t);
    });
    byDomain.forEach(list => list.sort((a, b) => a.name.localeCompare(b.name)));

    const reqByDomain = new Map<string, OntologyEntity[]>();
    requirement.forEach(r => {
      const code = r.domainCode || '__other__';
      if (!reqByDomain.has(code)) {
        reqByDomain.set(code, []);
      }
      reqByDomain.get(code)!.push(r);
    });
    reqByDomain.forEach(list => list.sort((a, b) => a.entityType.localeCompare(b.entityType)));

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
      domains: domainList,
      tablesByDomain: byDomain,
      fieldsByTable: byTable,
      requirementsByDomain: reqByDomain
    };
  }, [entities]);

  const selected = useMemo(() => entities.find(e => e.entityId === selectedId) || null, [entities, selectedId]);

  // 防御：后端域实体缺失的域码（理论不该发生）也能在树上展示。
  const unmappedCodes = useMemo(
    () => [...tablesByDomain.keys()].filter(code => !domains.some(d => (d.domainCode || '') === code)),
    [domains, tablesByDomain]
  );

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

  const toggleDomain = (code: string) => {
    setExpandedDomains(prev => {
      const next = new Set(prev);
      if (next.has(code)) {
        next.delete(code);
      } else {
        next.add(code);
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

  const asText = (payload: Record<string, unknown> | null | undefined, key: string): string => {
    const value = payload?.[key];
    return value === undefined || value === null ? '' : String(value);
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
        setExpandedDomains(prev => new Set(prev).add(target.entityId));
      }
    },
    [findTableEntity]
  );

  const selectedTableFields = selected && selected.entityType === 'SourceEntity'
    ? fieldsByTable.get(selected.entityId) || []
    : [];

  const tableCount = entities.filter(e => e.entityType === 'SourceEntity').length;
  const fieldCount = entities.filter(e => e.entityType === 'SourceField').length;
  const requirementCount = entities.length - tableCount - fieldCount - domains.length;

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
      <div className="ontology-panel__header">
        <div className="ontology-panel__header-actions">
          <div className="ontology-panel__project-box">
            <input
              className="ontology-panel__project-input"
              list="ontology-project-options"
              value={projectDraft}
              onChange={e => setProjectDraft(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter') {
                  applyProject();
                }
              }}
              onBlur={applyProject}
              placeholder="项目 projectKey"
              title="项目命名空间（projectKey）：输入后回车加载；常用项见下拉"
              spellCheck={false}
            />
            <datalist id="ontology-project-options">
              {PROJECT_OPTIONS.map(option => (
                <option key={option} value={option} />
              ))}
            </datalist>
            <button
              className="ontology-panel__btn"
              onClick={applyProject}
              disabled={loading}
              title="按当前 projectKey 加载本体"
            >
              加载
            </button>
          </div>
          <button
            className="ontology-panel__btn ontology-panel__btn--primary"
            onClick={handleSeed}
            disabled={seeding}
            title="解析 build/sql/tpcds-ddl.sql 并直接写入本体存储（幂等）"
          >
            <Download size={13} />
            {seeding ? '导入中...' : '导入 TPC-DS 本体'}
          </button>
          <button
            className="ontology-panel__btn"
            onClick={() => {
              loadOntology(projectKey);
              loadSnapshots(projectKey);
            }}
            disabled={loading}
            title="刷新当前态与快照"
          >
            <RefreshCw size={13} className={loading ? 'ontology-panel__spin' : ''} />
          </button>
        </div>
      </div>

      <div className="ontology-panel__release">
        <span className="ontology-panel__release-item" title="当前态：知识库/本体模型读的是可变实例图，seed 直接写这里">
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
                ? '该命名空间没有发布过快照：智能体只能读快照，点右侧「发布快照」固化当前态'
                : '后端未提供快照列表接口（需升级 dataforge-server），此状态下仍可直接发布'
            }
          >
            <Camera size={12} />
            无发布快照，智能体读不到（需先发布）
          </span>
        )}
        <span className="ontology-panel__release-spacer" />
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

      <div className="ontology-panel__stats">
        <span className="ontology-panel__stat"><Layers size={12} /> 域 {domains.length}</span>
        <span className="ontology-panel__stat"><Table2 size={12} /> 表 {tableCount}</span>
        <span className="ontology-panel__stat"><Hash size={12} /> 字段 {fieldCount}</span>
        <span className="ontology-panel__stat"><Flag size={12} /> 需求实体 {requirementCount}</span>
        {truncated && <span className="ontology-panel__stat ontology-panel__stat--warn">结果已截断</span>}
      </div>

      {publishNotice && (
        <div className="ontology-panel__notice ontology-panel__notice--ok">
          <Camera size={13} />
          <span>{publishNotice}</span>
        </div>
      )}

      {seedResult && (
        <div className="ontology-panel__notice ontology-panel__notice--ok">
          <CheckCircle2 size={13} />
          <span>{seedResult}</span>
        </div>
      )}
      {errorMessage && (
        <div className="ontology-panel__notice ontology-panel__notice--error">
          <AlertCircle size={13} />
          <span>{errorMessage}</span>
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
            {ASSET_FILTERS.map(filter => (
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
              <div className="ontology-panel__empty">
                项目「{projectKey}」暂无本体数据
                <button className="ontology-panel__btn ontology-panel__btn--primary ontology-panel__btn--mt" onClick={handleSeed} disabled={seeding}>
                  <Download size={13} />
                  {seeding ? '导入中...' : '导入 TPC-DS 本体'}
                </button>
              </div>
            )}
            {!loading &&
              unmappedCodes.map(code => {
                const pseudoId = `pseudo:${code}`;
                const tables = tablesByDomain.get(code) || [];
                return (
                  <div key={pseudoId} className="ontology-panel__domain">
                    <div
                      className={`ontology-panel__node ontology-panel__node--domain ${selectedId === pseudoId ? 'ontology-panel__node--active' : ''}`}
                      onClick={() => setSelectedId(pseudoId)}
                    >
                      <Layers size={13} className="ontology-panel__icon ontology-panel__icon--domain" />
                      <span className="ontology-panel__node-label">{code}（未分组）</span>
                      <span className="ontology-panel__count">{tables.length}</span>
                    </div>
                  </div>
                );
              })}
            {!loading &&
              domains.map(domain => {
                const code = domain.domainCode || domain.entityId;
                const allTables = tablesByDomain.get(code) || [];
                const tables = allTables.filter(matches);
                const domainMatched = matches(domain);
                const expanded = expandedDomains.has(code) || !!keyword;
                const visibleTables = keyword && !domainMatched ? tables : allTables;
                const allRequirements = requirementsByDomain.get(code) || [];
                const visibleRequirements = keyword ? allRequirements.filter(matches) : allRequirements;
                if (keyword && !domainMatched && tables.length === 0 && visibleRequirements.length === 0) {
                  return null;
                }
                const shownCount = assetFilter === 'tables'
                  ? visibleTables.length
                  : assetFilter === 'requirements'
                    ? visibleRequirements.length
                    : visibleTables.length + visibleRequirements.length;
                return (
                  <div key={domain.entityId} className="ontology-panel__domain">
                    <div
                      className={`ontology-panel__node ontology-panel__node--domain ${selectedId === domain.entityId ? 'ontology-panel__node--active' : ''}`}
                      onClick={() => {
                        setSelectedId(domain.entityId);
                        toggleDomain(code);
                      }}
                    >
                      <Layers size={13} className="ontology-panel__icon ontology-panel__icon--domain" />
                      <span className="ontology-panel__node-label">{String(domain.name || code)}</span>
                      <span className="ontology-panel__count">{shownCount}</span>
                    </div>
                    {expanded && assetFilter !== 'requirements' && visibleTables.length > 0 && (
                      <div className="ontology-panel__asset-group">
                        <div className="ontology-panel__group-title">库表 · {visibleTables.length}</div>
                        {visibleTables.map(table => {
                          const fieldCountOfTable = (fieldsByTable.get(table.entityId) || []).length;
                          const tableExpanded = expandedDomains.has(table.entityId) || (!!keyword && !!selectedId && selectedId === table.entityId);
                          const visibleFields = keyword
                            ? (fieldsByTable.get(table.entityId) || []).filter(matches)
                            : fieldsByTable.get(table.entityId) || [];
                          return (
                            <div key={table.entityId} className="ontology-panel__table-branch">
                              <div
                                className={`ontology-panel__node ontology-panel__node--table ${selectedId === table.entityId ? 'ontology-panel__node--active' : ''}`}
                                onClick={() => {
                                  // 选中表 + toggle 展开/折叠（与域节点一致；此前只 add 不 delete，导致展开后无法折叠）
                                  setSelectedId(table.entityId);
                                  setExpandedDomains(prev => {
                                    const next = new Set(prev);
                                    if (next.has(table.entityId)) {
                                      next.delete(table.entityId);
                                    } else {
                                      next.add(table.entityId);
                                    }
                                    return next;
                                  });
                                }}
                              >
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
                    )}
                    {expanded && assetFilter !== 'tables' && visibleRequirements.length > 0 && (
                      <div className="ontology-panel__asset-group">
                        <div className="ontology-panel__group-title">需求 · {visibleRequirements.length}</div>
                        {REQ_ORDER.map(type => {
                          const list = visibleRequirements.filter(req => req.entityType === type);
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
                        {visibleRequirements
                          .filter(req => !REQ_ORDER.includes(req.entityType))
                          .map(req => (
                            <div
                              key={req.entityId}
                              className={`ontology-panel__node ontology-panel__node--requirement ${selectedId === req.entityId ? 'ontology-panel__node--active' : ''}`}
                              onClick={() => setSelectedId(req.entityId)}
                              title={req.entityId}
                            >
                              <Flag size={11} className="ontology-panel__icon ontology-panel__icon--requirement" />
                              <span className="ontology-panel__node-label">{req.name}</span>
                              <span className="ontology-panel__type">{REQ_TYPE_LABEL[req.entityType] || req.entityType}</span>
                            </div>
                          ))}
                      </div>
                    )}
                  </div>
                );
              })}
          </div>
        </div>

        <div className="ontology-panel__detail">
          {!selected && (
            <div className="ontology-panel__detail-empty">从左侧选择域 / 表 / 字段查看本体详情</div>
          )}
          {selected?.entityType === 'SubjectDomain' && (
            <div className="ontology-panel__detail-body">
              <h3 className="ontology-panel__detail-title">
                <Layers size={15} className="ontology-panel__icon--domain" />
                {String(selected.name || selected.domainCode)}
              </h3>
              <div className="ontology-panel__badges">
                <span className="ontology-panel__badge ontology-panel__badge--domain">域 {selected.domainCode}</span>
                <span className="ontology-panel__badge">{asText(selected.payload, 'db')}</span>
                <span className="ontology-panel__badge">{asText(selected.payload, 'basis')}</span>
              </div>
              {asText(selected.payload, 'description') && (
                <p className="ontology-panel__description">{asText(selected.payload, 'description')}</p>
              )}
              <div className="ontology-panel__section-title">包含表（{(tablesByDomain.get(selected.domainCode || '') || []).length}）</div>
              <div className="ontology-panel__chips">
                {(tablesByDomain.get(selected.domainCode || '') || []).map(table => (
                <button
                  key={table.entityId}
                  className="ontology-panel__chip"
                  onClick={() => {
                    // 选中并在树上展开该表分支（表节点本身是 toggle，chip 是「展开并选中」）
                    setSelectedId(table.entityId);
                    setExpandedDomains(prev => new Set(prev).add(table.entityId));
                  }}
                >
                  <Table2 size={11} />
                  {table.name}
                </button>
                ))}
              </div>
            </div>
          )}
          {selected?.entityType === 'SourceEntity' && (
            <div className="ontology-panel__detail-body">
              <h3 className="ontology-panel__detail-title">
                <Table2 size={15} />
                {selected.name}
              </h3>
              <div className="ontology-panel__badges">
                <span className={`ontology-panel__badge ${asText(selected.payload, 'tableKind') === 'fact' ? 'ontology-panel__badge--fact' : 'ontology-panel__badge--dim'}`}>
                  {asText(selected.payload, 'tableKind') === 'fact' ? '事实表' : '维度表'}
                </span>
                <span className="ontology-panel__badge">域 {selected.domainCode}</span>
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
                <span className="ontology-panel__badge">域 {selected.domainCode}</span>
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
          {selected && !['SubjectDomain', 'SourceEntity', 'SourceField'].includes(selected.entityType) && (
            <div className="ontology-panel__detail-body">
              <h3 className="ontology-panel__detail-title">
                <Flag size={15} className="ontology-panel__icon--requirement" />
                {selected.name}
              </h3>
              <div className="ontology-panel__badges">
                <span className="ontology-panel__badge ontology-panel__badge--domain">
                  {REQ_TYPE_LABEL[selected.entityType] || selected.entityType}
                </span>
                <span className="ontology-panel__badge">域 {selected.domainCode}</span>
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

/** 规范词表面板：最新发布约束包 g:vocab/{v} 里的 OWL 实体类 / 关系 / 枚举词表。 */
export const VocabularyPanel: React.FC = () => {
  const [release, setRelease] = useState<ReleaseDetailVO | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const loadRelease = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await ontologyApi.latestRelease();
      if (res.code === 200 && res.data && res.data.outcome === 'ok' && res.data.data) {
        setRelease(res.data.data);
      } else {
        const detail = res.data?.error ? `${res.data.error.code} ${res.data.error.message}` : `HTTP ${res.code}`;
        setError(`规范词表读取失败: ${detail}`);
        setRelease(null);
      }
    } catch (err) {
      console.error('规范词表读取失败:', err);
      setError('规范词表读取失败：后端不可达或未授权');
      setRelease(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadRelease();
  }, [loadRelease]);

  const vocab: ReleaseVocabulary | null = release?.vocabulary || null;
  const classSplit = vocab ? splitEntityClasses(vocab.entityClasses) : { concrete: [], abstract: [] };
  const enumEntries = vocab
    ? Object.entries(vocab.vocabularies || {}).filter(([, value]) => Array.isArray(value))
    : [];

  return (
    <div className="ontology-panel">
      <div className="ontology-panel__header">
        <div className="ontology-panel__header-actions">
          {release && (
            <>
              <span className="ontology-panel__stat">约束包 {release.releaseVersion} · {release.status}</span>
              <span className="ontology-panel__stat">实体类 {release.entityClassCount}</span>
              <span className="ontology-panel__stat">关系 {release.relationCount}</span>
            </>
          )}
        </div>
        <button className="ontology-panel__btn" onClick={loadRelease} disabled={loading} title="刷新">
          <RefreshCw size={13} className={loading ? 'ontology-panel__spin' : ''} />
        </button>
      </div>

      {error && (
        <div className="ontology-panel__notice ontology-panel__notice--error">
          <AlertCircle size={13} />
          <span>{error}</span>
          <button className="ontology-panel__btn" onClick={loadRelease}>
            <RefreshCw size={12} />
            重试
          </button>
        </div>
      )}

      {!error && !vocab && (
        <div className="ontology-panel__detail">
          <div className="ontology-panel__detail-empty">{loading ? '读取中...' : '暂无已发布的规范词表'}</div>
        </div>
      )}

      {vocab && (
        <div className="ontology-panel__detail">
          {release!.publishedAt && (
            <div className="ontology-panel__release-head">
              <span className="ontology-panel__badge ontology-panel__badge--type">{release!.releaseVersion}</span>
              <span className="ontology-panel__badge">{release!.status}</span>
              <span className="ontology-panel__badge" title={release!.checksumSha256}>
                checksum {(release!.checksumSha256 || '').slice(0, 12)}…
              </span>
              <span className="ontology-panel__badge">发布于 {new Date(release!.publishedAt).toLocaleString()}</span>
            </div>
          )}
          {vocab.description && <p className="ontology-panel__description">{vocab.description}</p>}

      <div className="ontology-panel__section-title">实体类（OWL Class，{classSplit.concrete.length}）</div>
      <table className="ontology-panel__columns">
        <thead>
          <tr>
            <th>类</th>
            <th>说明</th>
            <th>允许的关系</th>
          </tr>
        </thead>
        <tbody>
          {classSplit.concrete.map(cls => (
            <tr key={cls.name}>
              <td className="ontology-panel__td-type">{cls.name}</td>
              <td>{cls.label || '—'}</td>
              <td>
                {(cls.relations || []).length > 0 ? (
                  <div className="ontology-panel__chips">
                    {cls.relations!.map(rel => (
                      <span key={rel} className="ontology-panel__badge">{rel}</span>
                    ))}
                  </div>
                ) : (
                  '—'
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      {classSplit.abstract.length > 0 && (
        <>
          <div className="ontology-panel__section-title">
            抽象父类（类层次，不计实体数，{classSplit.abstract.length}）
          </div>
          <div className="ontology-panel__chips">
            {classSplit.abstract.map(cls => (
              <span key={cls.name} className="ontology-panel__badge" title={cls.label || cls.name}>
                {cls.name}
                {cls.label ? ` · ${cls.label}` : ''}
              </span>
            ))}
          </div>
        </>
      )}

      <div className="ontology-panel__section-title">关系（OWL Property，{vocab.relations.length}）</div>
      <table className="ontology-panel__columns">
        <thead>
          <tr>
            <th>关系</th>
            <th>定义域</th>
            <th>值域</th>
            <th>多值</th>
          </tr>
        </thead>
        <tbody>
          {vocab.relations.map(rel => (
            <tr key={rel.name}>
              <td className="ontology-panel__td-type">{rel.name}</td>
              <td>{formatRelationDomains(rel) || '—'}</td>
              <td>{rel.range || '—'}</td>
              <td>{rel.multiValued ? '✓' : '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="ontology-panel__section-title">词表配置（封闭枚举集合，{enumEntries.length} 组）</div>
      <div className="ontology-panel__enum-list">
        {enumEntries.map(([key, values]) => (
          <div key={key} className="ontology-panel__enum-row">
            <span className="ontology-panel__enum-key">{key}</span>
            <div className="ontology-panel__chips">
              {(values as unknown[]).map(value => (
                <span key={String(value)} className="ontology-panel__badge">{String(value)}</span>
              ))}
            </div>
          </div>
        ))}
      </div>
        </div>
      )}
    </div>
  );
};

/** 形状约束面板：最新发布约束包 g:shapes/{v} 里的 SHACL 形状。 */
export const ShapesPanel: React.FC = () => {
  const [release, setRelease] = useState<ReleaseDetailVO | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const loadRelease = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await ontologyApi.latestRelease();
      if (res.code === 200 && res.data && res.data.outcome === 'ok' && res.data.data) {
        setRelease(res.data.data);
      } else {
        const detail = res.data?.error ? `${res.data.error.code} ${res.data.error.message}` : `HTTP ${res.code}`;
        setError(`形状约束读取失败: ${detail}`);
        setRelease(null);
      }
    } catch (err) {
      console.error('形状约束读取失败:', err);
      setError('形状约束读取失败：后端不可达或未授权');
      setRelease(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadRelease();
  }, [loadRelease]);

  const constraints: ReleaseConstraints | null = release?.constraints || null;

  return (
    <div className="ontology-panel">
      <div className="ontology-panel__header">
        <div className="ontology-panel__header-actions">
          {constraints && (
            <>
              <span className="ontology-panel__stat">约束包 {release!.releaseVersion} · {release!.status}</span>
              <span className="ontology-panel__stat">形状 {constraints.shapes.length}</span>
            </>
          )}
        </div>
        <button className="ontology-panel__btn" onClick={loadRelease} disabled={loading} title="刷新">
          <RefreshCw size={13} className={loading ? 'ontology-panel__spin' : ''} />
        </button>
      </div>

      {error && (
        <div className="ontology-panel__notice ontology-panel__notice--error">
          <AlertCircle size={13} />
          <span>{error}</span>
          <button className="ontology-panel__btn" onClick={loadRelease}>
            <RefreshCw size={12} />
            重试
          </button>
        </div>
      )}

      {!error && !constraints && (
        <div className="ontology-panel__detail">
          <div className="ontology-panel__detail-empty">{loading ? '读取中...' : '暂无已发布的形状约束'}</div>
        </div>
      )}

      {constraints && (
        <div className="ontology-panel__detail">
          <div className="ontology-panel__release-head">
            <span className="ontology-panel__badge ontology-panel__badge--type">{release!.releaseVersion}</span>
            <span className="ontology-panel__badge">{release!.status}</span>
            <span className="ontology-panel__badge" title={release!.checksumSha256}>
              checksum {(release!.checksumSha256 || '').slice(0, 12)}…
            </span>
            {release!.publishedAt && (
              <span className="ontology-panel__badge">发布于 {new Date(release!.publishedAt).toLocaleString()}</span>
            )}
          </div>
          {constraints.description && (
            <div className="ontology-panel__shape-scope">
              <p className="ontology-panel__description">{constraints.description}</p>
            </div>
          )}
          <div className="ontology-panel__shape-grid">
            {constraints.shapes.map(shape => (
              <div key={shape.targetClass} className="ontology-panel__shape-card">
                <div className="ontology-panel__shape-title">
                  <ShieldCheck size={13} className="ontology-panel__icon--domain" />
                  sh:targetClass {shape.targetClass}
                </div>
                <div className="ontology-panel__shape-props">
                  {shape.properties.map(prop => (
                    <div key={prop.path} className="ontology-panel__shape-prop">
                      <code className="ontology-panel__shape-path">sh:path {prop.path}</code>
                      {prop.required && <span className="ontology-panel__badge ontology-panel__badge--pk">必填</span>}
                      {prop.minCount !== undefined && (
                        <span className="ontology-panel__badge">minCount {prop.minCount}</span>
                      )}
                      {prop.enum && prop.enum.length > 0 && (
                        <div className="ontology-panel__chips">
                          {prop.enum.map(value => (
                            <span key={value} className="ontology-panel__badge ontology-panel__badge--type">
                              {value}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};

export default OntologyPanel;
