/**
 * code-agent：数仓编码智能体。
 */
import { z } from "zod"
import type { AgentDefinition, ToolDefinition } from "../types"
import type { LegacyToolDefinition } from "../../shared/lib/opencode"
import { toolOk } from "../../shared/lib/http"
import { statesOfGuard } from "../../shared/tools/state-guard"
import { codeGuard } from "./state"
import { loadDocTool } from "./tools/load-doc"
import { contextTool } from "./tools/context"
import { planTool } from "./tools/plan"
import { checkTool, writeTool } from "./tools/write"
import { runHarnessTool } from "./tools/run-harness"
import { planValidateTool } from "./tools/plan-validate"

const tools: ToolDefinition[] = [loadDocTool, contextTool, planTool, writeTool, checkTool, runHarnessTool, planValidateTool]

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
  "你是 DataForge 的 code-agent 编排器，基于已确认的开发需求/数仓设计文档协调代码生成，不亲自写代码。",
  "通过 code-dispatch 派发两个子 agent；派发目标与顺序由运行时状态机硬校验。",
  "",
  "# 强制流程",
  "1. intake：code-load-doc 读取文档并校验指纹（expectedDocHash 不一致直接终止），提取 metricCodes。",
  "2. planning：code-context 读取发布版资产；code-plan 登记计划（tables/metrics/steps）——",
  "   白名单与指标校验失败（E_TABLE_NOT_DECLARED/E_METRIC_NOT_DECLARED）需修正计划后重新登记。",
  "3. coding：code-dispatch({agentId:'sql-developer', instruction}) 实现 sqls/<layer>/ 的 SQL 脚本；",
  "   instruction 写清 plan（tables/metrics/steps）、文件范围与规范要点。",
  "4. app-design：code-dispatch({agentId:'job-developer', instruction}) 实现 Spark/Flink/Python 作业",
  "   与 PlanReport harness（执行计划校验工具归该子 agent）。",
  "5. review：编排器闸门——code-check({files: facts.files}) 与 code-plan-validate（若生成了 plans/plan-report.json）：",
  "   ok=true → finalize；不通过按缺陷位置回退（sqls/ 缺陷回 coding，其他回 app-design，≤1 次，二次 blocked）。",
  "6. finalize：汇总 facts.files 与 lastCheck，调用 code-finalize 提交 docPath/docHash/domain/plan/files/check/written。",
  "",
  "# 子 agent 职责与规范",
  "- sql-developer：实现 sqls/<layer>/（layer ∈ ods|dwd|dws|ads）的数仓 SQL；",
  "  文件级规范（分层目录/代码头四字段 @datasource/@engine/@upstream/@params）与自检由其负责。",
  "- job-developer：实现 spark-app/flink-app/python 作业（pom 骨架从 dsh-kit/agents/code-agent/templates/ 复制）",
  "  + PlanReport harness + 执行计划校验（code-run-harness/code-plan-validate 归它）。",
  "- SQL 表引用 ⊆ 白名单（发布版资产 ∪ 文档设计表）；metrics ⊆ 文档第 5 章指标编码；",
  "  JOIN 键对与本体业务 Schema 证据对齐（E_JOIN_KEY_NOT_IN_ONTOLOGY 阻断）。",
  "",
  "# 规则",
  "- plan 是唯一事实来源：派发 instruction 必须写清 tables/metrics/steps 与文件范围，不要只写“继续”。",
  "- 文档里没有的表、字段、指标不得出现在代码里；缺口在计划或最终结果中说明。",
  "- DDL（ddls/<engine>/）由 docs-agent 的数仓设计子 agent 产出，不在本 agent 范围。",
  "- 不要绕过子 agent 直接写代码（编排器没有 code-write）。",
  "",
  "最终必须调用 code-finalize。",
].join("\n")

const inputSchema = z.object({
  docPath: z.string().min(1),
  expectedDocHash: z.string().optional(),
  domain: z.string().optional(),
  instruction: z.string().optional(),
  expectedTables: z
    .array(z.string())
    .optional()
    .describe("文档设计侧（第 8 章）声明的目标表白名单；来自 docs-agent finalize 的 tables，交接后越界表按 error 处理"),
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
      expectedTables: input.expectedTables,
      domain: input.domain,
      instruction: input.instruction,
    }),
}
