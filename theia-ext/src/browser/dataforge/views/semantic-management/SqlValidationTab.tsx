/**
 * 语义管理「SQL 校验」页签：输入 SQL 并选择数据源，调用 semspec 的
 * POST /api/semspec/sql/validate 接口，判断 SQL 是否通过校验。
 *
 * 规则唯一实现方在后端，本页只消费校验结果：
 * - 顶部给出明确结论（校验通过 / 未通过 / 未校验）；
 * - 明细复用数据探索同款 SqlSemspecIssuesPanel，按语法层与语义规约层展示问题。
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertCircle, CheckCircle2, Loader2, RefreshCw, ShieldAlert, ShieldCheck } from 'lucide-react';
import { ApiError } from '../../api';
import { fetchAllDataSources } from '../../api/datasource';
import type { DataSource } from '../../api/datasource';
import type { SemspecMeta } from '../../api/envelope';
import { semspecApi } from '../../api/semspec';
import { extractSqlSemspecBlocked, summarizeSqlSemspec, sqlSemspecApi } from '../../api/sqlSemspec';
import type { SqlSemspecBlockedPayload, SqlSemspecValidation } from '../../api/sqlSemspec';
import SqlSemspecIssuesPanel from '../data-explore/SqlSemspecIssuesPanel';
import './SqlValidationTab.css';

type OutcomeTone = 'pass' | 'fail' | 'warn' | 'neutral';

interface Outcome {
  tone: OutcomeTone;
  label: string;
}

const EMPTY_VALIDATION: SqlSemspecValidation = {
  ok: true,
  parseable: true,
  publishVersion: null,
  mode: 'enforce',
  statements: [],
  issues: []
};

/** 根据后端校验结果推导顶部结论；未做语义规约校验时绝不显示为通过。 */
function resolveOutcome(
  validation: SqlSemspecValidation | null,
  meta: SemspecMeta | undefined,
  blocked: SqlSemspecBlockedPayload | null
): Outcome | null {
  if (!validation && !blocked) {
    return null;
  }
  const summary = summarizeSqlSemspec({
    validation: validation ?? EMPTY_VALIDATION,
    meta,
    ...(blocked ? { blocked } : {})
  });
  if (summary.guardDisabled) {
    return { tone: 'neutral', label: '未校验：语义规约校验总开关已关闭（不代表通过）' };
  }
  if (validation && !validation.parseable) {
    return { tone: 'fail', label: '校验未通过：SQL 语法解析失败' };
  }
  if (summary.noBaseline) {
    return { tone: 'neutral', label: '未校验：尚未发布语义规约基线（不代表通过）' };
  }
  if (validation?.verdict === 'CLARIFY') {
    const total = summary.errorCount + summary.warningCount;
    return { tone: 'warn', label: total > 0 ? `需要澄清：${total} 个待确认问题` : '需要澄清：SQL 口径存在歧义' };
  }
  if (validation?.verdict === 'UNVERIFIABLE') {
    const total = summary.errorCount + summary.warningCount;
    return { tone: 'warn', label: total > 0 ? `无法判定：${total} 个待确认问题` : '无法判定：当前信息不足（不代表通过）' };
  }
  if (summary.blocked) {
    return {
      tone: 'fail',
      label: `校验未通过：${summary.errorCount} 个错误${summary.warningCount > 0 ? `，${summary.warningCount} 个警告` : ''}`
    };
  }
  if (summary.observe && summary.errorCount > 0) {
    return {
      tone: 'warn',
      label: `观察期：存在 ${summary.errorCount} 个错误（观察期不阻断）`
    };
  }
  if (validation?.ok) {
    return {
      tone: 'pass',
      label: summary.warningCount > 0 ? `校验通过（含 ${summary.warningCount} 个警告）` : '校验通过'
    };
  }
  return {
    tone: 'fail',
    label: summary.errorCount > 0 || summary.warningCount > 0
      ? `校验未通过：${summary.errorCount} 个错误，${summary.warningCount} 个警告`
      : '校验未通过'
  };
}

const SqlValidationTab: React.FC = () => {
  const [dataSources, setDataSources] = useState<DataSource[]>([]);
  const [dsLoading, setDsLoading] = useState(false);
  const [dsError, setDsError] = useState<string | null>(null);
  const [selectedDataSourceId, setSelectedDataSourceId] = useState<number | null>(null);
  const [sql, setSql] = useState('');
  const [validating, setValidating] = useState(false);
  const [validation, setValidation] = useState<SqlSemspecValidation | null>(null);
  const [meta, setMeta] = useState<SemspecMeta | undefined>(undefined);
  const [blocked, setBlocked] = useState<SqlSemspecBlockedPayload | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [latestPublishVersion, setLatestPublishVersion] = useState<number | null>(null);
  const [versionLoading, setVersionLoading] = useState(false);
  // 请求上下文会话标识：同一页签内复用，避免每次校验生成不同会话。
  const [sessionId] = useState(() =>
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? `semspec-sql-validation-${crypto.randomUUID()}`
      : `semspec-sql-validation-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  );

  /** 数据源列表与数据探索同源（/api/devops/datasource/all），默认选中第一个。 */
  const loadDataSources = useCallback(async () => {
    setDsLoading(true);
    setDsError(null);
    try {
      const res = await fetchAllDataSources();
      if (res.code !== 200 || !res.data) {
        throw new Error(`HTTP ${res.code}`);
      }
      setDataSources(res.data);
      setSelectedDataSourceId(prev =>
        prev !== null && res.data.some(ds => ds.id === prev) ? prev : res.data[0]?.id ?? null
      );
    } catch (error) {
      setDataSources([]);
      setDsError(`数据源加载失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setDsLoading(false);
    }
  }, []);

  /** 读取当前最新发布版本号；尚未发布时应视为“无发布版”而不是页面错误。 */
  const fetchLatestPublishVersion = useCallback(async (): Promise<number | null> => {
    setVersionLoading(true);
    try {
      const res = await semspecApi.getPublishCurrent();
      const version =
        res.code === 200 && typeof res.data?.publishVersion === 'number' && res.data.publishVersion > 0
          ? res.data.publishVersion
          : null;
      setLatestPublishVersion(version);
      return version;
    } catch (error) {
      if (error instanceof ApiError && error.code === 404) {
        setLatestPublishVersion(null);
        return null;
      }
      throw error;
    } finally {
      setVersionLoading(false);
    }
  }, []);

  const refreshAll = useCallback(() => {
    void loadDataSources();
    void fetchLatestPublishVersion().catch(error => {
      console.warn('[SqlValidationTab] 获取最新发布版本失败', error);
    });
  }, [loadDataSources, fetchLatestPublishVersion]);

  useEffect(() => {
    refreshAll();
  }, [refreshAll]);

  const handleValidate = useCallback(async () => {
    const trimmedSql = sql.trim();
    if (!trimmedSql) {
      setErrorMessage('请输入需要校验的 SQL');
      return;
    }
    const datasource = dataSources.find(ds => ds.id === selectedDataSourceId);
    if (!datasource) {
      setErrorMessage('请选择数据源');
      return;
    }
    setValidating(true);
    setErrorMessage(null);
    setValidation(null);
    setMeta(undefined);
    setBlocked(null);
    try {
      let publishVersion: number | null;
      try {
        // 每次校验都重新取最新发布版，避免发布新版本后仍用旧版校验。
        publishVersion = await fetchLatestPublishVersion();
      } catch (error) {
        setErrorMessage(`获取最新发布版本失败：${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      if (publishVersion === null) {
        setErrorMessage('尚未发布语义规约基线，无法执行 SQL 校验');
        return;
      }
      const res = await sqlSemspecApi.validateSql({
        sql: trimmedSql,
        datasource: datasource.datasourceName,
        publishVersion,
        sessionId
      });
      setValidation(res.data);
      setMeta(res.meta);
    } catch (error) {
      const blockedPayload = extractSqlSemspecBlocked(error instanceof ApiError ? error.data : undefined);
      if (blockedPayload) {
        setBlocked(blockedPayload);
        return;
      }
      if (error instanceof ApiError && error.code === 404) {
        setErrorMessage('尚未发布语义规约基线，无法执行 SQL 校验');
        return;
      }
      setErrorMessage(`SQL 校验失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setValidating(false);
    }
  }, [sql, dataSources, selectedDataSourceId, fetchLatestPublishVersion, sessionId]);

  const outcome = useMemo(() => resolveOutcome(validation, meta, blocked), [validation, meta, blocked]);
  const version = meta?.publishVersion ?? validation?.publishVersion ?? blocked?.publishVersion ?? null;
  const datasourceName =
    validation?.datasource
    ?? blocked?.datasource
    ?? dataSources.find(ds => ds.id === selectedDataSourceId)?.datasourceName
    ?? null;
  const storageEngine = validation?.storageEngine ?? null;

  return (
    <div className="sql-validation-tab">
      <div className="sql-validation-tab__bar">
        <span className="sql-validation-tab__bar-title">
          <ShieldCheck size={14} />
          SQL 语义规约校验
        </span>
        <span className="sql-validation-tab__bar-note">
          调用 semspec 校验接口（POST /api/semspec/sql/validate），校验 SQL 是否通过
        </span>
        <span className="sql-validation-tab__bar-spacer" />
        <span
          className="sql-validation-tab__bar-version"
          title={latestPublishVersion !== null ? `校验默认使用最新发布版 v${latestPublishVersion}` : '暂无可用发布版'}
        >
          {versionLoading ? '发布版获取中...' : latestPublishVersion !== null ? `发布版 v${latestPublishVersion}` : '暂无发布版'}
        </span>
        <button
          type="button"
          className="sql-validation-tab__icon-btn"
          onClick={refreshAll}
          disabled={dsLoading || versionLoading}
          title="刷新数据源列表与最新发布版"
        >
          <RefreshCw size={13} className={dsLoading || versionLoading ? 'sql-validation-tab__spin' : ''} />
        </button>
      </div>

      <div className="sql-validation-tab__form">
        <div className="sql-validation-tab__controls">
          <label className="sql-validation-tab__label" htmlFor="sql-validation-datasource">
            数据源
          </label>
          <select
            id="sql-validation-datasource"
            className="sql-validation-tab__select"
            value={selectedDataSourceId ?? ''}
            onChange={event => setSelectedDataSourceId(event.target.value ? Number(event.target.value) : null)}
            disabled={dsLoading || dataSources.length === 0}
          >
            {dataSources.length === 0 && (
              <option value="">{dsLoading ? '加载中...' : '暂无数据源'}</option>
            )}
            {dataSources.map(ds => (
              <option key={ds.id} value={ds.id}>
                {ds.datasourceName}
              </option>
            ))}
          </select>
          {dsError && <span className="sql-validation-tab__ds-error">{dsError}</span>}
          <span className="sql-validation-tab__spacer" />
          <button
            type="button"
            className="sql-validation-tab__submit"
            onClick={() => void handleValidate()}
            disabled={validating}
          >
            {validating ? <Loader2 size={13} className="sql-validation-tab__spin" /> : <ShieldCheck size={13} />}
            {validating ? '校验中...' : '校验 SQL'}
          </button>
        </div>

        <textarea
          className="sql-validation-tab__editor"
          value={sql}
          onChange={event => setSql(event.target.value)}
          onKeyDown={event => {
            if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
              event.preventDefault();
              void handleValidate();
            }
          }}
          placeholder="输入待校验的 SQL（支持多语句），点击「校验 SQL」或按 Ctrl+Enter 调用接口"
          spellCheck={false}
        />

        <div className="sql-validation-tab__hint">
          支持多语句校验；写语句不做语义规约校验，数据权限由 Ranger 在引擎侧控制。
        </div>

        {errorMessage && (
          <div className="sql-validation-tab__notice">
            <AlertCircle size={13} />
            <span>{errorMessage}</span>
          </div>
        )}

        {validating && (
          <div className="sql-validation-tab__result sql-validation-tab__result--neutral">
            <Loader2 size={14} className="sql-validation-tab__spin" />
            <span className="sql-validation-tab__result-label">正在调用 semspec SQL 校验接口...</span>
          </div>
        )}

        {!validating && outcome && (
          <div className={`sql-validation-tab__result sql-validation-tab__result--${outcome.tone}`}>
            {outcome.tone === 'pass'
              ? <CheckCircle2 size={14} />
              : outcome.tone === 'fail'
                ? <ShieldAlert size={14} />
                : <AlertCircle size={14} />}
            <span className="sql-validation-tab__result-label">{outcome.label}</span>
            <span className="sql-validation-tab__result-meta">
              {version !== null && <span>发布版 v{version}</span>}
              {datasourceName && <span>数据源 {datasourceName}</span>}
              {storageEngine && <span>引擎 {storageEngine}</span>}
              {validation && validation.statements.length > 0 && (
                <span>{validation.statements.length} 条语句</span>
              )}
            </span>
          </div>
        )}
      </div>

      {!validating && (validation || blocked) && (
        <SqlSemspecIssuesPanel
          validation={validation}
          meta={meta}
          blocked={blocked}
          onRevalidate={() => void handleValidate()}
        />
      )}
    </div>
  );
};

export default SqlValidationTab;
