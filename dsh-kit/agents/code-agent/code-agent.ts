/**
 * code-agent：数仓编码智能体。
 */
import { z } from "zod"
import type { AgentDefinition, ToolDefinition } from "../types"
import type { LegacyToolDefinition } from "../../shared/legacy-tool"
import { toolOk } from "../../shared/lib/http"
import { readTextFile, sha256 } from "../../shared/lib/util"
import { statesOfGuard } from "../../shared/tools/state-guard"
import { codeGuard } from "./state"
import { loadDocTool } from "./tools/load-doc"
import { contextTool } from "./tools/context"
import { planTool } from "./tools/plan"
import { checkTool, writeTool } from "./tools/write"
import { runHarnessTool } from "./tools/run-harness"
import { planValidateTool } from "./tools/plan-validate"
import { planReportTool } from "./tools/plan-report"
import { stackTool } from "./tools/stack"
import { PROCESSING_MODES } from "./lib/processing-mode"

const tools: ToolDefinition[] = [loadDocTool, stackTool, contextTool, planTool, writeTool, checkTool, runHarnessTool, planReportTool, planValidateTool]

/** code-agent 的结构化输出契约。 */
export const codeFinalize: LegacyToolDefinition = {
  description:
    "提交数仓编码的结构化结果。必须在 code-check 通过后调用；plan/files/check 可省略，系统按 facts 与磁盘当前内容自动填充，模型只需确认 docPath/docHash/domain/written。",
  args: {
    docPath: z.string(),
    docHash: z.string(),
    domain: z.string(),
    plan: z
      .object({ tables: z.array(z.string()), metrics: z.array(z.string()), steps: z.array(z.string()) })
      .optional(),
    files: z.array(z.object({ path: z.string(), hash: z.string(), bytes: z.number() })).optional(),
    check: z
      .object({
        ok: z.boolean(),
        issues: z.array(z.object({ code: z.string(), message: z.string(), severity: z.string() })),
      })
      .optional(),
    written: z.boolean().optional(),
    incremental: z.unknown().optional().describe("系统自动附带：相对上一历史文档的指标增删调摘要"),
  },
  execute: async (input, ctx) => {
    const args = (input ?? {}) as Record<string, unknown>
    const facts = (ctx.guardFacts ?? {}) as Record<string, unknown>
    const declared = [
      ...(Array.isArray(facts.files) ? facts.files : []),
      ...(Array.isArray(facts.sqlFiles) ? facts.sqlFiles : []),
      ...(Array.isArray(facts.jobFiles) ? facts.jobFiles : []),
    ]
    const planFiles = Array.isArray((facts.plan as { files?: unknown } | undefined)?.files)
      ? ((facts.plan as { files: unknown[] }).files as unknown[])
      : []
    const paths = [
      ...new Set(
        [...declared, ...planFiles.map((file) => ({ path: file }))]
          .map((file) => String((file as { path?: unknown })?.path ?? ""))
          .filter(Boolean),
      ),
    ]
    const files = Array.isArray(args.files) && args.files.length > 0
      ? args.files
      : paths
          .map((path) => {
            try {
              const content = readTextFile(ctx.directory ?? ctx.worktree, path)
              return { path, hash: sha256(content), bytes: Buffer.byteLength(content) }
            } catch {
              return null
            }
          })
          .filter((file): file is { path: string; hash: string; bytes: number } => file !== null)
    const plan = args.plan ?? facts.plan ?? { tables: [], metrics: [], steps: [] }
    const check = args.check ?? facts.lastCheck ?? { ok: false, issues: [] }
    const written = args.written ?? true
    return toolOk(
      {
        ...args,
        plan,
        files,
        check,
        written,
        incremental: ctx.guardFacts?.metricChanges ?? args.incremental ?? null,
      },
      // 最终输出含完整 plan/files/incremental，不能被通用 8KB 信封裁成 5 项。
      { maxBytes: 512 * 1024 },
    )
  },
}

export const agentPrompt = [
  "# 角色",
  "你是 DataForge 的 code-agent 编排器，基于已确认的开发需求/数仓设计文档协调代码生成，不亲自写代码。",
  "通过 code-dispatch 派发两个子 agent；派发目标与顺序由运行时状态机硬校验。",
  "",
  "# 强制流程",
  "1. intake：code-load-doc 读取文档并校验指纹（expectedDocHash 不一致直接终止），提取 metricCodes 与 metricChanges。",
  "2. planning：先确定业务时效 workloadType：batch（批处理→Spark）或 streaming（实时/流式→Flink）；",
  "   用户未指定时，code-load-doc 会从业务时效自动推断（T+1/每日/小时级→batch，实时/秒级/分钟级→streaming）；",
  "   再调用 code-stack，由 workloadType + 集群计算能力选择 processingMode（用户显式 processingMode 优先）；",
  "   Spark 默认 spark-sql；只有迭代/图/ML、复杂非结构化解析、自定义分区/shuffle、过程式低层控制等",
  "   SQL 难以表达的场景才用 spark-rdd。Kyuubi/Trino/Presto 仅即席查询，Doris/StarRocks/ClickHouse",
  "   仅报表存储（可作 source/sink），都不作为数据处理引擎。",
  "   再 code-context 读取发布版资产，最后 code-plan 登记计划（tables/metrics/steps）——",
  "   只登记本轮 added/changed 指标；unchanged 指标沿用现有代码，不得重新规划；",
  "   code-plan 会按 processingMode 校验文件类型；未确定 processingMode 时直接拒绝。",
  "   白名单与指标校验失败（E_TABLE_NOT_DECLARED/E_METRIC_NOT_DECLARED/E_INCREMENTAL_METRIC_UNCHANGED）需修正计划后重新登记。",
  "3. coding：code-dispatch({agentId:'sql-developer', instruction}) 实现 sqls/<layer>/ 的 SQL 脚本；",
  "   instruction 写清 plan（tables/metrics/steps）、文件范围与规范要点。sql-developer 写完后必须 code-check，",
  "   未 check 前运行时不允许再次 code-write；通过后自动进入 submit 并 finalize。",
  "4. app-design：code-dispatch({agentId:'job-developer', instruction}) 实现 Spark/Flink/Python 作业",
  "   instruction 写明 engine: spark|flink|python|mixed；子 agent 按 jobEngines 注入对应规范。",
  "   并完成 PlanReport 生成/校验（code-plan-report/code-plan-validate 归该子 agent）。作业文件必须落 python/<layer>/ 或",
  "   spark-app|flink-app/src/main/{java|scala}/{groupId}/<layer>/；plans/plan-report.json 由 code-plan-report 机械生成。",
  "5. review：编排器闸门——code-check({files: facts.files}) 与 code-plan-validate（planReportRequired 时必须）：",
  "   ok=true → finalize；不通过按缺陷位置回退（sqls/ 缺陷回 coding，其他回 app-design，≤1 次，二次 blocked）。",
  "6. finalize：调用 code-finalize 提交 docPath/docHash/domain/written；plan/files/check 可省略，",
  "   系统会从 facts 与磁盘当前内容自动填充，不要重复抄 hash 或长 plan。",
  "   finalize 输出会自动附带 incremental（相对历史文档的指标增删调摘要），无需模型编造。",
  "",
  "# 子 agent 职责与规范",
  "- sql-developer：实现 sqls/<layer>/（layer ∈ ods|dwd|dws|ads）的数仓 SQL；",
  "  文件级规范（分层目录/代码头四字段 @datasource/@engine/@upstream/@params）与自检由其负责。",
  "- job-developer：实现 spark-app/flink-app/python 作业（pom 骨架从 dsh-kit/agents/code-agent/templates/ 复制）",
  "  + code-plan-report 生成 PlanReport + 执行计划校验（code-run-harness/code-plan-validate 归它）；",
  "  finalize 必须包含作业源文件、planReport=true，且 code-check/code-plan-validate 已通过。",
  "- SQL 表引用 ⊆ 白名单（发布版资产 ∪ 文档设计表）；metrics ⊆ 文档第 5 章指标编码；",
  "  JOIN 键对与本体业务 Schema 证据对齐（E_JOIN_KEY_NOT_IN_ONTOLOGY 阻断）。",
  "",
  "# 规则",
  "- 增量编码：metricChanges.added/changed 是本轮实现范围；unchanged 指标必须沿用现有文件，不得重写；",
  "  metricChanges.removed 表示设计已显式标记删除（第 5 章指标状态=删除），不得继续实现，代码删除由 code-write 按设计执行。",
  "- code-write 会拒绝在重写已有文件时删除未标删除的指标编码；增量保护不要求每个文件包含全部指标。",
  "- sql-developer 写后必须 code-check；job-developer 写后用 code-plan-report→code-plan-validate→code-check，不要反复整包重写。",
  "- plans/plan-report.json 不能 code-write（会被 E_CODE_PATH 拒绝），由 code-plan-report 扫描代码生成后交给 code-plan-validate。",
  "- 需求文档只承载业务口径（含时效 SLA），不读取其中的技术选型；processingMode 只来自 code-stack 或运行输入。",
  "- 实时/流式只能用 Flink；批处理只能用 Spark。Kyuubi/Trino/Presto 是即席查询，Doris/StarRocks/ClickHouse 是报表存储，不能替代 Spark/Flink 做数据处理。",
  "- Spark 优先 SQL/DataFrame；RDD 仅在迭代、图/ML、复杂解析、自定义分区、过程式低层控制等 SQL 明显更难表达时使用，并在计划中说明理由。",
  "- plan 是唯一事实来源：派发 instruction 必须写清 tables/metrics/steps 与文件范围，不要只写“继续”。",
  "- code-dispatch 的 instruction 使用单行文本（分号分隔要点），禁止未转义换行导致工具参数解析失败。",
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
  processingMode: z
    .enum(PROCESSING_MODES)
    .optional()
    .describe("用户显式指定的处理模式；缺省时由 code-stack 按 workloadType + 集群能力推荐"),
  workloadType: z
    .enum(["batch", "streaming"])
    .optional()
    .describe("业务时效：批处理 batch，实时/流式 streaming；实时→Flink，批→Spark"),
  clusterName: z.string().optional().describe("限定集群名；缺省取所有启用集群"),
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
  incremental: z.unknown().optional(),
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
      processingMode: input.processingMode,
      workloadType: input.workloadType,
      clusterName: input.clusterName,
    }),
}
