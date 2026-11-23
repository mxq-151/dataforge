/**
 * dw_submit_spec：G1/G2 产物落盘（req_spec.yaml / metrics.yaml）。
 * G1/G2 只允许业务短名+语义；出现 FQN 或 TODO 直接拒绝。
 */
import fs from "node:fs"
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import { writeTextAtomic } from "../../shared/lib/io"
import { CODES, metricsPath, reqSpecPath } from "../lib/constants"
import { ReqSpecSchema, MetricsFileSchema, warning } from "../lib/schema"
import { validateMetricsSpec } from "../lib/contract"
import {
  applyDeliveryToReqSpec,
  parseDocMetricNames,
  readDelivery,
  reconcileDelivery,
  validateDeliveryMetricSpec,
} from "../lib/delivery"
import { readReqInput } from "../lib/req-input"
import { assertMetricActive } from "../lib/registry"
import { getRun } from "../lib/state"
import { snapshotBeforeWrite } from "../lib/revisions"
import { parseYaml, stringifyYaml } from "../lib/yaml"
import { fail, findingSummary, ok, requireArg, resolveRoot, verdictOf } from "../lib/toolkit"
import type { Finding } from "../lib/schema"

export default tool({
  description:
    "提交 G1 需求规格（req_spec.yaml）或 G2 指标口径（metrics.yaml）：结构、必填、TODO/待定、G1/G2 禁止 FQN、" +
    "指标编码格式与注册状态。content 为 YAML 文本，write=true 落盘到 `<runRoot>/dw-dev/`。",
  args: {
    action: z.enum(["req_spec", "metrics"]),
    runId: z.string(),
    content: z.string(),
    stage: z.enum(["G1", "G2", "G3"]).optional(),
    write: z.boolean().optional(),
  },
  async execute(args, context) {
    const root = resolveRoot(context)
    try {
      const runId = requireArg(args.runId, "runId")
      const content = requireArg(args.content, "content")
      const stage = args.stage ?? (args.action === "req_spec" ? "G1" : "G2")
      let parsed: unknown
      try {
        parsed = parseYaml(content)
      } catch (error) {
        return ok({ action: args.action, passed: false, findings: [{ code: "C01_CONTRACT_SCHEMA", rule: "YAML", msg: (error as Error).message }] })
      }
      const findings: Finding[] = []
      let contentToWrite = `${content.trimEnd()}\n`

      if (args.action === "req_spec") {
        // 交付映射优先：先补齐 owner/requirementId/短名/域码，再做结构校验与三方对账。
        const run = getRun(root, runId)
        const input = readReqInput(root, run?.reqPath)
        findings.push(...input.findings)
        const loaded = readDelivery(root, run?.reqPath, run?.deliveryPath || input.deliveryPath)
        findings.push(...loaded.findings)

        let working = parsed
        if (loaded.delivery) {
          const applied = applyDeliveryToReqSpec(parsed, loaded.delivery)
          working = applied.spec
          contentToWrite = stringifyYaml(working)
        } else if (!loaded.present) {
          findings.push(
            warning(
              CODES.DELIVERY_MISSING,
              "交付映射",
              `未找到 ${loaded.path ?? "req-doc handoff 指向的交付映射"}：G1 只能按文档自由抽取，owner/短名/域码可能不足；建议先跑需求编写生成交付映射`,
            ),
          )
        }

        const result = ReqSpecSchema.safeParse(working)
        if (!result.success) {
          findings.push(...result.error.issues.map((issue) => ({
            level: "blocker" as const,
            code: "C01_CONTRACT_SCHEMA",
            rule: `req_spec ${issue.path.join(".")}`,
            msg: issue.message,
          })))
        } else {
          for (const requirement of result.data.requirements) {
            if (!requirement.id || !requirement.owner || !requirement.acceptance) {
              findings.push({
                level: "blocker",
                code: "C01_CONTRACT_SCHEMA",
                rule: "G1 必填",
                msg: `需求 ${requirement.id || "(无 id)"} 缺少 id/owner/验收口径`,
              })
            }
            for (const item of [...requirement.business_objects, ...requirement.metrics, ...requirement.dimensions]) {
              if (!item.short_name?.trim() || !item.definition?.trim()) {
                findings.push({
                  level: "blocker",
                  code: "C01_CONTRACT_SCHEMA",
                  rule: "G1 短名+语义",
                  msg: `需求 ${requirement.id} 的 ${item.short_name || "(空短名)"} 缺少业务短名或语义定义`,
                })
              }
            }
          }

          // 三方覆盖对账：文档第 3 章 ↔ 交付映射 ↔ req_spec，漏项不得静默通过。
          if (loaded.delivery) {
            findings.push(...reconcileDelivery(loaded.delivery, parseDocMetricNames(input.markdown), result.data))
          }
        }
        if (/TODO|待定|TBD/i.test(content)) {
          findings.push({ level: "blocker", code: "C01_CONTRACT_SCHEMA", rule: "G1 禁 TODO", msg: "req_spec 含 TODO/待定" })
        }
        if (stage === "G1" && (/\bdw\.[a-z]/.test(content) || /"fqn"\s*:/.test(content))) {
          findings.push({
            level: "blocker",
            code: "C01_CONTRACT_SCHEMA",
            rule: "G1 禁止 FQN",
            msg: "G1 只允许业务短名+语义，禁止生成/映射 FQN（FQN 在 G3 分配）",
          })
        }
      } else {
        const result = MetricsFileSchema.safeParse(parsed)
        if (!result.success) {
          findings.push(...result.error.issues.map((issue) => ({
            level: "blocker" as const,
            code: "C01_CONTRACT_SCHEMA",
            rule: `metrics ${issue.path.join(".")}`,
            msg: issue.message,
          })))
        } else {
          findings.push(...validateMetricsSpec(result.data))
          // B5/B6：有交付映射时，metrics.yaml 的口径要素与过滤/场景必须逐项等于映射。
          const run = getRun(root, runId)
          const input = readReqInput(root, run?.reqPath)
          findings.push(...input.findings)
          const loaded = readDelivery(root, run?.reqPath, run?.deliveryPath || input.deliveryPath)
          findings.push(...loaded.findings)
          if (loaded.delivery) {
            findings.push(...validateDeliveryMetricSpec(result.data.metrics, loaded.delivery))
          }
          for (const metric of result.data.metrics) {
            findings.push(...assertMetricActive(root, metric.metric_code))
            if (stage === "G2" && (metric.output_table || metric.output_columns.length > 0)) {
              findings.push({
                level: "blocker",
                code: "C07_CONTRACT_THREE_WAY",
                rule: "G2 禁止 FQN",
                msg: `指标 ${metric.metric_code} 在 G2 回填了 output_table/output_columns；FQN 只能在 G3 机械回填`,
              })
            }
          }
        }
        if (/TODO|待定|TBD/i.test(content)) {
          findings.push({ level: "blocker", code: "C01_CONTRACT_SCHEMA", rule: "G2 禁 TODO", msg: "metrics 含 TODO/待定" })
        }
      }

      const passed = findings.every((finding) => finding.level !== "blocker")
      let path: string | null = null
      let revision: { kind: string; version: string; file: string } | null = null
      if (passed && args.write !== false) {
        path = args.action === "req_spec" ? reqSpecPath(root, runId) : metricsPath(root, runId)
        revision = snapshotBeforeWrite(root, runId, args.action, path)
        fs.mkdirSync(path.slice(0, path.lastIndexOf("/")), { recursive: true })
        writeTextAtomic(path, contentToWrite)
      }
      return ok({ action: args.action, stage, passed, verdict: verdictOf(findings), path, revision, findings: findingSummary(findings, 30) })
    } catch (error) {
      return fail(error)
    }
  },
})
