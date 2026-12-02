/**
 * 本体发布历史页签（知识库 → 发布历史）
 *
 * ── 数据来源 ────────────────────────────────────────────────
 * - 两个页签：「待发布」与「已发布」，资源明细都用普通表格内联展示，不再使用模态框；
 * - 待发布：GET /api/ontology/v2/publish/pending，后端把当前工作区与最近一次成功
 *   发布版逐资产对比，只返回新增/修改的真实增量（删除类不展示）；已发布且内容一致
 *   的资产、从未审批的新草稿都不计入；
 * - 已发布：GET /api/ontology/v2/publish/versions（倒序，取最近 N 个发布版）并逐版本装载资源，
 *   合并成一张普通表格，列为「发布时间 / 资源类型 / 资源名称 / 资源状态 / 更新时间 / 资源摘要」；
 * - 点右上角「发布本体」把工作区固化为不可变发布版（POST /api/ontology/v2/publish），
 *   发布后自动刷新待发布增量与版本历史；门禁拒绝（业务码 409）时原样展示违规原因；
 * - 除发布动作外，本页签对资产只读。
 */

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { AlertCircle, History, RotateCw, UploadCloud } from 'lucide-react';
import { ontologyApi } from '../../api/ontology';
import type {
  AssetSummaryVO,
  PublishPendingVO,
  PublishVersionVO
} from '../../api/ontology';
import { ApiError } from '../../api';
import {
  buildPendingSections,
  buildResourceSections,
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
/** 资源表格逐类型装载的并发上限。 */
const FETCH_CONCURRENCY = 4;
/** 单类型清单页大小（后端单页上限 500）；表格展示另有 NAME_LIST_CAP 截断。 */
const PAGE_SIZE = 500;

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

/** 已发布汇总表一行：发布时间 + 该版本的资源信息。 */
interface PublishedRow {
  key: string;
  publishTime: string;
  typeLabel: string;
  name: string;
  state: string;
  updatedAt: string;
  meta: string;
}

/** 同一发布时间的多行合并为一组，渲染时发布时间列用 rowspan 只显示一次。 */
interface PublishedGroup {
  publishTime: string;
  rows: PublishedRow[];
}

/** 某个发布版的资源明细装载结果。 */
interface VersionResources {
  loading: boolean;
  error: string | null;
  rows: TableRow[];
  /** 该版本各类型清单的权威总数（不受展示条数截断影响）。 */
  total: number;
}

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
  const [versions, setVersions] = useState<PublishVersionVO[]>([]);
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
      setVersions(res.data ?? []);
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

  const load = useCallback(async () => {
    await Promise.all([loadVersions(), loadPending()]);
  }, [loadVersions, loadPending]);

  useEffect(() => {
    load();
  }, [load]);

  /** 装载某个发布版的全部资源并拍平成表格行。 */
  const loadVersionResources = useCallback(async (publishVersion: number) => {
    if (versionResourcesRef.current[publishVersion] || resourceInFlight.current.has(publishVersion)) {
      return;
    }
    resourceInFlight.current.add(publishVersion);
    setVersionResources(prev => ({
      ...prev,
      [publishVersion]: { loading: true, error: null, rows: [], total: 0 }
    }));
    try {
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
              scope: 'published',
              publishVersion,
              // 表格要展示 payload 摘要，一次带回来，避免逐条拉详情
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
            // 单类型缺失（旧版本无该实体类）按 0 处理；全部失败才算读取错误。
            failures += 1;
          }
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(FETCH_CONCURRENCY, RESOURCE_TYPES.length) }, () => worker())
      );
      if (failures === RESOURCE_TYPES.length) {
        throw new Error('资源明细读取失败：后端不可达、未授权，或本体还没有发布版本');
      }
      const sections = buildResourceSections(
        [...results.entries()].map(([entityType, hit]) => ({ entityType, ...hit }))
      );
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
        total: sections.reduce((sum, section) => sum + section.total, 0)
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
          total: 0
        }
      }));
    } finally {
      resourceInFlight.current.delete(publishVersion);
    }
  }, []);

  // 已发布页签是一张汇总表：版本列表就绪后，逐版本装载资源并合并成表格行。
  useEffect(() => {
    if (versions.length === 0) {
      return;
    }
    let cancelled = false;
    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (!cancelled && cursor < versions.length) {
        const version = versions[cursor];
        cursor += 1;
        await loadVersionResources(version.publishVersion);
      }
    };
    void Promise.all(
      Array.from({ length: Math.min(FETCH_CONCURRENCY, versions.length) }, () => worker())
    );
    return () => {
      cancelled = true;
    };
  }, [versions, loadVersionResources]);

  /**
   * 发布本体：把当前工作区固化成不可变发布版，发布成功后重建待发布增量与版本历史。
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

  /** 已发布资源汇总：把各发布版的资源行合并，携带该版本的发布时间。 */
  const publishedRows = useMemo<PublishedRow[]>(() => {
    const rows: PublishedRow[] = [];
    for (const version of versions) {
      const resources = versionResources[version.publishVersion];
      if (!resources || resources.loading || resources.error) {
        continue;
      }
      for (const row of resources.rows) {
        rows.push({
          key: `${version.publishVersion}:${row.key}`,
          publishTime: version.publishedAt ?? '',
          typeLabel: row.typeLabel,
          name: row.name,
          state: row.state,
          updatedAt: row.time,
          meta: row.meta
        });
      }
    }
    return rows;
  }, [versions, versionResources]);

  /** 按发布时间分组：同一发布时间的多行只显示一次发布时间，分组仍按时间倒序。 */
  const publishedGroups = useMemo<PublishedGroup[]>(() => {
    const byTime = new Map<string, PublishedRow[]>();
    for (const row of publishedRows) {
      const group = byTime.get(row.publishTime);
      if (group) {
        group.push(row);
      } else {
        byTime.set(row.publishTime, [row]);
      }
    }
    const timeValue = (value: string): number => {
      const parsed = Date.parse(value);
      return Number.isNaN(parsed) ? 0 : parsed;
    };
    return [...byTime.entries()]
      .map(([publishTime, rows]) => ({ publishTime, rows }))
      .sort((a, b) => timeValue(b.publishTime) - timeValue(a.publishTime));
  }, [publishedRows]);

  const publishedLoading = versions.some(version => {
    const resources = versionResources[version.publishVersion];
    return !resources || resources.loading;
  });

  const publishedErrors = versions
    .map(version => versionResources[version.publishVersion])
    .filter((resources): resources is VersionResources => Boolean(resources?.error))
    .map(resources => resources.error as string);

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

  /** 已发布汇总表：发布时间 / 资源类型 / 资源名称 / 资源状态 / 更新时间 / 资源摘要。 */
  const renderPublishedTable = () => (
    <table className="publish-history__table">
      <thead>
        <tr>
          <th className="publish-history__col-time">发布时间</th>
          <th className="publish-history__col-type">资源类型</th>
          <th className="publish-history__col-name">资源名称</th>
          <th className="publish-history__col-state">资源状态</th>
          <th className="publish-history__col-time">更新时间</th>
          <th className="publish-history__col-meta">资源摘要</th>
        </tr>
      </thead>
      <tbody>
        {publishedGroups.map(group =>
          group.rows.map((row, index) => (
            <tr key={row.key}>
              {index === 0 && (
                <td
                  className="publish-history__table-time publish-history__publish-time"
                  rowSpan={group.rows.length}
                >
                  {group.publishTime ? formatPublishTime(group.publishTime) : '-'}
                </td>
              )}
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
                {row.updatedAt ? formatAssetTime(row.updatedAt) : '-'}
              </td>
              <td className="publish-history__table-meta">{row.meta || '-'}</td>
            </tr>
          ))
        )}
      </tbody>
    </table>
  );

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

  /** 已发布页签：一张普通表格汇总各发布版的资源。 */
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
    if (publishedRows.length === 0 && publishedErrors.length > 0) {
      return (
        <div className="publish-history__notice publish-history__notice--error">
          <AlertCircle size={13} />
          <span>{publishedErrors[0]}</span>
        </div>
      );
    }
    return (
      <div className="publish-history__pending">
        <div className="publish-history__pending-head">
          <span className="publish-history__pending-title">已发布资源</span>
          <span className="publish-history__section-count">{publishedRows.length} 条</span>
          <span className="publish-history__pending-baseline">共 {versions.length} 个发布版</span>
        </div>
        {publishedLoading && (
          <div className="publish-history__section-note">资源明细装载中...</div>
        )}
        {publishedErrors.length > 0 && (
          <div className="publish-history__section-note publish-history__section-note--error">
            部分发布版资源读取失败：{publishedErrors[0]}
          </div>
        )}
        {publishedRows.length > 0 && (
          <div className="publish-history__table-wrap">{renderPublishedTable()}</div>
        )}
        {!publishedLoading && publishedErrors.length === 0 && publishedRows.length === 0 && (
          <div className="publish-history__table-empty">没有可展示的发布资源</div>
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
          待发布只展示新增/修改的资源；已发布页用一张表格汇总各发布版的资源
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
