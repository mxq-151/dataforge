/**
 * S5：把对话内推断出的需求侧实体（Metric / BusinessGoal / AnalyticScene …）
 * 落成 pending proposal approval（每域一条，payloadJson 为实体数组）。
 *
 * 只写签核队列，不改图：用户签核 accept 后由 req-approval apply 走唯一写图通道
 * （后端 ApprovalApplyService：SHACL + R-* 校验 → CAS commit → decision=applied）。
 * 结构性预检在 lib/propose.ts；语义校验交给 apply，violations 会原样返回。
 */
import { tool } from "@opencode-ai/plugin"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { loadFromRun } from "../lib/access"
import { readRun } from "../lib/run"
import { prepareProposals, type ProposeEntityInput } from "../lib/propose"
import { createProposalApproval } from "../../shared/lib/ontology"

const entitySpec = z.object({
  entityType: z.enum(["Metric", "BusinessGoal", "AnalyticScene", "Dimension", "QualityRule", "AcceptanceItem", "OpenQuestion"]),
  entityId: z.string().optional().describe("省略时按身份规则自动生成（metric:{db}/{code}、goal:{db}/{code}、scene:{db}/{code}）"),
  domainCode: z.string().min(1).describe("主题域码（须为本 run 快照里的域）"),
  name: z.string().min(1),
  payload: z.record(z.string(), z.unknown()).default({}),
  relations: z.record(z.string(), z.union([z.string(), z.array(z.string())])).default({}),
})

const def = tool({
  description:
    "S5：把推断出的需求侧实体（Metric/BusinessGoal/AnalyticScene 等）写入签核队列（pending approval，每域一条）。只落签核、不改图；用户确认后用 req-approval decide(accept)+apply 回写本体。实体结构：{entityType, domainCode, name, payload, relations}；Metric 的 payload 至少含 code/name/caliber/sourceTable/computation(v0.4, agg 优先)。关键：①一次性提交全部实体，不要按类型拆批——跨批引用无法解析；②主题域归属只用 domainCode 字段，不要传 inDomain 关系（BusinessGoal/AnalyticScene 的关系词表无 inDomain）；③合法关系：BusinessGoal=无，AnalyticScene=supports(单值,指向本批 goal)/usesDimension，Metric=fromField/inDomain/serves/hasDimension/timeField/derivedFrom；④关系目标必须是快照已有实体或本批实体的 entityId，支持前向引用。",
  args: {
    runId: z.string().min(1).describe("req-dataset 返回的 runId"),
    entities: z.array(entitySpec).min(1).describe("推断出的实体清单（对话中已向用户展示并确认的内容）"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const state = readRun(root, args.runId)
      if (!state) return toolFail("E_RUN_NOT_FOUND", `未找到 run：${args.runId}`, { expected: "先调用 req-dataset 创建 run" })
      const loaded = await loadFromRun(root, state)
      if (!loaded.ok) return loaded.failure
      const dataset = loaded.dataset

      const prepared = prepareProposals(dataset, args.entities as ProposeEntityInput[])
      if (prepared.errors.length > 0 || prepared.groups.length === 0) {
        return toolFail(
          "E_PROPOSAL_INVALID",
          `提案预检未通过（${prepared.errors.length} 项），已全部拒绝，未写入签核队列`,
          {
            expected:
              "entityType ∈ " +
              ["Metric", "BusinessGoal", "AnalyticScene", "Dimension", "QualityRule", "AcceptanceItem", "OpenQuestion"].join("/") +
              "；关系与基数见词表 v1.0；Metric 身份 = metric:{db}/{payload.code}",
            errors: prepared.errors,
            warnings: prepared.warnings,
          },
        )
      }

      const approvals: Array<{ approvalId: number; subjectKey: string; domainCode: string; entities: number }> = []
      const failures: string[] = []
      for (const group of prepared.groups) {
        const result = await createProposalApproval({
          projectKey: state.projectKey,
          subjectKey: group.subjectKey,
          payloadJson: JSON.stringify(group.specs),
        })
        if (result.status !== "ok" || !result.data?.id) {
          failures.push(`${group.subjectKey}: ${result.code} ${result.message}`)
          continue
        }
        approvals.push({ approvalId: result.data.id, subjectKey: group.subjectKey, domainCode: group.domainCode, entities: group.specs.length })
      }
      if (failures.length > 0) {
        return toolFail("E_PROPOSAL_SUBMIT_FAILED", "部分提案写入签核队列失败", { approvals, failures })
      }

      return toolOk({
        runId: state.runId,
        snapshotId: dataset.snapshotId,
        approvals,
        totals: {
          entities: prepared.groups.reduce((sum, group) => sum + group.specs.length, 0),
          approvals: approvals.length,
        },
        warnings: prepared.warnings,
        next:
          "提案已在签核队列（pending）。把清单原样转述给用户，用户明确确认后：req-approval({action:'decide', approvalId, decision:'accept'}) → req-approval({action:'apply', approvalId})；apply 成功后提示用户在知识库面板发布新快照，再重跑 S0/S2。",
      })
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("req-doc", "req-propose", def)
