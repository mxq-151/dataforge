/**
 * code-agent 的子智能体（代码定义）。
 *
 * 编排器不再亲自写代码：通过 `code-dispatch({ agentId, instruction })` 派发——
 * - sql-developer：写 sqls/<layer>/ 数仓 SQL（表/指标白名单校验归 code-plan，自检归 code-check）；
 * - job-developer：写 spark-app/flink-app/python 作业程序 + code-plan-report 生成 PlanReport
 *   （执行计划校验工具 code-run-harness / code-plan-validate 归它）。
 * 全局一致性闸门在编排器 review 阶段（code-check + code-plan-validate）。
 */
import { z } from "zod"
import { defineSubAgent, type SubAgentSpec } from "../../shared/subagent"
import { readTextFile, sha256 } from "../../shared/lib/util"

export type CodeSubAgentSpec = SubAgentSpec

const FileResultSchema = z.object({ path: z.string(), hash: z.string(), bytes: z.number() })

export const CODE_SUBAGENTS: Record<string, CodeSubAgentSpec> = Object.fromEntries(
  [
    defineSubAgent({
      id: "sql-developer",
      label: "数仓 SQL 开发",
      parentId: "code-agent",
      stage: "develop",
      checkTools: ["code-check"],
      allowed: {
        develop: ["code-write", "code-check"],
        verify: ["code-check"],
        submit: ["sql-developer-finalize"],
      },
      advance: {
        "code-write": "verify",
        "code-check": (_input, current, result) => {
          if (current !== "verify") return current
          return result.ok === false ? "develop" : "submit"
        },
      },
      finalizeStages: ["submit"],
      progress: false,
      observe: {
        "code-check": (result) => ({ lastCheck: result }),
      },
      finalizeGuard: (input, facts) => {
        const problems: string[] = []
        const check = (input as { check?: { ok?: boolean } }).check
        if (!check || check.ok !== true) problems.push("check:not-passed")
        if ((facts.lastCheck as { ok?: boolean } | undefined)?.ok !== true) {
          problems.push("lastCheck:not-passed")
        }
        return problems
      },
      notes: {
        verify: "写入后必须立即 code-check；有 error 回 develop 修复，不要在未检查前重复 code-write。",
        submit: "自检已通过，只能调用 sql-developer-finalize 提交结论。",
      },
      toolNames: ["code-write", "code-check"],
      prompt: [
        "你是数仓 SQL 开发子 agent，负责实现计划中的 SQL 脚本（sqls/<layer>/）。",
        "输入含 docPath/domain/plan（tables/metrics/steps）/metricCodes/metricChanges——plan 与 metricCodes 是唯一事实来源，不得编造表或指标。",
        "增量实现：只写 plan.metrics 中的 added/changed 指标；未变更指标所在文件保持原样，不要整文件重写；",
        "code-write 的增量保护只要求“重写已有文件时不删除原有指标编码”，不是要求每个文件都包含全部指标；",
        "ADS 汇总文件承载第 5 章全部指标，ODS/DWD/DWS 按各自粒度实现，不要为了满足保护把所有指标塞进每个文件。",
        "目录与代码头规范：sqls/<layer>/（layer ∈ ods|dwd|dws|ads）；代码头四字段逐字使用冒号：",
        "-- @datasource: 计划中的来源表（多张表用逗号分隔）",
        "-- @engine: spark",
        "-- @upstream: 计划中的上游表/任务",
        "-- @params: dt=业务日期",
        "缺一会被 code-check 拒绝（E_CODE_HEADER_*）；不要改成 @datasource=... 形式，也不要反复调整头格式。",
        "SQL 表引用 ⊆ plan.tables ∪ publishedTables；指标引用 ⊆ metricCodes；SQL 含 DROP DATABASE/TRUNCATE 会被拒绝。",
        "一次 code-write 写完计划文件后必须立即 code-check；code-check 只传 files[].path，不要重复传 content。",
        "不要在没有 code-check 结论的情况下反复重写文件。",
        "code-check 通过后系统进入 submit，只能调用 sql-developer-finalize；失败会回到 develop，修复后重新 write→check。",
        "提交后父编排器按计划文件与 jobEngines 分流：纯 SQL 直接进入 review，不会要求你或父 Agent 额外派发 job-developer；只有含 Python/Spark/Flink 作业时才进入 app-design。",
      ].join("\n"),
      finalizeDescription: "提交数仓 SQL 开发结果（文件清单与自检结论）",
      finalizeArgs: {
        files: z.array(FileResultSchema).min(1).describe("本次写入的文件清单（来自 code-write 返回）"),
        check: z.object({
          ok: z.boolean(),
          issues: z.array(z.object({ code: z.string(), message: z.string(), severity: z.string() })),
        }),
        summary: z.string(),
      },
    }),
    defineSubAgent({
      id: "job-developer",
      label: "作业程序开发",
      parentId: "code-agent",
      stage: "develop",
      checkTools: ["code-check", "code-plan-validate"],
      progress: false,
      allowed: {
        develop: ["code-write", "code-run-harness", "code-plan-report", "code-plan-validate", "code-check"],
        submit: ["job-developer-finalize"],
      },
      advance: {
        "code-write": "develop",
        "code-plan-report": "develop",
        // 两项检查都通过才收口；写文件会清空检查，避免旧证据放行。
        "code-plan-validate": (_input, current, result, facts) =>
          current === "develop" && result.ok === true && (facts.lastCheck as { ok?: boolean } | undefined)?.ok === true
            ? "submit"
            : "develop",
        "code-check": (_input, current, result, facts) =>
          current === "develop" && result.ok === true && (facts.lastPlanCheck as { ok?: boolean } | undefined)?.ok === true
            ? "submit"
            : "develop",
      },
      finalizeStages: ["submit"],
      invalidates: {
        "code-write": () => ["lastCheck", "lastPlanCheck"],
        "code-plan-report": () => ["lastPlanCheck"],
      },
      toolNames: ["code-write", "code-check", "code-run-harness", "code-plan-report", "code-plan-validate"],
      prompt: [
        "你是作业程序开发子 agent，负责实现 Spark/Flink 作业与 Python 程序。",
        "目录规范（硬约束，写错直接 E_CODE_PATH）：spark-app/src/main/{java|scala}/{groupId}/{layer}/、flink-app 同构、python/<layer>/；",
        "输入含 jobEngines/engineGuidance：按引擎选择 API、依赖与 pom 模板；mixed 时分别实现，不要把 Spark 与 Flink API 混用。",
        "python 作业不能放 python/ 根目录，例如 python/ads/order_trade_daily_job.py。",
        "工程骨架 pom.xml 从 dsh-kit/agents/code-agent/templates/{spark-app,flink-app}/pom.xml 复制（内核依赖 provided）；",
        "代码头四字段 @datasource/@engine/@upstream/@params 缺一会被拒绝；Python 作业用 @engine: python（python3 亦可），Spark/Flink 用 spark/flink。",
        "增量实现：只补 plan.metrics 中新增/调整指标对应的作业逻辑；未变更指标不要重写文件，",
        "重写已有文件不得删除未在设计中标为删除的指标编码（code-write 返回 E_INCREMENTAL_METRIC_REMOVED）；",
        "增量保护不要求每个文件包含全部指标，只要不删除已有编码即可。",
        "code-write 批量写入时若个别路径非法，合法文件仍会落盘；报错后只重试报错路径，不要整批重写。",
        "固定顺序：写作业代码 → code-plan-report → code-plan-validate → code-check；",
        "code-plan-report 会机械扫描 SQL/内嵌 SQL 并生成 plans/plan-report.json，不要手写 build_plan_report.py 或 harness，也不要反复重写计划报告。",
        "code-write 会使上一次 code-check 失效；任何写入后都必须重新 code-check。",
        "code-plan-validate 与 code-check 都通过后进入 submit，只能调用 job-developer-finalize；",
        "finalize 的 files 至少包含一个 python|spark-app|flink-app 下的 .py/.scala/.java/.kt 作业源文件，planReport 必须为 true。",
      ].join("\n"),
      finalizeDescription: "提交作业程序开发结果（文件清单、计划报告校验结论）",
      finalizeArgs: {
        files: z.array(FileResultSchema).min(1).describe("本次写入的文件清单（来自 code-write 返回）"),
        planReport: z.boolean().describe("plans/plan-report.json 是否已生成并通过 code-plan-validate"),
        summary: z.string(),
      },
      observe: {
        "code-check": (result) => ({ lastCheck: result }),
        "code-plan-validate": (result) => ({ lastPlanCheck: result }),
      },
      finalizeGuard: (input, facts, context) => {
        const problems: string[] = []
        const args = (input ?? {}) as { files?: unknown; planReport?: unknown }
        if (args.planReport !== true) problems.push("planReport:false")
        const entries = (Array.isArray(args.files) ? args.files : [])
          .map((item) => (typeof item === "string" ? { path: item } : (item as { path?: unknown; hash?: unknown } | null)))
          .filter((item): item is { path: string; hash?: unknown } => Boolean(item && typeof item.path === "string" && item.path))
        const hasJobSource = entries.some(
          (item) => /^(?:python|spark-app|flink-app)\//.test(item.path) && /\.(py|scala|java|kt)$/i.test(item.path),
        )
        if (!hasJobSource) problems.push("jobFiles:no-source")
        if ((facts.lastCheck as { ok?: unknown } | undefined)?.ok !== true) problems.push("lastCheck:not-passed")
        if ((facts.lastPlanCheck as { ok?: unknown } | undefined)?.ok !== true) problems.push("lastPlanCheck:not-passed")
        if (!context.workspace) {
          problems.push("workspace:missing")
        } else {
          for (const item of entries) {
            try {
              const actual = sha256(readTextFile(context.workspace, item.path))
              if (typeof item.hash === "string" && item.hash !== actual) problems.push(`files:hash-mismatch:${item.path}`)
            } catch {
              problems.push(`files:missing:${item.path}`)
            }
          }
          if (args.planReport === true) {
            try {
              const parsed = JSON.parse(readTextFile(context.workspace, "plans/plan-report.json")) as unknown
              if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray((parsed as { tables?: unknown }).tables)) {
                problems.push("planReport:invalid")
              }
            } catch {
              problems.push("planReport:missing")
            }
          }
        }
        return problems
      },
    }),
  ].map((item) => [item.id, item]),
)
