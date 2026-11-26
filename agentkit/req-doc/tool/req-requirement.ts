/**
 * 需求工作项查询：轮询 requirement 状态与生成产物（三类 proposal approval 定位信息）。
 * 只读；需求文档由用户手动推送到后端，这里只在用户给出需求 id 后做查询，
 * 签核与生效同样由用户在平台完成，agent 不提供 push/decide/apply 通道。
 */
import { tool } from "@opencode-ai/plugin"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { getRequirement, listRequirementArtifacts } from "../../shared/lib/ontology"

const def = tool({
  description:
    "查询后端需求工作项（只读）：GET /ontology/v1/requirements/{id}（status/document/artifactStale/errorMessage）+ /{id}/artifacts（proposal approval 清单）。需求文档由用户手动推送创建；用户给出需求 id 后可用本工具轮询 draft→generating→generated→applied 的状态与产物。agent 不推送、不签核、不生效。",
  args: {
    requirementId: z.number().int().positive().describe("用户手动推送后提供的需求 id"),
    includeDocument: z.boolean().optional().describe("返回文档全文（缺省只回元数据，避免大返回体）"),
  },
  async execute(args) {
    try {
      const detail = await getRequirement(args.requirementId)
      if (detail.status !== "ok" || !detail.data) {
        return toolFail(detail.code, `读取需求失败：${detail.message}`, { retryable: detail.retryable })
      }
      const requirement = detail.data
      const artifacts = await listRequirementArtifacts(args.requirementId)
      const artifactList = artifacts.status === "ok" ? (artifacts.data ?? []) : null
      return toolOk({
        requirementId: requirement.id,
        title: requirement.title ?? null,
        status: requirement.status ?? null,
        artifactStale: requirement.artifactStale ?? null,
        generateNote: requirement.generateNote ?? null,
        errorMessage: requirement.errorMessage ?? null,
        artifactApprovals: requirement.artifactApprovals ?? [],
        acceptanceCriteria: requirement.acceptanceCriteria ?? null,
        createTime: requirement.createTime ?? null,
        updateTime: requirement.updateTime ?? null,
        document: args.includeDocument ? (requirement.document ?? null) : undefined,
        artifacts: artifactList,
        artifactsError: artifactList === null ? `${artifacts.code}: ${artifacts.message}` : undefined,
        hint:
          requirement.status === "generating"
            ? "生成进行中：稍后再次调用本工具轮询。"
            : requirement.status === "generated"
              ? "产物已生成（三类 proposal approval 待签核）。请用户到平台「本体提案签核」页逐条 accept/reject，accept 后 apply-batch 生效；生效后需求变 applied。agent 不代为签核。"
              : requirement.status === "applied"
                ? "提案已全部生效进本体。"
                : requirement.status === "closed"
                  ? "需求已关闭。"
                  : undefined,
      })
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("req-doc", "req-requirement", def)
