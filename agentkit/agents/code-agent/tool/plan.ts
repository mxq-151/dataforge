/**
 * code-plan：登记结构化编码计划。
 */
import { z } from "zod"
import type { ToolDefinition } from "../../types"
import { requireNonEmpty } from "../../shared/lib/context"

export const planTool: ToolDefinition<
  { tables: string[]; metrics: string[]; steps: string[] },
  Record<string, unknown>
> = {
  name: "code-plan",
  description: "登记结构化编码计划：涉及表、指标、实施步骤。必须来自文档与上下文，不得编造。",
  inputSchema: z.object({
    tables: z.array(z.string()).min(1),
    metrics: z.array(z.string()).default([]),
    steps: z.array(z.string()).min(1),
  }),
  outputSchema: z.any(),
  execute(args) {
    return {
      tables: args.tables.map((item) => requireNonEmpty(item, "tables[]")),
      metrics: args.metrics,
      steps: args.steps.map((item) => requireNonEmpty(item, "steps[]")),
    }
  },
}
