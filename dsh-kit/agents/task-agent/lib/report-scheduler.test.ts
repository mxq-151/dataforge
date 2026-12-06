import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import saveReport from "../tools/local-diag-save-report"
import { FindingSchema, type Finding } from "./schema"

const RUN_ID = "r-scheduler-report"

function finding(input: {
  category: string
  rootCause: string | null
  level?: string
  confidence?: number
  evidence?: { kind: string; quote?: string; locator?: string; packPath?: string }[]
}): Finding {
  return FindingSchema.parse({
    runId: RUN_ID,
    engine: "spark",
    mode: "FAILED",
    phase: "s5",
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
    recommendations: [],
    createdAt: "2026-11-19T00:00:00Z",
  })
}

function setupRun(): { root: string; runDir: string } {
  const root = mkdtempSync(join(tmpdir(), "diag-report-"))
  const runDir = join(root, ".diag", "runs", RUN_ID)
  mkdirSync(runDir, { recursive: true })
  writeFileSync(join(runDir, "scope.json"), JSON.stringify({
    runId: RUN_ID,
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
    runId: RUN_ID,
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
  writeFileSync(join(runDir, "findings.json"), JSON.stringify(finding({
    category: "UPSTREAM",
    rootCause:
      "上游生产任务 produce_orders（taskInstanceId=123）于 00:09:05 FAILURE，"
      + "异常 java.util.NoSuchElementException，导致 minute=10 分区未写入",
    level: "L1",
    confidence: 0.9,
    evidence: [{ kind: "exception", quote: "java.util.NoSuchElementException" }],
  })))
  writeFileSync(join(runDir, "scheduler-findings.json"), JSON.stringify(finding({
    category: "CONFIG",
    rootCause: "DS 工作流 record_produce 的任务 worker 分组指向不存在的 worker，实例被派发到错误 worker 组",
    level: "L3",
    confidence: 0.7,
    evidence: [{ kind: "fact", quote: "workerGroup=nonexistent", locator: "scheduler-findings" }],
  })))
  return { root, runDir }
}

describe("local-diag-save-report 分列 DS 侧结论", () => {
  it("报告正文含『来源：diag-scheduler』段落，JSON 带 scheduler 段与冲突标注", async () => {
    const { root } = setupRun()
    const raw = await saveReport.execute({ runId: RUN_ID } as never, { directory: root } as never)
    const result = JSON.parse(String(raw))
    expect(result.ok).toBe(true)
    expect(result.scheduler?.source).toBe("diag-scheduler")
    expect(result.scheduler?.conflict).toBe(true)

    const report = JSON.parse(readFileSync(join(root, result.reportPath.replace(/\.md$/, ".json")), "utf8"))
    expect(report.scheduler).not.toBeNull()
    expect(report.scheduler.source).toBe("diag-scheduler")
    expect(report.scheduler.findingsPath).toBe(`.diag/runs/${RUN_ID}/scheduler-findings.json`)
    expect(report.scheduler.conflict).toBe(true)
    expect(report.scheduler.verdict.category).toBe("CONFIG")

    const markdown = readFileSync(join(root, result.reportPath), "utf8")
    expect(markdown).toContain("## 调度侧结论（来源：diag-scheduler）")
    expect(markdown).toContain("worker 分组指向不存在的 worker")
    expect(markdown).toContain("两路结论并列")
    expect(markdown).toContain("scheduler-findings.json")
  })

  it("没有 scheduler findings 时报告不出现该段落（向后兼容）", async () => {
    const { root, runDir } = setupRun()
    writeFileSync(join(runDir, "scheduler-findings.json"), "null")
    const raw = await saveReport.execute({ runId: RUN_ID } as never, { directory: root } as never)
    const result = JSON.parse(String(raw))
    expect(result.ok).toBe(true)
    expect(result.scheduler).toBeNull()
    const markdown = readFileSync(join(root, result.reportPath), "utf8")
    expect(markdown).not.toContain("调度侧结论")
  })

  it("scheduler 结论 UNRESOLVED 时强制 L4 / rootCause=null 且不标冲突", async () => {
    const { root, runDir } = setupRun()
    writeFileSync(join(runDir, "scheduler-findings.json"), JSON.stringify(finding({
      category: "UNRESOLVED",
      rootCause: "DS 侧证据不足",
      level: "L2",
      confidence: 0.9,
      evidence: [{ kind: "fact", quote: "x" }],
    })))
    const raw = await saveReport.execute({ runId: RUN_ID } as never, { directory: root } as never)
    const result = JSON.parse(String(raw))
    const report = JSON.parse(readFileSync(join(root, result.reportPath.replace(/\.md$/, ".json")), "utf8"))
    expect(report.scheduler.verdict.level).toBe("L4")
    expect(report.scheduler.verdict.rootCause).toBeNull()
    expect(report.scheduler.conflict).toBe(false)
  })
})
