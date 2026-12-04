import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { ToolContext } from "../../shared/lib/opencode"
import type { SemanticMetricVO } from "../../shared/lib/ontology"
import { createRun, patchRun, readRun } from "../lib/run"
import type { QaQueryPlan } from "../lib/types"
import qaAnswer from "./qa-answer"
import qaRun from "./qa-run"
import qaSql from "./qa-sql"
import qaValidate from "./qa-validate"

function reply(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as unknown as Response
}

const envelope = (data: unknown) => ({ code: 200, message: "ok", data })

function context(root: string): ToolContext {
  return {
    sessionID: "ses_qa",
    messageID: "msg_qa",
    agent: "qa-orchestrator",
    directory: root,
    worktree: root,
    abort: new AbortController().signal,
    metadata: () => undefined,
    ask: async () => undefined,
  }
}

const metric: SemanticMetricVO = {
  assetId: "metric:gmv",
  metricCode: "gmv",
  name: "销售额",
  caliber: "按下单金额求和；退款不计入。",
  unit: "元",
  computation: { kind: "agg", fn: "sum", fromField: ["pay_amount"] },
  timeBinding: { eventTimeField: "dt" },
  sourceTables: ["dw.orders"],
  sourceFields: [{ table: "dw.orders", column: "pay_amount" }],
  dimensionCodes: ["region"],
}

const plan: QaQueryPlan = {
  factTable: "dw.orders",
  datasourceId: 9,
  dialect: "mysql",
  metric: { metricCode: "gmv", agg: "sum", table: "dw.orders", column: "pay_amount" },
  joins: [],
  timeRange: { field: "dt", from: "2026-11-02", to: "2026-12-02" },
  filters: [{ field: "region", op: "=", value: "华东", valueBasis: "user-literal" }],
  groupBy: ["region"],
  orderBy: [{ field: "gmv", direction: "desc" }],
  limit: 200,
  columnRefs: {
    dt: { table: "dw.orders", column: "dt" },
    region: { table: "dw.orders", column: "region" },
    pay_amount: { table: "dw.orders", column: "pay_amount" },
  },
  warnings: [],
}

const roots: string[] = []
function seedRun(): { root: string; runId: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "qa-pipeline-"))
  roots.push(root)
  const run = createRun(root, {
    question: "华东最近 30 天销售额",
    publishVersion: 9,
    schemaVersion: "bs-9",
    capabilities: { available: true, intents: [] },
    cardinality: null,
  })
  patchRun(root, run.runId, (state) => ({
    ...state,
    stage: "S4",
    metricAssetId: metric.assetId,
    metricContracts: { [metric.assetId]: metric },
    plan,
  }))
  return { root, runId: run.runId }
}

afterEach(() => {
  vi.unstubAllGlobals()
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

describe("qa 工具链路：sql → validate → run → answer", () => {
  it("生成参数化 SQL 并落证据", async () => {
    const { root, runId } = seedRun()
    const result = await qaSql.execute({ runId }, context(root))
    const parsed = JSON.parse(String(result)) as Record<string, unknown>
    expect(parsed.ok).toBe(true)
    expect(String(parsed.sql)).toContain("SUM(`t0`.`pay_amount`)")
    expect(String(parsed.sql)).toContain("LIMIT ?")
    expect(parsed.params).toEqual(["2026-11-02", "2026-12-02", "华东", 200])
    const evidence = path.join(root, ".qaagent", "runs", runId, "evidence", "query.sql")
    expect(fs.existsSync(evidence)).toBe(true)
    expect(readRun(root, runId)?.sql?.sql).toContain("GROUP BY")
  })

  it("校验通过后执行并回显 queryId，答案六段齐全", async () => {
    const { root, runId } = seedRun()
    await qaSql.execute({ runId }, context(root))

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("/query/validate")) {
          return reply(
            envelope({
              valid: true,
              readOnly: true,
              normalizedSql: "normalized",
              errors: [],
              warnings: [],
              referencedTables: ["dw.orders"],
              referencedColumns: ["pay_amount", "dt", "region"],
            }),
          )
        }
        if (url.includes("/query/targets")) {
          return reply(
            envelope({
              targets: [
                {
                  datasourceId: 9,
                  name: "dw",
                  type: "MYSQL",
                  dialect: "mysql",
                  tables: [{ physicalId: "dw.orders", assetId: "table:orders", permitted: true }],
                },
              ],
            }),
          )
        }
        if (url.includes("/query/run")) {
          return reply(
            envelope({
              queryId: "qa-run-q1",
              datasourceId: 9,
              columns: [
                { name: "gmv", type: "decimal", masked: false },
                { name: "region", type: "string", masked: false },
              ],
              rows: [{ gmv: 12345.6, region: "华东" }],
              rowCount: 1,
              truncated: false,
              elapsedMs: 12,
              executedAt: "2026-12-02T00:00:00.000Z",
            }),
          )
        }
        return reply({ code: 404, message: `unexpected ${url}` }, 404)
      }),
    )

    const validated = JSON.parse(String(await qaValidate.execute({ runId }, context(root)))) as Record<string, unknown>
    expect(validated.ok).toBe(true)
    expect(validated.valid).toBe(true)

    const ran = JSON.parse(String(await qaRun.execute({ runId }, context(root)))) as Record<string, unknown>
    expect(ran.ok).toBe(true)
    expect(ran.queryId).toBe("qa-run-q1")
    expect(ran.rowCount).toBe(1)
    expect(ran.rows).toEqual([{ gmv: 12345.6, region: "华东" }])

    const answered = JSON.parse(String(await qaAnswer.execute({ runId }, context(root)))) as Record<string, unknown>
    expect(answered.ok).toBe(true)
    const markdown = String(answered.markdown)
    expect(markdown).toContain("## 结论")
    expect(markdown).toContain("按下单金额求和；退款不计入。")
    expect(markdown).toContain("qa-run-q1")
    expect(markdown).toContain("## 可继续追问")
    expect(fs.existsSync(path.join(root, ".qaagent", "runs", runId, "evidence", "answer.md"))).toBe(true)
  })
})
