/**
 * 发布中心（知识库 → 发布历史）：全局 precheck、发布、投影重试与版本资源浏览
 *
 * ── 数据来源 ────────────────────────────────────────────────
 * - 两个页签：「待发布」与「已发布」，资源明细都用普通表格内联展示，不再使用模态框；
 * - 待发布：GET /api/asset-contract/releases/pending，只包含已审批但尚未进入发布版的新增/修改；
 * - 预检：GET /api/asset-contract/releases/precheck，完整展示 violations，不通过禁止直接发布；
 * - 已发布：GET /api/asset-contract/releases（倒序，取最近 N 个发布版）供版本下拉，
 *   所选版本的资源经 GET /api/asset-contract/releases/assets 装载（多类型逗号合并一次请求，
 *   offset 分页累加）；两种查看模式——
 *   全量：所选版本的全部资源；
 *   增量：所选版本相对上一发布版的变更（assetId 新出现=新增，contentHash 变化=修改，
 *   前端 diffPublishedAssets 纯函数计算，首个发布版全部视为新增）；
 * - 点右上角「全局发布」把已审批工作区固化为不可变发布版（POST /api/asset-contract/releases），
 *   发布后自动刷新待发布增量与版本历史；门禁拒绝（业务码 409）时原样展示违规原因；
 * - 除发布动作外，本页签对资产只读。
 */

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { AlertCircle, History, RotateCw, UploadCloud } from 'lucide-react';
import { ontologyApi } from '../../api/ontology';
import type {
  PublishedAssetVO,
  PublishPendingVO,
  PublishPrecheckVO,
  PublishVersionVO,
  PublishViolation
} from '../../api/ontology';
import { ApiError } from '../../api';
import { collectPublishedAssets } from '../asset-catalog/ontologyAssetModel';
import {
  buildDeltaSections,
  buildPendingSections,
  buildResourceSections,
  diffPublishedAssets,
  formatAssetTime,
  formatPublishTime,
  NAME_LIST_CAP,
  PENDING_CHANGE_LABEL,
  PUBLISH_STATE_LABEL,
  RESOURCE_TYPES
} from './publishHistoryModel';
import './PublishHistoryTab.css';

/** 已发布页签展示的发布版个数（/publish/versions 倒序取前 N）。 */
const PUBLISH_VERSION_LIMIT = 12;
/** 单版本资源清单分页：单页 100（/publish/assets 后端上限），最多 50 页，超出截断提示。 */
const PAGE_SIZE = 100;
const MAX_PAGES = 50;

/** 后端实际完成态为 DONE；对接文档另写 READY，两者都视为图已就绪。 */
export const projectionReady = (state?: string | null): boolean =>
  state === 'DONE' || state === 'READY';

export const projectionFailure = (result: {
  projected?: boolean;
  projectionState?: string | null;
  error?: string | null;
}): string | null => {
  if (result.projected === false || result.projectionState === 'FAILED') {
    return result.error || `投影状态 ${result.projectionState ?? 'FAILED'}`;
  }
  return null;
};

/** 表格一行（待发布与已发布共用）。 */
interface TableRow {
  key: string;
  name: string;
  typeLabel: string;
  state: string;
  time: string;
  meta: string;
  changeType?: string;
}

/** 某个发布版的资源明细装载结果。 */
interface VersionResources {
  loading: boolean;
  error: string | null;
  rows: TableRow[];
  /** 原始清单行（增量模式与上一版本做差集用）。 */
  assets: PublishedAssetVO[];
  /** 该版本资源的整体总数（服务端 total，不受展示条数截断影响）。 */
  total: number;
  /** 清单超过页数上限被截断（展示条数 < total）。 */
  truncated: boolean;
}

/** 已发布页签查看模式：全量=所选版本全部资源；增量=相对上一发布版的变更（新增/修改）。 */
type ResourceMode = 'full' | 'delta';

const PublishHistoryTab: React.FC = () => {
  const [activeTab, setActiveTab] = useState<'pending' | 'published'>('pending');
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  /** 待发布增量（对比最近一次成功发布版）。 */
  const [pending, setPending] = useState<PublishPendingVO | null>(null);
  const [pendingLoading, setPendingLoading] = useState(false);
  const [pendingError, setPendingError] = useState<string | null>(null);
  /** 发布结果提示（成功/失败独立，失败不清空时间线的 errorMessage）。 */
  const [publishNotice, setPublishNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [precheck, setPrecheck] = useState<PublishPrecheckVO | null>(null);
  const [precheckLoading, setPrecheckLoading] = useState(false);
  const [precheckError, setPrecheckError] = useState<string | null>(null);
  const [gateViolations, setGateViolations] = useState<PublishViolation[]>([]);
  const [projectionBusy, setProjectionBusy] = useState(false);
  const [currentVersion, setCurrentVersion] = useState<PublishVersionVO | null>(null);
  const [versions, setVersions] = useState<PublishVersionVO[]>([]);
  /** 已发布页签当前查看的发布版（默认最新一个，versions 倒序首个）。 */
  const [selectedVersion, setSelectedVersion] = useState<number | null>(null);
  /** 查看模式：全量（所选版本全部资源）或增量（相对上一发布版的变更）。 */
  const [resourceMode, setResourceMode] = useState<ResourceMode>('full');
  /** 每个发布版的资源表格缓存（发布版不可变，可安全复用）。 */
  const [versionResources, setVersionResources] = useState<Record<number, VersionResources>>({});
  const versionResourcesRef = useRef<Record<number, VersionResources>>({});
  const resourceInFlight = useRef<Set<number>>(new Set());

  /** 待发布增量：后端只返回新增/修改，删除类不进入列表。 */
  const loadPending = useCallback(async () => {
    setPendingLoading(true);
    setPendingError(null);
    try {
      const res = await ontologyApi.getPublishPending();
      if (res.code !== 200 || !res.data) {
        throw new Error(`HTTP ${res.code}`);
      }
      setPending(res.data);
    } catch (error) {
      setPending(null);
      setPendingError(
        `待发布资源读取失败：${error instanceof Error ? error.message : '后端不可达或未授权'}`
      );
    } finally {
      setPendingLoading(false);
    }
  }, []);

  /** 发布版本历史。 */
  const loadVersions = useCallback(async () => {
    setLoading(true);
    setErrorMessage(null);
    try {
      const res = await ontologyApi.listPublishVersions(PUBLISH_VERSION_LIMIT);
      if (res.code !== 200 || !res.data) {
        throw new Error(`发布历史读取失败: HTTP ${res.code}`);
      }
      const list = res.data ?? [];
      setVersions(list);
      // 默认查看最新一个发布版（已装载过的不重置用户选择）。
      setSelectedVersion(prev => {
        if (prev && list.some(version => version.publishVersion === prev)) {
          return prev;
        }
        return list[0]?.publishVersion ?? null;
      });
    } catch (error) {
      console.error('发布历史读取失败:', error);
      const message =
        error instanceof Error && /E_PUBLISH_VERSION_NOT_FOUND|尚无发布版本/.test(error.message)
          ? '本体还没有发布版本：点右上角「发布本体」固化当前工作区，这里才会出现发布记录'
          : `发布历史读取失败：${error instanceof Error ? error.message : '后端不可达或未授权'}`;
      setErrorMessage(message);
      setVersions([]);
    } finally {
      setLoading(false);
    }
  }, []);

  const loadPrecheck = useCallback(async () => {
    setPrecheckLoading(true);
    setPrecheckError(null);
    try {
      const res = await ontologyApi.getPublishPrecheck();
      setPrecheck(res.data);
    } catch (error) {
      setPrecheck(null);
      setPrecheckError(error instanceof Error ? error.message : String(error));
    } finally {
      setPrecheckLoading(false);
    }
  }, []);

  const loadCurrent = useCallback(async () => {
    try {
      const res = await ontologyApi.getPublishCurrent();
      setCurrentVersion(res.data ?? null);
    } catch (error) {
      if (!(error instanceof ApiError && error.code === 404)) {
        console.warn('当前发布版读取失败:', error);
      }
      setCurrentVersion(null);
    }
  }, []);

  const load = useCallback(async () => {
    await Promise.all([loadVersions(), loadPending(), loadPrecheck(), loadCurrent()]);
  }, [loadVersions, loadPending, loadPrecheck, loadCurrent]);

  useEffect(() => {
    load();
  }, [load]);

  /** 装载某个发布版的全部资源并拍平成表格行（新读面：多类型一次合并请求，offset 翻页累加）。 */
  const loadVersionResources = useCallback(async (publishVersion: number) => {
    if (versionResourcesRef.current[publishVersion] || resourceInFlight.current.has(publishVersion)) {
      return;
    }
    resourceInFlight.current.add(publishVersion);
    setVersionResources(prev => ({
      ...prev,
      [publishVersion]: { loading: true, error: null, rows: [], assets: [], total: 0, truncated: false }
    }));
    try {
      const result = await collectPublishedAssets<PublishedAssetVO>(async (offset, limit) => {
        const res = await ontologyApi.listPublishedAssets({
          entityType: RESOURCE_TYPES.map(type => type.entityType).join(','),
          publishVersion,
          offset,
          limit,
          includePayload: true
        });
        if (res.code !== 200 || !res.data) {
          throw new Error(`资源明细读取失败: HTTP ${res.code}`);
        }
        return { assets: res.data.assets ?? [], total: res.data.total ?? 0 };
      }, { pageSize: PAGE_SIZE, maxPages: MAX_PAGES });
      const { sections } = buildResourceSections(result.rows, result.total);
      const rows: TableRow[] = sections.flatMap(section =>
        section.entries.map(entry => ({
          key: `${section.entityType}:${entry.assetId}`,
          name: entry.name,
          typeLabel: section.label,
          state: entry.state,
          time: entry.updatedAt || entry.createdAt,
          meta: entry.meta
        }))
      );
      const value: VersionResources = {
        loading: false,
        error: null,
        rows,
        assets: result.rows,
        total: result.total,
        truncated: result.truncated
      };
      versionResourcesRef.current = { ...versionResourcesRef.current, [publishVersion]: value };
      setVersionResources(prev => ({ ...prev, [publishVersion]: value }));
    } catch (error) {
      setVersionResources(prev => ({
        ...prev,
        [publishVersion]: {
          loading: false,
          error: error instanceof Error ? error.message : '资源明细读取失败',
          rows: [],
          assets: [],
          total: 0,
          truncated: false
        }
      }));
    } finally {
      resourceInFlight.current.delete(publishVersion);
    }
  }, []);

  /** 增量模式的对比基线：versions 倒序表中当前版本的下一个（更早的）发布版。 */
  const previousVersionOf = useCallback(
    (publishVersion: number): PublishVersionVO | null => {
      const index = versions.findIndex(version => version.publishVersion === publishVersion);
      return index >= 0 ? versions[index + 1] ?? null : null;
    },
    [versions]
  );

  // 已发布页签只装载当前查看版本（增量模式还要装载其上一版本做基线），其余版本按需补装。
  useEffect(() => {
    if (selectedVersion == null) {
      return;
    }
    void loadVersionResources(selectedVersion);
    const previous = previousVersionOf(selectedVersion);
    if (previous) {
      void loadVersionResources(previous.publishVersion);
    }
  }, [selectedVersion, previousVersionOf, loadVersionResources]);

  /**
   * 发布本体：把当前工作区固化成不可变发布版，发布成功后重建待发布增量与版本历史。
   *
   * 门禁拒绝时后端返回业务码 409，违规列表在 ApiError.data，原样展示，不做成功兜底。
   */
  const handlePublish = useCallback(async () => {
    if (precheck && !precheck.passable) {
      setPublishNotice({ kind: 'error', text: '发布前检查未通过，请先处理下方全部违规；已停止发布。' });
      return;
    }
    setPublishing(true);
    setPublishNotice(null);
    setGateViolations([]);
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
          : `已全局发布 v${vo.publishVersion}（${vo.assetCount} 个资产，contentHash ${String(vo.contentHash ?? '-').slice(0, 12)}）${vo.warning ? `；${vo.warning}` : ''}`
      });
      await load();
    } catch (error) {
      console.error('发布失败:', error);
      let text = `发布失败：${error instanceof Error ? error.message : String(error)}`;
      if (error instanceof ApiError && error.code === 409) {
        const raw = error.data && typeof error.data === 'object' && 'data' in error.data
          ? (error.data as { data?: unknown }).data
          : error.data;
        const violations = Array.isArray(raw) ? raw as PublishViolation[] : [];
        setGateViolations(violations);
        text = violations.length > 0
          ? `发布被门禁拒绝，共 ${violations.length} 项违规；请在下方“发布前检查”查看完整列表。`
          : `发布被拒绝：${error.message}`;
        await loadPrecheck().catch(() => undefined);
      }
      setPublishNotice({ kind: 'error', text });
    } finally {
      setPublishing(false);
    }
  }, [load, precheck, loadPrecheck]);

  const allViolations = useMemo(() => {
    const seen = new Set<string>();
    return [...(precheck?.violations ?? []), ...gateViolations].filter(item => {
      const key = [item.rule ?? item.code, item.assetId, item.message].join('|');
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });
  }, [precheck, gateViolations]);

  const retryProjection = useCallback(async (version: number) => {
    setProjectionBusy(true);
    setPublishNotice(null);
    try {
      const res = await ontologyApi.retryProjection(version);
      const failure = projectionFailure(res.data);
      setPublishNotice(failure
        ? { kind: 'error', text: `v${version} 投影失败：${failure}；数据库发布仍保留，可修复后重试` }
        : { kind: 'ok', text: `v${version} 投影完成：${res.data?.projectionState ?? 'DONE'}${res.data?.projectedTriples != null ? ` · ${res.data.projectedTriples} triples` : ''}` });
      await loadVersions();
    } catch (error) {
      setPublishNotice({ kind: 'error', text: `v${version} 投影重试失败：${error instanceof Error ? error.message : String(error)}` });
    } finally {
      setProjectionBusy(false);
    }
  }, [loadVersions]);

  /** 待发布增量只展示新增/修改（后端口径，前端过滤兜底）。 */
  const visiblePending = useMemo(
    () => (pending?.assets ?? []).filter(asset => asset.changeType !== 'deleted'),
    [pending]
  );

  const pendingSections = useMemo(() => buildPendingSections(visiblePending), [visiblePending]);

  const pendingRows = useMemo<TableRow[]>(
    () =>
      pendingSections.flatMap(section =>
        section.entries.map(entry => ({
          key: `${section.entityType}:${entry.assetId}`,
          name: entry.name,
          typeLabel: section.label,
          state: entry.state,
          time: entry.updatedAt,
          meta: entry.meta,
          changeType: entry.changeType
        }))
      ),
    [pendingSections]
  );

  /** 当前查看版本的资源装载结果。 */
  const selectedResources = selectedVersion != null ? versionResources[selectedVersion] : undefined;
  /** 增量基线版本（当前版本的下一个更早发布版；首个发布版无基线）。 */
  const baselineVersion = selectedVersion != null ? previousVersionOf(selectedVersion) : null;
  const baselineResources = baselineVersion ? versionResources[baselineVersion.publishVersion] : undefined;

  /** 全量模式表格行：所选版本已构建的 rows（缓存，装载中为空）。 */
  const fullRows = useMemo(() => selectedResources?.rows ?? [], [selectedResources]);

  /** 增量模式：本版本资源相对上一版本的变更，按资源类型分组。 */
  const deltaSections = useMemo(() => {
    if (!selectedResources || selectedResources.loading || selectedResources.error) {
      return [];
    }
    if (baselineVersion && (!baselineResources || baselineResources.loading || baselineResources.error)) {
      return [];
    }
    return buildDeltaSections(diffPublishedAssets(selectedResources.assets, baselineResources?.assets ?? null));
  }, [selectedResources, baselineResources, baselineVersion]);

  const deltaRows = useMemo<TableRow[]>(
    () =>
      deltaSections.flatMap(section =>
        section.entries.map(entry => ({
          key: `${section.entityType}:${entry.assetId}:${entry.changeType ?? ''}`,
          name: entry.name,
          typeLabel: section.label,
          state: entry.state,
          time: entry.updatedAt || entry.createdAt,
          meta: entry.meta,
          changeType: entry.changeType ?? ''
        }))
      ),
    [deltaSections]
  );

  const selectedLoading =
    !selectedResources ||
    selectedResources.loading ||
    (resourceMode === 'delta' &&
      baselineVersion != null &&
      (!baselineResources || baselineResources.loading));
  const selectedError = selectedResources?.error ?? null;
  const selectedTotal = selectedResources?.total ?? 0;
  const selectedTruncated =
    Boolean(selectedResources?.truncated) || deltaSections.some(section => section.truncated);

  const pendingTruncatedNote = useMemo(() => {
    const shown = pendingSections.reduce((sum, section) => sum + section.entries.length, 0);
    if (pendingRows.length === 0 || shown >= visiblePending.length) {
      return '';
    }
    return `共 ${visiblePending.length} 条，仅展示前 ${NAME_LIST_CAP} 条/类型`;
  }, [pendingSections, pendingRows.length, visiblePending.length]);

  const stateLabel = (state: string): string => PUBLISH_STATE_LABEL[state] || state;

  /** 待发布表格：资源类型 / 资源名称 / 变更 / 资源状态 / 更新时间 / 资源摘要。 */
  const renderPendingTable = (rows: TableRow[]) => (
    <table className="publish-history__table">
      <thead>
        <tr>
          <th className="publish-history__col-type">资源类型</th>
          <th className="publish-history__col-name">资源名称</th>
          <th className="publish-history__col-change">变更</th>
          <th className="publish-history__col-state">资源状态</th>
          <th className="publish-history__col-time">更新时间</th>
          <th className="publish-history__col-meta">资源摘要</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(row => (
          <tr key={row.key}>
            <td className="publish-history__table-type">{row.typeLabel}</td>
            <td className="publish-history__table-name" title={row.name}>
              {row.name}
            </td>
            <td>
              <span
                className={`publish-history__change publish-history__change--${row.changeType}`}
              >
                {PENDING_CHANGE_LABEL[row.changeType ?? ''] || row.changeType}
              </span>
            </td>
            <td>
              <span className={`publish-history__state publish-history__state--${row.state}`}>
                {stateLabel(row.state)}
              </span>
            </td>
            <td className="publish-history__table-time">
              {row.time ? formatAssetTime(row.time) : '-'}
            </td>
            <td className="publish-history__table-meta">{row.meta || '-'}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );

  /** 已发布表格（全量模式）：资源类型 / 资源名称 / 资源状态 / 更新时间 / 资源摘要。 */
  const renderFullTable = (rows: TableRow[]) => (
    <table className="publish-history__table">
      <thead>
        <tr>
          <th className="publish-history__col-type">资源类型</th>
          <th className="publish-history__col-name">资源名称</th>
          <th className="publish-history__col-state">资源状态</th>
          <th className="publish-history__col-time">更新时间</th>
          <th className="publish-history__col-meta">资源摘要</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(row => (
          <tr key={row.key}>
            <td className="publish-history__table-type">{row.typeLabel}</td>
            <td className="publish-history__table-name" title={row.name}>
              {row.name}
            </td>
            <td>
              <span className={`publish-history__state publish-history__state--${row.state}`}>
                {stateLabel(row.state)}
              </span>
            </td>
            <td className="publish-history__table-time">
              {row.time ? formatAssetTime(row.time) : '-'}
            </td>
            <td className="publish-history__table-meta">{row.meta || '-'}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );

  /** 已发布页签：版本下拉 + 全量/增量模式切换 + 所选版本资源表。 */
  const renderPublishedTab = () => {
    if (errorMessage) {
      return null;
    }
    if (loading && versions.length === 0) {
      return <div className="publish-history__empty">发布历史装载中...</div>;
    }
    if (versions.length === 0) {
      return <div className="publish-history__empty">还没有发布记录：发布本体后这里会记录每次发布</div>;
    }
    const rows = resourceMode === 'full' ? fullRows : deltaRows;
    return (
      <div className="publish-history__pending">
        <div className="publish-history__pending-head">
          <span className="publish-history__pending-title">已发布资源</span>
          <select
            className="publish-history__select"
            value={selectedVersion ?? ''}
            onChange={event => setSelectedVersion(Number(event.target.value))}
            aria-label="选择发布版本"
          >
            {versions.map(version => (
              <option key={version.publishVersion} value={version.publishVersion}>
                v{version.publishVersion}
                {version.projectionState ? ` · 图 ${version.projectionState}` : ''}
                {version.publishedAt ? ` · ${formatPublishTime(version.publishedAt)}` : ''}
              </option>
            ))}
          </select>
          <div className="publish-history__mode" role="group" aria-label="查看模式">
            <button
              type="button"
              className={`publish-history__mode-btn ${resourceMode === 'full' ? 'publish-history__mode-btn--active' : ''}`}
              onClick={() => setResourceMode('full')}
              title="查看所选版本的全部资源"
            >
              全量
            </button>
            <button
              type="button"
              className={`publish-history__mode-btn ${resourceMode === 'delta' ? 'publish-history__mode-btn--active' : ''}`}
              onClick={() => setResourceMode('delta')}
              title="查看所选版本相对上一发布版的变更（新增 / 修改）"
            >
              增量
            </button>
          </div>
          <span className="publish-history__section-count">{rows.length} 条</span>
          <span className="publish-history__pending-baseline">
            {resourceMode === 'full'
              ? `v${selectedVersion} 全部资源`
              : baselineVersion
                ? `v${selectedVersion} 相对 v${baselineVersion.publishVersion} 的变更`
                : '首个发布版：无上一版本，全部视为新增'}
            {selectedVersion != null && selectedResources && !projectionReady(versions.find(item => item.publishVersion === selectedVersion)?.projectionState) && (
              <button
                type="button"
                className="publish-precheck__projection"
                disabled={projectionBusy}
                onClick={() => void retryProjection(selectedVersion)}
              >
                重试该版本图投影
              </button>
            )}
          </span>
        </div>
        {selectedLoading && (
          <div className="publish-history__section-note">资源明细装载中...</div>
        )}
        {selectedError && (
          <div className="publish-history__section-note publish-history__section-note--error">
            {selectedError}
          </div>
        )}
        {selectedTruncated && (
          <div className="publish-history__section-note">
            {resourceMode === 'full'
              ? `清单超过装载上限（单版 ${MAX_PAGES * PAGE_SIZE} 条，共 ${selectedTotal} 条），表格只展示装载到的条目`
              : '清单超过装载上限，变更列表可能缺条目'}
          </div>
        )}
        {rows.length > 0 && (
          <div className="publish-history__table-wrap">
            {resourceMode === 'full' ? renderFullTable(rows) : renderPendingTable(rows)}
          </div>
        )}
        {!selectedLoading && !selectedError && rows.length === 0 && (
          <div className="publish-history__table-empty">
            {resourceMode === 'delta' ? '与上一发布版相比无变更' : '没有可展示的发布资源'}
          </div>
        )}
      </div>
    );
  };

  /** 待发布页签：普通表格展示新增/修改的资源。 */
  const renderPendingTab = () => {
    if (pendingLoading && !pending) {
      return <div className="publish-history__empty">待发布资源装载中...</div>;
    }
    if (pendingError) {
      return (
        <div className="publish-history__notice publish-history__notice--error">
          <AlertCircle size={13} />
          <span>{pendingError}</span>
        </div>
      );
    }
    const baseline = pending?.publishVersion ?? null;
    if (pendingRows.length === 0) {
      return (
        <div className="publish-history__empty">
          {baseline
            ? `无待发布变更：当前工作区与最新发布版 v${baseline} 一致`
            : '当前工作区没有可发布的资源'}
        </div>
      );
    }
    return (
      <div className="publish-history__pending">
        <div className="publish-history__pending-head">
          <span className="publish-history__pending-title">待发布增量</span>
          <span className="publish-history__section-count">{visiblePending.length} 个资产</span>
          <span className="publish-history__pending-baseline">
            {baseline ? `对比发布版 v${baseline}` : '尚无发布版本'}
          </span>
        </div>
        <div className="publish-history__table-wrap">{renderPendingTable(pendingRows)}</div>
        {pendingTruncatedNote && (
          <div className="publish-history__section-note">{pendingTruncatedNote}</div>
        )}
      </div>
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
          待发布只展示新增/修改的资源；已发布页按版本查看，支持全量与增量（相对上一发布版）两种模式
        </span>
        <span className="publish-history__bar-spacer" />
        <button
          className="publish-history__refresh"
          onClick={load}
          disabled={loading}
          title="刷新待发布增量与版本历史"
        >
          <RotateCw size={13} className={loading ? 'publish-history__spin' : ''} />
        </button>
        <button
          className="publish-history__publish"
          onClick={handlePublish}
          disabled={publishing || (precheck !== null && !precheck.passable)}
          title={precheck && !precheck.passable ? '发布前检查存在阻断违规，请先处理' : '将已审批资产固化为全局不可变发布版；不等于模型上线或资产审批'}
        >
          <UploadCloud size={13} />
          {publishing ? '发布中...' : '全局发布'}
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

      <div className="publish-precheck">
        <div className="publish-precheck__head">
          <b>当前全局发布版</b>
          <span className={currentVersion ? 'publish-precheck__ok' : 'publish-precheck__bad'}>
            {currentVersion
              ? `v${currentVersion.publishVersion} · ${currentVersion.assetCount} 资产 · 图 ${currentVersion.projectionState ?? '未知'} · ${currentVersion.publishedAt ? formatPublishTime(currentVersion.publishedAt) : '时间未知'}`
              : '尚无当前发布版'}
          </span>
        </div>
      </div>

      <div className="publish-precheck">
        <div className="publish-precheck__head">
          <b>发布前检查</b>
          <span className={precheck?.passable ? 'publish-precheck__ok' : 'publish-precheck__bad'}>
            {precheckLoading ? '检查中…' : precheck ? (precheck.passable ? `可发布 · ${precheck.assetCount} 个资产 · schema ${precheck.schemaRelease ?? '—'}` : `不可发布 · ${precheck.violations?.length ?? 0} 项违规`) : '检查未获取'}
          </span>
          <button type="button" className="publish-history__refresh" onClick={() => void loadPrecheck()} title="重新预检" disabled={precheckLoading}>
            <RotateCw size={12} className={precheckLoading ? 'publish-history__spin' : ''} />
          </button>
          {versions[0] && versions[0].projectionState && !projectionReady(versions[0].projectionState) && (
            <button type="button" className="publish-precheck__projection" disabled={projectionBusy} onClick={() => void retryProjection(versions[0].publishVersion)}>
              重试 v{versions[0].publishVersion} 图投影（当前 {versions[0].projectionState}）
            </button>
          )}
        </div>
        {precheckError && <div className="publish-precheck__error">预检读取失败：{precheckError}；仍可尝试发布，门禁会再次校验。</div>}
        {allViolations.length > 0 && (
          <div className="publish-precheck__violations">
            {allViolations.map((violation, index) => (
              <div key={`${violation.rule}-${violation.assetId}-${index}`}>
                <code>{violation.rule ?? violation.code ?? 'VIOLATION'}</code>
                <span>{violation.assetId ?? '—'}</span>
                <p>{violation.message}</p>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="publish-history__tabs">
        <button
          className={`publish-history__tab ${activeTab === 'pending' ? 'publish-history__tab--active' : ''}`}
          onClick={() => setActiveTab('pending')}
        >
          待发布
          {visiblePending.length > 0 && (
            <span className="publish-history__tab-count">{visiblePending.length}</span>
          )}
        </button>
        <button
          className={`publish-history__tab ${activeTab === 'published' ? 'publish-history__tab--active' : ''}`}
          onClick={() => setActiveTab('published')}
        >
          已发布
          {versions.length > 0 && (
            <span className="publish-history__tab-count">{versions.length}</span>
          )}
        </button>
      </div>

      <div className="publish-history__scroll">
        {activeTab === 'pending' ? renderPendingTab() : renderPublishedTab()}
      </div>
    </div>
  );
};

export default PublishHistoryTab;
