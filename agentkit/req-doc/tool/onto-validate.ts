/**
 * onto-validate：建议性 SHACL 校验。
 *
 * 只调 `POST /ontology/v1/graph/validate`，不把 SHACL 当成写路径判定：
 * - meta.enforced=false；
 * - resultState=unknown 时 passed=false；
 * - notCovered 原样透出，非空时 fullyCovered=false，不能把 ok 当成“全部校验通过”。
 */
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import { validateGraph, type EntityCommit } from "../lib/ontology"
import { toolFail, toolOk } from "../lib/result"

const MODES = ["stored", "payload"] as const

export default tool({
  description:
    "建议性 SHACL 校验：stored 校验已存实体，payload 校验待提交载荷。"
    + "返回 meta.enforced=false、resultState=ok|violations|unknown、violations、requirements、notCovered。"
    + "notCovered 非空时不能把 ok 当成全部通过；unknown 不得当成通过。",
  args: {
    mode: z.enum(MODES).describe("stored 或 payload"),
    projectKey: z.string().optional().describe("stored 模式必填；payload 模式用于命名空间"),
    releaseVersion: z.string().optional().describe("约束包版本；缺省用 latest"),
    entityIds: z.array(z.string().min(1)).optional().describe("stored 模式：限定实体"),
    entityTypes: z.array(z.string().min(1)).optional().describe("stored 模式：限定类型"),
    domainCode: z.string().optional().describe("stored 模式：限定域"),
    includeShared: z.boolean().optional().describe("stored 模式：是否含共享实体"),
    entities: z.array(z.unknown()).optional().describe("payload 模式：EntityCommit 数组"),
  },
  async execute(args) {
    if (args.mode === "payload" && (!args.entities || args.entities.length === 0)) {
      return toolFail("E_INVALID_REQUEST", "payload 模式需要 entities", {
        action: "validate",
        status: "bad_request",
        requirements: ["提供待校验的 EntityCommit 数组"],
      })
    }
    if (args.mode === "stored" && !args.projectKey) {
      return toolFail("E_INVALID_REQUEST", "stored 模式需要 projectKey", {
        action: "validate",
        status: "bad_request",
        requirements: ["提供 projectKey"],
      })
    }

    const result = await validateGraph({
      projectKey: args.projectKey,
      releaseVersion: args.releaseVersion,
      entityIds: args.entityIds,
      entityTypes: args.entityTypes,
      domainCode: args.domainCode,
      includeShared: args.includeShared,
      entities: args.entities as EntityCommit[] | undefined,
    })
    if (result.status !== "ok") {
      return toolFail(result.code, result.message, {
        action: "validate",
        status: result.status,
        retryable: result.retryable,
        meta: result.meta,
      })
    }

    const data = result.data
    const resultState = data.resultState ?? "unknown"
    const notCovered = data.notCovered ?? []
    const requirements = data.requirements ?? []
    return toolOk(
      {
        action: "validate",
        mode: data.mode ?? args.mode,
        advisory: true,
        enforced: result.meta?.enforced ?? false,
        resultState,
        passed: resultState === "ok",
        fullyCovered: notCovered.length === 0,
        violations: data.violations ?? [],
        requirements,
        notCovered,
        meta: result.meta,
        warning: result.warning,
        note: "这是建议性校验：enforced=false；notCovered 的内容未校验，不能当成已校验；resultState=unknown 不得当成通过。",
      },
      { maxBytes: 64 * 1024 },
    )
  },
})
