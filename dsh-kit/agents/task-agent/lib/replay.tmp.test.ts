import { mkdirSync, readFileSync, writeFileSync, copyFileSync } from "node:fs"
import { join } from "node:path"
import { it, expect } from "vitest"
import collectLogs from "../tools/tele-logs"
import upstreamEvidence from "../tools/tele-upstream"
import recordEvidence from "../tools/local-common-record-evidence"
import checkEvidence from "../tools/local-common-check-evidence"
import saveReport from "../tools/local-diag-save-report"

const WORKSPACE = "/Users/mxq/Documents/Trae-CN/temp_20261119_02"

/**
 * 真实链路复跑（默认跳过）。
 *
 * 依赖：dataforge-server 已在 127.0.0.1:8083 启动、/tmp/df_token 有有效 token、
 * Marquez/DS 中有对应的演练数据。因为它会写 /tmp 与用户目录，且没有这些前置条件
 * 必然失败，所以默认 skip；需要时显式开启：
 *
 *   DIAG_E2E=1 npx vitest run dsh-kit/agents/task-agent/lib/replay.tmp.test.ts
 */
const runE2E = process.env.DIAG_E2E === "1" ? it : it.skip

runE2E("全自动复跑：校验任务 → 实例检索 → 血缘 → 生产任务", async () => {
  // 容器环境是 8082，直接运行是 8083：优先用 DATAFORGE_API_HOST 注入，不再写死端口
  process.env.DATAFORGE_API_HOST = process.env.DATAFORGE_API_HOST || "http://127.0.0.1:8083"
  process.env.DATAFORGE_AUTH_TOKEN = readFileSync("/tmp/df_token", "utf8").trim()

  const runId = `20261119T103000-spark-replay`
  const root = `/tmp/task-diag-replay-${Date.now()}`
  const ctx = { directory: root } as never
  const runDir = join(root, ".diag", "runs", runId)
  mkdirSync(runDir, { recursive: true })
  writeFileSync(join(runDir, "scope.json"), JSON.stringify({
    runId,
    engine: "spark",
    mode: "FAILED",
    createdAt: new Date().toISOString(),
    target: {
      engine: "spark",
      cluster: "default",
      taskName: "data_check",
      deployMode: "client",
      taskInstanceId: "133",
      ref: { workflowInstanceId: "94" },
    },
    allowedChannels: [
      { serviceType: "ds", componentId: "ds.worker", hostId: "cluster", dataTypeId: "log.task", stream: "stdout" },
    ],
    forbiddenChannels: [],
    budget: { calls: 30, scanBytes: 8 * 1024 * 1024 },
  }, null, 2))

  const trace: unknown[] = []
  const parse = (result: unknown) => JSON.parse(String(result))
  const log = (step: string, value: unknown) => {
    trace.push({ step, value })
    // eslint-disable-next-line no-console
    console.log(`\n### ${step}\n${JSON.stringify(value, null, 2).slice(0, 1600)}`)
  }

  // 1) 校验器 133：生成 gate.json
  const gateLog = parse(await collectLogs.execute({ runId, channelId: "ds-task-stdout" } as never, ctx))
  log("1. tele-logs(133)", gateLog)
  expect(gateLog.ok).toBe(true)
  const gate = readFileSync(join(runDir, "gate.json"), "utf8")
  log("1b. gate.json", JSON.parse(gate))

  // 2) 写入任务 132：确认它成功且没有新数据
  const writerLog = parse(await collectLogs.execute({ runId, channelId: "ds-task-stdout", ref: { taskInstanceId: "132", workflowInstanceId: "94" } } as never, ctx))
  log("2. tele-logs(132)", writerLog)

  // 3) S1.7 确定性主路径：一次编排动作完成 血缘→实例对齐→任务定义→生产日志
  //    验收 #2：正常场景仅 1 次 tele-upstream 调用，不派 diag-upstream 子 Agent。
  const evidence = parse(await upstreamEvidence.execute({ runId } as never, ctx))
  log("3. tele-upstream", evidence)
  expect(evidence.ok).toBe(true)
  expect(evidence.status).toBe("resolved")
  expect(evidence.ambiguities).toEqual([])
  expect(evidence.dispatch).toBeUndefined()
  const matched = evidence.matched
  expect(matched.taskInstanceId).toBe("123")
  expect(matched.taskName).toBe("produce_orders")
  const producer = (evidence.producers as { jobName: string; state: string; errorClass: string | null; endedAt: string | null }[])
    .find((item) => item.state === "FAILED")
  expect(producer?.jobName).toBe("order_producer")
  expect(producer?.errorClass).toContain("StreamingQueryException")
  expect((evidence.gaps as unknown[]).length).toBe(0)

  const definitionPath = String(evidence.definitionPath ?? "")
  const packPath = String(evidence.producerLogPath ?? "")
  const pack = JSON.parse(readFileSync(join(root, packPath), "utf8"))
  const samples: string[] = (pack.signatures ?? []).flatMap((sig: { samples?: { text: string }[] }) =>
    (sig.samples ?? []).map((sample) => sample.text),
  )
  const failedLine = samples.find((line) => line.includes("PRODUCER_FAILED")) ?? ""
  const exceptionLine = samples.find((line) => line.includes("NoSuchElementException: campaign catalog miss")) ?? ""
  log("3b. 生产任务关键行", { failedLine, exceptionLine })

  const upstreamJson = JSON.parse(readFileSync(join(runDir, "upstream.json"), "utf8"))
  log("3c. upstream.json", upstreamJson)
  expect(upstreamJson.status).toBe("resolved")
  expect(upstreamJson.producers.some((item: { taskInstanceId?: string }) => item.taskInstanceId === "123")).toBe(true)
  expect(upstreamJson.evidence.join("\n")).toContain("definition taskInstanceId=123")

  // 7) 记录上游结果（resolved）——模拟 diag-upstream/引擎 agent 依赖的定稿动作；
  //    主路径已由 tele-upstream 落盘，这里验证 record-evidence 的合并语义仍然成立。
  const upstreamProducer = (upstreamJson.producers as {
    jobName: string; state: string; errorClass: string; errorMessage: string
    startedAt: string; endedAt: string; taskInstanceId?: string; workflowInstanceId?: string; workflowName?: string
  }[]).find((item) => item.state === "FAILED")
  const definitionPack = definitionPath
    ? JSON.parse(readFileSync(join(root, definitionPath), "utf8")) as { facts?: { key: string; value: string | null }[] }
    : { facts: [] }
  const definitionFacts = Object.fromEntries((definitionPack.facts ?? []).map((fact) => [fact.key, fact.value]))
  const upstreamRecord = parse(await recordEvidence.execute({
    runId,
    kind: "upstream",
    payload: {
      status: "resolved",
      dataset: { type: "kafka_topic", name: "order-events-drill" },
      producers: [{
        jobName: upstreamProducer.jobName,
        namespace: "alert_drill",
        state: upstreamProducer.state,
        errorClass: upstreamProducer.errorClass,
        errorMessage: upstreamProducer.errorMessage,
        startedAt: upstreamProducer.startedAt,
        endedAt: upstreamProducer.endedAt,
        taskInstanceId: matched.taskInstanceId,
        workflowInstanceId: matched.workflowInstanceId,
        workflowName: matched.workflowName,
      }],
      evidence: [
        `producer job=${upstreamProducer.jobName} state=${upstreamProducer.state} error=${upstreamProducer.errorClass} endedAt=${upstreamProducer.endedAt}`,
        `matched DS instance taskInstanceId=${matched.taskInstanceId} taskName=${matched.taskName} workflow=${matched.workflowName} workflowInstanceId=${matched.workflowInstanceId}`,
      ],
      gaps: [],
    },
  } as never, ctx))
  log("7. local-common-record-evidence(upstream)", upstreamRecord)

  // 8) 写 findings
  const finding = {
    phase: "S5 定稿",
    verdict: {
      category: "UPSTREAM",
      subCategory: "PRODUCER_TASK_FAILURE",
      rootCause:
        `上游生产任务 ${matched.taskName}（DS 工作流 ${matched.workflowName}，工作流实例 ${matched.workflowInstanceId} / 任务实例 ${matched.taskInstanceId}）`
        + `于 ${upstreamProducer.endedAt} 失败（Spark job order_producer state=FAILED）：`
        + "campaign catalog miss: key=CAMP-180, loadedKeys=180, loadedRange=CAMP-000..CAMP-179, cumulativeRecords=18000。"
        + "生产停在第 18000 条，00:10 分钟分区因此没有数据；写入任务 data_read(132) 与应用本身均正常。",
      confidence: 0.95,
      level: "L1",
    },
    evidence: [
      { kind: "fact", quote: "partition=dt=2026-11-19/hour=00/minute=10 exists=false actual_rows=0", packPath: "evidence/gate", locator: "gate.json" },
      { kind: "log_signature", quote: failedLine.slice(0, 300), packPath, locator: "producer taskInstanceId=123" },
      { kind: "exception", quote: exceptionLine.slice(0, 260), packPath, locator: "producer taskInstanceId=123" },
      { kind: "fact", quote: `rawScript=${definitionFacts["ds.rawScript"]}`, packPath: definitionPath, locator: "task-definition", source: "upstream" },
      { kind: "fact", quote: `producer endedAt=${upstreamProducer.endedAt} 与实例 endTime=${matched.taskName} #${matched.taskInstanceId} 对齐`, locator: "instances.json", source: "upstream" },
    ],
    rejected: [
      { category: "DATA", reason: "分区缺失只是现象；生产任务自身 FAILED 已解释为何没有数据" },
      { category: "CODE", reason: "下游校验与写入作业均正常，缺陷在上游生产任务代码/配置" },
    ],
    gaps: [],
    unknowns: [
      "failAfterRecords=18000 是有意演练上限，还是 campaign 目录只加载 180 个键导致提前失败，需要生产侧确认",
      "Kafka topic 历史数据未清理，produced_total=63000 是生命周期累计，本次实际生产 18000",
    ],
    recommendations: [
      { action: "修复 OrderProducer/CampaignCatalog：键缺失时按契约补齐或明确报业务错误", owner: "生产任务 owner" },
      { action: "record_produce 失败时阻断下游 data_check，而不是等到分区校验报 NO_DATA", owner: "调度 owner" },
    ],
  }
  const findingRecord = parse(await recordEvidence.execute({ runId, kind: "findings", finding } as never, ctx))
  log("8. local-common-record-evidence(findings)", findingRecord)
  expect(findingRecord.ok).toBe(true)

  // 9) 证据复核
  const audit = parse(await checkEvidence.execute({ runId, strict: true } as never, ctx))
  log("9. local-common-check-evidence", audit)
  expect(audit.ok).toBe(true)

  // 10) 落报告
  const report = parse(await saveReport.execute({ runId } as never, ctx))
  log("10. local-diag-save-report", report)
  expect(report.ok).toBe(true)

  const reportPath = (report as never as { reportPath: string }).reportPath
  const source = join(root, reportPath)
  const target = join(WORKSPACE, "2026-11-18_data_check_spark_FAILED_诊断报告_v3_全自动复跑.md")
  copyFileSync(source, target)
  writeFileSync(join(WORKSPACE, "task-diag-replay-trace.json"), JSON.stringify(trace, null, 2), "utf8")
  // eslint-disable-next-line no-console
  console.log(`\nREPORT_COPIED_TO=${target}`)
})
