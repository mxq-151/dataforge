/**
 * 本体资产页签（资产管理 → 数据指标 / 清洗规则 / 质检规则）
 *
 * ── 数据来源 ────────────────────────────────────────────────
 * 三类资产都来自本体发布版（GET /api/ontology/v2/assets?scope=published）：
 * - 数据指标  → entityType=Metric（口径/单位/刷新/计算式，relations.fromField 指向来源字段）；
 * - 清洗规则  → entityType=CleaningRule（ruleCode/action/phase，relations.targetsField 指向作用字段）
 *   与 CleaningVersion（sourceTable/rulesetCode，relations.appliesToField + hasRule）；
 * - 质检规则  → entityType=QualityRule（ruleType/severity，relations.on 指向表/字段）。
 *
 * 这三类正是需求流程（POST /requirements）由后端异步生成的指标/清洗/质检提案，
 * 签核生效并「发布本体」后进入发布版，这里只读展示。
 *
 * ── 按域划分 ────────────────────────────────────────────────
 * 域口径与「资产概况」盘点的 byDomain 同源：资产经关系挂到具体库表（字段引用取父表），
 * 再用表名规范 `{分层}_{业务域}_{实体}_{周期}`（utils/tableConvention，对齐后端
 * TableNameConventionParser）解析业务域；解析不出业务域的归入「未分类」。
 * 业务建模域（BusinessDomain）只用于给域码补中文名，读取失败静默降级为只显示域码。
 *
 * ── 布局 ────────────────────────────────────────────────────
 * 与「数据资产」一致：左侧域分组树 + 右侧详情。为完成分组，清单加载后按资产详情
 * 逐个取 payload/relations（并发 6，上限内一次拉全），详情缓存复用于右侧展示。
 */

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  Activity,
  AlertCircle,
  Gauge,
  RefreshCw,
  Search,
  ShieldCheck,
  SprayCan,
  Layers,
  Table2,
  Hash
} from 'lucide-react';
import { ontologyApi } from '../../api/ontology';
import type { AssetDetailVO, AssetSummaryVO, PublishVersionVO } from '../../api/ontology';
import { businessModelApi } from '../../api/businessModel';
import { ApiError } from '../../api';
import { parseTableName, layerLabel, refreshCycleLabel } from '../../utils/tableConvention';
import {
  KIND_CONFIG,
  UNCLASSIFIED_KEY,
  leafOf,
  parentTableId,
  relList,
  rowSubtitle,
  rowTitle,
  textOf,
  toRow,
  type AssetRow,
  type OntologyAssetKind
} from './ontologyAssetModel';

type JsonObject = Record<string, unknown>;
import './OntologyAssetTab.css';

/** 分页参数：与「数据资产」一致（单页 200，最多 10 页）。 */
const PAGE_SIZE = 200;
const MAX_PAGES = 10;
/** 详情并发与上限：分组必须读每条资产的 relations，超出上限只装载前 N 条并提示。 */
const DETAIL_CONCURRENCY = 6;
const MAX_DETAILS = 300;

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
  const [rows, setRows] = useState<AssetRow[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  /** 折叠的域分组 key（与数据资产页签的库分组折叠一致）。 */
  const [collapsedDomains, setCollapsedDomains] = useState<Set<string>>(new Set());
  /** 业务建模域码 → 中文名（读取失败静默降级为只显示域码）。 */
  const [domainNames, setDomainNames] = useState<Record<string, string>>({});
  const [publishState, setPublishState] = useState<PublishVersionVO | null>(null);

  const rowsRef = useRef<AssetRow[]>([]);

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

  /** 业务域中文名映射（best-effort）：给「按域划分」的域码补业务名。 */
  const loadDomainNames = useCallback(async () => {
    try {
      const res = await businessModelApi.pageDomains({ current: 1, size: 200 });
      if (res.code === 200 && res.data) {
        const mapping: Record<string, string> = {};
        for (const domain of res.data.records || []) {
          if (domain.domainCode && domain.name) {
            mapping[domain.domainCode] = domain.name;
          }
        }
        setDomainNames(mapping);
      }
    } catch {
      // 业务建模域不可用不阻断页签：域码本身已足够分组展示。
      setDomainNames({});
    }
  }, []);

  const loadRows = useCallback(async () => {
    setLoading(true);
    setErrorMessage(null);
    setTruncated(false);
    try {
      const summaries: AssetSummaryVO[] = [];
      for (const entityType of config.entityTypes) {
        let fetched = 0;
        for (let page = 1; page <= MAX_PAGES; page += 1) {
          const res = await ontologyApi.listAssets({
            entityType,
            scope: 'published',
            current: page,
            size: PAGE_SIZE
          });
          const data = res.data;
          if (res.code !== 200 || !data) {
            throw new Error(`${entityType} 清单读取失败: HTTP ${res.code}`);
          }
          const records = data.records ?? [];
          summaries.push(...records);
          fetched += records.length;
          if (fetched >= (data.total ?? 0) || records.length === 0) {
            break;
          }
        }
      }
      // 分组需要每条资产的 relations；超上限的资产只装摘要（域解析为未分类）。
      const detailTargets = summaries.slice(0, MAX_DETAILS);
      if (summaries.length > detailTargets.length) {
        setTruncated(true);
      }
      const details = new Map<string, AssetDetailVO>();
      let cursor = 0;
      const worker = async (): Promise<void> => {
        while (cursor < detailTargets.length) {
          const index = cursor;
          cursor += 1;
          const assetId = detailTargets[index].assetId;
          try {
            const res = await ontologyApi.getAssetDetail(assetId);
            if (res.code === 200 && res.data) {
              details.set(assetId, res.data);
            }
          } catch {
            // 单条详情失败不阻断整页：该资产按无详情处理（域解析走未分类）。
          }
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(DETAIL_CONCURRENCY, detailTargets.length) }, () => worker())
      );
      const built = summaries.map(summary => toRow(kind, summary, details.get(summary.assetId)));
      built.sort((a, b) => rowTitle(kind, a).localeCompare(rowTitle(kind, b)));
      rowsRef.current = built;
      setRows(built);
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
      rowsRef.current = [];
      setRows([]);
    } finally {
      setLoading(false);
    }
  }, [config, kind]);

  useEffect(() => {
    loadRows();
    loadPublishState();
    loadDomainNames();
  }, [loadRows, loadPublishState, loadDomainNames]);

  // ---------- 派生结构 ----------
  /** 域分组：命名域在前（按域码排序），未分类固定最后。 */
  const grouped = useMemo(() => {
    const map = new Map<string, AssetRow[]>();
    for (const row of rows) {
      const key = row.domainCode ?? UNCLASSIFIED_KEY;
      if (!map.has(key)) {
        map.set(key, []);
      }
      map.get(key)!.push(row);
    }
    const keys = [...map.keys()].sort((a, b) => {
      if (a === UNCLASSIFIED_KEY) {
        return 1;
      }
      if (b === UNCLASSIFIED_KEY) {
        return -1;
      }
      return a.localeCompare(b);
    });
    return keys.map(key => ({ key, rows: map.get(key)! }));
  }, [rows]);

  const keyword = search.trim().toLowerCase();
  const visibleGroups = useMemo(() => {
    if (!keyword) {
      return grouped;
    }
    const hit = (row: AssetRow) => {
      const haystack = [rowTitle(kind, row), rowSubtitle(kind, row), row.assetId]
        .join(' ')
        .toLowerCase();
      return haystack.includes(keyword);
    };
    return grouped
      .map(group => ({ key: group.key, rows: group.rows.filter(hit) }))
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

  const toggleDomain = (key: string) => {
    setCollapsedDomains(prev => {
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
      if (code === UNCLASSIFIED_KEY) {
        return '未分类';
      }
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
   * 悬停提示给出表名规范解析结果（分层/业务域/周期），与左树域口径可互相印证。
   */
  const refChip = (ref: string, key: React.Key) => {
    const parentId = parentTableId(ref);
    const isField = parentId !== null && parentId !== ref;
    const tableLeaf = parentId ? leafOf(parentId) : '';
    const label = isField ? `${tableLeaf}.${leafOf(ref)}` : leafOf(ref);
    const parsed = tableLeaf ? parseTableName(tableLeaf) : parseTableName(ref);
    const titleParts = [ref];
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
      ? `业务域 ${domainNames[row.domainCode] ? `${domainNames[row.domainCode]}（${row.domainCode}）` : row.domainCode}`
      : '业务域未分类';
    const domainExtra = row.domainCodes.length > 1 ? `（涉及 ${row.domainCodes.join('、')}）` : '';

    if (kind === 'metric') {
      const comp = computation(payload);
      return (
        <>
          <div className="ontology-panel__badges">
            {badge(STATUS_LABEL[row.state] || row.state, `ontology-panel__badge--status-${row.state}`)}
            {badge(domainBadgeLabel + domainExtra, 'ontology-panel__badge--domain')}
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
            {badge(domainBadgeLabel + domainExtra, 'ontology-panel__badge--domain')}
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
            {badge(domainBadgeLabel + domainExtra, 'ontology-panel__badge--domain')}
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
          {badge(domainBadgeLabel + domainExtra, 'ontology-panel__badge--domain')}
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
          title={`已发布${config.label}（${config.entityTypes.join(' / ')}），按业务域分组展示`}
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
          title="域口径：资产 → 关联表 → 表名规范 {分层}_{业务域}_{实体}_{周期} 的业务域段，与资产概况盘点的 byDomain 同源"
        >
          <Layers size={12} />
          按域划分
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
            {config.label}共装载 {rows.length} 条，详情只解析前 {MAX_DETAILS} 条；超出部分归入未分类且无详情，请用搜索收窄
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
              const collapsed = collapsedDomains.has(group.key) && !keyword;
              return (
                <div key={group.key} className="ontology-panel__req-group">
                  <div
                    className="ontology-panel__group-subtitle"
                    onClick={() => toggleDomain(group.key)}
                    title={`点击${collapsed ? '展开' : '折叠'}业务域 ${domainLabel(group.key)}`}
                  >
                    <KindIcon size={11} className="ontology-panel__icon ontology-panel__icon--domain" />
                    <span className="ontology-panel__node-label">
                      {domainLabel(group.key)}
                    </span>
                    <span className="ontology-panel__count">{group.rows.length}</span>
                  </div>
                  {!collapsed && group.rows.map(row => {
                    const title = rowTitle(kind, row);
                    const subtitle = rowSubtitle(kind, row);
                    const className = `ontology-panel__node ontology-panel__node--requirement ${
                      selectedId === row.assetId ? 'ontology-panel__node--active' : ''
                    }`;
                    return (
                      <div
                        key={row.assetId}
                        className={className}
                        onClick={() => setSelectedId(row.assetId)}
                        title={row.assetId}
                      >
                        <KindIcon size={11} className="ontology-panel__icon ontology-panel__icon--requirement" />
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
                ? `共 ${rows.length} 条 · ${grouped.length} 个域`
                : `匹配 ${visibleCount}/${rows.length} 条 · ${visibleGroups.length} 个域`}
            </div>
          )}
        </div>

        <div className="ontology-panel__detail">
          {!selectedRow && (
            <div className="ontology-panel__detail-empty">从左侧按域选择{config.label}查看详情</div>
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
