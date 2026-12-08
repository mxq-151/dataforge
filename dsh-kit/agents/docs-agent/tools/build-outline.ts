/**
 * docs-build-outline：固定 9 章大纲 + 服务端枚举词表。
 *
 * 词表来自 schema-releases/latest（经 publishVersion 钉定），只携带与文档
 * 枚举相关的子集（清洗阶段/动作/目标层级、单位、刷新频率、时间粒度、质检类型），
 * 让写作 agent 在下笔前就对齐服务端契约，而不是等 finalize 才发现枚举越界。
 * 契约不可用时不阻断：返回 contractUnavailable，由模型按工具返回的上下文写作。
 */
import { z } from "zod"
import type { ToolDefinition } from "../../types"
import { docsStageContract, loadServerContract, unavailableServerContract } from "../../../shared/lib/server-contract"
import { publishVersionOf } from "../../../shared/lib/context"

export const DOC_CHAPTERS = [
  { no: 1, title: "文档信息" },
  { no: 2, title: "业务背景与目标" },
  { no: 3, title: "数据现状与数据探索" },
  { no: 4, title: "业务域与主题划分" },
  { no: 5, title: "指标定义" },
  { no: 6, title: "数据清洗规则" },
  { no: 7, title: "数据质检规则" },
  { no: 8, title: "数据模型与数仓分层设计" },
  { no: 9, title: "交付计划与验收标准" },
] as const

export const buildOutlineTool: ToolDefinition<{ domain: string; businessName?: string }, Record<string, unknown>> = {
  name: "docs-build-outline",
  description:
    "返回固定的 9 章大纲（禁止增删章节或修改编号）与服务端枚举词表（清洗阶段/动作/目标层级、指标单位、刷新频率、时间粒度、质检类型）。写第 5/6/7 章时枚举取值必须来自词表；词表缺失时按工具返回的其他上下文写作并在待确认问题中登记。",
  inputSchema: z.object({ domain: z.string().min(1), businessName: z.string().optional() }),
  outputSchema: z.any(),
  async execute(args, ctx) {
    let stageContract
    try {
      stageContract = docsStageContract(
        "req-writer",
        await loadServerContract(publishVersionOf(ctx)),
      )
    } catch {
      stageContract = docsStageContract(
        "req-writer",
        unavailableServerContract(["服务端词表读取失败或当前 run 未钉定可用发布版"]),
        { readFailed: true },
      )
    }
    return {
      domain: args.domain,
      chapters: DOC_CHAPTERS,
      vocabulary: stageContract.vocabulary,
      contractValidation: stageContract.contractValidation,
      warnings: stageContract.warnings,
    }
  },
}
