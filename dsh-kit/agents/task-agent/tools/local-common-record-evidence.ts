/**
 * 结构化产出落盘（唯一写入口）：证据包 / 结论 / 交接包。
 *
 * 为什么要统一入口：
 * - 证据包按 channelKey 幂等，防止同一通道被取两次；
 * - 结论只能落成 findings.json，编排器再从磁盘读取渲染报告，
 *   从而在结构上杜绝「模型在渲染阶段复述并抬高置信度」；
 * - 复用型引擎的交接包也走这里，避免另开一条隐式通道（当前没有引擎使用）。
 */
import fs from "node:fs"
import path from "node:path"
import { tool } from "../../../shared/lib/opencode"
import { z } from "zod"
import { CODES, findingsPath, schedulerFindingsPath, upstreamResultPath } from "../lib/constants"
import { toolError } from "../lib/http"
import { toolFail, toolOk } from "../../../shared/lib/http"
import { assertEngine, loadScope, saveEvidencePack, saveHandoff } from "../lib/scope"
import { FindingSchema, type Finding } from "../lib/schema"
import type { UpstreamResult } from "../lib/audit"
import { nowIso, readJson, writeJsonAtomic } from "../../../shared/lib/io"

export default tool({
  description:
    "把结构化产出落盘。kind=evidence 写证据包（按 channelKey 幂等）；kind=findings 写 findings.json（引擎 agent 专用，schema 校验）；kind=scheduler 写 scheduler-findings.json（diag-scheduler 专用，DS 侧归因唯一合法出口）；kind=upstream 写上游追溯结果；kind=handoff 写引擎交接包（通用能力；当前编排器不会产生交接包）。",
  args: {
    runId: z.string().min(1).describe("运行 ID"),
    kind: z.enum(["evidence", "findings", "scheduler", "upstream", "handoff"]).describe("产出类型"),
    step: z.string().optional().describe("步骤名（kind=evidence 时用作文件名前缀），例如 s2-yarn-am"),
    dedupeKey: z.string().optional().describe("幂等键（kind=evidence/handoff），缺省用 step"),
    payload: z.record(z.string(), z.unknown()).optional().describe("kind=evidence/handoff/upstream 的负载"),
    finding: z
      .record(z.string(), z.unknown())
      .optional()
      .describe("kind=findings 的结论：phase / verdict{category,rootCause,confidence,level} / evidence / gaps / unknowns / recommendations"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const scope = loadScope(root, args.runId)

      if (args.kind === "findings") {
        if (!args.finding) return toolFail(CODES.SCHEMA, "kind=findings 时必须提供 finding")
        const candidate = {
          ...args.finding,
          runId: args.runId,
          engine: scope.engine,
          mode: scope.mode,
          createdAt: nowIso(),
        }
        const parsed = FindingSchema.safeParse(candidate)
        if (!parsed.success) {
          return toolFail(
            CODES.SCHEMA,
            `findings 不合法：${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`,
          )
        }
        const finding: Finding = parsed.data
        assertEngine(scope, finding.engine)
        const file = findingsPath(root, args.runId)
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, JSON.stringify(finding, null, 2), "utf8")
        return toolOk({
          runId: args.runId,
          kind: "findings",
          path: path.relative(root, file),
          level: finding.verdict.level,
          note: "结论已落盘。编排器会用 local-diag-save-report 读取并渲染，不得再改写 verdict。",
        })
      }

      if (args.kind === "scheduler") {
        if (!args.finding) return toolFail(CODES.SCHEMA, "kind=scheduler 时必须提供 finding")
        const candidate = {
          ...args.finding,
          runId: args.runId,
          engine: scope.engine,
          mode: scope.mode,
          createdAt: nowIso(),
        }
        const parsed = FindingSchema.safeParse(candidate)
        if (!parsed.success) {
          return toolFail(
            CODES.SCHEMA,
            `scheduler findings 不合法：${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`,
          )
        }
        const finding: Finding = parsed.data
        assertEngine(scope, finding.engine)
        const file = schedulerFindingsPath(root, args.runId)
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, JSON.stringify(finding, null, 2), "utf8")
        return toolOk({
          runId: args.runId,
          kind: "scheduler",
          path: path.relative(root, file),
          level: finding.verdict.level,
          note: "DS 侧归因已落盘。这是 DS 侧 rootCause 的唯一合法来源；编排器只转述，不得改写 verdict。",
        })
      }

      if (args.kind === "upstream") {
        const payload = (args.payload ?? {}) as Partial<UpstreamResult>
        const status = payload.status
        if (status !== "resolved" && status !== "backend_missing" && status !== "unresolved") {
          return toolFail(CODES.SCHEMA, "kind=upstream 必须提供 status: resolved | backend_missing | unresolved")
        }
        const file = upstreamResultPath(root, args.runId)
        const existing = readJson<UpstreamResult>(file)
        const producers = [...(existing?.producers ?? [])]
        for (const item of payload.producers ?? []) {
          const key = `${item.jobName ?? ""}|${item.taskInstanceId ?? ""}`
          const index = producers.findIndex((producer) => `${producer.jobName ?? ""}|${producer.taskInstanceId ?? ""}` === key)
          if (index >= 0) producers[index] = { ...producers[index], ...item }
          else producers.push(item)
        }
        const merged: UpstreamResult = {
          runId: args.runId,
          generatedAt: nowIso(),
          status,
          dataset: payload.dataset ?? existing?.dataset,
          producers,
          gaps: [...(existing?.gaps ?? []), ...(payload.gaps ?? [])]
            // 一旦真的拿到生产任务实例，就不再把「血缘接口缺失」留在最终缺口里。
            .filter((gap) => !(status === "resolved" && gap.code === "LINEAGE_BACKEND_MISSING"))
            .filter(
              (gap, index, all) => all.findIndex((item) => item.signal === gap.signal) === index,
            ),
          evidence: [...new Set([...(existing?.evidence ?? []), ...(payload.evidence ?? [])])],
        }
        writeJsonAtomic(file, merged)
        return toolOk({
          runId: args.runId,
          kind: "upstream",
          path: path.relative(root, file),
          status,
          producerCount: producers.length,
          note: "上游追溯结果已落盘；local-common-check-evidence 会据此校验 UPSTREAM 结论。",
        })
      }

      if (args.kind === "handoff") {
        const saved = saveHandoff(root, args.runId, scope.engine, args.payload ?? {})
        return toolOk({
          runId: args.runId,
          kind: "handoff",
          fromEngine: scope.engine,
          to: saved.direction.to,
          path: saved.path,
          bytes: saved.bytes,
          usage: "lead-only",
          note: "handoff 只是线索不是证据；接收方必须用自己的通道重新取证。",
        })
      }

      if (!args.payload) return toolFail(CODES.SCHEMA, "kind=evidence 时必须提供 payload")
      const step = args.step || "evidence"
      const pack = {
        ...args.payload,
        runId: args.runId,
        engine: scope.engine,
        step,
        createdAt: (args.payload.createdAt as string) ?? nowIso(),
      }
      const saved = saveEvidencePack(root, args.runId, step, pack, args.dedupeKey || step)
      return toolOk({
        runId: args.runId,
        kind: "evidence",
        path: saved.path,
        bytes: saved.bytes,
        reused: saved.reused,
      })
    } catch (error) {
      return toolError(error)
    }
  },
})
