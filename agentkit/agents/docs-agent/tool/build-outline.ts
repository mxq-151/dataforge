/**
 * docs-build-outline：固定 9 章大纲。
 */
import { z } from "zod"
import type { ToolDefinition } from "../../types"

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
  description: "返回固定的 9 章大纲；禁止增删章节或修改编号。",
  inputSchema: z.object({ domain: z.string().min(1), businessName: z.string().optional() }),
  outputSchema: z.any(),
  execute(args) {
    return { domain: args.domain, chapters: DOC_CHAPTERS }
  },
}
