/**
 * S5.5 证据充分性复核（确定性）。
 *
 * 复核器不重新诊断、不改 verdict，只检查「当前 findings 是否配得上这个类别」。
 * 对应本次误判：UPSTREAM 结论没有指到任何生产任务实例，却仍作为最终根因落报告。
 *
 * 规则在 lib/audit.ts（纯函数），这里只负责读盘、落盘与返回。
 */
import { tool } from "../../../shared/lib/opencode"
import { z } from "zod"
import { CODES, findingsPath, gatePath, runPath, schedulerFindingsPath, upstreamResultPath } from "../lib/constants"
import { readJson } from "../../../shared/lib/io"
import { toolError } from "../lib/http"
import { toolFail, toolOk } from "../../../shared/lib/http"
import { loadScope } from "../lib/scope"
import { auditFindings, type AuditResult, type UpstreamResult } from "../lib/audit"
import type { GateContext } from "../lib/gate"
import { FindingSchema } from "../lib/schema"
import { nowIso, writeJsonAtomic } from "../../../shared/lib/io"

type GateFile = { gate?: GateContext }

export default tool({
  description:
    "S5.5：对 findings.json 做证据充分性复核。UPSTREAM 结论必须指到上游任务实例；分区缺失不得归为 CODE/ENV/CONFIG；单快照不得判断生产停止。返回 pass / issues，不改写结论。",
  args: {
    runId: z.string().min(1).describe("运行 ID"),
    strict: z.boolean().optional().describe("true 时证据不足直接返回 D14（默认只返回检查结果）"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      loadScope(root, args.runId)

      const raw = readJson<unknown>(findingsPath(root, args.runId))
      if (!raw) {
        return toolFail(CODES.SCHEMA, `未找到 findings.json（runId=${args.runId}）`)
      }
      const parsed = FindingSchema.safeParse(raw)
      if (!parsed.success) {
        return toolFail(
          CODES.SCHEMA,
          `findings.json 不合法：${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`,
        )
      }

      const gateFile = readJson<GateFile>(gatePath(root, args.runId))
      const upstream = readJson<UpstreamResult>(upstreamResultPath(root, args.runId))

      // diag-scheduler 的 DS 侧结论与引擎结论走同一套复核规则（方案 §2.4/§3.4）。
      const schedulerRaw = readJson<unknown>(schedulerFindingsPath(root, args.runId))
      const schedulerParsed = schedulerRaw ? FindingSchema.safeParse(schedulerRaw) : null
      const scheduler: AuditResult | null = schedulerParsed?.success
        ? auditFindings({
            finding: schedulerParsed.data,
            gate: gateFile?.gate ?? null,
            upstream,
          })
        : null

      const audit: AuditResult = auditFindings({
        finding: parsed.data,
        gate: gateFile?.gate ?? null,
        upstream,
      })
      const pass = audit.pass && (scheduler ? scheduler.pass : true)
      const issues = scheduler
        ? [
            ...audit.issues,
            ...scheduler.issues.map((issue) => ({
              ...issue,
              code: `SCHEDULER_${issue.code}`,
              message: `[diag-scheduler] ${issue.message}`,
            })),
          ]
        : audit.issues

      const output = {
        runId: args.runId,
        checkedAt: nowIso(),
        pass,
        verdict: {
          category: parsed.data.verdict.category,
          level: parsed.data.verdict.level,
          confidence: parsed.data.verdict.confidence,
        },
        gate: gateFile?.gate
          ? {
              detected: gateFile.gate.detected,
              partition: gateFile.gate.partition ?? null,
              partitionExists: gateFile.gate.partitionExists ?? null,
              snapshots: gateFile.gate.snapshots.length,
            }
          : null,
        upstreamStatus: upstream?.status ?? null,
        scheduler: scheduler
          ? {
              category: schedulerParsed?.success ? schedulerParsed.data.verdict.category : null,
              level: schedulerParsed?.success ? schedulerParsed.data.verdict.level : null,
              pass: scheduler.pass,
              issues: scheduler.issues,
            }
          : null,
        issues,
      }
      writeJsonAtomic(runPath(root, args.runId, "audit.json"), output)

      if (args.strict && !pass) {
        return toolFail(CODES.EVIDENCE_INSUFFICIENT, "证据不足，不能落报告。", {
          issues,
          requirements: issues.filter((item) => item.severity === "fail").map((item) => item.message),
          auditPath: runPath(root, args.runId, "audit.json").replace(`${root}/`, ""),
        })
      }

      return toolOk({
        runId: args.runId,
        pass,
        issues,
        auditPath: runPath(root, args.runId, "audit.json").replace(`${root}/`, ""),
        note: pass
          ? "证据满足当前类别的最低要求。"
          : "存在 fail 级问题：编排器必须让对应 agent 补证或降级，不得直接落报告。",
      })
    } catch (error) {
      return toolError(error)
    }
  },
})
