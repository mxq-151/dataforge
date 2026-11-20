import { readFileSync, writeFileSync, mkdirSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { parseTaskDefinition, redactSecrets } from "./definition"
import { extractGateContext, mergeGateContext, offsetGrowth } from "./gate"
import { backendRefsOf } from "./refs"
import { auditFindings, type UpstreamResult } from "./audit"
import { matchProducerInstance, normalizeInstances } from "./instances"
import checkEvidence from "../tool/diag-check-evidence"
import { FindingSchema, type Finding } from "./schema"

function finding(input: {
  category: string
  rootCause: string | null
  evidence?: { kind: string; quote?: string; locator?: string }[]
  level?: string
  confidence?: number
  recommendations?: { action: string }[]
}): Finding {
  return FindingSchema.parse({
    runId: "test-run",
    engine: "spark",
    mode: "FAILED",
    phase: "p",
    verdict: {
      category: input.category,
      rootCause: input.rootCause,
      confidence: input.confidence ?? 0.8,
      level: input.level ?? "L3",
    },
    evidence: input.evidence ?? [],
    rejected: [],
    gaps: [],
    unknowns: [],
    recommendations: input.recommendations ?? [],
    createdAt: "2026-11-19T00:00:00Z",
  })
}

describe("parseTaskDefinition", () => {
  it("解析 DS SHELL 任务的参数回显、最终脚本与日志路径", () => {
    const lines = [
      "[LOG-PATH]: /opt/dolphinscheduler/logs/190038518558464/1/89/133.log, [HOST]: 172.18.0.2:1234",
      "2026-11-19 00:10:24.000 INFO  - Initialize shell task params {",
      '  "localParams" : [ ],',
      '  "rawScript" : "spark-submit --class com.alertdrill.validator.HivePartitionValidator --master local[2] /opt/jobs/alert-drill.jar",',
      '  "password" : "s3cr3t"',
      "}",
      "2026-11-19 00:10:24.100 INFO  - Final Script Content:",
      "=======================",
      "#!/bin/bash",
      "spark-submit --class com.alertdrill.validator.HivePartitionValidator \\",
      "  --conf spark.sql.session.timeZone=Asia/Shanghai /opt/jobs/alert-drill.jar",
      "=======================",
    ]
    const definition = parseTaskDefinition(lines)
    expect(definition.found).toBe(true)
    expect(definition.taskType).toBe("SHELL")
    expect(definition.logPath).toContain("133.log")
    expect(definition.logHost).toBe("172.18.0.2:1234")
    expect(definition.rawScript).toContain("HivePartitionValidator")
    expect(definition.rawScript).not.toContain("s3cr3t")
    expect(definition.finalScript).toContain("spark.sql.session.timeZone")
    expect(definition.entry.rawScript).toContain("spark-submit")
  })

  it("没有定义回显时返回 found=false，不臆造任务类型", () => {
    const definition = parseTaskDefinition(["2026-11-19 00:10:24 INFO - hello"])
    expect(definition.found).toBe(false)
    expect(definition.taskType).toBeUndefined()
    expect(definition.entry).toEqual({})
  })
})

describe("redactSecrets", () => {
  it("遮蔽 JSON 与命令行里的敏感值，保留键名", () => {
    const text = '{"password":"abc"} spark-submit --token xyz --master local'
    const redacted = redactSecrets(text)
    expect(redacted).toContain('"password":"***"')
    expect(redacted).toContain("--token ***")
    expect(redacted).toContain("--master local")
    expect(redacted).not.toContain("abc")
    expect(redacted).not.toContain("xyz")
  })
})

const VALIDATOR_LOG = [
  "2026-11-19 00:10:24.218 INFO  - LINEAGE_REPORTED event=FAIL job=alert_drill/order_partition_validator runId=run-1",
  "2026-11-19 00:10:24.220 INFO  - VALIDATION_FAILED code=HIVE_PARTITION_MISSING reason=partition missing",
  "2026-11-19 00:10:24.221 INFO  - VALIDATION_FAILED_DETAIL table=alert_drill.ods_order_events partition=dt=2026-11-19/hour=00/minute=10 time_range=[2026-11-19 08:10:00,2026-11-19 08:11:00] expected_rows_full_minute=6000 expected_rows_minimum=3000 partition_exists=false actual_rows=0 known_partition_count=14 nearest_partitions=[dt=2026-11-19/hour=00/minute=06, dt=2026-11-19/hour=00/minute=07, dt=2026-11-19/hour=00/minute=08, dt=2026-11-19/hour=00/minute=09]",
  "2026-11-19 00:09:45.000 INFO  - kafka_topic=order-events-drill kafka_group=order-hive-drill-consumer produced_total=63000 consumed_total=63000 lag_total=0",
  "2026-11-19 00:09:45.001 INFO  - kafka_end_offsets={(0,21093),(1,20674),(2,21233)} kafka_committed_offsets={(0,21093),(1,20674),(2,21233)}",
  "2026-11-19 00:10:36.000 INFO  - kafka_topic=order-events-drill kafka_group=order-hive-drill-consumer produced_total=63000 consumed_total=63000 lag_total=0",
  "2026-11-19 00:10:36.001 INFO  - kafka_end_offsets={(0,21093),(1,20674),(2,21233)} kafka_committed_offsets={(0,21093),(1,20674),(2,21233)}",
  "2026-11-19 00:10:36.500 INFO  - exitStatusCode:1",
]

describe("extractGateContext + offsetGrowth", () => {
  it("抽取分区/诊断字段与两次 offset 快照", () => {
    const gate = extractGateContext(VALIDATOR_LOG)
    expect(gate.detected).toBe(true)
    expect(gate.code).toBe("HIVE_PARTITION_MISSING")
    expect(gate.table).toBe("alert_drill.ods_order_events")
    expect(gate.partition).toContain("minute=10")
    expect(gate.partitionExists).toBe(false)
    expect(gate.actualRows).toBe(0)
    expect(gate.knownPartitionCount).toBe(14)
    expect(gate.nearestPartitions).toHaveLength(4)
    expect(gate.topic).toBe("order-events-drill")
    expect(gate.exitCode).toBe(1)
    expect(gate.snapshots).toHaveLength(2)
    expect(gate.snapshots[0].endOffsets).toEqual({ "0": 21093, "1": 20674, "2": 21233 })
  })

  it("两次相同绝对值 → 窗口内零增长；绝不能被当成本次产量", () => {
    const gate = extractGateContext(VALIDATOR_LOG)
    const growth = offsetGrowth(gate.snapshots)
    expect(growth.growthAvailable).toBe(true)
    expect(growth.producedTotal).toBe(63000)
    expect(growth.producedDelta).toBe(0)
    expect(growth.windowSeconds).toBe(51)
    expect(growth.stalled).toBe(true)
    expect(Object.values(growth.perPartitionDelta)).toEqual([0, 0, 0])
  })

  it("绝对值 18000 → 63000 时，delta=45000（历史累计不是本次产量）", () => {
    const growth = offsetGrowth([
      { producedTotal: 18000, endOffsets: { "0": 6000 }, committedOffsets: {} },
      { producedTotal: 63000, endOffsets: { "0": 21000 }, committedOffsets: {} },
    ])
    expect(growth.producedTotal).toBe(63000)
    expect(growth.producedDelta).toBe(45000)
    expect(growth.perPartitionDelta["0"]).toBe(15000)
    expect(growth.stalled).toBe(false)
  })

  it("单快照不得判断停止", () => {
    const growth = offsetGrowth([{ producedTotal: 63000, endOffsets: { "0": 21093 }, committedOffsets: {} }])
    expect(growth.growthAvailable).toBe(false)
    expect(growth.stalled).toBeNull()
  })

  it("跨实例快照合并后才能得到 2 个采样点", () => {
    const earlier = extractGateContext([
      "2026-11-19 00:09:44.000 INFO  - kafka_topic=order-events-drill kafka_group=order-hive-drill-consumer produced_total=63000 consumed_total=63000 lag_total=0",
      "2026-11-19 00:09:44.001 INFO  - kafka_end_offsets={(0,21093),(1,20674),(2,21233)} kafka_committed_offsets={(0,21093),(1,20674),(2,21233)}",
    ])
    const later = extractGateContext(VALIDATOR_LOG)
    expect(earlier.snapshots).toHaveLength(1)
    expect(later.snapshots).toHaveLength(2)
    const gate = mergeGateContext(earlier, later)
    expect(gate.snapshots.length).toBeGreaterThanOrEqual(2)
    const growth = offsetGrowth(gate.snapshots)
    expect(growth.producedDelta).toBe(0)
    expect(growth.stalled).toBe(true)
  })
})

describe("backendRefsOf", () => {
  it("DS 有 jobId 时不再用目标 taskName 兜底 jobName", () => {
    const refs = backendRefsOf(
      { serviceType: "ds", dataTypeId: "log.task" },
      { jobId: "132" },
      "data_check",
    )
    expect(refs).toEqual({ jobId: "132" })
  })

  it("DS 没有 jobId 时保留 jobName 兜底", () => {
    const refs = backendRefsOf(
      { serviceType: "ds", dataTypeId: "log.task" },
      {},
      "data_check",
    )
    expect(refs.jobName).toBe("data_check")
  })

  it("YARN 日志把 applicationId 映射为 taskId", () => {
    const refs = backendRefsOf(
      { serviceType: "yarn", dataTypeId: "log.task" },
      { jobId: "application_1_2" },
    )
    expect(refs.taskId).toBe("application_1_2")
  })
})

describe("auditFindings", () => {
  const upstream: UpstreamResult = {
    runId: "test-run",
    generatedAt: "2026-11-19T00:10:00Z",
    status: "resolved",
    dataset: { type: "hive_table", name: "alert_drill.ods_order_events", partition: "dt=2026-11-19/hour=00/minute=10" },
    producers: [
      {
        jobName: "order_producer",
        workflowName: "record_produce",
        taskInstanceId: "123",
        state: "FAILURE",
        errorClass: "java.util.NoSuchElementException",
        errorMessage: "campaign catalog miss: key=CAMP-180",
      },
    ],
    gaps: [],
    evidence: ["producer job=order_producer taskInstanceId=123 state=FAILURE"],
  }

  it("UPSTREAM 只有 offset 现象、没有生产任务实例 → fail", () => {
    const result = auditFindings({
      finding: finding({
        category: "UPSTREAM",
        rootCause: "Kafka produced_total 在 00:09:44 之后不再增长，上游停止产出",
        evidence: [{ kind: "fact", quote: "produced_total=63000" }],
      }),
      gate: extractGateContext(VALIDATOR_LOG),
      upstream: null,
    })
    expect(result.pass).toBe(false)
    expect(result.issues.map((item) => item.code)).toEqual(
      expect.arrayContaining(["UPSTREAM_WITHOUT_PRODUCER", "UPSTREAM_NOT_TRACED"]),
    )
  })

  it("UPSTREAM 引用了生产任务实例与异常类 → pass", () => {
    const result = auditFindings({
      finding: finding({
        category: "UPSTREAM",
        rootCause:
          "上游生产任务 produce_orders（taskInstanceId=123，工作流 record_produce）于 00:09:05 FAILURE，"
          + "异常 java.util.NoSuchElementException: campaign catalog miss: key=CAMP-180，导致 minute=10 分区未写入",
        evidence: [
          { kind: "log_signature", quote: "campaign catalog miss: key=CAMP-180", locator: "evidence/s2-ds-task-stdout-123.json" },
        ],
        level: "L1",
        confidence: 0.9,
      }),
      gate: extractGateContext(VALIDATOR_LOG),
      upstream,
    })
    expect(result.pass).toBe(true)
    expect(result.issues.filter((item) => item.severity === "fail")).toHaveLength(0)
  })

  it("上游已失败但根因没引用 → fail", () => {
    const result = auditFindings({
      finding: finding({
        category: "UPSTREAM",
        rootCause: "上游停写，分区未生成",
        evidence: [{ kind: "fact", quote: "taskInstanceId=123" }],
      }),
      gate: extractGateContext(VALIDATOR_LOG),
      upstream,
    })
    expect(result.pass).toBe(false)
    expect(result.issues.map((item) => item.code)).toContain("UPSTREAM_FAILURE_NOT_CITED")
  })

  it("分区不存在却归为 CODE → fail", () => {
    const result = auditFindings({
      finding: finding({
        category: "CODE",
        rootCause: "校验器代码逻辑有误",
        evidence: [{ kind: "fact", quote: "x" }],
        recommendations: [{ action: "改代码" }],
      }),
      gate: extractGateContext(VALIDATOR_LOG),
      upstream,
    })
    expect(result.pass).toBe(false)
    expect(result.issues.map((item) => item.code)).toContain("MISSING_PARTITION_WRONG_CATEGORY")
  })
})

describe("instances", () => {
  const raw = [
    {
      mode: "task",
      taskInstanceId: 133,
      taskName: "data_check",
      taskType: "SHELL",
      workflowName: "data_read_check",
      workflowInstanceId: 94,
      state: "FAILURE",
      startTime: "2026-11-19 00:10:24",
      endTime: "2026-11-19 00:10:36",
      duration: "12s",
      durationMs: 12000,
      applicationId: null,
    },
    {
      mode: "task",
      taskInstanceId: "123",
      taskName: "produce_orders",
      taskType: "SHELL",
      workflowName: "record_produce",
      workflowInstanceId: "89",
      state: "FAILURE",
      startTime: "2026-11-19 00:06:00",
      endTime: "2026-11-19 00:09:05",
      durationMs: 185000,
    },
  ]

  it("字段映射包含 durationMs / applicationId，null 保留为 null", () => {
    const items = normalizeInstances(raw)
    expect(items[0].taskInstanceId).toBe("133")
    expect(items[0].applicationId).toBeNull()
    expect(items[0].durationMs).toBe(12000)
    expect(items[1].workflowInstanceId).toBe("89")
  })

  it("按 producer.endedAt 选中生产任务 123，并排除校验任务", () => {
    const items = normalizeInstances(raw)
    const matched = matchProducerInstance(items, { producerEndedAt: "2026-11-18T16:09:05Z" })
    expect(matched?.instance.taskInstanceId).toBe("123")
    expect(matched?.instance.taskName).toBe("produce_orders")
    expect(matched?.deltaMs).toBe(0)
  })
})

describe("audit with real upstream run", () => {
  it("已有异常类但级别不足时给出提醒，不阻断", () => {
    const upstream: UpstreamResult = {
      runId: "test-run",
      generatedAt: "2026-11-19T00:10:00Z",
      status: "resolved",
      producers: [
        {
          jobName: "order_producer",
          state: "FAILED",
          errorClass: "org.apache.spark.sql.streaming.StreamingQueryException",
          endedAt: "2026-11-18T16:09:05Z",
          startedAt: "2026-11-18T16:06:01Z",
          durationMs: 183526,
          hop: 1,
          type: "BATCH",
        },
      ],
      gaps: [],
      evidence: [],
    }
    const result = auditFindings({
      finding: finding({
        category: "UPSTREAM",
        rootCause: "上游 order_producer 任务失败，停止生产",
        evidence: [{ kind: "fact", quote: "jobName=order_producer state=FAILED" }],
        level: "L3",
      }),
      gate: extractGateContext(VALIDATOR_LOG),
      upstream,
    })
    expect(result.issues.map((item) => item.code)).toContain("UPSTREAM_LEVEL_BELOW_EVIDENCE")
    expect(result.issues.filter((item) => item.severity === "fail")).toHaveLength(0)
  })
})

  it("只有单快照、但已有生产任务 FAILED → 不判 fail", () => {
    const single = extractGateContext([
      "2026-11-19 00:10:36.000 INFO  - kafka_topic=order-events-drill kafka_group=order-hive-drill-consumer produced_total=63000 consumed_total=63000 lag_total=0",
    ])
    const result = auditFindings({
      finding: finding({
        category: "UPSTREAM",
        rootCause:
          "生产任务 produce_orders（taskInstanceId=123）FAILURE，error=java.util.NoSuchElementException: campaign catalog miss",
        evidence: [{ kind: "exception", quote: "campaign catalog miss: key=CAMP-180" }],
        level: "L1",
      }),
      gate: single,
      upstream: {
        runId: "test-run",
        generatedAt: "2026-11-19T00:10:00Z",
        status: "resolved",
        producers: [
          {
            jobName: "order_producer",
            state: "FAILED",
            errorClass: "java.util.NoSuchElementException",
            taskInstanceId: "123",
          },
        ],
        gaps: [],
        evidence: [],
      },
    })
    expect(result.issues.map((item) => item.code)).not.toContain("UPSTREAM_FROM_SINGLE_SNAPSHOT")
    expect(result.pass).toBe(true)
  })

describe("subagents", () => {
  const base = process.cwd().endsWith("task-diag")
    ? process.cwd()
    : join(process.cwd(), "agentkit", "task-diag")
  const read = (name: string) => readFileSync(join(base, name), "utf8")

  it("新增上游取证/歧义解析/调度侧/复核 agent，并被编排器引用", () => {
    const upstreamAgent = read("agent/diag-upstream.md")
    const schedulerAgent = read("agent/diag-scheduler.md")
    const reviewAgent = read("agent/diag-review.md")
    const orchestrator = read("agent/diag-orchestrator.md")
    expect(upstreamAgent).toContain("upstream.json")
    expect(upstreamAgent).toContain("ambiguities")
    expect(upstreamAgent).toContain("diag_record_evidence")
    expect(schedulerAgent).toContain("scheduler-findings.json")
    expect(schedulerAgent).toContain('kind: "scheduler"')
    expect(schedulerAgent).toContain("diag_list_instances")
    expect(reviewAgent).toContain("diag_check_evidence")
    expect(reviewAgent).toContain("BASELINE_MISSING")
    expect(orchestrator).toContain("diag-upstream")
    expect(orchestrator).toContain("diag-review")
    expect(orchestrator).toContain("diag-scheduler")
    expect(orchestrator).toContain("diag_upstream_evidence")
  })

  it("验收 3：派发块（fenced code block）不含组件领域语义", () => {
    const orchestrator = read("agent/diag-orchestrator.md")
    const blocks = [...orchestrator.matchAll(/```[^\n]*\n([\s\S]*?)```/g)].map((m) => m[1])
    expect(blocks.length).toBeGreaterThanOrEqual(3)
    for (const block of blocks) {
      expect(block).not.toMatch(/produced_total|mainClass|mainJar|delta\b/)
      expect(block).not.toContain("diag_collect_task_definition")
      expect(block).not.toContain("diag_trace_upstream")
      expect(block).not.toContain("diag_list_instances")
    }
  })

  it("验收 3 补充：S1.7 只描述契约，不复述工具内部取证步骤", () => {
    const orchestrator = read("agent/diag-orchestrator.md")
    const start = orchestrator.indexOf("### S1.7")
    const end = orchestrator.indexOf("### S1.75")
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const section = orchestrator.slice(start, end)
    // 工具内部步骤/领域词不得回到编排器：编排器只知道「调一次 + 看 ambiguities」。
    expect(section).not.toMatch(/hive|kafka|位点|produced_total|delta|mainClass|任务定义|生产任务日志/i)
  })

  it("验收 1：编排器不再有「补一条调度侧结论」口头授权；DS 归因唯一出口是 diag-scheduler", () => {
    const orchestrator = read("agent/diag-orchestrator.md")
    expect(orchestrator).not.toMatch(/补一条/)
    expect(orchestrator).toContain("scheduler-findings.json")
  })

  it("验收 8：状态机 S0–S6 无编号空洞，S1.75/S2.5 双入口", () => {
    const orchestrator = read("agent/diag-orchestrator.md")
    for (const node of [
      "S0 ", "S1.mode 分叉", "S1.5 ", "S1.6 ", "S1.7 ", "S1.75 ", "S1.8 ",
      "S2 ", "S2.5 ", "S3 ", "S4 ", "S5 ", "S5.5 ", "S6 ",
    ]) {
      expect(orchestrator).toContain(`### ${node}`)
    }
    expect(orchestrator).toContain("schedulerStatus=none")
    expect(orchestrator).toContain("S1.75 与 S2.5 合计最多派 1 次")
  })

  it("验收 9（P0-1 静态）：SLOW 分叉含 S1.8 baseline、跳过 S1.6/S1.7、派发块带 SLOW 字段", () => {
    const orchestrator = read("agent/diag-orchestrator.md")
    expect(orchestrator).toContain("跳过 S1.6 / S1.7")
    expect(orchestrator).toContain("### S1.8 SLOW baseline（仅 mode=SLOW）")
    expect(orchestrator).toContain("diag_get_baseline")
    expect(orchestrator).toContain("baselinePath")
    expect(orchestrator).toContain("slowTypeHint")
    expect(orchestrator).toContain("BASELINE_MISSING")
    expect(orchestrator).toContain("baseline.json")
  })

  it("验收 9（预设同步）：SLOW 命令含 S1.8 与 S2，FAILED 命令不再把派发写成 S1.8", () => {
    const engines = ["spark", "doris", "flink", "hudi", "kafka", "clickhouse", "pulsar", "hbase", "starrocks"]
    for (const engine of engines) {
      const slow = read(`command/diag-${engine}-slow.md`)
      expect(slow).toContain("**S1.8**：`diag_get_baseline`")
      expect(slow).toContain("**S2**：派发")
      const failed = read(`command/diag-${engine}-failed.md`)
      expect(failed).not.toContain("S1.8")
      expect(failed).toContain("**S2**：派发")
    }
  })

  it("验收 10（P0-1 静态）：预算按 mode 分叉，SLOW 指标优先", () => {
    const orchestrator = read("agent/diag-orchestrator.md")
    expect(orchestrator).toContain("FAILED——日志优先")
    expect(orchestrator).toContain("SLOW——指标优先")
    expect(orchestrator).not.toContain("日志优先于指标")
  })

  it("验收 11（P0-5）：预算分配表按路径算拢，最坏情况 ≤26", () => {
    const orchestrator = read("agent/diag-orchestrator.md")
    const rows = orchestrator.split("\n").filter((line) => /^\| (FAILED|SLOW)/.test(line))
    expect(rows.length).toBe(6)
    for (const row of rows) {
      const cells = row.split("|").map((cell) => cell.trim()).filter(Boolean)
      expect(cells.length).toBe(8)
      const nums = cells.slice(1, 7).map((cell) => {
        const parts = cell.replace("≤", "").split("~").map(Number)
        expect(parts.every(Number.isFinite)).toBe(true)
        return Math.max(...parts)
      })
      const cap = Number(cells[7].replace("≤", ""))
      expect(nums.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(cap)
      expect(cap).toBeLessThanOrEqual(26)
    }
  })

  it("验收 12（P0-3/P0-4）：S1.7 有依赖条件，S1.75/S2.5 拆成双入口且 S5 不再补派", () => {
    const orchestrator = read("agent/diag-orchestrator.md")
    expect(orchestrator).toContain("### S1.7 上游取证（仅 validatorGate=true）")
    expect(orchestrator).toContain("仅当 S1.7 已执行时评估")
    expect(orchestrator).toContain("### S1.75 调度侧路由 · 前置入口（S2 之前）")
    expect(orchestrator).toContain("### S2.5 调度侧后置入口（S2 之后、S5 之前）")
    expect(orchestrator).not.toContain("回头补派")
    expect(orchestrator).toContain("回退到 **S2.5**")
  })

  it("验收（P0-2）：diagnosable=none 时已登记引擎仍派发，不再走兜底短句", () => {
    const orchestrator = read("agent/diag-orchestrator.md")
    const constraint = orchestrator.slice(
      orchestrator.indexOf("4. **能力优先于尝试**"),
      orchestrator.indexOf("5. "),
    )
    expect(constraint).toContain("仍然派发")
    expect(constraint).not.toContain("直接走兜底")
  })

  it("验收 7：文档开头有单任务单引擎范围声明", () => {
    const orchestrator = read("agent/diag-orchestrator.md")
    const head = orchestrator.slice(0, orchestrator.indexOf("## 硬约束"))
    expect(head).toContain("单任务单引擎")
  })
})

describe("diag_check_evidence 覆盖 scheduler findings", () => {
  const runId = "t-scheduler-audit"

  function setupRun(): string {
    const root = mkdtempSync(join(tmpdir(), "diag-audit-"))
    const runDir = join(root, ".diag", "runs", runId)
    mkdirSync(runDir, { recursive: true })
    writeFileSync(join(runDir, "scope.json"), JSON.stringify({
      runId,
      engine: "spark",
      mode: "FAILED",
      createdAt: "2026-11-19T00:00:00Z",
      target: {
        engine: "spark",
        cluster: "default",
        taskName: "data_check",
        deployMode: "client",
        taskInstanceId: "133",
        ref: {},
      },
      allowedChannels: [
        { serviceType: "ds", componentId: "ds.worker", hostId: "cluster", dataTypeId: "log.task", stream: "stdout" },
      ],
      forbiddenChannels: [],
      budget: { calls: 30, scanBytes: 4 * 1024 * 1024 },
    }))
    writeFileSync(join(runDir, "upstream.json"), JSON.stringify({
      runId,
      generatedAt: "2026-11-19T00:10:00Z",
      status: "resolved",
      dataset: { type: "kafka_topic", name: "order-events-drill" },
      producers: [
        {
          jobName: "order_producer",
          state: "FAILURE",
          errorClass: "java.util.NoSuchElementException",
          taskInstanceId: "123",
          workflowName: "record_produce",
        },
      ],
      gaps: [],
      evidence: [],
    }))
    const engineFinding = finding({
      category: "UPSTREAM",
      rootCause:
        "上游生产任务 produce_orders（taskInstanceId=123）于 00:09:05 FAILURE，"
        + "异常 java.util.NoSuchElementException，导致 minute=10 分区未写入",
      evidence: [{ kind: "exception", quote: "java.util.NoSuchElementException" }],
      level: "L1",
      confidence: 0.9,
    })
    writeFileSync(join(runDir, "findings.json"), JSON.stringify({ ...engineFinding, runId }))
    const schedulerFinding = finding({
      category: "CONFIG",
      rootCause: "DS 工作流 record_produce 的任务定义 worker 分组指向不存在的 worker，实例被派发到错误 worker 组",
      evidence: [{ kind: "fact", quote: "workerGroup=nonexistent" }],
      level: "L3",
      confidence: 0.7,
    })
    writeFileSync(join(runDir, "scheduler-findings.json"), JSON.stringify({ ...schedulerFinding, runId }))
    return root
  }

  it("scheduler findings 与引擎结论一并复核，audit.json 带 scheduler 段", async () => {
    const root = setupRun()
    const raw = await checkEvidence.execute({ runId } as never, { directory: root } as never)
    const result = JSON.parse(String(raw))
    expect(result.ok).toBe(true)
    expect(result.pass).toBe(true)
    const audit = JSON.parse(readFileSync(join(root, ".diag", "runs", runId, "audit.json"), "utf8"))
    expect(audit.scheduler).not.toBeNull()
    expect(audit.scheduler.pass).toBe(true)
    expect(audit.scheduler.level).toBe("L3")
  })

  it("scheduler 结论 fail 时整体 pass=false，issues 带 SCHEDULER_ 前缀", async () => {
    const root = setupRun()
    const runDir = join(root, ".diag", "runs", runId)
    const bad = finding({
      category: "UPSTREAM",
      rootCause: "上游停止产出",
      evidence: [],
    })
    writeFileSync(join(runDir, "scheduler-findings.json"), JSON.stringify({ ...bad, runId }))
    const raw = await checkEvidence.execute({ runId } as never, { directory: root } as never)
    const result = JSON.parse(String(raw))
    expect(result.pass).toBe(false)
    expect(result.issues.map((item: { code: string }) => item.code)).toContain("SCHEDULER_UPSTREAM_WITHOUT_PRODUCER")
  })
})
