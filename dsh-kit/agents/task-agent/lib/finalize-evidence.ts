/**
 * task-finalize 的报告与复核证据闸门。
 *
 * 模型提交的 verdict/hash 不是事实源：本模块只相信报告工具写入 facts 的回执，
 * 并在 finalize 时重新读取工作区中的 Markdown、JSON 和 audit.json。
 * chat 是唯一不需要诊断报告的分支；unsupported 只能使用其确定性模板报告。
 */
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { clampVerdict, isSafeRunId, profileOf, runPath, schedulerFindingsPath } from "./constants"
import { FindingSchema, ReportSchema, type Finding, type Report } from "./schema"

export type TaskFinalizeInput = {
  kind?: unknown
  runId?: unknown
  verdict?: unknown
  reportPath?: unknown
  reportHash?: unknown
  reportJsonPath?: unknown
  auditPath?: unknown
  evidence?: unknown
  gaps?: unknown
  findings?: unknown
  [key: string]: unknown
}

export type TaskReportEvidence = {
  runId: string
  reportPath: string
  reportJsonPath: string
  /** local-diag-save-report / unsupported-report 落盘时的 Markdown/JSON hash。 */
  reportHash: string
  reportJsonHash: string
  reportType: "diagnosis" | "unsupported"
  savedAt: string
}

export type TaskAuditEvidence = {
  runId: string
  auditPath: string
  pass: true
  /** 复核针对的引擎/调度 findings；报告生成后必须仍未变化。 */
  findingsHash: string
  schedulerFindingsHash?: string
  auditHash: string
  verdict: {
    category: string
    level: string
    confidence: number
  }
  checkedAt?: string
}

export type TaskFinalizeFacts = {
  reportEvidence?: unknown
  auditEvidence?: unknown
  [key: string]: unknown
}

export type TaskFinalizeContext = {
  workspace?: string
  directory?: string
  /** 调用方已读取的当前 guard 阶段；用于禁止 report 阶段借道 chat。 */
  stage?: string
  /** execute 包装可从 guardFacts 读到阶段快照；DSH 直接调用时由 finalizeGuard 负责。 */
  state?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

function normalizeHash(value: string): string {
  const trimmed = value.trim()
  return trimmed.startsWith("sha256:") ? trimmed.slice("sha256:".length) : trimmed
}

function hashContent(content: string | Buffer): string {
  return `sha256:${crypto.createHash("sha256").update(content).digest("hex")}`
}

function sameHash(left: string, right: string): boolean {
  return normalizeHash(left) === normalizeHash(right)
}

function readFile(file: string): Buffer | null {
  try {
    return fs.readFileSync(file)
  } catch {
    return null
  }
}

function readJsonObject(file: string): Record<string, unknown> | null {
  const bytes = readFile(file)
  if (!bytes) return null
  return parseJsonObject(bytes)
}

function parseJsonObject(bytes: Buffer): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(bytes.toString("utf8"))
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** 相对路径必须留在 workspace 内；拒绝绝对路径、..、符号链接逃逸和 .diag 外的任意审计文件。 */
function resolveWorkspaceFile(workspace: string, relative: unknown, label: string, problems: string[]): string | null {
  if (!nonEmptyString(relative)) {
    problems.push(`${label}:missing`)
    return null
  }
  if (path.isAbsolute(relative)) {
    problems.push(`${label}:absolute-path`)
    return null
  }
  const root = path.resolve(workspace)
  const absolute = path.resolve(root, relative)
  const relativeToRoot = path.relative(root, absolute)
  if (!relativeToRoot || relativeToRoot === ".." || relativeToRoot.startsWith(`..${path.sep}`) || path.isAbsolute(relativeToRoot)) {
    problems.push(`${label}:outside-workspace`)
    return null
  }
  try {
    const realRoot = fs.realpathSync(root)
    const realFile = fs.realpathSync(absolute)
    const relativeToRealRoot = path.relative(realRoot, realFile)
    if (!relativeToRealRoot || relativeToRealRoot === ".." || relativeToRealRoot.startsWith(`..${path.sep}`) || path.isAbsolute(relativeToRealRoot)) {
      problems.push(`${label}:outside-workspace`)
      return null
    }
    return realFile
  } catch {
    // 文件不存在时保留目标路径，由调用方返回 unreadable/missing。
    return absolute
  }
}

function sameString(left: unknown, right: unknown): boolean {
  return nonEmptyString(left) && left === right
}

function sameNumber(left: unknown, right: unknown): boolean {
  return typeof left === "number" && Number.isFinite(left) && left === right
}

/** 与 local-diag-save-report 的钳制规则保持一致，防止报告生成后改写 findings 再谎称一致。 */
function expectedReportVerdict(finding: Finding): Report["verdict"] {
  const ceiling = profileOf(finding.engine)?.ceiling ?? "L4"
  const clamped = clampVerdict({
    category: finding.verdict.category,
    level: finding.verdict.level,
    confidence: finding.verdict.confidence,
    ceiling,
  })
  return {
    category: finding.verdict.category,
    subCategory: finding.verdict.subCategory,
    rootCause: finding.verdict.category === "UNRESOLVED" ? null : finding.verdict.rootCause,
    confidence: finding.verdict.category === "UNRESOLVED" ? 0 : finding.verdict.confidence,
    level: clamped.level,
  }
}

function verdictProblems(input: TaskFinalizeInput, report: Report): string[] {
  const problems: string[] = []
  const verdict = input.verdict
  if (!isRecord(verdict)) {
    problems.push("verdict:missing")
    return problems
  }
  const expected = report.verdict
  if (!sameString(verdict.category, expected.category)) problems.push("verdict:category-mismatch")
  if ((verdict.subCategory ?? undefined) !== expected.subCategory) {
    problems.push("verdict:subCategory-mismatch")
  }
  if (verdict.rootCause !== expected.rootCause) problems.push("verdict:rootCause-mismatch")
  if (!sameNumber(verdict.confidence, expected.confidence)) problems.push("verdict:confidence-mismatch")
  if (!sameString(verdict.level, expected.level)) problems.push("verdict:level-mismatch")
  return problems
}

/**
 * 校验 finalize。返回稳定的机器可读问题列表；空数组表示通过。
 * 不直接抛错，便于 guard 和 legacy execute 复用同一套拒绝原因。
 */
export function validateTaskFinalize(
  rawInput: unknown,
  facts: TaskFinalizeFacts,
  context: TaskFinalizeContext = {},
): string[] {
  const input = (isRecord(rawInput) ? rawInput : {}) as TaskFinalizeInput
  if (input.kind === "chat") {
    // triage 的寒暄/元问题可直接收口；进入诊断流程/report 后不得改报 chat 绕过报告。
    const startedDiagnosis = Boolean(
      facts.reportEvidence || facts.auditEvidence || facts.mode || facts.diagnosable || facts.reviewAttempts,
    )
    return context.stage === "report" || context.state === "report" || startedDiagnosis
      ? ["chat:only-triage"]
      : []
  }
  if (input.kind !== "diagnosis" && input.kind !== "unsupported") return ["kind:invalid"]

  const problems: string[] = []
  const workspace = context.workspace ?? context.directory
  if (!nonEmptyString(workspace)) {
    problems.push("workspace:missing")
    return problems
  }

  const evidence = isRecord(facts.reportEvidence) ? facts.reportEvidence : null
  if (!evidence) {
    problems.push("reportEvidence:missing")
    return problems
  }
  if (!sameString(evidence.runId, input.runId)) problems.push("runId:finalize-mismatch")
  if (!nonEmptyString(input.runId) || !isSafeRunId(input.runId)) {
    problems.push("runId:invalid")
  }
  if (evidence.reportType !== input.kind) {
    problems.push(`reportType:${input.kind}-required`)
  }
  const savedReportPath = typeof evidence.reportPath === "string" ? evidence.reportPath : ""
  const savedReportJsonPath = typeof evidence.reportJsonPath === "string" ? evidence.reportJsonPath : ""
  const savedReportHash = typeof evidence.reportHash === "string" ? evidence.reportHash : ""
  if (!savedReportPath) problems.push("reportPath:missing")
  if (!savedReportJsonPath) problems.push("reportJsonPath:missing")
  if (!savedReportHash) problems.push("reportHash:missing")
  if (!sameString(savedReportPath, input.reportPath)) problems.push("reportPath:finalize-mismatch")
  if (!nonEmptyString(input.reportHash)) {
    problems.push("reportHash:missing")
  } else if (!sameHash(input.reportHash, savedReportHash)) {
    problems.push("reportHash:finalize-mismatch")
  }
  const expectedJsonPath = savedReportPath.replace(/\.md$/i, ".json")
  if (expectedJsonPath === savedReportPath || expectedJsonPath !== savedReportJsonPath) {
    problems.push("reportJsonPath:not-derived-from-report")
  }
  if (!nonEmptyString(input.reportJsonPath)) {
    problems.push("reportJsonPath:missing")
  } else if (input.reportJsonPath !== savedReportJsonPath) {
    problems.push("reportJsonPath:finalize-mismatch")
  }

  const reportFile = resolveWorkspaceFile(workspace, savedReportPath, "reportPath", problems)
  const jsonFile = resolveWorkspaceFile(workspace, savedReportJsonPath, "reportJsonPath", problems)
  const markdown = reportFile ? readFile(reportFile) : null
  const jsonBytes = jsonFile ? readFile(jsonFile) : null
  if (!markdown) problems.push("report:unreadable")
  if (!jsonBytes) problems.push("reportJson:unreadable")
  if (markdown && savedReportHash) {
    if (!sameHash(hashContent(markdown), savedReportHash)) {
      problems.push("report:changed-since-save")
    }
  }
  if (jsonBytes && nonEmptyString(evidence.reportJsonHash)) {
    if (!sameHash(hashContent(jsonBytes), evidence.reportJsonHash)) {
      problems.push("reportJson:changed-since-save")
    }
  } else if (jsonBytes) {
    problems.push("reportJsonHash:missing")
  }

  let report: Report | null = null
  let currentFinding: Finding | null = null
  if (jsonBytes) {
    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(jsonBytes.toString("utf8"))
    } catch {
      problems.push("reportJson:invalid")
    }
    if (parsedJson !== undefined) {
      const parsed = ReportSchema.safeParse(parsedJson)
      if (!parsed.success) {
        problems.push("reportJson:invalid")
      } else {
        report = parsed.data
        if (report.runId !== input.runId) problems.push("report:runId-mismatch")
        if (input.kind === "unsupported") {
          if (report.diagnosable !== false || report.verdict.category !== "UNRESOLVED" || report.verdict.rootCause !== null) {
            problems.push("unsupported:report-not-unresolved")
          }
        } else if (report.title.includes("该类型不可诊断")) {
          // 已登记但无通道的引擎仍走 diagnosis + UNRESOLVED；不能借道 unsupported 模板。
          problems.push("diagnosis:unsupported-report-forbidden")
        }
        problems.push(...verdictProblems(input, report))
        if (!Array.isArray(input.gaps)) problems.push("gaps:invalid")
        if (!Array.isArray(input.evidence)) problems.push("evidence:invalid")

        if (input.kind === "diagnosis" && nonEmptyString(input.runId) && isSafeRunId(input.runId)) {
          const findingFile = runPath(workspace, input.runId, "findings.json")
          const findingBytes = readFile(findingFile)
          const findingJson = findingBytes ? readJsonObject(findingFile) : null
          const finding = findingJson ? FindingSchema.safeParse(findingJson) : null
          if (!findingBytes) {
            problems.push("findings:unreadable")
          } else if (!finding?.success) {
            problems.push("findings:invalid")
          } else {
            currentFinding = finding.data
            if (currentFinding.runId !== input.runId) problems.push("findings:runId-mismatch")
            const expected = expectedReportVerdict(currentFinding)
            if (report.verdict.category !== expected.category
              || (report.verdict.subCategory ?? undefined) !== expected.subCategory
              || report.verdict.rootCause !== expected.rootCause
              || report.verdict.confidence !== expected.confidence
              || report.verdict.level !== expected.level) {
              problems.push("report:findings-verdict-mismatch")
            }
          }
        }
      }
    }
  }

  const audit = isRecord(facts.auditEvidence) ? facts.auditEvidence : null
  if (input.kind === "diagnosis") {
    if (!audit) {
      problems.push("auditEvidence:missing")
    } else {
      if (audit.pass !== true) problems.push("audit:not-passed")
      if (!sameString(audit.runId, input.runId)) problems.push("audit:runId-mismatch")
      const expectedAuditPath = nonEmptyString(input.runId) && isSafeRunId(input.runId)
        ? path.relative(workspace, runPath(workspace, input.runId, "audit.json"))
        : undefined
      if (!sameString(audit.auditPath, expectedAuditPath)) problems.push("auditPath:unexpected")
      const auditFile = resolveWorkspaceFile(workspace, audit.auditPath, "auditPath", problems)
      const auditBytes = auditFile ? readFile(auditFile) : null
      const auditJson = auditBytes ? parseJsonObject(auditBytes) : null
      if (!auditJson) {
        problems.push("audit:unreadable")
      } else {
        if (!auditBytes || !nonEmptyString(audit.auditHash)
          || !sameHash(hashContent(auditBytes), audit.auditHash)) {
          problems.push("audit:changed-since-check")
        }
        if (auditJson.runId !== input.runId) problems.push("audit:runId-mismatch")
        if (auditJson.pass !== true) problems.push("audit:failed")
        if (!isRecord(auditJson.verdict)) {
          problems.push("audit:verdict-missing")
        } else if (currentFinding) {
          // audit 记录的是 clamp 前的 findings verdict；报告中的 level 可能已被工具下调。
          if (auditJson.verdict.category !== currentFinding.verdict.category
            || auditJson.verdict.level !== currentFinding.verdict.level
            || auditJson.verdict.confidence !== currentFinding.verdict.confidence) {
            problems.push("audit:verdict-mismatch")
          }
        }
        if (nonEmptyString(audit.checkedAt) && auditJson.checkedAt !== audit.checkedAt) {
          problems.push("audit:receipt-mismatch")
        }
      }
      if (!nonEmptyString(audit.findingsHash)) {
        problems.push("audit:findingsHash-missing")
      } else if (nonEmptyString(input.runId) && isSafeRunId(input.runId)) {
        const findingsFile = runPath(workspace, input.runId, "findings.json")
        const findingsBytes = readFile(findingsFile)
        if (!findingsBytes) {
          problems.push("findings:unreadable")
        } else if (!sameHash(hashContent(findingsBytes), audit.findingsHash)) {
          problems.push("findings:changed-since-audit")
        }
        const schedulerFile = schedulerFindingsPath(workspace, input.runId)
        const schedulerBytes = readFile(schedulerFile)
        if (schedulerBytes) {
          if (!nonEmptyString(audit.schedulerFindingsHash)
            || !sameHash(hashContent(schedulerBytes), audit.schedulerFindingsHash)) {
            problems.push("schedulerFindings:changed-since-audit")
          }
        } else if (nonEmptyString(audit.schedulerFindingsHash)) {
          problems.push("schedulerFindings:unreadable")
        }
      }
    }
  }

  // 同一 run 的审计文件不能由模型在 finalize 参数里临时指定；路径必须来自 observe 回执。
  if (nonEmptyString(input.auditPath) && (!audit || input.auditPath !== audit.auditPath)) {
    problems.push("auditPath:finalize-mismatch")
  }

  return [...new Set(problems)]
}

/** 供 observe 使用：只接受成功工具返回的路径，并计算当前落盘内容 hash。 */
export function reportEvidenceFromResult(
  result: Record<string, unknown>,
  reportType: "diagnosis" | "unsupported",
  workspace: string | undefined,
): TaskReportEvidence | undefined {
  if (result.ok === false || !nonEmptyString(result.runId) || !isSafeRunId(result.runId)) return undefined
  if (!nonEmptyString(result.reportPath) || !nonEmptyString(result.reportJsonPath)) return undefined
  if (!workspace) return undefined
  const file = resolveWorkspaceFile(workspace, result.reportPath, "reportPath", [])
  const json = resolveWorkspaceFile(workspace, result.reportJsonPath, "reportJsonPath", [])
  if (!file || !json) return undefined
  const bytes = readFile(file)
  const jsonBytes = readFile(json)
  if (!bytes || !jsonBytes) return undefined
  return {
    runId: result.runId,
    reportPath: result.reportPath,
    reportJsonPath: result.reportJsonPath,
    reportHash: hashContent(bytes),
    reportJsonHash: hashContent(jsonBytes),
    reportType,
    savedAt: new Date().toISOString(),
  }
}

export function auditEvidenceFromResult(
  result: Record<string, unknown>,
  workspace: string | undefined,
): TaskAuditEvidence | undefined {
  if (result.ok === false || result.pass !== true) return undefined
  if (!nonEmptyString(result.runId) || !isSafeRunId(result.runId) || !nonEmptyString(result.auditPath)) {
    return undefined
  }
  if (!workspace) return undefined
  const problems: string[] = []
  const auditFile = resolveWorkspaceFile(workspace, result.auditPath, "auditPath", problems)
  if (!auditFile || problems.length > 0) return undefined
  const auditBytes = readFile(auditFile)
  const audit = auditBytes ? parseJsonObject(auditBytes) : null
  if (!audit || !auditBytes || audit.runId !== result.runId || audit.pass !== true || !isRecord(audit.verdict)) return undefined
  const findingsFile = runPath(workspace, result.runId, "findings.json")
  const findings = readFile(findingsFile)
  if (!findings) return undefined
  const schedulerBytes = readFile(schedulerFindingsPath(workspace, result.runId))
  return {
    runId: result.runId,
    auditPath: result.auditPath,
    pass: true,
    findingsHash: hashContent(findings),
    ...(schedulerBytes ? { schedulerFindingsHash: hashContent(schedulerBytes) } : {}),
    auditHash: hashContent(auditBytes),
    verdict: {
      category: String(audit.verdict.category ?? ""),
      level: String(audit.verdict.level ?? ""),
      confidence: Number(audit.verdict.confidence),
    },
    ...(nonEmptyString(audit.checkedAt) ? { checkedAt: audit.checkedAt } : {}),
  }
}
