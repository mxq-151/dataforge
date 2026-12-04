/**
 * S3：写入/合并 requirement-spec.json，并做 schema + 语义校验与 specHash 计算。
 *
 * 事实源只在本文件：文档与 handoff 都从它派生。合并按稳定 ID 进行，冲突直接报
 * E_SPEC_ID_COLLISION，不做静默覆盖。
 */
import { tool } from "../../shared/lib/opencode"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import { nowIso } from "../../shared/lib/io"
import { insertRunEvent } from "../../shared/lib/runstore"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { getLatestSchemaRelease } from "../../shared/lib/ontology"
import { loadFromRun, modelBlockerList } from "../lib/access"
import { specContextFromModel } from "../lib/align"
import { KIT_VERSION } from "../lib/constants"
import { readRun, updateRun } from "../lib/run"
import {
  computeSpecHash,
  emptySpec,
  factFingerprint,
  mergeSpecSection,
  specCounts,
  type ReqSpec,
  type SpecSection,
} from "../lib/spec"
import { readSpec, writeSpecArtifact } from "../lib/spec-io"
import { validateSpec } from "../lib/spec-validate"

const SECTION = z.enum([
  "requirement",
  "metrics",
  "cleaningRules",
  "qualityRules",
  "freshness",
  "dimensions",
  "delivery",
  "acceptance",
  "openQuestions",
])

function makeSpecId(domainCode: string, now = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, "0")
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
  const rand = Math.random().toString(36).slice(2, 6)
  return `REQ-${domainCode || "req"}-${stamp}-${rand}`
}

const def = tool({
  description:
    "S3：写入/合并 requirement-spec.json（机器可读唯一事实源）。按区块写入，ID 冲突报 E_SPEC_ID_COLLISION；写入后立即做 schema 与语义校验（口径原文/来源字段/词表/时效/交付覆盖等），返回 issues 与 specHash。事实变更才递增 specVersion；重复写入相同内容幂等。",
  args: {
    runId: z.string().min(1).describe("onto-retrieve 返回的 runId"),
    section: SECTION.describe("写入的区块"),
    payload: z.union([z.record(z.string(), z.unknown()), z.array(z.record(z.string(), z.unknown()))]).describe("该区块的候选内容"),
    mode: z.enum(["merge", "replace"]).optional().describe("merge（默认，按 ID 合并）/ replace"),
    expectedSpecHash: z.string().optional().describe("CAS：与当前 specHash 不一致时返回 409"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const state = readRun(root, args.runId)
      if (!state) return toolFail("E_RUN_NOT_FOUND", `未找到 run：${args.runId}`)
      const loaded = await loadFromRun(root, state)
      if (!loaded.ok) return loaded.failure
      const model = loaded.model
      const blockers = modelBlockerList(model)
      if (blockers.length > 0) return toolFail("E_MODEL_UNUSABLE", "本次 run 固定的本体清单未通过装载断言", { blockers })

      const existing = readSpec(root, state.runId)
      if (args.expectedSpecHash && existing) {
        const currentHash = computeSpecHash(existing)
        if (currentHash !== args.expectedSpecHash) {
          return toolFail("E_SPEC_HASH_CONFLICT", `specHash 已变化（当前 ${currentHash}），请重读后再写入`, {
            currentSpecHash: currentHash,
          })
        }
      }

      let spec: ReqSpec
      if (existing) {
        spec = existing
      } else {
        let schemaRelease = "unknown"
        try {
          const latest = await getLatestSchemaRelease()
          if (latest.status === "ok" && latest.data?.releaseVersion) schemaRelease = latest.data.releaseVersion
        } catch {
          // 词表版本不可读不阻断写 spec；校验仍按内置词表执行。
        }
        spec = emptySpec({
          specId: makeSpecId(model.domains[0]?.domainCode ?? ""),
          requirement: {
            title: `${state.businessName}开发需求`,
            businessName: state.businessName,
            domainCodes: model.domains.map((domain) => String(domain.domainCode ?? domain.id ?? "")).filter(Boolean),
            userRequirement: "",
            requestedBy: "user",
            createdAt: nowIso(),
          },
          binding: {
            publishVersionRef: "run",
            contentHash: model.contentHash ?? "sha256:unknown",
            schemaRelease,
            assetCount: model.assetCount ?? 0,
            retrieval: {
              status: model.retrieval?.status ?? "PINNED",
              terms: model.retrieval?.terms ?? [],
              counts: model.retrieval?.counts ?? {},
              relaxed: model.retrieval?.relaxed ?? false,
              evidencePath: model.retrieval?.evidencePath ?? null,
            },
          },
          generator: `req-doc@${KIT_VERSION}`,
        })
        spec.trace.docPath = null
      }

      const beforeFingerprint = existing ? factFingerprint(existing) : null
      const beforeVersion = existing?.specVersion ?? 0
      const merged = mergeSpecSection(spec, args.section as SpecSection, args.payload, args.mode ?? "merge")
      spec = merged.spec
      const factChanged = beforeFingerprint !== null && factFingerprint(spec) !== beforeFingerprint
      if (beforeVersion === 0) spec.specVersion = 1
      else if (factChanged) spec.specVersion = beforeVersion + 1

      const validation = validateSpec(spec, specContextFromModel(model))
      const issues = [...merged.issues, ...validation.issues]
      const specHash = computeSpecHash(spec)
      spec.trace.specHash = specHash
      spec.trace.generator = `req-doc@${KIT_VERSION}`
      spec.trace.generatedAt = nowIso()
      // 注意：写盘前重算一次（trace 更新后哈希应保持稳定——specHashPayload 排除 trace 哈希字段）。
      const finalHash = computeSpecHash(spec)
      spec.trace.specHash = finalHash

      const specRef = writeSpecArtifact(root, state.runId, spec, "req-spec-write")
      if (!specRef) {
        return toolFail("E_RUNSTORE_UNAVAILABLE", "spec 写入 SQLite 失败（runstore 不可用）；本次未生成新版本")
      }
      updateRun(root, state.runId, (next) => {
        next.spec = {
          artifactId: specRef.artifactId,
          version: specRef.version,
          specId: spec.specId,
          specVersion: spec.specVersion,
          specHash: finalHash,
          updatedAt: nowIso(),
        }
      })
      try {
        insertRunEvent(root, {
          runId: state.runId,
          kit: "req-doc",
          type: "spec.written",
          actor: "req-spec-write",
          level: issues.some((issue) => issue.severity === "error") ? "warn" : "info",
          detail: {
            section: args.section,
            specVersion: spec.specVersion,
            specHash: finalHash,
            artifactId: specRef.artifactId,
            artifactVersion: specRef.version,
            errors: issues.filter((issue) => issue.severity === "error").length,
          },
        })
      } catch (error) {
        console.warn(`[req-doc] spec 事件写入失败：${error instanceof Error ? error.message : String(error)}`)
      }

      return toolOk({
        specArtifactId: specRef.artifactId,
        specArtifactVersion: specRef.version,
        specId: spec.specId,
        specVersion: spec.specVersion,
        specHash: finalHash,
        changed: merged.changed,
        counts: specCounts(spec),
        issues,
        errors: issues.filter((issue) => issue.severity === "error").length,
        warnings: issues.filter((issue) => issue.severity === "warning").length,
      })
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("req-doc", "req-spec-write", def)
