/** docs-agent 定稿语料预检：调用后端只读 corpus dry-run，把诊断映射回设计文档条目。
 *
 * - 与 code-agent `sandbox_corpusPrecheck` 复用同一语料收集与去重/定位规则；
 * - 诊断 code 经 contracts `diagnostic-codes` 映射为本地规范码并保留 backendCode；
 * - relatedCode 命中模型指标/清洗/质检编码时回填 itemType（indicators/cleaningRules/qualityRules），
 *   否则按 backendCode 前缀归类，剩余通用 SQL/DDL 诊断归到 `artifacts`（itemRef=filePath）；
 * - 后端不可用时默认降级为 warning（保持本地文档先落盘）；strictUnavailable 时升级为 error。
 */
import type { DesignDocModel } from "@dataforge/contracts"
import type { BackendDiagnosticLike } from "@dataforge/contracts"
import type { SemspecClient } from "../gateway/client"
import {
  collectCorpusWorkspace,
  corpusFixHint,
  type CorpusPrecheckDetail,
  type CorpusPrecheckResponse,
} from "../code/corpus-precheck"
import { mapBackendDiagnosticsToPreflightIssues, type PreflightIssue } from "./preflight"

export interface DocsCorpusPrecheckResult {
  available: boolean
  ok: boolean
  status?: string
  parserVersion?: string
  snapshotHash?: string
  workspaceHash?: string
  designDocPath?: string
  errorCount: number
  warningCount: number
  totalDiagnostics: number
  issues: PreflightIssue[]
  unavailableReason?: string
  cacheHit?: boolean
}

export interface DocsCorpusPrecheckCacheEntry {
  response: CorpusPrecheckResponse
}

type DryRunClient = Pick<SemspecClient, "dryRunCorpus">

function normalizeFilePath(value: string | undefined): string | undefined {
  return value ? String(value).replace(/\\/g, "/").replace(/^\.\//, "") : undefined
}

function guessItemType(backendCode: string): string | undefined {
  const code = String(backendCode ?? "").toUpperCase()
  if (code.startsWith("METRIC_") || code === "UNION_COLUMN_MISMATCH") return "indicators"
  if (code.startsWith("CLEANING_")) return "cleaningRules"
  if (code.startsWith("QUALITY_")) return "qualityRules"
  return undefined
}

export function mapCorpusDiagnosticsToPreflightIssues(
  diagnostics: readonly BackendDiagnosticLike[] | null | undefined,
  model?: DesignDocModel,
): PreflightIssue[] {
  if (!diagnostics?.length) return []
  const indicatorCodes = new Set((model?.indicators ?? []).map((item) => String(item.code ?? "").trim()).filter(Boolean))
  const cleaningCodes = new Set((model?.cleaningRules ?? []).map((item) => String(item.code ?? "").trim()).filter(Boolean))
  const qualityCodes = new Set((model?.qualityRules ?? []).map((item) => String(item.code ?? "").trim()).filter(Boolean))
  return mapBackendDiagnosticsToPreflightIssues(diagnostics).map((issue) => {
    const backendCode = String(issue.backendCode ?? "").trim()
    const relatedCode = issue.relatedCode ? String(issue.relatedCode).trim() : undefined
    const location = issue.location
      ? {
          ...(issue.location.filePath ? { filePath: normalizeFilePath(issue.location.filePath) } : {}),
          ...(typeof issue.location.statementIndex === "number" ? { statementIndex: issue.location.statementIndex } : {}),
          ...(typeof issue.location.line === "number" ? { line: issue.location.line } : {}),
          ...(typeof issue.location.column === "number" ? { column: issue.location.column } : {}),
          ...(typeof issue.location.startOffset === "number" ? { startOffset: issue.location.startOffset } : {}),
          ...(typeof issue.location.endOffset === "number" ? { endOffset: issue.location.endOffset } : {}),
          ...(issue.location.sqlSnippet ? { sqlSnippet: issue.location.sqlSnippet } : {}),
        }
      : undefined
    const filePath = location?.filePath
    let itemType: string | undefined
    let itemRef: string | undefined = relatedCode
    if (relatedCode && indicatorCodes.has(relatedCode)) itemType = "indicators"
    else if (relatedCode && cleaningCodes.has(relatedCode)) itemType = "cleaningRules"
    else if (relatedCode && qualityCodes.has(relatedCode)) itemType = "qualityRules"
    else if (relatedCode) {
      itemType = guessItemType(backendCode)
      if (!itemType) {
        itemType = "artifacts"
        itemRef = filePath ?? relatedCode
      }
    } else if (filePath) {
      itemType = "artifacts"
      itemRef = filePath
    } else {
      itemType = guessItemType(backendCode)
    }
    const fixHint = corpusFixHint(backendCode, issue.suggestion) ?? corpusFixHint(issue.code, issue.suggestion)
    return {
      ...issue,
      ...(itemType ? { itemType } : {}),
      ...(itemRef ? { itemRef } : {}),
      ...(location && Object.keys(location).length > 0 ? { location } : {}),
      ...(relatedCode ? { relatedCode } : {}),
      ...(fixHint ? { fixHint } : {}),
      source: "corpus-precheck",
    }
  })
}

function resultUnavailable(reason: string, strict: boolean): DocsCorpusPrecheckResult {
  const severity = strict ? "error" : "warning"
  return {
    available: false,
    ok: !strict,
    errorCount: 0,
    warningCount: 0,
    totalDiagnostics: 0,
    unavailableReason: reason,
    issues: [{
      code: "corpus-precheck-unavailable",
      severity,
      itemType: "artifacts",
      message: strict
        ? `语料预检未执行（严格模式阻断定稿）：${reason}`
        : `语料预检未执行（已降级，不阻断本地定稿；请确认后端 dry-run 可用后重新 finalize）：${reason}`,
      suggestion: "确认后端 /api/semspec/binding/corpus/dry-run 可访问，或配置 corpusPrecheckStrict 控制降级行为",
      source: "corpus-precheck",
    }],
  }
}

function errorReason(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? "unknown error")
  return raw.replace(/\s+/g, " ").trim().slice(0, 400) || "unknown error"
}

export interface RunDocsCorpusPrecheckInput {
  root: string
  client: DryRunClient
  model?: DesignDocModel
  docPath?: string
  /** 本轮会话缓存（workspaceHash 变化后旧条目自然不再命中）。 */
  cache?: Map<string, CorpusPrecheckResponse>
  /** 后端不可用是否阻断（默认 false：降级 warning，保持“文档先落盘”）。 */
  strictUnavailable?: boolean
}

export async function runDocsCorpusPrecheck(input: RunDocsCorpusPrecheckInput): Promise<DocsCorpusPrecheckResult> {
  const strict = input.strictUnavailable === true
  let collection
  try {
    collection = collectCorpusWorkspace(input.root, {
      ...(input.docPath ? { designDocPath: input.docPath } : {}),
    })
  } catch (error) {
    return resultUnavailable(`工作区语料收集失败：${errorReason(error)}`, strict)
  }
  const cacheKey = `${input.root}\u0000${collection.workspaceHash}`
  const cached = input.cache?.get(cacheKey)
  let response: CorpusPrecheckResponse
  let cacheHit = false
  if (cached) {
    response = cached
    cacheHit = true
  } else {
    try {
      response = await input.client.dryRunCorpus({
        files: collection.files.map((file) => ({ path: file.path, content: file.content })),
        ...(collection.designDocPath ? { designDocPath: collection.designDocPath } : {}),
      })
    } catch (error) {
      return resultUnavailable(`调用后端 dry-run 失败：${errorReason(error)}`, strict)
    }
    if (input.cache) {
      if (input.cache.size >= 32) input.cache.clear()
      input.cache.set(cacheKey, response)
    }
  }
  const diagnostics = Array.isArray(response.diagnostics) ? response.diagnostics : []
  const issues = mapCorpusDiagnosticsToPreflightIssues(
    diagnostics as unknown as BackendDiagnosticLike[],
    input.model,
  )
  const errorCount = issues.filter((issue) => issue.severity === "error").length
  const warningCount = issues.filter((issue) => issue.severity === "warning").length
  return {
    available: true,
    ok: errorCount === 0,
    status: String(response.status ?? (errorCount > 0 ? "REJECTED" : "OK")),
    parserVersion: String(response.parserVersion ?? ""),
    snapshotHash: String(response.snapshotHash ?? ""),
    workspaceHash: collection.workspaceHash,
    ...(collection.designDocPath ? { designDocPath: collection.designDocPath } : {}),
    errorCount,
    warningCount,
    totalDiagnostics: issues.length,
    issues,
    cacheHit,
  }
}

/** finalize/validate 返回给模型的紧凑摘要（不回传全部 issues；issues 另在 issues/preflight.issues 中）。 */
export function summarizeDocsCorpusPrecheck(result: DocsCorpusPrecheckResult): Record<string, unknown> {
  const byCodeMap = new Map<string, { code: string; backendCode?: string; errorCount: number; warningCount: number; fixHint?: string }>()
  for (const issue of result.issues) {
    const code = issue.backendCode ?? issue.code
    const entry = byCodeMap.get(code) ?? {
      code,
      ...(issue.backendCode ? { backendCode: issue.backendCode } : {}),
      errorCount: 0,
      warningCount: 0,
      ...(issue.fixHint ? { fixHint: issue.fixHint } : {}),
    }
    if (issue.severity === "warning") entry.warningCount += 1
    else entry.errorCount += 1
    byCodeMap.set(code, entry)
  }
  const byCode = [...byCodeMap.values()].sort(
    (a, b) => (b.errorCount + b.warningCount) - (a.errorCount + a.warningCount) || a.code.localeCompare(b.code),
  )
  return {
    available: result.available,
    ok: result.ok,
    ...(result.status !== undefined ? { status: result.status } : {}),
    ...(result.parserVersion !== undefined ? { parserVersion: result.parserVersion } : {}),
    ...(result.snapshotHash !== undefined ? { snapshotHash: result.snapshotHash } : {}),
    ...(result.workspaceHash !== undefined ? { workspaceHash: result.workspaceHash } : {}),
    ...(result.designDocPath !== undefined ? { designDocPath: result.designDocPath } : {}),
    ...(result.unavailableReason !== undefined ? { unavailableReason: result.unavailableReason } : {}),
    ...(result.cacheHit !== undefined ? { cacheHit: result.cacheHit } : {}),
    errorCount: result.errorCount,
    warningCount: result.warningCount,
    totalDiagnostics: result.totalDiagnostics,
    ...(byCode.length > 0 ? { byCode } : {}),
  }
}

export type { CorpusPrecheckResponse, CorpusPrecheckDetail }
