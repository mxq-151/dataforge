/**
 * SQL 本体校验 issues 面板。
 *
 * 三层语义并列且可区分（设计文档 §9.2）：
 * - 角色/单语句闸口：由编辑器本地闸口产生，展示为编辑区下方红色条（不在本面板内）；
 * - 语法（AST）：`parseable=false` / `W_PARSE_FAILED` / `R0_GUARD_UNAVAILABLE`；
 * - 本体语义：`R1…R4` 规则码，按规则码分组展示。
 *
 * 展示规范（§9.3）：规则码可点击复制、statementIndex、等宽 sqlSnippet、suggestion、
 * impact、assetIds 可打开资产抽屉；抽屉内必须带 publishVersion，走 /assets/published。
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, ChevronDown, ChevronRight, ExternalLink, ShieldAlert, ShieldCheck, X } from 'lucide-react';
import { ontologyApi } from '../../api/ontology';
import type { PublishedAssetVO } from '../../api/ontology';
import type { OntologyMeta } from '../../api/envelope';
import {
  displaySeverity,
  groupIssuesByStatement,
  isNoBaseline,
  issueLayer,
  layerLabel,
  resolveGuardMode,
  staleVersionNotice,
  summarizeSqlOntology
} from '../../api/sqlOntology';
import type {
  SqlOntologyBlockedPayload,
  SqlOntologyIssue,
  SqlOntologyValidation
} from '../../api/sqlOntology';
import './SqlOntologyIssuesPanel.css';

export interface SqlOntologyIssuesPanelProps {
  validation: SqlOntologyValidation | null;
  meta?: OntologyMeta;
  blocked?: SqlOntologyBlockedPayload | null;
  validating?: boolean;
  /** 重新校验（stale 黄条按钮）。 */
  onRevalidate?: () => void;
  onClose?: () => void;
}

interface AssetDrawerState {
  assetId: string;
  publishVersion: number | null;
}

function severityClass(severity: 'error' | 'warning'): string {
  return severity === 'error' ? 'sql-guard__issue--error' : 'sql-guard__issue--warning';
}

function AssetDrawer({ state, onClose }: { state: AssetDrawerState; onClose: () => void }) {
  const [asset, setAsset] = useState<PublishedAssetVO | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setAsset(null);
    ontologyApi
      .listPublishedAssetsByIds({
        assetIds: [state.assetId],
        ...(state.publishVersion !== null ? { publishVersion: state.publishVersion } : {}),
        includePayload: true
      })
      .then(res => {
        if (cancelled) return;
        const hit = res.data.assets.find(item => item.assetId === state.assetId) ?? res.data.assets[0];
        if (!hit) {
          setError('该发布版中未找到此资产（可能已下线或版本不含该资产）');
          return;
        }
        setAsset(hit);
      })
      .catch(err => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [state.assetId, state.publishVersion]);

  return (
    <div className="sql-guard__drawer-backdrop" onClick={onClose}>
      <aside className="sql-guard__drawer" onClick={event => event.stopPropagation()}>
        <header className="sql-guard__drawer-head">
          <div>
            <div className="sql-guard__drawer-title">{state.assetId}</div>
            <div className="sql-guard__drawer-sub">
              {state.publishVersion !== null ? `发布版 v${state.publishVersion}` : '未指定发布版'}
              {asset ? ` · ${asset.entityType} · v${asset.assetVersion}` : ''}
            </div>
          </div>
          <button className="sql-guard__icon-btn" onClick={onClose} title="关闭">
            <X size={14} />
          </button>
        </header>
        <div className="sql-guard__drawer-body">
          {loading && <div className="sql-guard__muted">加载中…</div>}
          {!loading && error && <div className="sql-guard__error-text">{error}</div>}
          {!loading && !error && asset && (
            <pre className="sql-guard__payload">{JSON.stringify(asset.payload, null, 2)}</pre>
          )}
        </div>
      </aside>
    </div>
  );
}

function IssueCard({
  issue,
  mode,
  onOpenAsset
}: {
  issue: SqlOntologyIssue;
  mode: ReturnType<typeof resolveGuardMode>;
  onOpenAsset: (assetId: string) => void;
}) {
  const severity = displaySeverity(issue, mode);
  const layer = issueLayer(issue);
  const [copied, setCopied] = useState(false);
  const copyCode = useCallback(() => {
    void navigator.clipboard?.writeText(issue.code).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    }).catch(() => undefined);
  }, [issue.code]);

  return (
    <div className={`sql-guard__issue ${severityClass(severity)}`}>
      <div className="sql-guard__issue-head">
        <span className={`sql-guard__layer sql-guard__layer--${layer}`}>{layerLabel(layer)}</span>
        <button className="sql-guard__rule" onClick={copyCode} title="点击复制规则码">
          {issue.code}
        </button>
        <span className="sql-guard__stmt">第 {(issue.statementIndex ?? 0) + 1} 条</span>
        <span className={`sql-guard__severity sql-guard__severity--${severity}`}>
          {severity === 'error' ? '错误' : '警告'}
        </span>
        {copied && <span className="sql-guard__copied">已复制</span>}
      </div>
      <div className="sql-guard__message">{issue.message}</div>
      {issue.sqlSnippet && (
        <pre className="sql-guard__snippet">
          <code>{issue.sqlSnippet}</code>
        </pre>
      )}
      {issue.suggestion && <div className="sql-guard__hint">建议：{issue.suggestion}</div>}
      {issue.impact && <div className="sql-guard__hint sql-guard__hint--impact">影响：{issue.impact}</div>}
      {issue.assetIds && issue.assetIds.length > 0 && (
        <div className="sql-guard__assets">
          {issue.assetIds.map(assetId => (
            <button key={assetId} className="sql-guard__asset" onClick={() => onOpenAsset(assetId)}>
              <ExternalLink size={11} />
              <span>{assetId}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

const SqlOntologyIssuesPanel: React.FC<SqlOntologyIssuesPanelProps> = ({
  validation,
  meta,
  blocked,
  validating,
  onRevalidate,
  onClose
}) => {
  const [collapsed, setCollapsed] = useState(false);
  const [drawer, setDrawer] = useState<AssetDrawerState | null>(null);
  const [pinnedVersion, setPinnedVersion] = useState<number | null>(null);

  useEffect(() => {
    const version = meta?.publishVersion ?? validation?.publishVersion ?? blocked?.publishVersion;
    if (typeof version === 'number') setPinnedVersion(version);
  }, [meta?.publishVersion, validation?.publishVersion, blocked?.publishVersion]);

  const mode = resolveGuardMode(validation);
  const summary = useMemo(
    () =>
      summarizeSqlOntology({
        validation: validation ?? {
          ok: true,
          parseable: true,
          publishVersion: null,
          mode: 'enforce',
          statements: [],
          issues: []
        },
        meta,
        ...(blocked ? { blocked } : {})
      }),
    [validation, meta, blocked]
  );
  const issues = useMemo(
    () => [...(validation?.issues ?? []), ...(blocked?.issues ?? [])],
    [validation, blocked]
  );
  const groups = useMemo(() => groupIssuesByStatement(issues), [issues]);
  const staleNotice = staleVersionNotice(meta);
  const guardDisabled = mode === 'off';
  const noBaseline = isNoBaseline(meta);

  if (!validation && !blocked && !validating) return null;

  return (
    <section className={`sql-guard ${summary.blocked ? 'sql-guard--blocked' : ''}`}>
      {staleNotice && (
        <div className="sql-guard__banner sql-guard__banner--stale">
          <AlertTriangle size={13} />
          <span>{staleNotice}</span>
          {onRevalidate && (
            <button className="sql-guard__banner-btn" onClick={onRevalidate} disabled={validating}>
              重新校验
            </button>
          )}
        </div>
      )}

      <header className="sql-guard__head">
        <button className="sql-guard__icon-btn" onClick={() => setCollapsed(value => !value)} title={collapsed ? '展开' : '收起'}>
          {collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
        </button>
        <span className={`sql-guard__title ${summary.blocked ? 'sql-guard__title--blocked' : ''}`}>
          {summary.blocked ? <ShieldAlert size={13} /> : <ShieldCheck size={13} />}
          {summary.title}
        </span>
        {summary.observe && <span className="sql-guard__badge sql-guard__badge--observe">观察期</span>}
        {guardDisabled && <span className="sql-guard__badge">开关关闭</span>}
        {noBaseline && <span className="sql-guard__badge">无发布基线</span>}
        {typeof pinnedVersion === 'number' && <span className="sql-guard__badge">v{pinnedVersion}</span>}
        {summary.errorCount > 0 && <span className="sql-guard__count sql-guard__count--error">{summary.errorCount} 错误</span>}
        {summary.warningCount > 0 && <span className="sql-guard__count sql-guard__count--warning">{summary.warningCount} 警告</span>}
        {validating && <span className="sql-guard__muted">校验中…</span>}
        {onClose && (
          <button className="sql-guard__icon-btn sql-guard__close" onClick={onClose} title="关闭">
            <X size={13} />
          </button>
        )}
      </header>

      {!collapsed && (
        <div className="sql-guard__body">
          {guardDisabled && (
            <div className="sql-guard__notice">本体校验总开关已关闭：本次未做本体校验，结果按未校验处理。</div>
          )}
          {noBaseline && (
            <div className="sql-guard__notice">尚未发布本体，本次未做本体校验（不代表通过）。</div>
          )}
          {validation && !validation.parseable && (
            <div className="sql-guard__notice sql-guard__notice--syntax">
              语法解析失败：该问题来自 AST 解析层（W_PARSE_FAILED），与角色闸口/本体规则不是同一层。
            </div>
          )}
          {!validation && blocked && (
            <div className="sql-guard__notice">执行请求被后端本体守卫拒绝（409 E_SQL_ONTOLOGY_BLOCKED）。</div>
          )}
          {groups.length === 0 && !guardDisabled && !noBaseline && (
            <div className="sql-guard__muted">未发现规则问题。</div>
          )}
          {groups.map(group => (
            <div key={group.statementIndex} className="sql-guard__group">
              {groups.length > 1 && <div className="sql-guard__group-head">第 {group.statementIndex + 1} 条语句</div>}
              {group.issues.map((issue, index) => (
                <IssueCard
                  key={`${issue.code}:${group.statementIndex}:${index}`}
                  issue={issue}
                  mode={mode}
                  onOpenAsset={assetId =>
                    setDrawer({ assetId, publishVersion: pinnedVersion })
                  }
                />
              ))}
            </div>
          ))}
        </div>
      )}

      {drawer && <AssetDrawer state={drawer} onClose={() => setDrawer(null)} />}
    </section>
  );
};

export default SqlOntologyIssuesPanel;
