/** 工作区语料预检（L2 dry-run）客户端辅助：语料收集 / 工作区哈希 / 诊断压缩 / 回执。
 *
 * 契约与 dataforge-server `StorageBindingCorpusService.UploadRequest` / `CorpusController.dryRun` 对齐：
 * - 允许路径仅 docs/**.md、{sql,ddl,functions}/{canonical-engine}/**.sql；
 * - 只读预检，不落快照、不写草稿；回执按 workspaceHash 绑定提交门禁。
 */
import fs from "node:fs"
import path from "node:path"
import { ErrCodes, ToolFailure } from "../../shared/errors"
import { assertSafeWorkspaceFile, listWorkspaceFiles, resolveInsideWorkspace } from "../../shared/workspace-paths"
import { fingerprint } from "../vds/fingerprint"

export interface CorpusPrecheckFile {
  path: string
  content: string
}

export interface CorpusWorkspaceCollection {
  files: CorpusPrecheckFile[]
  designDocPath?: string
  workspaceHash: string
}

export interface CorpusPrecheckDiagnostic {
  code: string
  severity?: string
  message: string
  location?: {
    filePath?: string
    statementIndex?: number
    line?: number
    column?: number
    startOffset?: number
    endOffset?: number
    sqlSnippet?: string
  } | null
  relatedCode?: string | null
  suggestion?: string | null
}

export interface CorpusPrecheckResponse {
  parserVersion?: string
  snapshotHash?: string
  status?: string
  diagnostics?: CorpusPrecheckDiagnostic[]
  stats?: Record<string, number>
  resolvedEngine?: string | null
}

export interface CorpusPrecheckReceipt {
  schemaVersion: "corpus-precheck/v1"
  workspaceHash: string
  parserVersion: string
  snapshotHash: string
  status: string
  errorCount: number
  warningCount: number
  recordedAt: string
}

export interface CorpusPrecheckDetail {
  code: string
  severity: string
  filePath?: string
  line?: number
  column?: number
  statementIndex?: number
  message: string
  relatedCode?: string | null
  suggestion?: string | null
  fixHint?: string
}

export interface CorpusPrecheckSummary {
  precheckOk: boolean
  status: string
  parserVersion: string
  snapshotHash: string
  workspaceHash: string
  designDocPath?: string
  checkedFiles: number
  resolvedEngine?: string | null
  stats?: Record<string, number>
  errorCount: number
  warningCount: number
  totalDiagnostics: number
  truncated: boolean
  detailsReturned: number
  byCode: Array<{ code: string; errorCount: number; warningCount: number; fixHint?: string }>
  byFile: Array<{ filePath: string; errorCount: number; warningCount: number }>
  details: CorpusPrecheckDetail[]
}

/** 后端 StorageEngine 规范名（语料路径 engine 段必须命中，否则后端 400）。 */
export const BACKEND_CORPUS_ENGINES = new Set(["hive", "spark", "flink", "doris", "mysql", "postgresql", "oracle"])

const CORPUS_DIRS = ["docs", "ddl", "sql", "functions"] as const

const FIX_HINTS: Record<string, string> = {
  SQL_UNSUPPORTED_CONSTRUCT:
    "检查不支持的 SQL 构造（INTERSECT/EXCEPT、未声明 UNION、质检多语句/写操作、非 INSERT 多语句 ETL、非法占位符等）",
  SQL_READ_ONLY_VIOLATION: "质检 SQL 必须为单条只读 SELECT，移除 INSERT/UPDATE/DELETE/DDL 等写操作",
  SQL_LAYER_MISMATCH: "SQL 路径库分层、表名层前缀（文件名/@entity 表名）与 @layer 锚点必须与 tableMappings.layer 一致（sql/{engine}/{db}/<target_table>.sql）",
  SQL_PATH_MISMATCH: "SQL 路径库目录必须与 @entity 数据库/tableMappings.database 一致（路径为 sql/{engine}/{db}/<target_table>.sql）",
  SQL_DT_FILTER_MISSING: "每个物理表作用域按角色补齐 dt = '${dt}' 过滤（FROM 在 WHERE，LEFT JOIN 右侧在 ON，INNER JOIN 可 ON/WHERE）",
  SQL_OUTPUT_COLUMN_MISMATCH: "按目标表 DDL 业务列名称/顺序重写 SELECT 输出列（不含 dt）",
  QUALITY_TYPE_UNSUPPORTED: "使用 11 种注册质检类型；枚举值约束改用 VALUE_DOMAIN_CONFORM 并关联 2.5 值域",
  QUALITY_TARGET_FIELDS_MISSING: "该质检类型必须填写 fields=<col,...>",
  QUALITY_OUTPUT_ALIAS_INVALID: "质检 SQL 仅输出一列，别名限 abnormal_cnt / abnormal_rate / pass_rate",
  QUALITY_TARGET_NOT_FOUND: "确认 @quality target 是质检 SQL FROM/JOIN 中的真实 db.table",
  ANCHOR_PLACEMENT_INVALID:
    "检查锚点紧邻关系：@metric 列形式紧邻最终 SELECT 输出项；filter-rows 下一行 WHERE；dedupe 下一行含 ROW_NUMBER；组件形式位于文件头",
  ANCHOR_FORMAT_INVALID: "按协议补齐锚点编码、键与格式（target=db.table、6 键齐全、组件 numerator/denominator 非空）",
  CLEANING_ON_AGGREGATE_COLUMN: "清洗锚点只能挂在 COALESCE/CASE/算术等真实值变换列，禁止聚合/透传/简单列",
  CLEANING_TARGET_NOT_FOUND: "检查 @cleaning target 是紧邻输出列别名（或整行动作 target=row）",
  CLEANING_ACTION_UNKNOWN: "使用封闭动作枚举（fill-missing / dedupe / filter-rows / normalize-format 等）",
  METRIC_SOURCE_TABLE_MISMATCH: "核对 2.2 来源表/来源规格与表达式血缘；组件形式承载表应与 2.2 来源表一致",
  METRIC_COMPONENT_NOT_FOUND: "组件 numerator/denominator 必须是当前语句最终输出列别名",
  METRIC_COMPONENT_NOT_ADDITIVE: "组件分子/分母必须来自 SUM/COUNT 可加聚合且不含窗口函数",
  METRIC_EXPR_UNSUPPORTED: "指标表达式不能引用 CTE/派生表多层聚合或窗口输出；改用组件形式或下沉到 DWD/DWS 直接聚合",
  METRIC_PERCENT_SCALE_MISSING: "unit=% 的列形式指标表达式必须显式包含 100.0 *",
  METRIC_ROUNDING_MISMATCH: "表达式 ROUND 小数位必须等于 2.2 舍入精度",
  METRIC_RATIO_SPLIT_UNRESOLVED: "比率表达式需可按顶层 / 拆分为分子/分母，或改写为组件形式",
  METRIC_TIME_REQUIRED_FILTER_UNSATISFIED: "required_filter=true 时表达式或同作用域过滤需包含时间字段的非空/范围约束",
  METRIC_TARGET_NOT_MAPPED: "目标表需在 DDL/tableMappings 声明，并在 SQL 中补齐显式 @metric/@metric-use 物化绑定",
  METRIC_USE_EQUIVALENCE_UNPROVEN: "补齐/修正 @metric-use 显式绑定，使下游列可被等价证明为上游指标或其派生",
  METRIC_DEFINITION_DUPLICATE: "同一 metricCode 只保留一个 @metric 定义，其余承载表改用 @metric-use",
}

function normalizeRelativePath(input: string): string {
  return String(input ?? "").replace(/\\/g, "/").replace(/^\.\//, "")
}

/** 与后端语料路径白名单保持一致。 */
export function isAllowedCorpusPath(rawPath: string): boolean {
  const p = normalizeRelativePath(rawPath)
  if (!p || p.startsWith("/") || p.includes("//") || p.split("/").some((part) => part === "" || part === "." || part === "..")) {
    return false
  }
  if (p.startsWith("docs/") && p.endsWith(".md")) return true
  for (const prefix of ["sql/", "ddl/", "functions/"] as const) {
    if (!p.startsWith(prefix) || !p.endsWith(".sql")) continue
    const rest = p.slice(prefix.length)
    const slash = rest.indexOf("/")
    if (slash <= 0) return false
    return BACKEND_CORPUS_ENGINES.has(rest.slice(0, slash).toLowerCase())
  }
  return false
}

function readWorkspaceCorpusFile(root: string, relativePath: string): CorpusPrecheckFile {
  const normalized = normalizeRelativePath(relativePath)
  if (!isAllowedCorpusPath(normalized)) {
    throw new ToolFailure(
      ErrCodes.E_ARGS,
      `路径不在语料允许范围（docs/**.md、sql/{engine}/**.sql、ddl/{engine}/**.sql、functions/{engine}/**.sql）: ${relativePath}`,
    )
  }
  const abs = assertSafeWorkspaceFile(root, normalized)
  if (!fs.existsSync(abs)) throw new ToolFailure(ErrCodes.VDS_NOT_FOUND, `语料文件不存在: ${normalized}`)
  return { path: normalized, content: fs.readFileSync(abs, "utf8") }
}

function collectDirectoryCorpus(root: string): CorpusPrecheckFile[] {
  const byPath = new Map<string, CorpusPrecheckFile>()
  for (const dir of CORPUS_DIRS) {
    const absDir = path.join(root, dir)
    if (!fs.existsSync(absDir)) continue
    let entries: string[]
    try {
      entries = listWorkspaceFiles(root, dir)
    } catch (error) {
      // 目录不存在/非目录视为无语料；其余安全错误（符号链接越界）继续抛出。
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue
      throw error
    }
    for (const abs of entries) {
      const rel = normalizeRelativePath(path.relative(root, abs))
      if (!isAllowedCorpusPath(rel)) continue
      byPath.set(rel, { path: rel, content: fs.readFileSync(abs, "utf8") })
    }
  }
  return [...byPath.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

function pickDesignDocPath(files: CorpusPrecheckFile[], requested?: string): string | undefined {
  const requestedPath = requested ? normalizeRelativePath(requested) : undefined
  if (requestedPath) {
    if (!requestedPath.startsWith("docs/") || !requestedPath.endsWith(".md")) {
      throw new ToolFailure(ErrCodes.E_ARGS, `designDocPath 必须是 docs/ 下的 .md 文件: ${requested}`)
    }
    if (!files.some((file) => file.path === requestedPath)) {
      throw new ToolFailure(ErrCodes.E_ARGS, `designDocPath 不在本次预检语料中: ${requestedPath}`)
    }
    return requestedPath
  }
  const docs = files.filter((file) => file.path.startsWith("docs/") && file.path.endsWith(".md"))
  if (docs.length === 0) return undefined
  const designDocs = docs.filter((file) => /(?:^|\/)[^/]+_数仓设计\.md$/.test(file.path))
  return (designDocs[0] ?? docs[0])?.path
}

/** 计算语料工作区哈希（排序后 path + 内容指纹；与预检请求文件集完全一致）。 */
export function corpusWorkspaceHash(files: CorpusPrecheckFile[], designDocPath?: string): string {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const lines = [designDocPath ?? ""]
  for (const file of sorted) lines.push(`${file.path}\u0000${fingerprint(file.content)}`)
  return fingerprint(lines.join("\n"))
}

function resolveCorpusDesignDocFromDisk(root: string): string | undefined {
  const absDocs = path.join(root, "docs")
  if (!fs.existsSync(absDocs)) return undefined
  let entries: string[]
  try {
    entries = listWorkspaceFiles(root, "docs")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
  const docs = entries
    .map((abs) => normalizeRelativePath(path.relative(root, abs)))
    .filter((rel) => isAllowedCorpusPath(rel))
    .sort()
  const designDocs = docs.filter((rel) => /(?:^|\/)[^/]+_数仓设计\.md$/.test(rel))
  return designDocs[0] ?? docs[0]
}

/** 收集工作区语料（默认 docs/ddl/sql/functions；paths 可显式限定参与预检的文件）。 */
export function collectCorpusWorkspace(
  root: string,
  options?: { paths?: string[]; designDocPath?: string },
): CorpusWorkspaceCollection {
  let files: CorpusPrecheckFile[]
  if (options?.paths && options.paths.length > 0) {
    const seen = new Set<string>()
    files = []
    for (const raw of options.paths) {
      const normalized = normalizeRelativePath(raw)
      if (seen.has(normalized)) continue
      seen.add(normalized)
      files.push(readWorkspaceCorpusFile(root, normalized))
    }
    // 子集预检也需携带设计文档（后端解析必需）；显式指定或从工作区自动补一份。
    const hasDocs = files.some((file) => file.path.startsWith("docs/") && file.path.endsWith(".md"))
    if (options.designDocPath) {
      const requestedDoc = normalizeRelativePath(options.designDocPath)
      if (!seen.has(requestedDoc)) {
        files.push(readWorkspaceCorpusFile(root, requestedDoc))
        seen.add(requestedDoc)
      }
    } else if (!hasDocs) {
      const autoDoc = resolveCorpusDesignDocFromDisk(root)
      if (autoDoc && !seen.has(autoDoc)) {
        files.push(readWorkspaceCorpusFile(root, autoDoc))
        seen.add(autoDoc)
      }
    }
    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  } else {
    files = collectDirectoryCorpus(root)
  }
  if (files.length === 0) {
    throw new ToolFailure(ErrCodes.E_ARGS, "工作区没有可预检的语料文件（docs/**.md、ddl/、sql/、functions/）")
  }
  const designDocPath = pickDesignDocPath(files, options?.designDocPath)
  if (!designDocPath) {
    throw new ToolFailure(ErrCodes.E_ARGS, "工作区缺少设计文档（docs/**/*.md），无法执行语料预检")
  }
  return { files, designDocPath, workspaceHash: corpusWorkspaceHash(files, designDocPath) }
}

/** 提交门禁用：仅按工作区当前语料计算哈希（与默认预检入参同源）。 */
export function computeCorpusWorkspaceHash(root: string): string {
  const files = collectDirectoryCorpus(root)
  const designDocPath = resolveCorpusDesignDocFromDisk(root) ?? pickDesignDocPath(files)
  return corpusWorkspaceHash(files, designDocPath)
}

function severityOf(diagnostic: CorpusPrecheckDiagnostic): "ERROR" | "WARNING" | "INFO" {
  const normalized = String(diagnostic.severity ?? "").toUpperCase()
  if (normalized === "ERROR" || normalized === "WARN" || normalized === "WARNING" || normalized === "INFO") {
    return normalized === "WARN" ? "WARNING" : normalized
  }
  return "ERROR"
}

/** 语料预检诊断修复提示（按后端诊断码；无专属提示时回退后端 suggestion）。 */
export function corpusFixHint(code: string | null | undefined, suggestion?: string | null): string | undefined {
  const key = String(code ?? "").trim()
  if (key && FIX_HINTS[key]) return FIX_HINTS[key]
  return suggestion ? String(suggestion) : undefined
}

function toDetail(diagnostic: CorpusPrecheckDiagnostic): CorpusPrecheckDetail {
  const location = diagnostic.location ?? undefined
  const code = String(diagnostic.code ?? "UNKNOWN")
  const suggestion = diagnostic.suggestion ?? undefined
  return {
    code,
    severity: severityOf(diagnostic),
    ...(location?.filePath ? { filePath: normalizeRelativePath(location.filePath) } : {}),
    ...(typeof location?.line === "number" ? { line: location.line } : {}),
    ...(typeof location?.column === "number" ? { column: location.column } : {}),
    ...(typeof location?.statementIndex === "number" ? { statementIndex: location.statementIndex } : {}),
    message: String(diagnostic.message ?? ""),
    ...(diagnostic.relatedCode !== undefined ? { relatedCode: diagnostic.relatedCode } : {}),
    ...(suggestion !== undefined ? { suggestion } : {}),
    ...(corpusFixHint(code, suggestion) ? { fixHint: corpusFixHint(code, suggestion) } : {}),
  }
}

export function summarizeCorpusPrecheck(
  response: CorpusPrecheckResponse,
  collection: { workspaceHash: string; designDocPath?: string; files: CorpusPrecheckFile[] },
  options?: { filePath?: string; maxDetails?: number },
): CorpusPrecheckSummary & { receipt: CorpusPrecheckReceipt } {
  const rawDiagnostics = Array.isArray(response.diagnostics) ? response.diagnostics : []
  const allDetails = rawDiagnostics.map(toDetail)
  const errorCount = allDetails.filter((item) => item.severity === "ERROR").length
  const warningCount = allDetails.filter((item) => item.severity === "WARNING").length

  const byCodeMap = new Map<string, { code: string; errorCount: number; warningCount: number }>()
  for (const detail of allDetails) {
    const entry = byCodeMap.get(detail.code) ?? { code: detail.code, errorCount: 0, warningCount: 0 }
    if (detail.severity === "ERROR") entry.errorCount += 1
    else if (detail.severity === "WARNING") entry.warningCount += 1
    byCodeMap.set(detail.code, entry)
  }
  const byCode = [...byCodeMap.values()]
    .map((entry) => {
      const fixHint = corpusFixHint(entry.code)
      return { ...entry, ...(fixHint ? { fixHint } : {}) }
    })
    .sort((a, b) => (b.errorCount + b.warningCount) - (a.errorCount + a.warningCount) || a.code.localeCompare(b.code))

  const byFileMap = new Map<string, { filePath: string; errorCount: number; warningCount: number }>()
  for (const detail of allDetails) {
    const filePath = detail.filePath ?? "<unknown>"
    const entry = byFileMap.get(filePath) ?? { filePath, errorCount: 0, warningCount: 0 }
    if (detail.severity === "ERROR") entry.errorCount += 1
    else if (detail.severity === "WARNING") entry.warningCount += 1
    byFileMap.set(filePath, entry)
  }
  const byFile = [...byFileMap.values()].sort(
    (a, b) => (b.errorCount + b.warningCount) - (a.errorCount + a.warningCount) || a.filePath.localeCompare(b.filePath),
  )

  const rawLimit = typeof options?.maxDetails === "number" && Number.isFinite(options.maxDetails)
    ? Math.trunc(options.maxDetails)
    : 60
  const maxDetails = Math.min(500, Math.max(1, rawLimit))
  const normalizedFilter = options?.filePath ? normalizeRelativePath(options.filePath) : undefined
  const ordered = [...allDetails].sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === "ERROR" ? -1 : 1
    const fileCompare = (a.filePath ?? "").localeCompare(b.filePath ?? "")
    if (fileCompare !== 0) return fileCompare
    return (a.line ?? 0) - (b.line ?? 0)
  })
  const filtered = normalizedFilter ? ordered.filter((detail) => detail.filePath === normalizedFilter) : ordered
  const details = filtered.slice(0, maxDetails)
  const truncated = filtered.length > details.length

  const status = String(response.status ?? (errorCount > 0 ? "REJECTED" : "OK"))
  const parserVersion = String(response.parserVersion ?? "")
  const snapshotHash = String(response.snapshotHash ?? "")
  const receipt: CorpusPrecheckReceipt = {
    schemaVersion: "corpus-precheck/v1",
    workspaceHash: collection.workspaceHash,
    parserVersion,
    snapshotHash,
    status,
    errorCount,
    warningCount,
    recordedAt: new Date().toISOString(),
  }
  return {
    precheckOk: errorCount === 0,
    status,
    parserVersion,
    snapshotHash,
    workspaceHash: collection.workspaceHash,
    ...(collection.designDocPath ? { designDocPath: collection.designDocPath } : {}),
    checkedFiles: collection.files.length,
    ...(response.resolvedEngine !== undefined ? { resolvedEngine: response.resolvedEngine } : {}),
    ...(response.stats ? { stats: response.stats } : {}),
    errorCount,
    warningCount,
    totalDiagnostics: allDetails.length,
    truncated,
    detailsReturned: details.length,
    byCode,
    byFile,
    details,
    receipt,
  }
}

export function makeCorpusPrecheckReceipt(
  response: CorpusPrecheckResponse,
  workspaceHash: string,
  recordedAt = new Date().toISOString(),
): CorpusPrecheckReceipt {
  const diagnostics = Array.isArray(response.diagnostics) ? response.diagnostics : []
  const errorCount = diagnostics.filter((item) => severityOf(item) === "ERROR").length
  const warningCount = diagnostics.filter((item) => severityOf(item) === "WARNING").length
  return {
    schemaVersion: "corpus-precheck/v1",
    workspaceHash,
    parserVersion: String(response.parserVersion ?? ""),
    snapshotHash: String(response.snapshotHash ?? ""),
    status: String(response.status ?? (errorCount > 0 ? "REJECTED" : "OK")),
    errorCount,
    warningCount,
    recordedAt,
  }
}
