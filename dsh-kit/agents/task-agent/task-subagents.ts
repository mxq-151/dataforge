/**
 * task-agent 的子智能体（代码定义）。
 *
 * 编排器不再自己分析所有引擎细节：它通过 `task-dispatch({ agentId, instruction })`
 * 调用下面的子 agent；每个子 agent 有自己的工具白名单、状态机与 finalize 结论。
 */
import { z } from "zod"
import { defineSubAgent, type SubAgentSpec } from "../../shared/subagent"

export type TaskSubAgentSpec = SubAgentSpec

/** diag-* 子 agent 统一的结构化结论契约。 */
export const TASK_SUBAGENT_FINALIZE_ARGS = {
  category: z.string(),
  subCategory: z.string().optional(),
  rootCause: z.string().nullable(),
  confidence: z.number().min(0).max(1),
  level: z.string(),
  evidence: z.array(z.unknown()).default([]),
  gaps: z.array(z.unknown()).default([]),
  rejected: z.array(z.object({ category: z.string(), reason: z.string() })).default([]),
  recommendations: z
    .array(z.object({ action: z.string(), owner: z.string().optional(), expectedGain: z.string().optional() }))
    .default([]),
  unknowns: z.array(z.string()).default([]),
} satisfies z.ZodRawShape

function subAgent(id: string, label: string, toolNames: string[], prompt: string): TaskSubAgentSpec {
  return defineSubAgent({
    id,
    label,
    parentId: "task-agent",
    prompt,
    toolNames,
    stage: "diagnose",
    finalizeDescription: `提交 ${label} 的结构化诊断结论`,
    finalizeArgs: TASK_SUBAGENT_FINALIZE_ARGS,
  })
}

export const TASK_SUBAGENTS: Record<string, TaskSubAgentSpec> = Object.fromEntries(
  [
    subAgent(
      "diag-spark",
      "Spark 诊断",
      ["tele-logs", "tele-metrics", "tele-compare", "tele-task-definition"],
      [
        "你是 Spark 引擎诊断子 agent。",
        "用 tele-logs / tele-metrics / tele-compare / tele-task-definition 取证；优先作业级指标与任务日志。",
        "只输出证据支持的结论；证据不足时 category=UNRESOLVED，并在 gaps 写明缺什么。",
        "最终调用 diag-spark-finalize，给出 category、rootCause、confidence、level、evidence、gaps、recommendations。",
      ].join("\n"),
    ),
    subAgent(
      "diag-flink",
      "Flink 诊断",
      ["tele-exceptions", "tele-logs", "tele-metrics", "tele-compare"],
      [
        "你是 Flink 引擎诊断子 agent。",
        "优先 tele-exceptions 的结构化异常摘要，再用 tele-logs / tele-metrics 验证 checkpoint、背压与资源。",
        "不要臆测异常栈；只引用工具返回。",
        "最终调用 diag-flink-finalize。",
      ].join("\n"),
    ),
    subAgent(
      "diag-doris",
      "Doris 诊断",
      ["tele-logs", "tele-metrics", "tele-config"],
      [
        "你是 Doris 诊断子 agent。",
        "用 FE/BE 进程日志、慢查询与配置取证；不直连集群。",
        "最终调用 diag-doris-finalize。",
      ].join("\n"),
    ),
    subAgent(
      "diag-starrocks",
      "StarRocks 诊断",
      ["tele-logs", "tele-config"],
      [
        "你是 StarRocks 诊断子 agent。",
        "用进程日志与配置验证路径取证；环境未部署时输出 UNRESOLVED 与 gaps。",
        "最终调用 diag-starrocks-finalize。",
      ].join("\n"),
    ),
    subAgent(
      "diag-clickhouse",
      "ClickHouse 诊断",
      ["tele-logs", "tele-config"],
      [
        "你是 ClickHouse 诊断子 agent。",
        "用 server 进程日志与配置取证；不直连集群。",
        "最终调用 diag-clickhouse-finalize。",
      ].join("\n"),
    ),
    subAgent(
      "diag-hbase",
      "HBase 诊断",
      ["tele-logs", "tele-config"],
      [
        "你是 HBase 诊断子 agent。",
        "用 Master/RegionServer 进程日志与配置取证。",
        "最终调用 diag-hbase-finalize。",
      ].join("\n"),
    ),
    subAgent(
      "diag-kafka",
      "Kafka 诊断",
      ["tele-logs", "tele-kafka-offsets", "tele-metrics"],
      [
        "你是 Kafka 诊断子 agent。",
        "用 broker 日志与 tele-kafka-offsets 的窗口增量/逐分区增量判断生产是否停止；绝对值是生命周期累计，不能当单批产量。",
        "最终调用 diag-kafka-finalize。",
      ].join("\n"),
    ),
    subAgent(
      "diag-scheduler",
      "调度侧诊断",
      ["tele-instances", "tele-task-definition", "tele-logs", "local-common-budget"],
      [
        "你是 DS 调度侧诊断子 agent，是调度侧 rootCause 的唯一出口。",
        "用 tele-instances / tele-task-definition / ds-task-* 日志取证；平台自身健康不在范围内。",
        "最终调用 diag-scheduler-finalize。",
      ].join("\n"),
    ),
    subAgent(
      "diag-upstream",
      "上游取证",
      ["tele-upstream", "tele-lineage", "tele-instances", "tele-task-definition"],
      [
        "你是上游取证子 agent。",
        "只解析 tele-upstream 返回的 ambiguities，定稿 upstream.json 事实；不下 verdict，不写 rootCause。",
        "最终调用 diag-upstream-finalize，结论只放 evidence/gaps。",
      ].join("\n"),
    ),
    subAgent(
      "diag-review",
      "证据复核",
      ["local-common-check-evidence", "local-common-budget"],
      [
        "你是诊断复核子 agent。",
        "只检查证据充分性与结论边界，不改写引擎结论；发现问题时给出 issues。",
        "最终调用 diag-review-finalize。",
      ].join("\n"),
    ),
  ].map((item) => [item.id, item]),
)
