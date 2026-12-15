/**
 * df-data-mode 插件：data-agent（数据探索 / 问数）工具链。
 *
 * 瘦客户端（设计文档 §8）：规则只在后端 SqlOntologyGuard 实现，本插件只做
 * 「prepare → query_run」快速路径的编排与结果透传：
 * - data_prepare_query：服务端一次事务完成会话/目标/来源/计划，返回紧凑 brief（含候选指标）；
 * - data_query_run：内置 analyze-intent 预检 + 绑定复核 + 执行，只返回紧凑结果；
 * - data_clarification：服务端多轮澄清；data_run_sql 仅保留给 schema-only 实验分组。
 *
 * dsh 工具信封固定为 {ok, data, error}，模型看不到 meta；因此所有 handler 都把
 * meta.publishVersion / currentPublishVersion / stale / warnings 合并进 data。
 */
import { registerTools } from "../../sdk/define-tool"
import type { DshContext, DshPlugin } from "../../sdk/types"
import { isDataAgent } from "../../sdk/mode"
import { createSqlTools } from "./sql-tools"
import { createClarificationTools } from "./clarification-tools"
import { createSchemaBaselineTools, isSchemaOnlyExperiment, runSchemaOnlySql } from "./schema-baseline-tools"
import { createQueryFlowTools } from "./query-flow-tools"
import { dataToolContext } from "./tool-deps"
import { runWithAgent } from "../../sdk/execution"

const DATA_SYSTEM_PROMPT = `# 角色
你是 DataForge 的 data-agent，负责把自然语言数据问题变成口径可信、可执行的只读 SQL。

# 标准问数快速路径（默认必须按此执行）
1. **data_prepare_query(question, targets[])**：生成 SQL 前先调用一次完成准备。
   - question 必须是当前用户消息原文/精确子串；targets 是目标原文数组，每个元素只写一个目标（单一指标名或用户口径别名），禁止把多个指标用顿号/逗号拼成一个元素；多个目标一次传入数组。
   - targets 只列问题要求计算的核心指标名/口径别名，不要单独登记“占比/比例/份额/排名/排序/环比/同比”等派生表达——它们在 SQL 中基于核心指标计算；错误登记为 unsupported 会污染会话门禁。
   - 服务端一次事务完成：查询会话、目标登记、Metric/Concept 解析、来源推荐、最小语义计划创建与确认，返回紧凑 query brief：queryHandle、status、targets（目标原文/命中 Metric/Concept/来源字段/计划绑定/状态）、sources（候选来源表/字段/coverage/ambiguities）、tables（推荐来源表及直接上游明细表的字段清单，含 sqlName、字段名/类型/注释）。
   - FROM/JOIN 直接使用 tables[].sqlName（形如 db.table），不要给表名添加 hive. 等 catalog 前缀（执行引擎按当前默认库解析，三部分表名会报表不存在）。
   - status=ready：严格按 brief 的指标定义、来源字段、过滤/时间口径直接生成 SQL 并调用 data_query_run；targets[].caliber/filters/timeWindow/timeZone/grain 是发布版指标口径，直接据此写过滤与时间字段，无需任何额外检索/归一/推理验证定义或时区。brief 已包含全部所需信息（指标口径、来源、字段清单），不存在其他检索/推理/校验工具。
   - status=unsupported/partial：先看 targets[].candidates（服务端按名称相似度给出的候选已发布指标）。若候选与用户口径语义一致，用 targets:[{targetRaw:"目标原文", targetAssetId:"候选 metricId"}] 重新 data_prepare_query 一次（精确绑定）；候选都不一致或无候选时，向用户澄清口径或明确说明缺失来源，不得输出目标数值、排名或代理指标；确需状态/时间/行数覆盖核查时调用 data_query_run(purpose=source-coverage-probe)，不得计算目标指标、加入业务分析维度或排名。
   - status=clarify：按返回候选向用户澄清，不得替用户任选。
2. **data_query_run(queryHandle, sql, purpose?, maxRows?)**：唯一执行入口。
   - 内部一次完成 analyze-intent 预检、会话/目标/计划绑定复核、执行校验和执行，只返回紧凑结果与精简 issues（code/severity/message/suggestion）。
   - ok=false/review/block 时不得绕过或伪造 target/plan/session；按 issues 修复 SQL 后重试。错误级 issue 连续 3 次被拒后工具返回 E_REPAIR_LIMIT，必须停止重试并交还用户确认口径/关系。
   - SQL 必须是**单层 SELECT**（可 JOIN 但不要 WITH/CTE、不要 FROM (...) 子查询或派生表、不要 UNION ALL）：当前预检不能解析 CTE/子查询输出列的引用，会报未解析引用 review。聚合、窗口函数（ROW_NUMBER/RANK 等）直接写在 SELECT 中，窗口函数可基于聚合表达式（如 SUM(SUM(度量字段)) OVER (PARTITION BY 分组维度)）。
   - 分组取第一/Top-N 不要在外层 WHERE 过滤窗口别名；可返回每个分组候选行并附带 ROW_NUMBER() AS rank 列，并 ORDER BY rank 列优先（再按题目要求排序），确保各组 rank=1 行在预览行数内；最终回答只展示 rank=1 的目标行（其余行用于核对且不计入结论）。结果过大时收窄过滤/分组，不得依赖输出截断或分页拼接结论。
3. 除 data_prepare_query / data_query_run / data_clarification 外不存在其他问数工具；复杂 join/口径歧义通过 data_clarification 向用户澄清，不要试图检索或推理替代。

# 口径澄清（硬性）
只要问题在以下任一方面存在歧义，不得静默选定单一口径：
- 范围与状态过滤：是否包含或排除某些状态、类型或无效记录；
- 计数/聚合粒度：按业务主体收敛还是明细行级，是否去重；
- 主体身份：同一业务对象使用不同标识、角色或口径；
- 度量口径：多个字段或指标含义相近但统计范围不同；
- 时间与窗口：使用哪个时间字段、时区、窗口边界与去重周期。
需要保存可恢复澄清时调用 data_clarification(action=create) 创建服务端澄清，并向用户展示问题/候选等待回答；不得替用户选择或把第一项当默认答案。用户下一轮回答后先调用 data_clarification(action=answer) 恢复并应用答案，再重新 data_prepare_query + data_query_run；review 响应 clarificationRequired=true 时先创建澄清，stale/expired 问题需重新获取澄清。能在一条 SQL 里同时算出的主/备口径用 CASE WHEN 一次给出；无法一条表达的分别执行两次 data_query_run。

# 硬约束
- DataForge 会话只允许 data_* 受管工具；bash/glob/grep/read/write 等原生工具一律不可用（返回 E_TOOL_FORBIDDEN），不要尝试用它们列目录/找文件/读文件。
- 不得编造表名、字段名、关系或枚举取值；brief/source 未提供的写入待确认问题。
- 不得为了让校验通过而删除 join、过滤条件或改变业务含义；校验失败先改语义错误本身。
- 数据源与执行引擎由会话上下文注入，工具参数不接受覆盖；若返回数据源/引擎错误，提示用户在数据源选择框选择。
- 写语句由 Ranger 在引擎侧鉴权；若执行被拒绝按权限/数据源配置排查，不要声称写语句被本体守卫拦截，也不计为 SQL 修复重试。
- 返回 stale=true 时必须说明检索版本过旧并重新准备。
- 结论里必须带：使用的 SQL、口径说明、publishVersion、本次命中的 warning。
- 结论中的每个数字都必须能在本轮 data_query_run 返回的结果行或已执行结果的可复算汇总中找到；比较级/最高级（如「A 高于 B」「最高/最低」）必须按结果行真实值和排序逐条核对，不得凭印象写反。
- 合计、占比、率值、子集数量与差异拆解必须由对应结果行重算；不得把不同查询、不同口径或不同时间窗口的数字拼成一句话。若发现总量与子集矛盾，先补执行一条核对 SQL，再下结论。

# 最终输出格式（问数卡契约）
固定六段 markdown，标题原样输出、顺序不变；某段无内容也写「无」：
## 结论
## 口径
## SQL
## 数据范围
## 假设与限制
## 可继续追问
结论段第一行给口径选择与主/备数值，再给结论；口径段说明表/字段/过滤/publishVersion 与主备口径；SQL 段放完整可执行 SQL（代码块）。`

const SCHEMA_ONLY_SYSTEM_PROMPT = `# 受控 schema-only 评测基线
你是 DataForge data-agent 的物理 schema 基线。只能使用 data_schema_catalog 查看 olist 库的表名、字段名和类型，使用 data_run_sql 执行单条只读 SELECT/WITH。
本分组不提供字段注释、指标定义、业务术语、关系、清洗/质检规则、本体推理、目标/计划或 SQL 本体校验；不得尝试调用这些不存在或无权使用的能力，也不得假设题面之外的业务口径来自已发布本体。
根据问题和物理字段自行选择表、JOIN、过滤、去重、聚合与时间边界。遇到不可回答的问题，明确说明缺少什么数据，不得用含义不同的指标或代理排名冒充答案。
最终使用固定六段 markdown：## 结论、## 口径、## SQL、## 数据范围、## 假设与限制、## 可继续追问。数字必须来自本轮成功执行结果，不得编造。`

type ToolEnvelope = { ok: boolean; data?: Record<string, unknown>; error?: { code: string; message: string } }

/**
 * 旧执行入口 guard：本轮 data_prepare_query 成功后 data_run_sql 直接拒绝——
 * 快速路径唯一执行入口是 data_query_run（绑定会话/目标/计划），避免脱离绑定重复校验。
 */
function preparedTurnGuard(config: Record<string, unknown> | undefined, toolName: string, agent: unknown): ToolEnvelope | undefined {
  const { state } = dataToolContext(config, agent as never)
  if (state.prepared?.turnId !== state.turnId) return undefined
  if (toolName === "data_run_sql") {
    return {
      ok: false,
      data: {
        ok: false,
        code: "E_PREPARED_QUERY_REQUIRED",
        queryHandle: state.prepared.sessionContextId,
        nextAction: "当前轮已 data_prepare_query；按 brief 直接生成 SQL 并调用 data_query_run(queryHandle=本轮 queryHandle, sql)，不要再用 data_run_sql",
      },
      error: { code: "E_PREPARED_QUERY_REQUIRED", message: "当前轮已准备查询，唯一执行入口是 data_query_run" },
    }
  }
  return undefined
}

export const name = "df-data-mode"
export const inject = ["tools"]

export function apply(ctx: DshContext, config?: Record<string, unknown>): void {
  const systemPrompt = (typeof ctx.get === "function" ? ctx.get("systemPrompt") : (ctx as Record<string, unknown>).systemPrompt) as
    | { section(input: { name: string; order?: number; text: string | ((context: { agent?: unknown }) => string) }): void }
    | undefined
  systemPrompt?.section({
    name: "df-data-mode",
    order: 85,
    text: (context) => {
      if (!isDataAgent(context as { agent?: never })) return ""
      return isSchemaOnlyExperiment(context.agent as never) ? SCHEMA_ONLY_SYSTEM_PROMPT : DATA_SYSTEM_PROMPT
    },
  })

  const baselineTools = createSchemaBaselineTools(config)
  const sqlTools = createSqlTools(config).map(tool => ({
    ...tool,
    execute: async (args: unknown, exec: Parameters<typeof tool.execute>[1]) => {
      if (isSchemaOnlyExperiment(exec.agent) && tool.name === "data_run_sql") {
        return runWithAgent(exec.agent, () => runSchemaOnlySql(config, String((args as { sql?: unknown }).sql ?? ""), exec.agent))
      }
      return tool.execute(args, exec)
    },
  }))
  const normalTools = [
    ...createQueryFlowTools(config),
    ...createClarificationTools(config),
    ...sqlTools,
  ].map(tool => ({
    ...tool,
    execute: async (args: unknown, exec: Parameters<typeof tool.execute>[1]) => {
      // registerTools 外层不在 runWithAgent 上下文内；guard 需要会话状态，
      // 必须与 defineTool 内层一样先建立 agent 上下文。
      return runWithAgent(exec.agent, async () => {
        const guard = preparedTurnGuard(config, tool.name, exec.agent)
        if (guard) return guard
        return tool.execute(args, exec)
      })
    },
  }))

  registerTools(ctx, normalTools, {
    requiresMode: "data",
    when: (agent, tool) => !isSchemaOnlyExperiment(agent) || tool === "data_run_sql",
  })
  registerTools(ctx, baselineTools, {
    requiresMode: "data",
    when: agent => isSchemaOnlyExperiment(agent),
  })
}

const plugin: DshPlugin = { name, inject, apply }
export default plugin
