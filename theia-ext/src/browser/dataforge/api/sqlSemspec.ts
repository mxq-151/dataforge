/**
 * SQL 语义规约守卫（SqlSemspecGuard）结果契约与展示层归一化。
 *
 * 后端契约见 docs/sql-semspec-guard-design.md §4.7 / §4.8：
 * - validate 返回 `Result<...>`，页面拿到 `data` + `meta`（publishVersion / stale / warnings）；
 * - 拒绝通道为业务码 409 + `data.errorCode=E_SQL_SEMSPEC_BLOCKED` + `data.issues`，
 *   与 validate 的 issues 完全同构；同步执行与异步提交两条路径都在请求线程内返回。
 *
 * 本模块只做「解析 / 分组 / 展示口径」，不实现任何规则；规则唯一实现方在后端。
 */
import { resultRequest } from './envelope';
import type { ApiResult, SemspecMeta } from './envelope';
import { ApiError } from './index';
import { semspecApi } from './semspec';

export type SqlSemspecSeverity = 'error' | 'warning';

/** 规则码层级：语法（AST 解析）与语义规约（R1~R4）必须分开展示。 */
export type SqlSemspecLayer = 'syntax' | 'semspec';

export interface SqlSemspecIssue {
  /** 规则码，见设计文档 §5.1（如 R1_NO_RELATION_PATH）。 */
  code: string;
  severity: SqlSemspecSeverity;
  rule?: string;
  statementIndex?: number;
  message: string;
  suggestion?: string;
  /** 仅回显调用方自己提交的 SQL 片段（后端保证 ≤120 字符）。 */
  sqlSnippet?: string;
  assetIds?: string[];
  /** 影响说明（错误对结果可信度的影响）。 */
  impact?: string;
}

export interface SqlSemspecStatement {
  index: number;
  kind: string;
  parseable: boolean;
  ok: boolean;
}

export interface SqlSemspecValidation {
  /** 无 error 级 issue 即 true；warning 不影响。 */
  ok: boolean;
  /** 与 ok 相互独立：解析失败时 false，但只读场景仍可能 ok=true。 */
  parseable: boolean;
  /** 本次判定实际依据的发布版；无基线时为 null。 */
  publishVersion: number | null;
  /** 后端灰度开关显式回传；字段缺省时按 enforce（保守，不推断）。 */
  mode: SqlSemspecGuardMode;
  /** 后端新版 verdict（PASS / PASS_WITH_WARNINGS / REVISE / CLARIFY / UNVERIFIABLE）。 */
  verdict?: string;
  datasource?: string;
  storageEngine?: string;
  statements: SqlSemspecStatement[];
  issues: SqlSemspecIssue[];
}

export interface SqlSemspecValidateRequest {
  /** 必填，可多语句。 */
  sql: string;
  /** 必填，数据源名称（与 /execute 的 datasources[] 同源同解析）。 */
  datasource: string;
  /** 可选，缺省自动取当前最新发布版（/releases/current）。 */
  publishVersion?: number;
  /** 可选，请求上下文会话标识；缺省自动生成。 */
  sessionId?: string;
}

/** 拒绝通道载荷：与 validate 的 issues 同构。 */
export interface SqlSemspecBlockedPayload {
  errorCode: string;
  issues: SqlSemspecIssue[];
  executionId?: string;
  publishVersion?: number | null;
  datasource?: string;
  statementCount?: number;
}

/** 校验结果的最终展示口径（含 409 拒绝载荷）。 */
export interface SqlSemspecDisplayState {
  validation: SqlSemspecValidation;
  meta?: SemspecMeta;
  blocked?: SqlSemspecBlockedPayload;
}

export type SqlSemspecGuardMode = 'off' | 'observe' | 'enforce';

/**
 * 写场景关键字（与设计文档 §4.5 一致）。
 * 政策调整后写语句不再由 SQL 语义规约守卫拦截，改由 Ranger 在引擎侧鉴权；
 * 该判定只用于「是否调用 validate」与结果展示区分，不参与拦截。
 */
const WRITE_KEYWORDS = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'TRUNCATE', 'CREATE', 'ALTER', 'DROP']);
const WITH_WRITE_KEYWORDS = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE']);

/** 去掉注释与字符串字面量，避免把 'update' 之类的值当成关键字。 */
function stripSqlNoise(sql: string): string {
  return sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:''|[^'])*'/g, "''")
    .replace(/"(?:""|[^"])*"/g, '""')
    .trim();
}

/**
 * 整段脚本是否为写场景：只要有一条写语句即按写场景处理（与文档 §4.5 一致）。
 * 支持 `WITH ... INSERT` 这类首关键字不是写的语句；不做完整 SQL 解析。
 */
export function isWriteSql(sql: string): boolean {
  const cleaned = stripSqlNoise(sql);
  if (!cleaned) return false;
  return cleaned
    .split(';')
    .map(statement => statement.trim())
    .filter(Boolean)
    .some(statement => {
      const tokens = (statement.match(/[A-Za-z_]+/g) ?? []).map(token => token.toUpperCase());
      const first = tokens[0] ?? '';
      if (WRITE_KEYWORDS.has(first)) return true;
      if (first === 'WITH') return tokens.slice(1).some(token => WITH_WRITE_KEYWORDS.has(token));
      return false;
    });
}

/**
 * 后端「写语句被守卫跳过」标记。契约尚未固定字段名，这里集中归一化：
 * 兼容 `guard/semspecGuard/sqlSemspec` 对象与若干布尔别名；缺失返回 null。
 */
export interface SqlGuardSkipInfo {
  reason: string;
  statementIndexes?: number[];
}

export function extractSqlGuardSkip(value: unknown): SqlGuardSkipInfo | null {
  const record = asRecord(value);
  if (!record) return null;
  const candidates = [asRecord(record.guard), asRecord(record.semspecGuard), asRecord(record.sqlSemspec)];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const status = String(candidate.status ?? '').toLowerCase();
    if (candidate.skipped === true || status === 'skipped' || status === 'bypassed') {
      const indexes = Array.isArray(candidate.statementIndexes)
        ? candidate.statementIndexes.map(item => asNumber(item)).filter((item): item is number => item !== undefined)
        : undefined;
      return {
        reason: asString(candidate.reason) ?? 'write',
        ...(indexes && indexes.length > 0 ? { statementIndexes: indexes } : {})
      };
    }
  }
  const direct = record.sqlSemspecSkipped === true
    || record.semspecSkipped === true
    || record.guardSkipped === true
    || record.skippedByGuard === true;
  if (!direct) return null;
  const indexes = Array.isArray(record.skippedStatements)
    ? record.skippedStatements.map(item => asNumber(item)).filter((item): item is number => item !== undefined)
    : undefined;
  return {
    reason: asString(record.guardSkipReason) ?? 'write',
    ...(indexes && indexes.length > 0 ? { statementIndexes: indexes } : {})
  };
}

/** 写场景的守卫状态文案：必须与「校验通过」明确区分。 */
export const GUARD_SKIP_NOTICE = '守卫未校验（写场景，交由 Ranger 鉴权）';

export function guardSkipLabel(info?: SqlGuardSkipInfo | null): string {
  if (!info) return '';
  return info.statementIndexes && info.statementIndexes.length > 0
    ? `${GUARD_SKIP_NOTICE} · 第 ${info.statementIndexes.map(index => index + 1).join('、')} 条`
    : GUARD_SKIP_NOTICE;
}

export interface SqlSemspecIssueGroup {
  /** 语句序号（多语句时从 0 开始）；无法归属时为 0。 */
  statementIndex: number;
  issues: SqlSemspecIssue[];
}

export interface SqlSemspecSummary {
  /** 当前展示口径下是否应阻止执行（observe 观察期不阻止）。 */
  blocked: boolean;
  errorCount: number;
  warningCount: number;
  observe: boolean;
  guardDisabled: boolean;
  noBaseline: boolean;
  stale: boolean;
  /** 顶部标题：区分「语义规约校验」「语法解析」「未做语义规约校验」。 */
  title: string;
}

const NO_BASELINE = 'E_NO_BASELINE';
const PARSE_FAILED = 'W_PARSE_FAILED';
const GUARD_UNAVAILABLE = 'R0_GUARD_UNAVAILABLE';

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

function normalizeSeverity(value: unknown): SqlSemspecSeverity {
  const raw = String(value ?? '').toLowerCase();
  return raw === 'warning' || raw === 'warn' || raw === 'info' || raw === 'unverifiable' ? 'warning' : 'error';
}

function normalizeStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.map(item => String(item ?? '')).filter(Boolean);
  return items.length > 0 ? items : undefined;
}

function normalizeSuggestionText(value: unknown): string | undefined {
  const direct = asString(value);
  if (direct) return direct;
  const record = asRecord(value);
  if (!record) return undefined;
  return asString(record.explanation) ?? asString(record.action);
}

/** 单条 issue 归一化；缺少规则码/消息的脏数据直接丢弃。 */
export function normalizeSqlSemspecIssue(raw: unknown): SqlSemspecIssue | null {
  const record = asRecord(raw);
  if (!record) return null;
  const code = asString(record.code) ?? asString(record.ruleCode);
  const message = asString(record.message) ?? asString(record.detail);
  if (!code || !message) return null;
  const targetRef = asRecord(record.targetRef);
  const location = asRecord(record.location);
  const statementIndex = asNumber(record.statementIndex) ?? asNumber(targetRef?.statementIndex);
  const assetIds = normalizeStringArray(record.assetIds);
  const suggestion = normalizeSuggestionText(record.suggestion);
  const sqlSnippet = asString(record.sqlSnippet) ?? asString(location?.sqlFragment);
  return {
    code,
    severity: normalizeSeverity(record.severity ?? record.level),
    ...(asString(record.rule) ? { rule: asString(record.rule) } : {}),
    ...(statementIndex !== undefined ? { statementIndex } : {}),
    message,
    ...(suggestion ? { suggestion } : {}),
    ...(sqlSnippet ? { sqlSnippet } : {}),
    ...(assetIds ? { assetIds } : {}),
    ...(asString(record.impact) ? { impact: asString(record.impact) } : {})
  };
}

function normalizeStatement(raw: unknown, index: number): SqlSemspecStatement | null {
  const record = asRecord(raw);
  if (!record) return null;
  return {
    index: asNumber(record.index) ?? index,
    kind: asString(record.kind) ?? 'UNKNOWN',
    parseable: record.parseable !== false,
    ok: record.ok !== false
  };
}

function normalizeGuardMode(value: unknown): SqlSemspecGuardMode {
  const raw = String(value ?? '').trim().toLowerCase();
  return raw === 'off' || raw === 'observe' || raw === 'enforce' ? raw : 'enforce';
}

/** validate 的 data 归一化；字段缺失按「未做校验」口径兜底，绝不把缺失当通过。 */
export function normalizeSqlSemspecValidation(raw: unknown): SqlSemspecValidation {
  const record = asRecord(raw) ?? {};
  const rawIssues = Array.isArray(record.issues) ? record.issues : [];
  const issues = rawIssues
    .map(item => normalizeSqlSemspecIssue(item))
    .filter((item): item is SqlSemspecIssue => !!item);
  const rawStatements = Array.isArray(record.statements) ? record.statements : [];
  const statements = rawStatements
    .map((item, index) => normalizeStatement(item, index))
    .filter((item): item is SqlSemspecStatement => !!item);
  const publishVersion = asNumber(record.publishVersion);
  const verdict = asString(record.verdict)?.toUpperCase();
  if (verdict) {
    // 新版 /sql/validate：verdict + summary + issues（severity: error/warn/unverifiable/info）。
    const ok = verdict === 'PASS' || verdict === 'PASS_WITH_WARNINGS';
    const parseable = !issues.some(issue => issue.code === 'SQL_PARSE_ERROR');
    return {
      ok,
      parseable,
      publishVersion: publishVersion ?? null,
      mode: normalizeGuardMode(record.mode),
      verdict,
      ...(asString(record.datasource) ? { datasource: asString(record.datasource) } : {}),
      ...(asString(record.storageEngine) ? { storageEngine: asString(record.storageEngine) } : {}),
      statements,
      issues
    };
  }
  return {
    ok: record.ok === true,
    parseable: record.parseable === true,
    publishVersion: publishVersion ?? null,
    mode: normalizeGuardMode(record.mode),
    ...(asString(record.datasource) ? { datasource: asString(record.datasource) } : {}),
    ...(asString(record.storageEngine) ? { storageEngine: asString(record.storageEngine) } : {}),
    statements,
    issues
  };
}

/**
 * 拒绝载荷提取。兼容三种入参：
 * - 直接传 `data`（含 errorCode/issues）；
 * - 传 `ApiResponse` / `ApiError.data`（`{code, message, data:{errorCode, issues}}`）；
 * - 传 `{ code: 409, data: {...} }`。
 */
export function extractSqlSemspecBlocked(value: unknown): SqlSemspecBlockedPayload | null {
  const record = asRecord(value);
  if (!record) return null;
  const inner = asRecord(record.data) ?? record;
  const errorCode = asString(inner.errorCode) ?? asString(record.errorCode);
  const rawIssues = Array.isArray(inner.issues) ? inner.issues : undefined;
  if (!rawIssues && errorCode !== 'E_SQL_SEMSPEC_BLOCKED') return null;
  const issues = (rawIssues ?? [])
    .map(item => normalizeSqlSemspecIssue(item))
    .filter((item): item is SqlSemspecIssue => !!item);
  if (!errorCode && issues.length === 0) return null;
  const publishVersion = asNumber(inner.publishVersion);
  return {
    errorCode: errorCode ?? 'E_SQL_SEMSPEC_BLOCKED',
    issues,
    ...(asString(inner.executionId) ? { executionId: asString(inner.executionId) } : {}),
    ...(publishVersion !== undefined ? { publishVersion } : {}),
    ...(asString(inner.datasource) ? { datasource: asString(inner.datasource) } : {}),
    ...(asNumber(inner.statementCount) !== undefined ? { statementCount: asNumber(inner.statementCount) } : {})
  };
}

/**
 * 灰度模式：直接消费后端显式回传的 `data.mode`（off / observe / enforce）。
 * 字段缺失或取值非法时按 enforce 保守兜底，不从告警码或 ok 与 issue 的关系反推。
 */
export function resolveGuardMode(validation?: SqlSemspecValidation | null): SqlSemspecGuardMode {
  return validation?.mode ?? 'enforce';
}

/** 观察期把所有 error 级 issue 降级为黄色参考建议（执行按钮不禁用）。 */
export function displaySeverity(issue: SqlSemspecIssue, mode: SqlSemspecGuardMode): SqlSemspecSeverity {
  return mode === 'observe' ? 'warning' : issue.severity;
}

export function issueLayer(issue: SqlSemspecIssue): SqlSemspecLayer {
  if (issue.code === PARSE_FAILED || issue.code === 'SQL_PARSE_ERROR' || issue.code === GUARD_UNAVAILABLE) return 'syntax';
  return 'semspec';
}

export function layerLabel(layer: SqlSemspecLayer): string {
  return layer === 'syntax' ? '语法解析' : '语义规约';
}

/** 按语句分组（面板顶部标「第 N 条」）；未标注 statementIndex 的归到第 1 条。 */
export function groupIssuesByStatement(issues: SqlSemspecIssue[]): SqlSemspecIssueGroup[] {
  const groups = new Map<number, SqlSemspecIssue[]>();
  for (const issue of issues) {
    const index = issue.statementIndex ?? 0;
    const list = groups.get(index) ?? [];
    list.push(issue);
    groups.set(index, list);
  }
  return [...groups.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([statementIndex, items]) => ({ statementIndex, issues: items }));
}

export function isMetaStale(meta?: SemspecMeta | null): boolean {
  if (!meta) return false;
  if (meta.stale === true) return true;
  return typeof meta.publishVersion === 'number'
    && typeof meta.currentPublishVersion === 'number'
    && meta.publishVersion < meta.currentPublishVersion;
}

export function metaWarningCodes(meta?: SemspecMeta | null): string[] {
  return (meta?.warnings ?? []).map(item => item.code);
}


export function isNoBaseline(meta?: SemspecMeta | null): boolean {
  return metaWarningCodes(meta).includes(NO_BASELINE);
}

/**
 * 展示汇总。blocked 只在「存在 error 级 issue 且不是 observe/off」时为 true；
 * mode 缺省按 enforce 处理（宁可拦住也不静默放行）。
 */
export function summarizeSqlSemspec(state: SqlSemspecDisplayState): SqlSemspecSummary {
  const mode = resolveGuardMode(state.validation);
  const observe = mode === 'observe';
  const guardDisabled = mode === 'off';
  const noBaseline = isNoBaseline(state.meta);
  const issues = [...state.validation.issues, ...(state.blocked?.issues ?? [])];
  const errorCount = issues.filter(issue => issue.severity === 'error').length;
  const warningCount = issues.length - errorCount;
  const stale = isMetaStale(state.meta);
  const blocked = errorCount > 0 && !observe && !guardDisabled;
  let title = '语义规约校验';
  if (guardDisabled) title = '语义规约校验未启用';
  else if (noBaseline) title = '尚未发布语义规约，本次未做语义规约校验';
  else if (!state.validation.parseable) title = 'SQL 解析失败（语法层）';
  return {
    blocked,
    errorCount,
    warningCount,
    observe,
    guardDisabled,
    noBaseline,
    stale,
    title
  };
}

/** 顶部版本错位提示：stale=true 时必须重新检索/重新校验，不得继续用旧版本规划。 */
export function staleVersionNotice(meta?: SemspecMeta | null): string | null {
  if (!isMetaStale(meta)) return null;
  const from = meta?.publishVersion;
  const to = meta?.currentPublishVersion;
  if (typeof from === 'number' && typeof to === 'number') {
    return `语义规约已发布新版本（${from} → ${to}），本次校验基于 ${from} 版`;
  }
  return '语义规约已发布新版本，本次校验基于旧版本';
}

let validateSessionSeq = 0;

function defaultValidateSessionId(): string {
  validateSessionSeq += 1;
  return `semspec-sql-validation-${Date.now().toString(36)}-${validateSessionSeq}`;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

/** publishVersion 缺省时取当前最新发布版；无发布版时返回 404 口径错误。 */
async function resolveValidatePublishVersion(requested?: number): Promise<number> {
  if (isPositiveInteger(requested)) return requested;
  const res = await semspecApi.getPublishCurrent();
  const version = res.data?.publishVersion;
  if (isPositiveInteger(version)) return version;
  throw new ApiError('尚未发布语义规约基线，无法执行 SQL 校验', 404);
}

export const sqlSemspecApi = {
  /**
   * POST /api/semspec/sql/validate：执行前语义规约校验（规则只在后端实现）。
   *
   * 后端要求 publishVersion 必填且 context.sessionId / context.datasource 非空；
   * 调用方未指定发布版时默认取当前最新发布版。
   */
  async validateSql(
    request: SqlSemspecValidateRequest,
    options: { signal?: AbortSignal } = {}
  ): Promise<ApiResult<SqlSemspecValidation> & { meta?: SemspecMeta }> {
    const publishVersion = await resolveValidatePublishVersion(request.publishVersion);
    const sessionId = request.sessionId?.trim() || defaultValidateSessionId();
    const res = await resultRequest<unknown>('/api/semspec/sql/validate', {
      method: 'POST',
      body: JSON.stringify({
        publishVersion,
        sql: request.sql,
        context: { sessionId, datasource: request.datasource },
        options: { strict: true, returnPatches: true }
      }),
      ...(options.signal ? { signal: options.signal } : {})
    });
    return { ...res, data: normalizeSqlSemspecValidation(res.data) };
  }
};

export default sqlSemspecApi;
