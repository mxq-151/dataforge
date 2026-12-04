/**
 * code-agent：数仓编码智能体。
 */
import { z } from "zod"
import type { AgentDefinition, ToolDefinition } from "../types"
import type { LegacyToolDefinition } from "../../shared/lib/opencode"
import { toolOk } from "../../shared/lib/http"
import { statesOfGuard } from "../shared/state-guard"
import { codeGuard } from "./state"
import { loadDocTool } from "./tool/load-doc"
import { contextTool } from "./tool/context"
import { planTool } from "./tool/plan"
import { checkTool, writeTool } from "./tool/write"

const tools: ToolDefinition[] = [loadDocTool, contextTool, planTool, writeTool, checkTool]

/** code-agent 的结构化输出契约。 */
export const codeFinalize: LegacyToolDefinition = {
  description:
    "提交数仓编码的结构化结果。必须在 code-check 通过后调用；这是 code-agent 的唯一最终输出。",
  args: {
    docPath: z.string(),
    docHash: z.string(),
    domain: z.string(),
    plan: z.object({ tables: z.array(z.string()), metrics: z.array(z.string()), steps: z.array(z.string()) }),
    files: z.array(z.object({ path: z.string(), hash: z.string(), bytes: z.number() })),
    check: z.object({
      ok: z.boolean(),
      issues: z.array(z.object({ code: z.string(), message: z.string(), severity: z.string() })),
    }),
    written: z.boolean(),
  },
  execute: async (input) => toolOk(input as Record<string, unknown>),
}

export const agentPrompt = [
  "# 角色",
  "你是 DataForge 的 code-agent，基于已确认的开发需求/数仓设计文档生成代码。",
  "工具顺序由运行时状态机硬校验。",
  "",
  "# 强制流程",
  "1. code-load-doc：读取文档并计算 sha256；expectedDocHash 不一致会直接终止。",
  "2. code-context：读取该业务域的表与字段摘要；不编造表或字段。",
  "3. code-plan：登记涉及表、指标、实施步骤。",
  "4. code-write：写入文件；只允许 sql/、ddl/、warehouse/、src/、scripts/、etl/ 前缀。",
  "5. code-check：检查文件存在、空文件、SQL 危险语句；失败时修复后重新 code-write。",
  "6. code-finalize：提交 docPath、docHash、domain、plan、files、check、written。",
  "",
  "# 规则",
  "- 文档里没有的表、字段、指标不得出现在代码里；缺字段时在计划或最终结果中说明缺口。",
  "- 不执行 SQL，不直连集群。",
  "",
  "最终必须调用 code-finalize。",
].join("\n")

const inputSchema = z.object({
  docPath: z.string().min(1),
  expectedDocHash: z.string().optional(),
  domain: z.string().optional(),
  instruction: z.string().optional(),
})

const outputSchema = z.object({
  docPath: z.string(),
  docHash: z.string(),
  domain: z.string(),
  plan: z.object({
    tables: z.array(z.string()),
    metrics: z.array(z.string()),
    steps: z.array(z.string()),
  }),
  files: z.array(z.object({ path: z.string(), hash: z.string(), bytes: z.number() })),
  check: z.object({
    ok: z.boolean(),
    issues: z.array(z.object({ code: z.string(), message: z.string(), severity: z.string() })),
  }),
  written: z.boolean(),
})

export const codeAgent: AgentDefinition<z.infer<typeof inputSchema>, z.infer<typeof outputSchema>> = {
  id: "code-agent",
  name: "数仓编码",
  description: "基于已确认的开发需求/数仓设计文档，生成 SQL/DDL/ETL 代码并自检写入。",
  inputSchema,
  outputSchema,
  initialState: codeGuard.initial,
  states: statesOfGuard(codeGuard),
  tools,
  systemPrompt: () => agentPrompt,
  buildUserMessage: (input) =>
    JSON.stringify({
      docPath: input.docPath,
      expectedDocHash: input.expectedDocHash,
      domain: input.domain,
      instruction: input.instruction,
    }),
}
