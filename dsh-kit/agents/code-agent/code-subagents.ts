/**
 * code-agent 的子智能体（代码定义）。
 *
 * 编排器不再亲自写代码：通过 `code-dispatch({ agentId, instruction })` 派发——
 * - sql-developer：写 sqls/<layer>/ 数仓 SQL（表/指标白名单校验归 code-plan，自检归 code-check）；
 * - job-developer：写 spark-app/flink-app/python 作业程序 + PlanReport harness
 *   （执行计划校验工具 code-run-harness / code-plan-validate 归它）。
 * 全局一致性闸门在编排器 review 阶段（code-check + code-plan-validate）。
 */
import { z } from "zod"
import { defineSubAgent, type SubAgentSpec } from "../../shared/subagent"

export type CodeSubAgentSpec = SubAgentSpec

const FileResultSchema = z.object({ path: z.string(), hash: z.string(), bytes: z.number() })

export const CODE_SUBAGENTS: Record<string, CodeSubAgentSpec> = Object.fromEntries(
  [
    defineSubAgent({
      id: "sql-developer",
      label: "数仓 SQL 开发",
      parentId: "code-agent",
      stage: "develop",
      toolNames: ["code-write", "code-check"],
      prompt: [
        "你是数仓 SQL 开发子 agent，负责实现计划中的 SQL 脚本（sqls/<layer>/）。",
        "输入含 docPath/domain/plan（tables/metrics/steps）/metricCodes——plan 与 metricCodes 是唯一事实来源，不得编造表或指标。",
        "目录与代码头规范：sqls/<layer>/（layer ∈ ods|dwd|dws|ads）；代码头四字段",
        "@datasource/@engine/@upstream/@params 缺一会被 code-write/code-check 拒绝（E_CODE_PATH/E_CODE_HEADER_*）。",
        "SQL 表引用 ⊆ plan.tables；指标引用 ⊆ metricCodes；SQL 含 DROP DATABASE/TRUNCATE 会被拒绝。",
        "每写一批文件用 code-check 自检；issues 全部修复后调用 sql-developer-finalize 提交 files/check/summary。",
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
      toolNames: ["code-write", "code-check", "code-run-harness", "code-plan-validate"],
      prompt: [
        "你是作业程序开发子 agent，负责实现 Spark/Flink 作业与 Python 程序。",
        "目录规范：spark-app/src/main/{java|scala}/{groupId}/{layer}/、flink-app 同构、python/<layer>/；",
        "工程骨架 pom.xml 从 dsh-kit/agents/code-agent/templates/{spark-app,flink-app}/pom.xml 复制（内核依赖 provided）；",
        "代码头四字段 @datasource/@engine/@upstream/@params 缺一会被拒绝。",
        "Table/DataFrame API 模块必须暴露 build(spark)/build(tEnv) 纯构建入口，并生成 PlanReport harness",
        "（桩视图：expectedTables 表 + 字段全 StringType；遍历 logical plan 收集 UnresolvedRelation 与 Join 键对）。",
        "写完后：code-run-harness 执行构建命令（mvn/sbt/scala-cli/python/python3），code-plan-validate 校验",
        "plans/plan-report.json（E_PLAN_TABLE_NOT_IN_WHITELIST/E_PLAN_JOIN_KEY_NOT_IN_ONTOLOGY 必须修复）；",
        "再用 code-check 自检；全部通过后调用 job-developer-finalize 提交 files/planReport/summary。",
      ].join("\n"),
      finalizeDescription: "提交作业程序开发结果（文件清单、计划报告校验结论）",
      finalizeArgs: {
        files: z.array(FileResultSchema).min(1).describe("本次写入的文件清单（来自 code-write 返回）"),
        planReport: z.boolean().describe("plans/plan-report.json 是否已生成并通过 code-plan-validate"),
        summary: z.string(),
      },
    }),
  ].map((item) => [item.id, item]),
)
