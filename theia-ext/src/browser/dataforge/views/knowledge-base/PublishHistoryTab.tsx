/**
 * 本体发布历史页签（知识库 → 发布历史）
 *
 * ── 数据来源 ────────────────────────────────────────────────
 * - 时间线节点：GET /api/ontology/v2/publish/versions（倒序，取最近 N 个发布版），
 *   每个节点对应一次全库发布（publishVersion + assetCount + publishedAt + contentHash）；
 * - 「待发布」节点：当前工作区（scope=latest）中尚未固化进发布版的变更（draft 资产），
 *   点右上角「发布本体」把工作区固化为不可变发布版（POST /api/ontology/v2/publish），
 *   发布后 draft 清空、节点显示「无待发布变更」，发布动作后自动刷新时间线；
 *   门禁拒绝（业务码 409）时原样展示违规原因；
 * - 除发布动作外，本页签对资产只读；
 * - 节点下的业务域行：该版本内的 BusinessDomain 资产（bdomain:{code}），中文名取
 *   业务建模域清单（best-effort，失败降级为只显示域码）；
 * - 域行可展开：按资源类型（publishHistoryModel.DOMAIN_RESOURCE_TYPES：库表/指标/
 *   清洗规则/清洗版本/质检规则）装载该版本资产并解析域归属（resolveDomainsFor：库表
 *   优先本体 business_domains 声明，表名规范解析兜底），只显示所选域下的资源；
 * - 点击资源 → 只读详情模态框（getAssetDetail，发布版钉 publishVersion），
 *   按 payload/relations 渲染各类型详情，本页签不提供任何修改入口；
 * - 节点标题点击 → 全部资源模态框（含术语/过程/维度等不属于单一域的资源）。
 */

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  Clock,
  Gauge,
  GitBranch,
  History,
  Layers,
  RotateCw,
  ShieldCheck,
  SprayCan,
  Table2,
  UploadCloud,
  X
} from 'lucide-react';
import { ontologyApi } from '../../api/ontology';
import type { AssetDetailVO, AssetSummaryVO, PublishVersionVO } from '../../api/ontology';
import { ApiError } from '../../api';
import { businessModelApi } from '../../api/businessModel';
import {
  UNCLASSIFIED_KEY,
  contentOf,
  leafOf,
  parentTableId,
  relList,
  textOf
} from '../asset-catalog/ontologyAssetModel';
import { layerLabel, parseTableName, refreshCycleLabel } from '../../utils/tableConvention';
import {
  buildDomainGroups,
  buildResourceSections,
  DOMAIN_DETAIL_CAP,
  DOMAIN_RESOURCE_TYPES,
  displayNameOf,
  formatAssetTime,
  formatPublishTime,
  NAME_LIST_CAP,
  PUBLISH_STATE_LABEL,
  RESOURCE_TYPES,
  resolveDomainsFor,
  type DomainResourceEntry,
  type ResourceSection
} from './publishHistoryModel';
import './PublishHistoryTab.css';

/** 时间线展示的发布版个数（/publish/versions 倒序取前 N）。 */
const PUBLISH_VERSION_LIMIT = 12;
/** 节点域分组、模态框类型装载与详情解析的并发上限。 */
const FETCH_CONCURRENCY = 4;
/** 单类型清单页大小（后端单页上限 500）；展示名单另有 NAME_LIST_CAP 截断。 */
const PAGE_SIZE = 500;
/** 节点下最多直接展示的业务域行数，超出折叠为「其余 N 个域」。 */
const DOMAIN_ROW_CAP = 8;

/** 时间线节点：待发布（当前工作区）或某个发布版。 */
type TimelineNode =
  | { key: string; kind: 'pending' }
  | { key: string; kind: 'published'; version: PublishVersionVO };

/** 模态框目标：与时间线节点一一对应（全部资源概览）。 */
type ModalTarget = TimelineNode;

/** 只读详情目标：域展开里被点击的资源（一表可属多域）。 */
interface DetailTarget {
  assetId: string;
  entityType: string;
  domainCodes: string[];
  node: TimelineNode;
}

/** 域展开装载结果（按节点缓存；发布版不可变，可安全复用）。 */
interface NodeResources {
  loading: boolean;
  error: string | null;
  /** 指标/清洗/质检详情解析超上限时为 true（超出条目的域归未分类）。 */
  detailsTruncated: boolean;
  entries: DomainResourceEntry[];
  /** 各类型清单权威总数（不受详情解析上限影响）。 */
  totals: Record<string, number>;
  /** 各类型清单被分页截断（total > 单页）标记。 */
  typeTruncated: Record<string, boolean>;
}

const emptyNodeResources = (): NodeResources => ({
  loading: false,
  error: null,
  detailsTruncated: false,
  entries: [],
  totals: {},
  typeTruncated: {}
});

interface NodeDomains {
  loading: boolean;
  codes: string[];
}

const nodeKeyOf = (node: TimelineNode): string =>
  node.kind === 'pending' ? 'pending' : `v${node.version.publishVersion}`;

/** 域展开/折叠的展开集 key（未分类用固定哨兵，域码不会与其冲突）。 */
const expandKeyOf = (node: TimelineNode, domainCode: string | null): string =>
  `${nodeKeyOf(node)}::${domainCode ?? UNCLASSIFIED_KEY}`;

/** 资源类型 → 图标（域展开行与详情标题共用）。 */
const RESOURCE_ICONS: Record<string, React.ComponentType<{ size?: number; className?: string }>> = {
  SourceEntity: Table2,
  Metric: Gauge,
  CleaningRule: SprayCan,
  CleaningVersion: Layers,
  QualityRule: ShieldCheck
};

const resourceLabelOf = (entityType: string): string =>
  DOMAIN_RESOURCE_TYPES.find(type => type.entityType === entityType)?.label ||
  RESOURCE_TYPES.find(type => type.entityType === entityType)?.label ||
  entityType;

const PublishHistoryTab: React.FC = () => {
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  /** 发布结果提示（成功/失败独立，失败不清空时间线的 errorMessage）。 */
  const [publishNotice, setPublishNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [versions, setVersions] = useState<PublishVersionVO[]>([]);
  /** 域码 → 中文名（业务建模域清单，best-effort；失败只显示域码）。 */
  const [domainNames, setDomainNames] = useState<Record<string, string>>({});
  /** 每个节点的业务域资产码（pending 固定 key）。 */
  const [nodeDomains, setNodeDomains] = useState<Record<string, NodeDomains>>({});
  /** 每个节点的域展开资源缓存（发布版不可变；刷新整体失效重建）。 */
  const [nodeResources, setNodeResources] = useState<Record<string, NodeResources>>({});
  const nodeResourcesRef = useRef<Record<string, NodeResources>>({});
  const resourceInFlight = useRef<Set<string>>(new Set());
  /** 展开的域行：`${nodeKey}::${domain|未分类}`。 */
  const [expandedDomains, setExpandedDomains] = useState<Set<string>>(new Set());
  const [modalTarget, setModalTarget] = useState<ModalTarget | null>(null);
  /** 全部资源模态框区块：null = 装载中；[] = 无资源。 */
  const [sections, setSections] = useState<ResourceSection[] | null>(null);
  const [modalError, setModalError] = useState<string | null>(null);
  /** 只读详情模态框。 */
  const [detailTarget, setDetailTarget] = useState<DetailTarget | null>(null);
  const [detail, setDetail] = useState<AssetDetailVO | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  /** 业务域中文名映射（best-effort，失败静默降级）。 */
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
      setDomainNames({});
    }
  }, []);

  /**
   * 某节点的业务域码清单：发布版按 publishVersion 读，待发布走 latest。
   * 待发布节点只看 draft 域资产（未固化进发布版的新注册域）；
   * 失败返回空（没有任何发布版本 / 域资产缺失时节点只是不显示域，不算页签错误）。
   */
  const fetchDomainCodes = useCallback(async (node: TimelineNode): Promise<string[]> => {
    try {
      const res = await ontologyApi.listAssets({
        entityType: 'BusinessDomain',
        scope: node.kind === 'published' ? 'published' : 'latest',
        publishVersion: node.kind === 'published' ? node.version.publishVersion : undefined,
        current: 1,
        size: PAGE_SIZE
      });
      if (res.code === 200 && res.data) {
        const records = (res.data.records ?? []);
        return records
          .filter(record => node.kind === 'published' || record.state === 'draft')
          .map(record => leafOf(record.assetId));
      }
      return [];
    } catch {
      // 没有任何发布版本 / 域资产缺失时节点只是不显示域，不算页签错误。
      return [];
    }
  }, []);

  const putNodeResources = useCallback((key: string, value: NodeResources) => {
    nodeResourcesRef.current = { ...nodeResourcesRef.current, [key]: value };
    setNodeResources(nodeResourcesRef.current);
  }, []);

  /**
   * 按需装载节点的域展开资源：逐类型读清单（带 payload，库表域声明从 payload.businessDomains 读），
   * 指标/清洗/质检读详情（并发 4，上限 DOMAIN_DETAIL_CAP）后经 resolveDomainsFor 归域。
   *
   * 待发布节点（scope=latest）只装载 draft 资产——「待发布」的语义是「相对最新发布版
   * 尚未固化的变更」，发布成功后 draft 清空，节点显示「无待发布变更」；
   * 发布版节点按 publishVersion 快照装载，全部资产都属于该版本，不过滤。
   */
  const ensureNodeResources = useCallback(
    async (node: TimelineNode) => {
      const key = nodeKeyOf(node);
      if (nodeResourcesRef.current[key] || resourceInFlight.current.has(key)) {
        return;
      }
      resourceInFlight.current.add(key);
      putNodeResources(key, { ...emptyNodeResources(), loading: true });
      try {
        const scope = node.kind === 'published' ? ('published' as const) : ('latest' as const);
        const publishVersion = node.kind === 'published' ? node.version.publishVersion : undefined;
        const totals: Record<string, number> = {};
        const typeTruncated: Record<string, boolean> = {};
        const entries: DomainResourceEntry[] = [];
        const detailTasks: Array<{ entityType: string; assetId: string }> = [];
        for (const type of DOMAIN_RESOURCE_TYPES) {
          const res = await ontologyApi.listAssets({
            entityType: type.entityType,
            scope,
            publishVersion,
            // 库表域声明（payload.businessDomains）直接从清单 payload 读，无需逐条拉详情。
            includePayload: true,
            current: 1,
            size: PAGE_SIZE
          });
          const allRecords = res.code === 200 && res.data ? res.data.records ?? [] : [];
          const total = res.code === 200 && res.data ? res.data.total ?? allRecords.length : 0;
          // 待发布节点只统计 draft（未固化进发布版的变更）；发布版快照不过滤。
          const records = scope === 'latest' ? allRecords.filter(r => r.state === 'draft') : allRecords;
          totals[type.entityType] = records.length;
          typeTruncated[type.entityType] = total > allRecords.length;
          for (const record of records) {
            if (!type.needDetail) {
              // 库表：本体域声明（清单 payload）优先，表名规范解析兜底。
              entries.push({
                entityType: type.entityType,
                assetId: record.assetId,
                domainCodes: resolveDomainsFor(type.entityType, record.assetId, record.payload ?? null)
              });
            } else {
              entries.push({ entityType: type.entityType, assetId: record.assetId, domainCodes: [] });
              detailTasks.push({ entityType: type.entityType, assetId: record.assetId });
            }
          }
        }
        const capped = detailTasks.slice(0, DOMAIN_DETAIL_CAP);
        const detailsTruncated = detailTasks.length > capped.length;
        const details = new Map<string, AssetDetailVO>();
        let cursor = 0;
        const worker = async (): Promise<void> => {
          while (cursor < capped.length) {
            const task = capped[cursor];
            cursor += 1;
            try {
              const res = await ontologyApi.getAssetDetail(task.assetId, publishVersion);
              if (res.code === 200 && res.data) {
                details.set(task.assetId, res.data);
              }
            } catch {
              // 单条详情失败：域解析降级为未分类，不阻断其它条目。
            }
          }
        };
        await Promise.all(
          Array.from({ length: Math.min(FETCH_CONCURRENCY, capped.length) }, () => worker())
        );
        const resolved = entries.map(entry => {
          if (detailTasks.some(task => task.assetId === entry.assetId)) {
            const hit = details.get(entry.assetId);
            return { ...entry, domainCodes: resolveDomainsFor(entry.entityType, entry.assetId, hit) };
          }
          return entry;
        });
        putNodeResources(key, {
          loading: false,
          error: null,
          detailsTruncated,
          entries: resolved,
          totals,
          typeTruncated
        });
      } catch (error) {
        putNodeResources(key, {
          ...emptyNodeResources(),
          error: error instanceof Error ? error.message : '资源读取失败'
        });
      } finally {
        resourceInFlight.current.delete(key);
      }
    },
    [putNodeResources]
  );

  const load = useCallback(async () => {
    setLoading(true);
    setErrorMessage(null);
    try {
      const res = await ontologyApi.listPublishVersions(PUBLISH_VERSION_LIMIT);
      if (res.code !== 200 || !res.data) {
        throw new Error(`发布历史读取失败: HTTP ${res.code}`);
      }
      const list = res.data ?? [];
      setVersions(list);
      void loadDomainNames();
      // 待发布节点 + 每个发布版的域分组，小并发装载。
      const nodes: TimelineNode[] = [
        { key: 'pending', kind: 'pending' },
        ...list.map(version => ({
          key: `v${version.publishVersion}`,
          kind: 'published' as const,
          version
        }))
      ];
      setNodeDomains(() => {
        const next: Record<string, NodeDomains> = {};
        for (const node of nodes) {
          next[nodeKeyOf(node)] = { loading: true, codes: [] };
        }
        return next;
      });
      // 域展开缓存整体失效重建：发布版不可变但后端可能补数据，待发布更会变，重建成本可接受。
      nodeResourcesRef.current = {};
      setNodeResources({});
      let cursor = 0;
      const worker = async (): Promise<void> => {
        while (cursor < nodes.length) {
          const node = nodes[cursor];
          cursor += 1;
          const codes = await fetchDomainCodes(node);
          setNodeDomains(prev => ({
            ...prev,
            [nodeKeyOf(node)]: { loading: false, codes }
          }));
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(FETCH_CONCURRENCY, nodes.length) }, () => worker())
      );
    } catch (error) {
      console.error('发布历史读取失败:', error);
      const message =
        error instanceof Error && /E_PUBLISH_VERSION_NOT_FOUND|尚无发布版本/.test(error.message)
          ? '本体还没有发布版本：点右上角「发布本体」固化当前工作区，这里才会出现发布记录'
          : `发布历史读取失败：${error instanceof Error ? error.message : '后端不可达或未授权'}`;
      setErrorMessage(message);
      setVersions([]);
      setNodeDomains({});
      nodeResourcesRef.current = {};
      setNodeResources({});
    } finally {
      setLoading(false);
    }
  }, [fetchDomainCodes, loadDomainNames]);

  useEffect(() => {
    load();
  }, [load]);

  /**
   * 发布本体：把当前工作区固化成不可变发布版，发布成功后重建时间线与域分组。
   *
   * 门禁拒绝时后端返回业务码 409，违规列表在 ApiError.data，原样展示，不做成功兜底。
   */
  const handlePublish = useCallback(async () => {
    setPublishing(true);
    setPublishNotice(null);
    try {
      const res = await ontologyApi.publish();
      const vo = res.data;
      if (res.code !== 200 || !vo) {
        setPublishNotice({ kind: 'error', text: `发布失败: HTTP ${res.code}` });
        return;
      }
      setPublishNotice({
        kind: 'ok',
        text: vo.unchanged
          ? `内容未变化，复用发布版 v${vo.publishVersion}（${vo.assetCount} 个资产）`
          : `已发布 v${vo.publishVersion}（${vo.assetCount} 个资产，contentHash ${String(vo.contentHash ?? '-').slice(0, 12)}）`
      });
      await load();
    } catch (error) {
      console.error('发布失败:', error);
      let text = `发布失败：${error instanceof Error ? error.message : String(error)}`;
      if (error instanceof ApiError && error.code === 409) {
        const violations = Array.isArray(error.data) ? error.data : [];
        const summary = violations
          .slice(0, 5)
          .map(item => {
            if (item && typeof item === 'object') {
              const record = item as Record<string, unknown>;
              return [record.code, record.message ?? record.assetId].filter(Boolean).join(' ');
            }
            return String(item);
          })
          .filter(Boolean)
          .join('；');
        text = `发布被门禁拒绝：${summary || error.message}`;
      }
      setPublishNotice({ kind: 'error', text });
    } finally {
      setPublishing(false);
    }
  }, [load]);

  // ---------- 时间线节点派生 ----------
  const nodes = useMemo<TimelineNode[]>(
    () => [
      { key: 'pending', kind: 'pending' },
      ...versions.map(version => ({
        key: `v${version.publishVersion}`,
        kind: 'published' as const,
        version
      }))
    ],
    [versions]
  );

  const domainLabel = useCallback(
    (code: string): string => domainNames[code] || code,
    [domainNames]
  );

  // ---------- 域展开 ----------
  const toggleDomainExpand = useCallback(
    (node: TimelineNode, domainCode: string | null) => {
      const expandKey = expandKeyOf(node, domainCode);
      setExpandedDomains(prev => {
        const next = new Set(prev);
        if (next.has(expandKey)) {
          next.delete(expandKey);
        } else {
          next.add(expandKey);
        }
        return next;
      });
      void ensureNodeResources(node);
    },
    [ensureNodeResources]
  );

  /**
   * 节点下的域行：域资产码 ∪ 资源解析出的域码（多域条目按每个归属域展开）∪ 未分类
   * （有未归属资源才显示）。资源计数在域展开资源装载完成后显示；
   * 域行超过 DOMAIN_ROW_CAP 折叠为「其余 N 个域」。
   */
  const domainRowsFor = useCallback(
    (node: TimelineNode): Array<{ code: string | null; count: number | null; isMore: boolean }> => {
      const domains = nodeDomains[nodeKeyOf(node)];
      const resources = nodeResources[nodeKeyOf(node)];
      const codes = new Set<string>(domains?.codes ?? []);
      let unclassified = 0;
      if (resources && !resources.loading) {
        for (const entry of resources.entries) {
          if (entry.domainCodes.length > 0) {
            entry.domainCodes.forEach(code => codes.add(code));
          } else {
            unclassified += 1;
          }
        }
      }
      const sorted = [...codes].sort((a, b) => a.localeCompare(b));
      const rows: Array<{ code: string | null; count: number | null; isMore: boolean }> = sorted
        .slice(0, DOMAIN_ROW_CAP)
        .map(code => ({
          code,
          count:
            resources && !resources.loading
              ? resources.entries.filter(entry => entry.domainCodes.includes(code)).length
              : null,
          isMore: false
        }));
      if (sorted.length > DOMAIN_ROW_CAP) {
        rows.push({ code: null, count: null, isMore: true });
      }
      if (unclassified > 0) {
        rows.push({ code: null, count: unclassified, isMore: false });
      }
      return rows;
    },
    [nodeDomains, nodeResources]
  );

  /** 「其余 N 个域」行展示的域总数（域资产码 ∪ 资源解析域码 − 已展示的行数）。 */
  const hiddenDomainCount = useCallback(
    (node: TimelineNode): number => {
      const domains = nodeDomains[nodeKeyOf(node)];
      const resources = nodeResources[nodeKeyOf(node)];
      const set = new Set<string>(domains?.codes ?? []);
      if (resources && !resources.loading) {
        for (const entry of resources.entries) {
          entry.domainCodes.forEach(code => set.add(code));
        }
      }
      return Math.max(0, set.size - DOMAIN_ROW_CAP);
    },
    [nodeDomains, nodeResources]
  );

  // ---------- 模态框（全部资源概览） ----------
  const openModal = useCallback((node: TimelineNode) => {
    setModalTarget(node);
    setSections(null);
    setModalError(null);
  }, []);

  const closeModal = useCallback(() => {
    setModalTarget(null);
    setSections(null);
    setModalError(null);
  }, []);

  useEffect(() => {
    if (!modalTarget) {
      return;
    }
    let cancelled = false;
    const loadSections = async () => {
      const results = new Map<string, { records: AssetSummaryVO[]; total: number }>();
      let failures = 0;
      let cursor = 0;
      const worker = async (): Promise<void> => {
        while (cursor < RESOURCE_TYPES.length) {
          const type = RESOURCE_TYPES[cursor];
          cursor += 1;
          try {
            const res = await ontologyApi.listAssets({
              entityType: type.entityType,
              scope: modalTarget.kind === 'published' ? 'published' : 'latest',
              publishVersion:
                modalTarget.kind === 'published' ? modalTarget.version.publishVersion : undefined,
              // 列表要按类型展示 payload 摘要，一次带回来，避免逐条拉详情
              includePayload: true,
              current: 1,
              size: PAGE_SIZE
            });
            if (res.code === 200 && res.data) {
              results.set(type.entityType, {
                records: res.data.records ?? [],
                total: res.data.total ?? 0
              });
            }
          } catch {
            // 单类型缺失（旧版本无该实体类 / 未发布）按 0 处理；全部失败才算页签错误。
            failures += 1;
          }
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(FETCH_CONCURRENCY, RESOURCE_TYPES.length) }, () => worker())
      );
      if (cancelled) {
        return;
      }
      if (failures === RESOURCE_TYPES.length) {
        setModalError('资源明细读取失败：后端不可达、未授权，或本体还没有发布版本');
        setSections([]);
        return;
      }
      setSections(
        buildResourceSections([...results.entries()].map(([entityType, hit]) => ({ entityType, ...hit })))
      );
    };
    void loadSections();
    return () => {
      cancelled = true;
    };
  }, [modalTarget]);

  // ---------- 只读详情模态框 ----------
  const openDetail = useCallback(
    (node: TimelineNode, assetId: string, entityType: string, domainCodes: string[]) => {
      setDetailTarget({ assetId, entityType, domainCodes, node });
      setDetail(null);
      setDetailError(null);
    },
    []
  );

  const closeDetail = useCallback(() => {
    setDetailTarget(null);
    setDetail(null);
    setDetailError(null);
  }, []);

  useEffect(() => {
    if (!detailTarget) {
      return;
    }
    let cancelled = false;
    const run = async () => {
      setDetailLoading(true);
      try {
        const res = await ontologyApi.getAssetDetail(
          detailTarget.assetId,
          detailTarget.node.kind === 'published' ? detailTarget.node.version.publishVersion : undefined
        );
        if (cancelled) {
          return;
        }
        if (res.code === 200 && res.data) {
          setDetail(res.data);
        } else {
          setDetailError(`详情读取失败: HTTP ${res.code}`);
        }
      } catch (error) {
        if (!cancelled) {
          setDetailError(`详情读取失败：${error instanceof Error ? error.message : '后端不可达或未授权'}`);
        }
      } finally {
        if (!cancelled) {
          setDetailLoading(false);
        }
      }
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [detailTarget]);

  // ---------- 渲染辅助 ----------
  const renderDomainRows = (node: TimelineNode) => {
    const domains = nodeDomains[nodeKeyOf(node)];
    if (!domains || domains.loading) {
      return <div className="publish-history__domains-note">读取域分组...</div>;
    }
    const rows = domainRowsFor(node);
    if (rows.length === 0) {
      return (
        <div className="publish-history__domains-note">
          {node.kind === 'pending'
            ? versions.length > 0
              ? `无待发布变更：工作区与最新发布版 v${versions[0].publishVersion} 一致`
              : '当前工作区没有业务域资产'
            : '该版本没有业务域资产'}
        </div>
      );
    }
    return (
      <div className="publish-history__domain-list">
        {rows.map(row => {
          const isUnclassified = row.code === null;
          if (row.isMore) {
            const hidden = hiddenDomainCount(node);
            return (
              <div key="more" className="publish-history__domain-row publish-history__domain-row--more">
                <span className="publish-history__domain-caret publish-history__domain-caret--placeholder" />
                <span className="publish-history__domain-name">…其余 {hidden} 个域（点节点标题「全部资源」查看）</span>
              </div>
            );
          }
          const expandKey = expandKeyOf(node, row.code);
          const expanded = expandedDomains.has(expandKey);
          const label = isUnclassified ? '未分类' : domainLabel(row.code as string);
          return (
            <div key={expandKey} className="publish-history__domain-block">
              <div
                className="publish-history__domain-row"
                role="button"
                tabIndex={0}
                onClick={event => {
                  event.stopPropagation();
                  toggleDomainExpand(node, row.code);
                }}
                onKeyDown={event => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.stopPropagation();
                    toggleDomainExpand(node, row.code);
                  }
                }}
                title={isUnclassified ? '资产未声明业务域（business_domains）且表名不符合 {分层}_{域}_{实体} 规范' : `业务域 ${row.code}（点击展开资源）`}
              >
                <span className="publish-history__domain-caret">
                  {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                </span>
                <span className="publish-history__domain-name">{label}</span>
                {row.count !== null && <span className="publish-history__domain-count">{row.count}</span>}
              </div>
              {expanded && (
                <div className="publish-history__domain-body">{renderDomainBody(node, row.code)}</div>
              )}
            </div>
          );
        })}
      </div>
    );
  };

  /** 展开的域体：按类型分组列出资源行，点击打开只读详情。 */
  const renderDomainBody = (node: TimelineNode, domainCode: string | null) => {
    const resources = nodeResources[nodeKeyOf(node)];
    if (!resources || resources.loading) {
      return <div className="publish-history__domain-note">资源装载中...</div>;
    }
    if (resources.error) {
      return (
        <div className="publish-history__domain-note publish-history__domain-note--error">
          资源读取失败：{resources.error}
        </div>
      );
    }
    const groups = buildDomainGroups(resources.entries, domainCode);
    if (groups.length === 0) {
      return <div className="publish-history__domain-note">该域下没有库表 / 指标 / 清洗 / 质检资源</div>;
    }
    return (
      <>
        {resources.detailsTruncated && (
          <div className="publish-history__domain-note">
            资源较多，域归属仅解析前 {DOMAIN_DETAIL_CAP} 条，其余归入未分类
          </div>
        )}
        {groups.map(group => {
          const Icon = RESOURCE_ICONS[group.entityType] || Table2;
          return (
            <div key={group.entityType} className="publish-history__group">
              <div className="publish-history__group-head">
                <Icon size={11} className="publish-history__group-icon" />
                <span className="publish-history__group-label">{group.label}</span>
                <span className="publish-history__group-count">{group.total}</span>
              </div>
              {group.entries.map(entry => (
                <div
                  key={entry.assetId}
                  className="publish-history__resource"
                  role="button"
                  tabIndex={0}
                  onClick={event => {
                    event.stopPropagation();
                    openDetail(node, entry.assetId, group.entityType, entry.domainCodes);
                  }}
                  onKeyDown={event => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.stopPropagation();
                      openDetail(node, entry.assetId, group.entityType, entry.domainCodes);
                    }
                  }}
                  title={`${entry.assetId}（点击查看只读详情）`}
                >
                  <span className="publish-history__resource-name">{entry.name}</span>
                  <ChevronRight size={10} className="publish-history__resource-arrow" />
                </div>
              ))}
            </div>
          );
        })}
      </>
    );
  };

  const modalTitle = useMemo(() => {
    if (!modalTarget) {
      return '';
    }
    if (modalTarget.kind === 'pending') {
      return '待发布 · 当前工作区';
    }
    const version = modalTarget.version;
    const time = formatPublishTime(version.publishedAt);
    return `已发布${time ? `（${time}）` : ''} · v${version.publishVersion}`;
  }, [modalTarget]);

  const modalAssetCount = useMemo(() => {
    if (modalTarget?.kind === 'published') {
      return modalTarget.version.assetCount;
    }
    return sections?.reduce((sum, section) => sum + section.total, 0) ?? null;
  }, [modalTarget, sections]);

  // ---------- 详情模态框渲染辅助（只读，无任何修改入口） ----------
  const badge = (label: string, extraClass?: string, key?: React.Key) => (
    <span key={key} className={`publish-history__pill ${extraClass || ''}`}>{label}</span>
  );

  const detailPayload = detail ? contentOf(detail) : null;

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
      <span key={key} className="publish-history__ref" title={titleParts.join(' · ')}>
        {isField ? <ChevronRight size={10} /> : <Table2 size={11} />}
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
        <div className="publish-history__detail-section-title">{title}（{refs.length}）</div>
        <div className="publish-history__chips">
          {refs.map((ref, index) => refChip(ref, `${title}-${index}`))}
        </div>
      </>
    );
  };

  const infoGrid = (entries: Array<[string, unknown]>): React.ReactNode => {
    const filled = entries.filter(([, value]) => {
      if (value === null || value === undefined || value === '') {
        return false;
      }
      if (Array.isArray(value) && value.length === 0) {
        return false;
      }
      if (typeof value === 'object' && Object.keys(value as Record<string, unknown>).length === 0) {
        return false;
      }
      return true;
    });
    if (filled.length === 0) {
      return null;
    }
    return (
      <div className="publish-history__info">
        {filled.map(([key, value]) => (
          <div key={key} className="publish-history__info-row">
            <span className="publish-history__info-key">{key}</span>
            <span className="publish-history__info-value">
              {typeof value === 'object' ? JSON.stringify(value) : String(value)}
            </span>
          </div>
        ))}
      </div>
    );
  };

  const codeBlock = (title: string, value: unknown): React.ReactNode => {
    if (
      value === null ||
      value === undefined ||
      (typeof value === 'object' && Object.keys(value as Record<string, unknown>).length === 0)
    ) {
      return null;
    }
    return (
      <>
        <div className="publish-history__detail-section-title">{title}</div>
        <pre className="publish-history__code">{JSON.stringify(value, null, 2)}</pre>
      </>
    );
  };

  /** 详情体：按资源类型渲染 payload/relations（全部只读）。 */
  const renderDetailBody = (): React.ReactNode => {
    if (!detailTarget || !detailPayload || !detail) {
      return null;
    }
    const { payload, relations } = detailPayload;
    const stateBadge = badge(
      PUBLISH_STATE_LABEL[detail.state] || detail.state,
      `publish-history__pill--state-${detail.state}`
    );
    const domainBadge = badge(
      detailTarget.domainCodes.length > 0
        ? `业务域 ${detailTarget.domainCodes.map(code => domainNames[code] || code).join('、')}`
        : '业务域未分类',
      'publish-history__pill--domain'
    );
    const versionBadge = badge(`版本 v${detail.assetVersion}`);

    if (detailTarget.entityType === 'SourceEntity') {
      const fields = detail.fields ?? [];
      const tableKind = textOf(payload, 'tableKind');
      return (
        <>
          <div className="publish-history__pills">
            {stateBadge}
            {domainBadge}
            {tableKind && badge(tableKind === 'fact' ? '事实表' : '维度表')}
            {textOf(payload, 'db') && badge(textOf(payload, 'db'))}
            {versionBadge}
          </div>
          {textOf(payload, 'comment') && (
            <p className="publish-history__detail-desc">{textOf(payload, 'comment')}</p>
          )}
          {chipsSection('引用维表（refersTo）', relList(relations, 'refersTo'))}
          <div className="publish-history__detail-section-title">字段（{fields.length}）</div>
          <table className="publish-history__fields">
            <thead>
              <tr>
                <th>#</th>
                <th>字段</th>
                <th>类型</th>
                <th>说明</th>
              </tr>
            </thead>
            <tbody>
              {fields.map(field => {
                const fieldPayload = (field.payload ?? {}) as Record<string, unknown>;
                return (
                  <tr key={field.assetId}>
                    <td className="publish-history__td-ordinal">{textOf(fieldPayload, 'ordinal')}</td>
                    <td>{leafOf(field.assetId)}</td>
                    <td className="publish-history__td-type">{textOf(fieldPayload, 'type')}</td>
                    <td className="publish-history__td-comment">{textOf(fieldPayload, 'comment')}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      );
    }

    if (detailTarget.entityType === 'Metric') {
      const compRaw = payload.computation ?? payload.calculation;
      const comp =
        compRaw && typeof compRaw === 'object' && !Array.isArray(compRaw)
          ? (compRaw as Record<string, unknown>)
          : {};
      return (
        <>
          <div className="publish-history__pills">
            {stateBadge}
            {domainBadge}
            {textOf(payload, 'code') && badge(textOf(payload, 'code'), 'publish-history__pill--type')}
            {textOf(payload, 'unit') && badge(`单位 ${textOf(payload, 'unit')}`)}
            {textOf(payload, 'refresh') && badge(`刷新 ${textOf(payload, 'refresh')}`)}
            {textOf(payload, 'grain') && badge(`粒度 ${textOf(payload, 'grain')}`)}
            {versionBadge}
          </div>
          {(textOf(payload, 'caliber') || textOf(payload, 'definition')) && (
            <p className="publish-history__detail-desc">
              {textOf(payload, 'caliber') || textOf(payload, 'definition')}
            </p>
          )}
          {Object.keys(comp).length > 0 && (
            <>
              <div className="publish-history__detail-section-title">计算口径</div>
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
          {chipsSection('衍生自（derivedFrom）', relList(relations, 'derivedFrom'))}
          {chipsSection('使用清洗版本（usesCleaning）', relList(relations, 'usesCleaning'))}
        </>
      );
    }

    if (detailTarget.entityType === 'CleaningVersion') {
      return (
        <>
          <div className="publish-history__pills">
            {stateBadge}
            {domainBadge}
            {textOf(payload, 'rulesetCode') && badge(`规则集 ${textOf(payload, 'rulesetCode')}`)}
            {textOf(payload, 'scope') && badge(`范围 ${textOf(payload, 'scope')}`)}
            {textOf(payload, 'materialization') && badge(`物化 ${textOf(payload, 'materialization')}`)}
            {textOf(payload, 'status') && badge(`status ${textOf(payload, 'status')}`)}
            {versionBadge}
          </div>
          {infoGrid([
            ['sourceTable', textOf(payload, 'sourceTable')],
            ['outputTable', textOf(payload, 'outputTable')],
            ['jobRef', textOf(payload, 'jobRef')],
            ['outputSnapshotPolicy', textOf(payload, 'outputSnapshotPolicy')],
            ['replaySafe', payload.replaySafe],
            ['specDigest', textOf(payload, 'specDigest')]
          ])}
          {chipsSection('生效字段（appliesToField）', relList(relations, 'appliesToField'))}
          {chipsSection('包含规则（hasRule）', relList(relations, 'hasRule'))}
        </>
      );
    }

    if (detailTarget.entityType === 'CleaningRule') {
      return (
        <>
          <div className="publish-history__pills">
            {stateBadge}
            {domainBadge}
            {textOf(payload, 'action') && badge(`action ${textOf(payload, 'action')}`, 'publish-history__pill--type')}
            {textOf(payload, 'phase') && badge(`phase ${textOf(payload, 'phase')}`)}
            {textOf(payload, 'executionOrder') && badge(`执行序 ${textOf(payload, 'executionOrder')}`)}
            {textOf(payload, 'idempotency') && badge(`幂等 ${textOf(payload, 'idempotency')}`)}
            {textOf(payload, 'status') && badge(`status ${textOf(payload, 'status')}`)}
            {versionBadge}
          </div>
          {infoGrid([['target', payload.target]])}
          {codeBlock('params', payload.params)}
          {chipsSection('作用字段（targetsField）', relList(relations, 'targetsField'))}
        </>
      );
    }

    if (detailTarget.entityType === 'QualityRule') {
      const remediationRaw = payload.remediation;
      const remediation =
        remediationRaw && typeof remediationRaw === 'object' && !Array.isArray(remediationRaw)
          ? (remediationRaw as Record<string, unknown>)
          : null;
      return (
        <>
          <div className="publish-history__pills">
            {stateBadge}
            {domainBadge}
            {textOf(payload, 'ruleType') && badge(`类型 ${textOf(payload, 'ruleType')}`, 'publish-history__pill--type')}
            {textOf(payload, 'severity') && badge(`严重度 ${textOf(payload, 'severity')}`)}
            {textOf(payload, 'priority') && badge(`优先级 ${textOf(payload, 'priority')}`)}
            {versionBadge}
          </div>
          {(textOf(payload, 'description') || textOf(payload, 'ruleName')) && (
            <p className="publish-history__detail-desc">
              {textOf(payload, 'description') || textOf(payload, 'ruleName')}
            </p>
          )}
          {remediation && (
            <>
              <div className="publish-history__detail-section-title">处置要求（remediation）</div>
              {infoGrid([['action', textOf(remediation, 'action')], ['scope', textOf(remediation, 'scope')]])}
            </>
          )}
          {chipsSection('作用对象（on）', relList(relations, 'on'))}
          {codeBlock('params', payload.params)}
        </>
      );
    }

    // 未知类型兜底：payload 键值全量展示（只读）。
    return (
      <>
        <div className="publish-history__pills">
          {stateBadge}
          {domainBadge}
          {versionBadge}
        </div>
        {infoGrid(Object.entries(payload))}
        {codeBlock('relations', relations)}
      </>
    );
  };

  return (
    <div className="publish-history">
      <div className="publish-history__bar">
        <span className="publish-history__bar-title">
          <History size={13} />
          本体发布历史
        </span>
        <span className="publish-history__bar-note">
          展开业务域浏览库表/指标/清洗/质检资源，点击资源查看只读详情；点节点标题可看全部资源
        </span>
        <span className="publish-history__bar-spacer" />
        <button
          className="publish-history__refresh"
          onClick={load}
          disabled={loading}
          title="刷新发布历史与各版本的域分组"
        >
          <RotateCw size={13} className={loading ? 'publish-history__spin' : ''} />
        </button>
        <button
          className="publish-history__publish"
          onClick={handlePublish}
          disabled={publishing}
          title="把当前工作区固化成不可变发布版，供智能体只读（不改动实体）"
        >
          <UploadCloud size={13} />
          {publishing ? '发布中...' : '发布本体'}
        </button>
      </div>

      {errorMessage && (
        <div className="publish-history__notice">
          <AlertCircle size={13} />
          <span>{errorMessage}</span>
        </div>
      )}

      {publishNotice && (
        <div
          className={`publish-history__notice ${publishNotice.kind === 'ok' ? 'publish-history__notice--ok' : 'publish-history__notice--error'}`}
        >
          {publishNotice.kind === 'ok' ? <UploadCloud size={13} /> : <AlertCircle size={13} />}
          <span>{publishNotice.text}</span>
        </div>
      )}

      <div className="publish-history__scroll">
        {!errorMessage && (
          <div className="publish-history__timeline">
            {nodes.map(node => {
              const isPending = node.kind === 'pending';
              return (
                <div
                  key={node.key}
                  className={`publish-history__node ${isPending ? 'publish-history__node--pending' : ''}`}
                  onClick={() => openModal(node)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={event => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      openModal(node);
                    }
                  }}
                >
                  <span
                    className={`publish-history__dot ${isPending ? 'publish-history__dot--pending' : ''}`}
                  />
                  <div className="publish-history__node-head">
                    <span className="publish-history__node-title">
                      {isPending ? (
                        <>
                          <Clock size={13} />
                          待发布
                        </>
                      ) : (
                        <>
                          <GitBranch size={13} />
                          已发布
                          {formatPublishTime(node.version.publishedAt) &&
                            `（${formatPublishTime(node.version.publishedAt)}）`}
                        </>
                      )}
                    </span>
                    <span className="publish-history__node-meta">
                      {isPending ? (
                        <span className="publish-history__badge publish-history__badge--pending">当前工作区</span>
                      ) : (
                        <>
                          <span className="publish-history__badge">v{node.version.publishVersion}</span>
                          <span className="publish-history__badge">{node.version.assetCount} 资产</span>
                          {node.version.contentHash && (
                            <span
                              className="publish-history__badge publish-history__badge--hash"
                              title={node.version.contentHash}
                            >
                              {node.version.contentHash.slice(0, 10)}
                            </span>
                          )}
                        </>
                      )}
                      <span
                        className="publish-history__open-hint"
                        title="查看该节点的全部资源（含术语/过程/维度）"
                      >
                        全部资源
                        <ChevronRight size={11} />
                      </span>
                    </span>
                  </div>
                  {renderDomainRows(node)}
                </div>
              );
            })}
            {!loading && versions.length === 0 && (
              <div className="publish-history__empty">还没有发布记录：发布本体后这里会按时间线记录每次发布</div>
            )}
          </div>
        )}
      </div>

      {modalTarget && (
        <div
          className="publish-history__backdrop"
          onMouseDown={event => event.target === event.currentTarget && closeModal()}
        >
          <div className="publish-history__modal" role="dialog" aria-modal="true" aria-label={modalTitle}>
            <div className="publish-history__modal-head">
              <h3 className="publish-history__modal-title">{modalTitle}</h3>
              <span className="publish-history__modal-sub">
                {modalAssetCount !== null ? `共 ${modalAssetCount} 个资产` : ''}
                {modalTarget.kind === 'pending' ? '（当前工作区内容，含草稿）' : ''}
              </span>
              <button className="publish-history__modal-close" onClick={closeModal} aria-label="关闭">
                <X size={15} />
              </button>
            </div>
            <div className="publish-history__modal-body">
              {sections === null && <div className="publish-history__empty">资源明细装载中...</div>}
              {sections !== null && modalError && (
                <div className="publish-history__notice publish-history__notice--error">
                  <AlertCircle size={13} />
                  <span>{modalError}</span>
                </div>
              )}
              {sections !== null && !modalError && sections.length === 0 && (
                <div className="publish-history__empty">该节点没有可读资产</div>
              )}
              {sections !== null &&
                !modalError &&
                sections.map(section => (
                  <div key={section.entityType} className="publish-history__section">
                    <div className="publish-history__section-head">
                      <span className="publish-history__section-label">{section.label}</span>
                      <span className="publish-history__section-count">{section.total}</span>
                    </div>
                    <div className="publish-history__names">
                      {section.entries.map((entry, index) => (
                        <div
                          key={`${section.entityType}-${index}`}
                          className="publish-history__asset"
                          title={entry.meta ? `${entry.name} · ${entry.meta}` : entry.name}
                        >
                          <div className="publish-history__asset-head">
                            {entry.state !== 'published' && (
                              <span
                                className={`publish-history__state publish-history__state--${entry.state}`}
                                title={PUBLISH_STATE_LABEL[entry.state] || entry.state}
                              >
                                {PUBLISH_STATE_LABEL[entry.state] || entry.state}
                              </span>
                            )}
                            <span className="publish-history__asset-name">{entry.name}</span>
                            {entry.createdAt && (
                              <span
                                className="publish-history__asset-time"
                                title={
                                  entry.updatedAt && entry.updatedAt !== entry.createdAt
                                    ? `创建 ${formatAssetTime(entry.createdAt)}，更新 ${formatAssetTime(entry.updatedAt)}`
                                    : `创建 ${formatAssetTime(entry.createdAt)}`
                                }
                              >
                                {formatAssetTime(entry.createdAt)}
                              </span>
                            )}
                          </div>
                          {entry.meta && <div className="publish-history__asset-meta">{entry.meta}</div>}
                        </div>
                      ))}
                    </div>
                    {section.truncated && (
                      <div className="publish-history__section-note">
                        共 {section.total} 条，仅展示前 {NAME_LIST_CAP} 条
                      </div>
                    )}
                  </div>
                ))}
            </div>
            <div className="publish-history__modal-foot">
              <button className="publish-history__modal-btn" onClick={closeModal}>
                关闭
              </button>
            </div>
          </div>
        </div>
      )}

      {detailTarget && (
        <div
          className="publish-history__backdrop"
          onMouseDown={event => event.target === event.currentTarget && closeDetail()}
        >
          <div
            className="publish-history__modal"
            role="dialog"
            aria-modal="true"
            aria-label={`${resourceLabelOf(detailTarget.entityType)}详情`}
          >
            <div className="publish-history__modal-head">
              <span className="publish-history__detail-icon">
                {React.createElement(RESOURCE_ICONS[detailTarget.entityType] || Table2, { size: 15 })}
              </span>
              <h3 className="publish-history__modal-title">
                {displayNameOf(detailTarget.assetId, detailTarget.entityType)}
              </h3>
              <span className="publish-history__modal-sub">
                {resourceLabelOf(detailTarget.entityType)} · 只读详情（修改请到对应模块）
              </span>
              <button className="publish-history__modal-close" onClick={closeDetail} aria-label="关闭">
                <X size={15} />
              </button>
            </div>
            <div className="publish-history__modal-body">
              {detailLoading && !detail && <div className="publish-history__empty">详情装载中...</div>}
              {detailError && !detail && (
                <div className="publish-history__notice publish-history__notice--error">
                  <AlertCircle size={13} />
                  <span>{detailError}</span>
                </div>
              )}
              {detail && renderDetailBody()}
            </div>
            <div className="publish-history__modal-foot">
              <span className="publish-history__readonly-note">
                <ShieldCheck size={11} />
                发布历史只读：此处不提供修改入口
              </span>
              <button className="publish-history__modal-btn" onClick={closeDetail}>
                关闭
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default PublishHistoryTab;
