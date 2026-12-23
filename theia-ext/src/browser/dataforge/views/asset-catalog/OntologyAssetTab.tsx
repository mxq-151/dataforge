/**
 * 本体资产页签（资产管理 → 数据指标 / 清洗规则 / 质检规则）
 *
 * ── 数据来源 ────────────────────────────────────────────────
 * 三类资产统一读发布版资源清单（GET /api/asset-contract/releases/assets）：
 * - 数据指标  → entityType=Metric（口径/单位/刷新/计算式，relations.fromField 指向来源字段）；
 * - 清洗规则  → entityType=CleaningRule,CleaningVersion（ruleCode/action/phase，
 *   relations.targetsField 指向作用字段；版本 sourceTable/rulesetCode + appliesToField/hasRule）；
 * - 质检规则  → entityType=QualityRule（ruleType/severity，relations.on 指向表/字段）。
 *
 * entityType 支持逗号分隔多类型，一个页签一次清单请求即可；includePayload=true 时
 * 内容（{ payload, relations } 包裹）随清单行直接带回，不再逐条取详情。
 * 这三类来自需求记录的 indicators/cleaningRules/qualityRules；proposed 条目经
 * 提案审批物化到工作区，再执行全局发布后进入发布版，这里只读展示。
 *
 * ── 按表分组 ────────────────────────────────────────────────
 * 左树以资产的主归属表为分组：优先 payload.sourceTable，其次 relations /
 * computation / target / keyColumns 中的字段或表引用，最后用清洗 assetId 路径。
 * 字段父表通过已发布 SourceEntity 清单精确匹配，不能按 ID 段数猜测；
 * 跨表规则只在主表下出现一次，其他关联表仍在详情中展示。没有真实表证据的
 * 资产归「未关联表」。业务域仅作为详情徽章，不再用于左树分组。
 *
 * ── 布局 ────────────────────────────────────────────────────
 * 与「数据资产」一致：左侧表分组树 + 右侧详情。清单按 offset/limit 分页累加
 * （collectPublishedAssets，超出页数上限显式提示截断）。
 */

import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  Activity,
  AlertCircle,
  Gauge,
  RefreshCw,
  Search,
  ShieldCheck,
  SprayCan,
  Table2,
  Hash
} from 'lucide-react';
import { ontologyApi } from '../../api/ontology';
import type { PublishedAssetVO, PublishVersionVO } from '../../api/ontology';
import { ApiError } from '../../api';
import { parseTableName, layerLabel, refreshCycleLabel } from '../../utils/tableConvention';
import {
  KIND_CONFIG,
  UNLINKED_TABLE_KEY,
  collectPublishedAssets,
  contentOf,
  createTableDirectory,
  groupRowsByTable,
  leafOf,
  relList,
  resolveTableRef,
  rowSearchText,
  rowSubtitle,
  rowTitle,
  textOf,
  toRowFromPublished,
  type AssetRow,
  type OntologyAssetKind,
  type TableDirectory
} from './ontologyAssetModel';

type JsonObject = Record<string, unknown>;
import './OntologyAssetTab.css';

/** 分页参数：单页 100（/releases/assets 后端上限），最多 10 页，超出显式提示截断。 */
const PAGE_SIZE = 100;
const MAX_PAGES = 10;

/** 生命周态徽章文案（与数据资产页签一致）。 */
const STATUS_LABEL: Record<string, string> = {
  published: '已发布',
  deleted: '已删除',
  draft: '草稿'
};

interface OntologyAssetTabProps {
  kind: OntologyAssetKind;
}

const OntologyAssetTab: React.FC<OntologyAssetTabProps> = ({ kind }) => {
  const config = KIND_CONFIG[kind];
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [totalCount, setTotalCount] = useState(0);
  const [rows, setRows] = useState<AssetRow[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  /** 折叠的主表分组 key（搜索时强制展开）。 */
  const [collapsedTables, setCollapsedTables] = useState<Set<string>>(new Set());
  /** 已发布表目录：精确判定字段父表，并给左树/详情提供 db.table 名称。 */
  const [tableDirectory, setTableDirectory] = useState<TableDirectory>(() => createTableDirectory());
  /** 业务建模域码 → 中文名（仅详情徽章使用，读取失败静默降级）。 */
  const [domainNames, setDomainNames] = useState<Record<string, string>>({});
  const [publishState, setPublishState] = useState<PublishVersionVO | null>(null);

  const loadPublishState = useCallback(async () => {
    try {
      const res = await ontologyApi.getPublishCurrent();
      setPublishState(res.code === 200 ? res.data : null);
    } catch (error) {
      const code = error instanceof ApiError ? error.code : 0;
      // 404 = 还没有任何发布版本；不是面板错误，保持「未发布」提示。
      if (code !== 404) {
        console.warn('发布状态读取失败:', error);
      }
      setPublishState(null);
    }
  }, []);

  /** 业务域中文名映射（best-effort）：仅用于详情徽章，读取失败时降级为域码。 */
  const loadDomainNames = useCallback(async () => {
    try {
      const res = await ontologyApi.listPublishedAssets({
        entityType: 'BusinessDomain',
        includePayload: true
      });
      if (res.code === 200 && res.data) {
        const mapping: Record<string, string> = {};
        for (const row of res.data.assets ?? []) {
          const { payload } = contentOf({ payload: row.payload ?? {}, relations: null });
          const code = textOf(payload, 'domainCode') || leafOf(row.assetId);
          const name = textOf(payload, 'name');
          if (code && name) {
            mapping[code] = name;
          }
        }
        setDomainNames(mapping);
      }
    } catch {
      // 业务建模域不可用不阻断页签：域码本身已足够分组展示。
      setDomainNames({});
    }
  }, []);

  /**
   * 装载已发布表目录（best-effort）：字段 ID 的父表判定必须以真实 SourceEntity
   * 为准。表目录读取失败不阻断规则列表，此时仅保留明确的 sourceTable/表 ID 证据。
   */
  const loadTableDirectory = useCallback(async (): Promise<TableDirectory> => {
    try {
      const result = await collectPublishedAssets<PublishedAssetVO>(async (offset, limit) => {
        const res = await ontologyApi.listPublishedAssets({
          entityType: 'SourceEntity',
          offset,
          limit,
          includePayload: true
        });
        if (res.code !== 200 || !res.data) {
          throw new Error(`库表清单读取失败: HTTP ${res.code}`);
        }
        return { assets: res.data.assets ?? [], total: res.data.total ?? 0 };
      }, { pageSize: PAGE_SIZE, maxPages: MAX_PAGES });
      const directory = createTableDirectory(result.rows);
      setTableDirectory(directory);
      return directory;
    } catch (error) {
      console.warn('已发布库表目录读取失败，按显式来源表兜底:', error);
      const empty = createTableDirectory();
      setTableDirectory(empty);
      return empty;
    }
  }, []);

  const loadRows = useCallback(async () => {
    setLoading(true);
    setErrorMessage(null);
    setTruncated(false);
    setTotalCount(0);
    try {
      const directory = await loadTableDirectory();
      // 一个页签一次清单请求：entityType 逗号合并（清洗页签为 CleaningRule,CleaningVersion），
      // 内容随清单行带回，无需逐条取详情。
      const result = await collectPublishedAssets<PublishedAssetVO>(async (offset, limit) => {
        const res = await ontologyApi.listPublishedAssets({
          entityType: config.entityTypes.join(','),
          offset,
          limit,
          includePayload: true
        });
        if (res.code !== 200 || !res.data) {
          throw new Error(`${config.label}清单读取失败: HTTP ${res.code}`);
        }
        return { assets: res.data.assets ?? [], total: res.data.total ?? 0 };
      }, { pageSize: PAGE_SIZE, maxPages: MAX_PAGES });
      const built = result.rows.map(asset => toRowFromPublished(kind, asset, directory));
      built.sort((a, b) => rowTitle(kind, a).localeCompare(rowTitle(kind, b), 'zh-CN'));
      setRows(built);
      setTotalCount(result.total);
      setTruncated(result.truncated);
      setSelectedId(prev =>
        prev && built.some(row => row.assetId === prev) ? prev : null
      );
    } catch (error) {
      console.error(`${config.label}清单读取失败:`, error);
      const message =
        error instanceof Error && /E_PUBLISH_VERSION_NOT_FOUND|尚无发布版本/.test(error.message)
          ? '本体还没有发布版本：先在「数据资产」页签发布本体，三类资产才会进入发布版'
          : `${config.label}清单读取失败：${error instanceof Error ? error.message : '后端不可达或未授权'}`;
      setErrorMessage(message);
      setRows([]);
      setTotalCount(0);
    } finally {
      setLoading(false);
    }
  }, [config, kind, loadTableDirectory]);

  useEffect(() => {
    loadRows();
    loadPublishState();
    loadDomainNames();
  }, [loadRows, loadPublishState, loadDomainNames]);

  // ---------- 派生结构 ----------
  /** 主表分组：ods → dim → dwd → dws → ads → 其他，未关联表最后。 */
  const grouped = useMemo(() => groupRowsByTable(rows), [rows]);

  const keyword = search.trim().toLowerCase();
  const visibleGroups = useMemo(() => {
    if (!keyword) {
      return grouped;
    }
    return grouped
      .map(group => ({
        ...group,
        rows: group.rows.filter(row => rowSearchText(kind, row).includes(keyword))
      }))
      .filter(group => group.rows.length > 0);
  }, [grouped, keyword, kind]);

  const visibleCount = useMemo(
    () => visibleGroups.reduce((sum, group) => sum + group.rows.length, 0),
    [visibleGroups]
  );

  const selectedRow = useMemo(
    () => rows.find(row => row.assetId === selectedId) ?? null,
    [rows, selectedId]
  );

  const toggleTable = (key: string) => {
    setCollapsedTables(prev => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  };

  const domainLabel = useCallback(
    (code: string): string => {
      const name = domainNames[code];
      return name ? `${name}（${code}）` : code;
    },
    [domainNames]
  );

  const KindIcon = kind === 'metric' ? Gauge : kind === 'cleaning' ? SprayCan : ShieldCheck;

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

  // ---------- 详情渲染辅助 ----------
  const badge = (label: string, extraClass?: string, key?: React.Key) => (
    <span key={key} className={`ontology-panel__badge ${extraClass || ''}`}>{label}</span>
  );

  /**
   * 关系引用 chip：字段引用（父表 + 末段）显示「表.列」，表/其他资产显示末段。
   * 父表由已发布表目录精确识别；未识别的 table: 引用不按段数臆测。
   */
  const refChip = (ref: string, key: React.Key) => {
    const parentId = resolveTableRef(ref, tableDirectory);
    const isField = parentId !== null && parentId !== ref;
    const tableLeaf = parentId ? leafOf(parentId) : '';
    const label = isField ? `${tableLeaf}.${leafOf(ref)}` : leafOf(ref);
    const parsed = tableLeaf ? parseTableName(tableLeaf) : parseTableName(ref);
    const titleParts = [ref];
    if (parentId) {
      titleParts.unshift(tableDirectory.labels.get(parentId) ?? parentId);
    }
    if (parsed.layerCode) {
      titleParts.push(`分层 ${parsed.layerCode}（${layerLabel(parsed.layerCode)}）`);
    }
    if (parsed.domainCode) {
      titleParts.push(`业务域 ${parsed.domainCode}`);
    }
    if (parsed.refreshCycle) {
      titleParts.push(`周期 ${refreshCycleLabel(parsed.refreshCycle)}`);
    }
    return (
      <span key={key} className="ontology-panel__chip ontology-asset-tab__chip--static" title={titleParts.join(' · ')}>
        {isField ? <Hash size={11} /> : <Table2 size={11} />}
        {label}
      </span>
    );
  };

  const chipsSection = (title: string, refs: string[]): React.ReactNode => {
    if (refs.length === 0) {
      return null;
    }
    return (
      <>
        <div className="ontology-panel__section-title">{title}（{refs.length}）</div>
        <div className="ontology-panel__chips">
          {refs.map((ref, index) => refChip(ref, `${title}-${index}`))}
        </div>
      </>
    );
  };

  /** payload 键值信息格：跳过空值；值为对象时转 JSON 文本。 */
  const infoGrid = (entries: Array<[string, unknown]>): React.ReactNode => {
    const filled = entries.filter(([, value]) => {
      if (value === null || value === undefined || value === '') {
        return false;
      }
      if (Array.isArray(value) && value.length === 0) {
        return false;
      }
      if (typeof value === 'object' && Object.keys(value as JsonObject).length === 0) {
        return false;
      }
      return true;
    });
    if (filled.length === 0) {
      return null;
    }
    return (
      <div className="ontology-asset-tab__info">
        {filled.map(([key, value]) => (
          <div key={key} className="ontology-asset-tab__info-row">
            <span className="ontology-asset-tab__info-key">{key}</span>
            <span className="ontology-asset-tab__info-value">
              {typeof value === 'object' ? JSON.stringify(value) : String(value)}
            </span>
          </div>
        ))}
      </div>
    );
  };

  const codeBlock = (title: string, value: unknown): React.ReactNode => {
    if (value === null || value === undefined || (typeof value === 'object' && Object.keys(value as JsonObject).length === 0)) {
      return null;
    }
    return (
      <>
        <div className="ontology-panel__section-title">{title}</div>
        <pre className="ontology-asset-tab__code">{JSON.stringify(value, null, 2)}</pre>
      </>
    );
  };

  const computation = (payload: JsonObject): JsonObject => {
    const value = payload.computation ?? payload.calculation;
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonObject) : {};
  };

  const detailBody = (row: AssetRow): React.ReactNode => {
    const { payload, relations } = row;
    const domainBadgeLabel = row.domainCode
      ? `业务域 ${domainLabel(row.domainCode)}`
      : '';
    const otherDomains = row.domainCodes.filter(code => code !== row.domainCode);
    const domainExtra = otherDomains.length > 0
      ? `；另涉及 ${otherDomains.map(domainLabel).join('、')}`
      : '';
    const tableBadge = row.tableLabel
      ? badge(`来源表 ${row.tableLabel}`, 'ontology-panel__badge--table')
      : badge('未关联表', 'ontology-panel__badge--table');
    const domainBadge = domainBadgeLabel
      ? badge(domainBadgeLabel + domainExtra, 'ontology-panel__badge--domain')
      : null;

    if (kind === 'metric') {
      const comp = computation(payload);
      return (
        <>
          <div className="ontology-panel__badges">
            {badge(STATUS_LABEL[row.state] || row.state, `ontology-panel__badge--status-${row.state}`)}
            {tableBadge}
            {domainBadge}
            {textOf(payload, 'code') && badge(textOf(payload, 'code'), 'ontology-panel__badge--type')}
            {textOf(payload, 'unit') && badge(`单位 ${textOf(payload, 'unit')}`)}
            {textOf(payload, 'refresh') && badge(`刷新 ${textOf(payload, 'refresh')}`)}
            {textOf(payload, 'grain') && badge(`粒度 ${textOf(payload, 'grain')}`)}
            {textOf(payload, 'sla') && badge(`SLA ${textOf(payload, 'sla')}`)}
            {textOf(payload, 'additivity') && badge(`可加性 ${textOf(payload, 'additivity')}`)}
            {badge(`版本 v${row.assetVersion}`)}
          </div>
          {(textOf(payload, 'caliber') || textOf(payload, 'definition')) && (
            <p className="ontology-panel__description">{textOf(payload, 'caliber') || textOf(payload, 'definition')}</p>
          )}
          {Object.keys(comp).length > 0 && (
            <>
              <div className="ontology-panel__section-title">计算口径</div>
              {infoGrid([
                ['kind', textOf(comp, 'kind')],
                ['agg', textOf(comp, 'fn') || textOf(payload, 'agg')],
                ['formula', textOf(comp, 'formula') || textOf(payload, 'formula')],
                ['nullHandling', textOf(comp, 'nullHandling')]
              ])}
              {codeBlock('operands', comp.operands)}
            </>
          )}
          {chipsSection('来源字段（fromField）', relList(relations, 'fromField'))}
          {chipsSection('时间字段（timeField）', relList(relations, 'timeField'))}
          {chipsSection('分析维度（hasDimension）', relList(relations, 'hasDimension'))}
          {chipsSection('可切片维度（sliceableBy）', relList(relations, 'sliceableBy'))}
          {chipsSection('衍生自（derivedFrom）', relList(relations, 'derivedFrom'))}
          {chipsSection('服务场景（serves）', relList(relations, 'serves'))}
          {chipsSection('使用清洗版本（usesCleaning）', relList(relations, 'usesCleaning'))}
        </>
      );
    }

    if (kind === 'cleaning' && row.entityType === 'CleaningVersion') {
      return (
        <>
          <div className="ontology-panel__badges">
            {badge(STATUS_LABEL[row.state] || row.state, `ontology-panel__badge--status-${row.state}`)}
            {tableBadge}
            {domainBadge}
            {textOf(payload, 'rulesetCode') && badge(`规则集 ${textOf(payload, 'rulesetCode')}`)}
            {textOf(payload, 'scope') && badge(`范围 ${textOf(payload, 'scope')}`)}
            {textOf(payload, 'materialization') && badge(`物化 ${textOf(payload, 'materialization')}`)}
            {textOf(payload, 'status') && badge(`status ${textOf(payload, 'status')}`)}
            {badge(`版本 v${row.assetVersion}`)}
          </div>
          {textOf(payload, 'specDigest') && (
            <p className="ontology-panel__description" title={textOf(payload, 'specDigest')}>
              specDigest {textOf(payload, 'specDigest')}
            </p>
          )}
          {infoGrid([
            ['sourceTable', textOf(payload, 'sourceTable')],
            ['outputTable', textOf(payload, 'outputTable')],
            ['jobRef', textOf(payload, 'jobRef')],
            ['outputSnapshotPolicy', textOf(payload, 'outputSnapshotPolicy')],
            ['replaySafe', payload.replaySafe],
            ['inputSnapshotRef', textOf(payload, 'inputSnapshotRef')]
          ])}
          {chipsSection('生效字段（appliesToField）', relList(relations, 'appliesToField'))}
          {chipsSection('包含规则（hasRule）', relList(relations, 'hasRule'))}
          {chipsSection('规则集（includes）', relList(relations, 'includes'))}
          {chipsSection('引擎绑定（bindsEngine）', relList(relations, 'bindsEngine'))}
        </>
      );
    }

    if (kind === 'cleaning') {
      return (
        <>
          <div className="ontology-panel__badges">
            {badge(STATUS_LABEL[row.state] || row.state, `ontology-panel__badge--status-${row.state}`)}
            {tableBadge}
            {domainBadge}
            {textOf(payload, 'action') && badge(`action ${textOf(payload, 'action')}`, 'ontology-panel__badge--type')}
            {textOf(payload, 'phase') && badge(`phase ${textOf(payload, 'phase')}`)}
            {textOf(payload, 'executionOrder') && badge(`执行序 ${textOf(payload, 'executionOrder')}`)}
            {textOf(payload, 'idempotency') && badge(`幂等 ${textOf(payload, 'idempotency')}`)}
            {textOf(payload, 'status') && badge(`status ${textOf(payload, 'status')}`)}
            {badge(`版本 v${row.assetVersion}`)}
          </div>
          {infoGrid([['target', payload.target]])}
          {codeBlock('params', payload.params)}
          {chipsSection('作用字段（targetsField）', relList(relations, 'targetsField'))}
          {chipsSection('引用自定义动作（refersCustomAction）', relList(relations, 'refersCustomAction'))}
          {chipsSection('外部规则工件（contractsTo）', relList(relations, 'contractsTo'))}
        </>
      );
    }

    // quality
    const remediation =
      payload.remediation && typeof payload.remediation === 'object' && !Array.isArray(payload.remediation)
        ? (payload.remediation as JsonObject)
        : null;
    return (
      <>
        <div className="ontology-panel__badges">
          {badge(STATUS_LABEL[row.state] || row.state, `ontology-panel__badge--status-${row.state}`)}
          {tableBadge}
          {domainBadge}
          {textOf(payload, 'ruleType') && badge(`类型 ${textOf(payload, 'ruleType')}`, 'ontology-panel__badge--type')}
          {textOf(payload, 'severity') && badge(`严重度 ${textOf(payload, 'severity')}`)}
          {textOf(payload, 'priority') && badge(`优先级 ${textOf(payload, 'priority')}`)}
          {badge(`版本 v${row.assetVersion}`)}
        </div>
        {(textOf(payload, 'description') || textOf(payload, 'ruleName')) && (
          <p className="ontology-panel__description">{textOf(payload, 'description') || textOf(payload, 'ruleName')}</p>
        )}
        {remediation && (
          <>
            <div className="ontology-panel__section-title">处置要求（remediation）</div>
            {infoGrid([['action', textOf(remediation, 'action')], ['scope', textOf(remediation, 'scope')]])}
          </>
        )}
        {chipsSection('作用对象（on）', relList(relations, 'on'))}
        {codeBlock('params', payload.params)}
      </>
    );
  };

  return (
    <div className="ontology-panel">
      <div className="ontology-panel__release">
        <span
          className="ontology-panel__release-item"
          title={`已发布${config.label}（${config.entityTypes.join(' / ')}），按主来源表分组展示`}
        >
          <Activity size={12} />
          {config.label} {rows.length}
        </span>
        {publishState ? (
          <span
            className="ontology-panel__release-item ontology-panel__release-item--snapshot"
            title={`当前发布版 publishVersion=${publishState.publishVersion}；三类资产随全库发布进入该版本`}
          >
            <Activity size={12} />
            发布版 v{publishState.publishVersion} · {publishState.assetCount} 资产
            {formatPublishTime(publishState.publishedAt) && ` · ${formatPublishTime(publishState.publishedAt)}`}
          </span>
        ) : (
          <span
            className="ontology-panel__release-item ontology-panel__release-item--missing"
            title="还没有任何成功发布版本：到「数据资产」页签发布本体后，指标/清洗/质检才会进入发布版"
          >
            <Activity size={12} />
            未发布：智能体读不到资产
          </span>
        )}
        <span
          className="ontology-panel__release-item"
          title="每条资产只归入一个主表：sourceTable 优先，其次计算/作用字段；跨表关联保留在详情中，无法确认来源的归入未关联表"
        >
          <Table2 size={12} />
          按表分组
        </span>
        <span className="ontology-panel__release-spacer" />
        <button
          className="ontology-panel__btn"
          onClick={() => {
            loadRows();
            loadPublishState();
            loadDomainNames();
          }}
          disabled={loading}
          title={`刷新${config.label}清单与发布状态`}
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

      {truncated && (
        <div className="ontology-panel__notice ontology-panel__notice--warn">
          <AlertCircle size={13} />
          <span>
            {config.label}共 {totalCount} 条，清单最多装载 {MAX_PAGES * PAGE_SIZE} 条，本次只装载前 {rows.length} 条；请用搜索收窄
          </span>
        </div>
      )}

      <div className="ontology-panel__content">
        <div className="ontology-panel__tree">
          <div className="ontology-panel__search">
            <Search size={13} className="ontology-panel__search-icon" />
            <input
              type="text"
              placeholder={config.searchPlaceholder}
              value={search}
              onChange={e => setSearch(e.target.value)}
              className="ontology-panel__search-input"
            />
          </div>
          <div className="ontology-panel__tree-body">
            {loading && <div className="ontology-panel__empty">加载中...</div>}
            {!loading && rows.length === 0 && (
              <div className="ontology-panel__empty">{config.emptyText}</div>
            )}
            {!loading && rows.length > 0 && visibleGroups.length === 0 && (
              <div className="ontology-panel__empty">没有匹配「{search.trim()}」的{config.label}</div>
            )}
            {!loading && visibleGroups.map(group => {
              const collapsed = collapsedTables.has(group.key) && !keyword;
              const isUnlinked = group.key === UNLINKED_TABLE_KEY;
              const groupTitle = isUnlinked
                ? '没有可确认的来源表：可在详情查看原始关系与资产标识'
                : `点击${collapsed ? '展开' : '折叠'}表 ${group.label}${group.layerCode ? `（${layerLabel(group.layerCode)}）` : ''}`;
              return (
                <div key={group.key} className="ontology-panel__req-group">
                  <div
                    className="ontology-panel__group-subtitle ontology-asset-tab__table-group"
                    onClick={() => toggleTable(group.key)}
                    title={groupTitle}
                  >
                    <Table2 size={12} className="ontology-panel__icon" />
                    <span className="ontology-panel__node-label">
                      {group.label}
                    </span>
                    <span className="ontology-panel__count">{group.rows.length}</span>
                  </div>
                  {!collapsed && group.rows.map(row => {
                    const title = rowTitle(kind, row);
                    const subtitle = rowSubtitle(kind, row);
                    const className = `ontology-panel__node ontology-panel__node--asset ${
                      selectedId === row.assetId ? 'ontology-panel__node--active' : ''
                    }`;
                    return (
                      <div
                        key={row.assetId}
                        className={className}
                        onClick={() => setSelectedId(row.assetId)}
                        title={row.assetId}
                      >
                        <KindIcon size={11} className="ontology-panel__icon ontology-panel__icon--asset" />
                        <span className="ontology-panel__node-label">{title}</span>
                        {subtitle && <span className="ontology-panel__type">{subtitle}</span>}
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </div>
          {!loading && rows.length > 0 && (
            <div className="ontology-asset-tab__tree-footer">
              {visibleCount === rows.length
                ? `共 ${rows.length} 条 · ${grouped.length} 张表`
                : `匹配 ${visibleCount}/${rows.length} 条 · ${visibleGroups.length} 张表`}
            </div>
          )}
        </div>

        <div className="ontology-panel__detail">
          {!selectedRow && (
            <div className="ontology-panel__detail-empty">从左侧按表选择{config.label}查看详情</div>
          )}
          {selectedRow && (
            <div className="ontology-panel__detail-body">
              <h3 className="ontology-panel__detail-title">
                <KindIcon size={15} />
                {rowTitle(kind, selectedRow)}
              </h3>
              {detailBody(selectedRow)}
              <div className="ontology-panel__section-title">资产标识</div>
              {infoGrid([
                ['assetId', selectedRow.assetId],
                ['entityType', selectedRow.entityType]
              ])}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default OntologyAssetTab;
