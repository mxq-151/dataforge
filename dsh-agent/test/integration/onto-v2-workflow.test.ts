import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  buildBlueprintTaskInput,
  buildUnitTaskInput,
  createTaskRecord,
  extractFactBase,
  planUnits,
  taskFileKey,
  taskInputFilePayload
} from "@dataforge/contracts/ontology"
import type { Blueprint, DdlContext, UnitOutput } from "@dataforge/contracts/ontology"
import { apply } from "../../src/plugins/df-onto-mode"
import { createHost, type TestHost } from "../support/host"

const TABLE_ID = "table:hive/olist_ods/olist_orders"
const CONTEXT: DdlContext = {
  digest: "sha256:plugin-fixture",
  databaseName: "olist_ods",
  tables: [
    {
      tableAssetId: TABLE_ID,
      databaseName: "olist_ods",
      tableName: "olist_orders",
      tableComment: "olist_orders 订单主表",
      tableKind: "fact",
      businessDomains: ["trade"],
      columns: [
        { name: "order_id", type: "string", comment: "订单ID。订单唯一标识", nullable: false, primaryKey: true, fieldAssetId: `${TABLE_ID}/order_id` },
        {
          name: "order_status",
          type: "string",
          comment: "订单状态。取值：delivered（已送达）、canceled（已取消）；未送达订单的配送时间字段常为 NULL",
          nullable: false,
          primaryKey: false,
          fieldAssetId: `${TABLE_ID}/order_status`
        }
      ],
      constraints: [{ type: "PRIMARY_KEY", name: "PRIMARY_KEY:order_id", columns: ["order_id"] }]
    }
  ],
  existingDomains: []
}

const BLUEPRINT: Blueprint = {
  schemaVersion: "blueprint/v2",
  revision: 1,
  status: "draft",
  domains: [{ code: "trade", name: "交易域" }],
  entities: [
    {
      code: "order",
      name: "订单",
      kind: "event",
      domainCode: "trade",
      definition: "客户下单形成的交易单据",
      grain: "每行一笔订单",
      evidence: [{ type: "ddl_comment", tableAssetId: TABLE_ID, quote: "olist_orders 订单主表" }]
    }
  ],
  tableDispositions: [
    {
      tableAssetId: TABLE_ID,
      tableName: "olist_orders",
      role: "carrier",
      entityCodes: ["order"],
      rowGrain: "每行一笔订单",
      evidence: [{ type: "ddl_comment", tableAssetId: TABLE_ID, quote: "olist_orders 订单主表" }]
    }
  ],
  relations: [],
  ignoredRelationCandidates: [],
  glossary: [],
  openQuestions: []
}

let root = ""
let host: TestHost

function writeTask(runId: string, taskId: string, taskType: "blueprint" | "unit", blueprintRevision: number, input: unknown): void {
  const task = createTaskRecord({ taskId, taskType, runId, blueprintRevision, input, ...(taskId.startsWith("unit:") ? { unitId: taskId.slice(5) } : {}) })
  const file = path.join(root, ".vds", "onto", "runs", runId, "tasks", `${taskFileKey(taskId)}.json`)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(taskInputFilePayload(task, input), null, 2))
}

function readOutput<T>(runId: string, taskId: string): T | null {
  const file = path.join(root, ".vds", "onto", "runs", runId, "tasks", `${taskFileKey(taskId)}.output.json`)
  if (!fs.existsSync(file)) return null
  return JSON.parse(fs.readFileSync(file, "utf8")) as T
}

describe("df-onto-mode v2 任务工具", () => {
  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "df-onto-v2-"))
    const runRoot = path.join(root, ".vds", "onto", "runs", "run_plugin")
    fs.mkdirSync(path.join(runRoot, "tasks"), { recursive: true })
    fs.writeFileSync(path.join(runRoot, "ddl-context.json"), JSON.stringify(CONTEXT))
    fs.writeFileSync(path.join(runRoot, "blueprint.json"), JSON.stringify({ ...BLUEPRINT, status: "confirmed" }))
    host = createHost()
    apply(host, { workspaceRoot: root })
  })

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  it("onto_getTaskInput 读取工作区任务输入", async () => {
    const facts = extractFactBase(CONTEXT)
    const input = buildBlueprintTaskInput(facts, CONTEXT)
    writeTask("run_plugin", "blueprint", "blueprint", 1, input)
    const result = await host.call("onto_getTaskInput", { runId: "run_plugin", taskId: "blueprint" }) as { ok: boolean; data?: { taskType: string; input: { tables: unknown[] } } }
    expect(result.ok).toBe(true)
    expect(result.data?.taskType).toBe("blueprint")
    expect(result.data?.input.tables).toHaveLength(1)
  })

  it("onto_submitBlueprint 校验并落盘合法蓝图；非法蓝图被拒绝且不落盘", async () => {
    const facts = extractFactBase(CONTEXT)
    writeTask("run_plugin", "blueprint", "blueprint", 1, buildBlueprintTaskInput(facts, CONTEXT))
    const bad = { ...BLUEPRINT, tableDispositions: [] }
    const rejected = await host.call("onto_submitBlueprint", { runId: "run_plugin", taskId: "blueprint", payload: bad }) as { ok: boolean; data?: { accepted: boolean; issues: unknown[] } }
    expect(rejected.ok).toBe(true)
    expect(rejected.data?.accepted).toBe(false)
    expect(readOutput("run_plugin", "blueprint")).toBeNull()

    const accepted = await host.call("onto_submitBlueprint", { runId: "run_plugin", taskId: "blueprint", payload: BLUEPRINT }) as { ok: boolean; data?: { accepted: boolean; outputDigest: string } }
    expect(accepted.ok).toBe(true)
    expect(accepted.data?.accepted).toBe(true)
    expect(accepted.data?.outputDigest).toMatch(/^[a-f0-9]{64}$/)
    expect(readOutput<Blueprint>("run_plugin", "blueprint")?.schemaVersion).toBe("blueprint/v2")
  })

  it("onto_submitUnit 拒绝漏列与 manual_confirmed，合法输出落盘", async () => {
    const facts = extractFactBase(CONTEXT)
    const plan = planUnits({ ...BLUEPRINT, status: "confirmed" }, CONTEXT, facts, { runId: "run_plugin" })
    const unit = plan.units[0]
    const taskId = `unit:${unit.unitId}`
    writeTask("run_plugin", taskId, "unit", 1, buildUnitTaskInput(unit.input))
    const valid: UnitOutput = {
      runId: "run_plugin",
      blueprintRevision: 1,
      unitId: unit.unitId,
      entities: [{ code: "order", identityAttributes: ["order_id"] }],
      attributes: [
        {
          entityCode: "order",
          code: "order_id",
          name: "订单ID",
          role: "key",
          semanticType: "identifier",
          required: true,
          definition: "订单唯一标识",
          evidence: [{ type: "ddl_comment", tableAssetId: TABLE_ID, column: "order_id", quote: "订单ID。订单唯一标识" }]
        },
        {
          entityCode: "order",
          code: "order_status",
          name: "订单状态",
          role: "dimension",
          semanticType: "status",
          required: true,
          definition: "订单状态",
          valueDomain: {
            source: "ddl_comment",
            values: [{ code: "delivered", label: "已送达" }, { code: "canceled", label: "已取消", terminal: true }]
          },
          caveats: ["未送达订单的配送时间字段常为 NULL"],
          evidence: [{
            type: "ddl_comment",
            tableAssetId: TABLE_ID,
            column: "order_status",
            quote: "订单状态。取值：delivered（已送达）、canceled（已取消）；未送达订单的配送时间字段常为 NULL"
          }]
        }
      ],
      columnBindings: [
        { tableAssetId: TABLE_ID, column: "order_id", fieldAssetId: `${TABLE_ID}/order_id`, entityCode: "order", attributeCode: "order_id" },
        { tableAssetId: TABLE_ID, column: "order_status", fieldAssetId: `${TABLE_ID}/order_status`, entityCode: "order", attributeCode: "order_status" }
      ],
      ignoredColumns: [],
      relations: [],
      tableEvidence: [],
      blueprintAmendments: [],
      openQuestions: []
    }
    const missingColumn = { ...valid, columnBindings: valid.columnBindings.slice(0, 1) }
    const rejected = await host.call("onto_submitUnit", { runId: "run_plugin", taskId, payload: missingColumn }) as { data?: { accepted: boolean; issues: Array<{ code: string }> } }
    expect(rejected.data?.accepted).toBe(false)
    expect(rejected.data?.issues.some(issue => issue.code === "V2_COLUMN_LEDGER")).toBe(true)

    const manual = JSON.parse(JSON.stringify(valid)) as UnitOutput
    manual.attributes[0].evidence = [{ type: "manual_confirmed", note: "人工确认", confirmedBy: "admin", confirmedAt: new Date().toISOString() }]
    const manualResult = await host.call("onto_submitUnit", { runId: "run_plugin", taskId, payload: manual }) as { data?: { accepted: boolean; issues: Array<{ code: string }> } }
    expect(manualResult.data?.accepted).toBe(false)
    expect(manualResult.data?.issues.some(issue => issue.code === "E_MANUAL_EVIDENCE_FORBIDDEN")).toBe(true)

    const accepted = await host.call("onto_submitUnit", { runId: "run_plugin", taskId, payload: valid }) as { data?: { accepted: boolean } }
    expect(accepted.data?.accepted).toBe(true)
    expect(readOutput<UnitOutput>("run_plugin", taskId)?.unitId).toBe(unit.unitId)
  })
})
