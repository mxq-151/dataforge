/** 代码提交门禁（三绿门）与验证记录（02 §3.3/§4）：把沙箱结果变成可审计的 run 内证据，
 * 由 VdsStore.commitVersion 在代码工件提交时强制校验。
 *
 * 三绿门（对当前文件内容 hash 有效的记录）：
 *  1. dry-run：`sandbox_sqlDryrun` 经真实引擎执行且通过（verified=true, ok=true）；
 *  2. 样例执行：`sandbox_runTest` 经真实引擎执行、行数断言通过（ETL/代码文件）；
 *  3. DQ 样例：`sandbox_runDqRule` 给出 expectedViolations 且断言通过（quality 文件）。
 * 降级静态 lint（verified=false）不计入三绿门；`@publish` 必须存在且等于会话钉定版本；文件锚定实体不得 stale。
 */
import type { CodeVerificationEvidence } from "../../shared/model"
import type { CorpusPrecheckReceipt } from "./corpus-precheck"
import { validateSchedulingHeader } from "./scheduling-header"

export type VerificationKind = "dryrun" | "test" | "dq"

export interface VerificationRecord {
  /** 工作区相对文件路径。 */
  file: string
  kind: VerificationKind
  ok: boolean
  verified: boolean
  /** 记录时的文件内容指纹（sha256:…）；文件被改后旧记录失效。 */
  contentHash: string
  ruleId?: string
  violations?: number
  rows?: number
  warning?: string
  recordedAt: string
}

export interface GateIssue {
  code: string
  message: string
}

export interface GateInput {
  file: string
  contentHash: string
  /** 文件头 -- @publish: <n>。 */
  filePublish?: number
  /** 会话钉定的发布快照版本（未钉定时只要求 @publish 存在）。 */
  pinnedPublishVersion?: number
  records: VerificationRecord[]
  staleEntities: string[]
  /** true = sql/{engine}/{业务}_quality/*.sql（走 DQ 样例门；否则走样例执行门）。 */
  isQuality: boolean
  /** 当前文件内容（用于调度代码头 v2 校验；缺省跳过）。 */
  content?: string
  /** 工作区语料预检门禁（配置灰度开启时要求同 workspaceHash 且无 ERROR 的回执）。 */
  corpusPrecheck?: {
    required: boolean
    workspaceHash?: string
    receipt?: CorpusPrecheckReceipt | null
    /** 可选：期望的后端解析器版本（缺省仅校验回执自身记录的版本）。 */
    expectedParserVersion?: string
  }
}

export interface GateResult {
  ok: boolean
  issues: GateIssue[]
  evidence: CodeVerificationEvidence
}

export function makeVerificationRecord(input: {
  file: string
  kind: VerificationKind
  contentHash: string
  ok: boolean
  verified: boolean
  ruleId?: string
  metrics?: { rows?: number; violations?: number }
  warning?: string
}): VerificationRecord {
  return {
    file: input.file,
    kind: input.kind,
    ok: input.ok,
    verified: input.verified,
    contentHash: input.contentHash,
    ...(input.ruleId !== undefined ? { ruleId: input.ruleId } : {}),
    ...(input.metrics?.violations !== undefined ? { violations: input.metrics.violations } : {}),
    ...(input.metrics?.rows !== undefined ? { rows: input.metrics.rows } : {}),
    ...(input.warning ? { warning: input.warning } : {}),
    recordedAt: new Date().toISOString(),
  }
}

/** JVM 源码声明的 package（连续 package 子句按嵌套拼接，与编译/调度口径一致）。 */
function declaredPackageOf(content: string): string {
  return [...content.matchAll(/^\s*package\s+([A-Za-z_][\w.]*)\s*;?/gm)].map((match) => match[1] ?? "").filter(Boolean).join(".")
}

/** 从相对路径的 `src/main/{java,scala}` 之后目录推导期望 package（不含文件名）。 */
function expectedPackageFromFile(file: string): string {
  const segments = file.replaceAll("\\", "/").split("/").filter(Boolean)
  const srcIndex = segments.findIndex(
    (segment, index) =>
      segment === "src" &&
      (segments[index + 1] ?? "") === "main" &&
      ["java", "scala"].includes(segments[index + 2] ?? ""),
  )
  if (srcIndex < 0) return ""
  return segments.slice(srcIndex + 3, -1).join(".").toLowerCase()
}

function latestOf(records: VerificationRecord[], predicate: (record: VerificationRecord) => boolean): VerificationRecord | undefined {
  const matched = records.filter(predicate)
  return matched.length > 0 ? matched[matched.length - 1] : undefined
}

export function evaluateCodeCommitGate(input: GateInput): GateResult {
  const issues: GateIssue[] = []

  // ① 发布基准：@publish 必须声明，且与会话钉定版本一致
  if (input.filePublish === undefined) {
    issues.push({ code: "VDS_GATE_PUBLISH_MISSING", message: "文件头缺少 -- @publish: <n> 基准声明" })
  } else if (input.pinnedPublishVersion !== undefined && input.filePublish !== input.pinnedPublishVersion) {
    issues.push({
      code: "VDS_GATE_PUBLISH_MISMATCH",
      message: `-- @publish: ${input.filePublish} 与会话钉定发布版本 v${input.pinnedPublishVersion} 不一致`,
    })
  }

  // ② 文件锚定实体不得 stale（docs 侧用户手改未回写）
  if (input.staleEntities.length > 0) {
    issues.push({
      code: "VDS_GATE_STALE",
      message: `文件锚定实体处于 stale（需回 docs-agent 重新校验/升版）：${input.staleEntities.join(", ")}`,
    })
  }

  // ②b 调度代码头 v2（SQL / Java / Scala 强制块头；Python 不在 v2 范围）
  if (typeof input.content === "string") {
    const normalizedFile = input.file.replaceAll("\\", "/")
    const requireBlock = /\.(?:sql|java|scala)$/i.test(normalizedFile)
    issues.push(...validateSchedulingHeader(input.content, normalizedFile, { requireBlock }))
    if (/\.(?:java|scala)$/i.test(normalizedFile)) {
      const baseName = (normalizedFile.split("/").pop() ?? "").replace(/\.[^.]+$/, "")
      const hasEntryType = new RegExp(`\\b(?:class|object|interface|enum)\\s+${baseName}\\b`).test(input.content)
      if (baseName && !hasEntryType) {
        issues.push({
          code: "VDS_GATE_ENTRY_CLASS_MISMATCH",
          message: `入口类/对象名必须与文件名一致：${baseName}`,
        })
      }
      const declaredPackage = declaredPackageOf(input.content)
      const expectedPackage = expectedPackageFromFile(normalizedFile)
      if (declaredPackage && expectedPackage && declaredPackage.toLowerCase() !== expectedPackage) {
        issues.push({
          code: "VDS_GATE_PACKAGE_PATH_MISMATCH",
          message: `package（${declaredPackage}）必须与源码目录（${expectedPackage}）一致`,
        })
      }
      const mainCount = [...input.content.matchAll(/\bstatic\s+void\s+main\s*\(|\bdef\s+main\s*\(/g)].length
      if (mainCount === 0) {
        issues.push({ code: "VDS_GATE_ENTRY_MAIN_MISSING", message: "JVM 入口类必须包含 main 方法" })
      } else if (mainCount > 1) {
        issues.push({ code: "VDS_GATE_ENTRY_MAIN_MULTIPLE", message: "一个调度任务只允许一个入口 main 方法" })
      }
    }
  }

  // ②c 工作区语料预检回执（灰度门禁：仅当配置要求且提交语料工件时）
  const corpus = input.corpusPrecheck
  if (corpus?.required) {
    const receipt = corpus.receipt
    if (!receipt) {
      issues.push({
        code: "VDS_GATE_CORPUS_PRECHECK_MISSING",
        message: "缺少工作区语料预检回执（先执行 sandbox_corpusPrecheck）",
      })
    } else if (
      receipt.schemaVersion !== "corpus-precheck/v1"
      || !corpus.workspaceHash
      || receipt.workspaceHash !== corpus.workspaceHash
    ) {
      issues.push({
        code: "VDS_GATE_CORPUS_PRECHECK_FAILED",
        message: "语料预检回执与当前工作区语料不一致（语料已变更，请重新执行 sandbox_corpusPrecheck）",
      })
    } else if (receipt.status === "REJECTED" || receipt.errorCount > 0) {
      issues.push({
        code: "VDS_GATE_CORPUS_PRECHECK_FAILED",
        message: `语料预检未通过（status=${receipt.status}, errorCount=${receipt.errorCount}）：修复后重新执行 sandbox_corpusPrecheck`,
      })
    } else if (corpus.expectedParserVersion && receipt.parserVersion !== corpus.expectedParserVersion) {
      issues.push({
        code: "VDS_GATE_CORPUS_PRECHECK_FAILED",
        message: `语料预检回执 parserVersion=${receipt.parserVersion} 与期望 ${corpus.expectedParserVersion} 不一致`,
      })
    }
  }

  // ③ 验证证据必须对当前文件内容有效（内容 hash 一致）
  const fresh = input.records.filter((record) => record.contentHash === input.contentHash)

  // ③a dry-run 门
  const dryrun = latestOf(fresh, (record) => record.kind === "dryrun")
  if (!dryrun) {
    issues.push({ code: "VDS_GATE_DRYRUN_MISSING", message: "缺少当前内容版本的 dry-run 验证记录（先执行 sandbox_sqlDryrun）" })
  } else if (!dryrun.ok || !dryrun.verified) {
    issues.push({
      code: "VDS_GATE_UNVERIFIED",
      message: `dry-run 未通过或未验证（verified=${dryrun.verified}, ok=${dryrun.ok}）：静态 lint 降级不满足三绿门`,
    })
  }

  // ③b 样例执行门（ETL/其他代码文件）或 DQ 样例门（quality 文件）
  if (input.isQuality) {
    const dq = latestOf(fresh, (record) => record.kind === "dq" && record.ok && record.verified)
    if (!dq) {
      const attempted = latestOf(fresh, (record) => record.kind === "dq")
      issues.push(attempted
        ? {
            code: "VDS_GATE_UNVERIFIED",
            message: `DQ 样例未验证或预期断言未通过（rule=${attempted.ruleId ?? "?"}, verified=${attempted.verified}, ok=${attempted.ok}）`,
          }
        : {
            code: "VDS_GATE_DQ_MISSING",
            message: "缺少 @quality 规则的样例验证记录（sandbox_runDqRule 需提供 fixtureId 与 expectedViolations）",
          })
    }
  } else {
    const test = latestOf(fresh, (record) => record.kind === "test")
    if (!test) {
      issues.push({ code: "VDS_GATE_TEST_MISSING", message: "缺少当前内容版本的样例执行验证记录（先执行 sandbox_runTest）" })
    } else if (!test.ok || !test.verified) {
      issues.push({
        code: "VDS_GATE_UNVERIFIED",
        message: `样例执行未通过或未验证（verified=${test.verified}, ok=${test.ok}）：未接入引擎运行时不满足三绿门`,
      })
    }
  }

  // 证据快照：按 kind(+ruleId) 取各自最新一条，随版本节点持久化供事后审计
  const latestByKey = new Map<string, VerificationRecord>()
  for (const record of fresh) latestByKey.set(`${record.kind}:${record.ruleId ?? ""}`, record)
  const checks: CodeVerificationEvidence["checks"] = [...latestByKey.values()].map((record) => ({
    kind: record.kind,
    verified: record.verified,
    ok: record.ok,
    ...(record.ruleId !== undefined ? { ruleId: record.ruleId } : {}),
    ...(record.violations !== undefined ? { violations: record.violations } : {}),
    ...(record.rows !== undefined ? { rows: record.rows } : {}),
  }))

  return {
    ok: issues.length === 0,
    issues,
    evidence: {
      checkedAt: new Date().toISOString(),
      file: input.file,
      contentHash: input.contentHash,
      ...(input.filePublish !== undefined ? { filePublish: input.filePublish } : {}),
      ...(input.pinnedPublishVersion !== undefined ? { pinnedPublishVersion: input.pinnedPublishVersion } : {}),
      checks,
    },
  }
}
