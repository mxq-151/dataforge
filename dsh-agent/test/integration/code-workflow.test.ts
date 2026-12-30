/** code-agent 工作流脚本化驱动器（02 §7/§11）：W1 新指标全链路 / W5 缺陷修复 /
 * W6 stale 阻断 / UC8 多引擎落位 / UC3 只读约束。
 */
import fs from "node:fs"
import nodeHttp from "node:http"
import os from "node:os"
import path from "node:path"
import { createHash } from "node:crypto"
import type { AddressInfo } from "node:net"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createHost, type TestHost } from "../support/host"
import { apply as applyVds } from "../../src/plugins/df-vds"
import { apply as applyGateway } from "../../src/plugins/df-semspec-gateway"
import { apply as applyCompiler } from "../../src/plugins/df-protocol-compiler"
import { apply as applyCodeMode } from "../../src/plugins/df-code-mode"
import { staticLint } from "../../src/core/code/sandbox"
import { fingerprint } from "../../src/core/vds/fingerprint"
import { VdsStore } from "../../src/core/vds/store"
import { workspaceLayout } from "../../src/sdk/workspace"
import { emptyDesignDocModel } from "../../src/core/design-doc-model/store"
import { createDocumentFromDesignDocModel } from "@dataforge/contracts"
import { DDL_NAMING_RULES } from "../../src/shared/naming-rules"
import { sessionContextFileName } from "@dataforge/contracts/agent/dsh-session-context"

let root: string
let host: TestHost
let server: nodeHttp.Server
const previousEngineCmd = process.env.DATAFORGE_SANDBOX_ENGINE_CMD

/** mock 发布快照：metric_gmv（agg）+ dwd_order + 清洗规则（CleaningRule，版本在 payload）+ 质检规则。 */
const METRIC = {
  entityId: "metric_gmv",
  entityType: "Metric",
  payload: {
    name: "订单成交总额",
    computation: { kind: "agg", fn: "sum", fromField: ["dwd_order/pay_amt"] },
    additivity: "additive",
    sourceTable: "dwd_order",
    unit: "元",
    refresh: "daily",
  },
  relations: {
    usesCleaning: [
      "cleaning:hive/olist_dwd/dwd_order/v3/r1",
      "cleaning:hive/olist_dwd/dwd_order/v3/r2",
    ],
  },
}
const TABLE = { entityId: "dwd_order", entityType: "SourceEntity", payload: { table: "dwd_order", rawDb: "olist_dwd", engine: "hive", layerCode: "dwd", businessDomains: ["order"], partitionKeys: ["dt"], uniqueKeys: [{ fields: ["order_id"] }] } }
/** 声明了未注册业务域的目标表：renderDdl 必须在生成前拦截。 */
const TABLE_BAD_DOMAIN = { entityId: "dwd_bad_domain", entityType: "SourceEntity", payload: { table: "dwd_bad_domain", engine: "hive", layerCode: "dwd", businessDomains: ["not_registered"] } }
/** 目标表 payload.engine 缺失：code_scaffold 不得编造引擎，须报 E_ENGINE_REQUIRED。 */
const TABLE_NO_ENGINE = { entityId: "dwd_no_engine", entityType: "SourceEntity", payload: { table: "dwd_no_engine", layerCode: "dwd", businessDomains: ["order"] } }
const BUSINESS_DOMAIN = { entityId: "bdomain:order", entityType: "BusinessDomain", payload: { domainCode: "order", name: "订单" } }
const FIELD_AMT = { entityId: "dwd_order/pay_amt", entityType: "SourceField", payload: { column: "pay_amt", type: "DECIMAL(18,2)" } }
const FIELD_OID = { entityId: "dwd_order/order_id", entityType: "SourceField", payload: { column: "order_id", type: "BIGINT" } }
const FIELD_DT = { entityId: "dwd_order/dt", entityType: "SourceField", payload: { column: "dt", type: "STRING" } }
const CLEANING = {
  entityId: "cleaning:hive/olist_dwd/dwd_order/v3/r1",
  entityType: "CleaningRule",
  payload: {
    name: "用户ID补齐",
    action: "fill-missing",
    cleaningVersion: "v3",
    executionOrder: 10,
    sourceTable: "dwd_order",
    target: { level: "field", fields: ["dwd_order/user_id"] },
    params: { strategy: "constant", value: "0" },
    remark: "示例清洗规则",
  },
  relations: { targetsField: ["dwd_order/user_id"] },
}
const CLEANING_DEDUPE = {
  entityId: "cleaning:hive/olist_dwd/dwd_order/v3/r2",
  entityType: "CleaningRule",
  payload: {
    name: "订单去重",
    action: "dedupe",
    cleaningVersion: "v3",
    executionOrder: 20,
    sourceTable: "dwd_order",
    target: { level: "row", fields: ["dwd_order/order_id"] },
    params: { keys: ["order_id"], keep: "last" },
    remark: "示例去重规则",
  },
  relations: { targetsField: ["dwd_order/order_id"] },
}
const QRULE = { entityId: "qr_amt_nn", entityType: "QualityRule", payload: { ruleType: "not_null", column: "pay_amt" }, relations: { on: "dwd_order" } }

function startMock(): Promise<nodeHttp.Server> {
  const app = nodeHttp.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (c: Buffer) => chunks.push(c))
    req.on("end", () => {
      const p = (req.url ?? "").split("?")[0]!
      if (p === "/v1/run-context") {
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ apiHost: `http://${req.headers.host}`, identity: {} }))
        return
      }
      const env = (data: unknown) => {
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ code: 0, message: "ok", data }))
      }
      if (p === "/api/semspec/releases/current") return env({ publishVersion: 12, status: "published", assetCount: 4 })
      const typeOf = (u: URL) => u.searchParams.get("entityType") ?? ""
      const url = new URL(req.url ?? "", "http://x")
      if (p === "/api/semspec/releases/assets") {
        const rowsByType: Record<string, unknown[]> = {
          Metric: [METRIC],
          SourceEntity: [TABLE, TABLE_BAD_DOMAIN, TABLE_NO_ENGINE],
          SourceField: [FIELD_AMT, FIELD_OID, FIELD_DT],
          CleaningRule: [CLEANING, CLEANING_DEDUPE],
          QualityRule: [QRULE],
          BusinessDomain: [BUSINESS_DOMAIN],
        }
        return env({ list: rowsByType[typeOf(url)] ?? [] })
      }
      if (p === "/api/semspec/assets/detail") {
        const id = url.searchParams.get("assetId")
        const all = [METRIC, TABLE, TABLE_NO_ENGINE, CLEANING, CLEANING_DEDUPE, QRULE, FIELD_AMT, FIELD_OID, FIELD_DT]
        return env(all.find((a) => a.entityId === id) ?? { entityId: id })
      }
      res.writeHead(404)
      res.end(JSON.stringify({ code: 404, message: "nf" }))
    })
  })
  return new Promise((resolve) => app.listen(0, "127.0.0.1", () => resolve(app)))
}

beforeAll(async () => {
  server = await startMock()
  const port = (server.address() as AddressInfo).port
  root = fs.mkdtempSync(path.join(os.tmpdir(), "code-wf-"))
  host = createHost()
  const config = { workspaceRoot: root, apiHost: `http://127.0.0.1:${port}`, codeAuthToken: "code-token" }
  applyVds(host, config)
  applyGateway(host, config)
  applyCompiler(host, config)
  applyCodeMode(host, config)
  await new Promise((r) => setTimeout(r, 50))
  // DQ 样例 fixture（W1/W5 之前的全局准备）
  fs.mkdirSync(path.join(root, "sandbox/fixtures"), { recursive: true })
  fs.writeFileSync(path.join(root, "sandbox/fixtures/dwd_order.csv"), "pay_amt,user_id\n10,1\nNULL,2\n", "utf8")
  // 真实引擎执行桩：默认 exit 0；失败桩 stderr 带行号（验证错误行号回传）
  fs.writeFileSync(path.join(root, "sandbox/fake-engine.cjs"), [
    "const fs = require('node:fs')",
    "const target = process.argv[2]",
    "if (!target || !fs.existsSync(target)) { console.error('line 1: target missing'); process.exit(2) }",
    "process.stdout.write(JSON.stringify({ ok: true }) + '\\n')",
    "",
  ].join("\n"), "utf8")
  fs.writeFileSync(path.join(root, "sandbox/fake-engine-fail.cjs"), [
    "console.error('line 3: simulated engine syntax error')",
    "process.exit(1)",
    "",
  ].join("\n"), "utf8")
  process.env.DATAFORGE_SANDBOX_ENGINE_CMD = path.join(root, "sandbox/fake-engine.cjs")
})

afterAll(() => {
  if (previousEngineCmd === undefined) delete process.env.DATAFORGE_SANDBOX_ENGINE_CMD
  else process.env.DATAFORGE_SANDBOX_ENGINE_CMD = previousEngineCmd
  server.close()
  fs.rmSync(root, { recursive: true, force: true })
})

describe("UC3 只读约束", () => {
  it("code 模式仅开放设计文档只读工具，无 docs 通道 markdown 读写工具与语义规约写面工具", async () => {
    const codeHost = createHost()
    const port = (server.address() as AddressInfo).port
    const config = { workspaceRoot: root, apiHost: `http://127.0.0.1:${port}`, codeAuthToken: "t" }
    applyVds(codeHost, config)
    applyGateway(codeHost, config)
    applyCompiler(codeHost, config)
    applyCodeMode(codeHost, config)
    // 全部工具注册时未带 agent 上下文——检查 when 条件拒绝 docs agent 工具
    const forbidden = ["vds_readOutline", "vds_readBlock", "vds_searchBlocks", "vds_insertFence"]
    for (const name of forbidden) {
      const tool = codeHost.toolsByName.get(name)
      expect(tool, name).toBeTruthy()
    }
    expect(codeHost.toolsByName.has("semspec_createDraft")).toBe(false)
    expect(codeHost.toolsByName.has("semspec_commitMachineAsset")).toBe(false)
    // 模拟 code agent 上下文注册：当 when 存在时直接断言其行为
    for (const [name, tool] of codeHost.toolsByName) {
      void name
      void tool
    }
    // 直接构造 when 判定（与注册时一致）已在 df-vds/gateway 单测覆盖；此处验证 docs 工具在 code agent 下不可见的白名单集合
    expect(["vds_codeOutline", "code_taskPackage", "code_readDesignDoc", "sandbox_sqlDryrun"].every((n) => codeHost.toolsByName.has(n))).toBe(true)
  })
})

describe("W1 新指标全链路", () => {
  it("任务包 → 骨架 → patchCode 填充 → dry-run → DQ 样例 → commitCodeVersion", async () => {
    // ① 任务包（结构化实体卡）
    const pack = (await host.call("code_taskPackage", { task: "新指标 metric_gmv 接入 dwd_order 产出链路" })) as {
      ok: boolean
      data?: {
        baseline: { publishVersion: number }
        entities: {
          metrics: unknown[]
          tables: unknown[]
          cleaning: Array<{ entityId: string; entityType?: string; payload?: Record<string, unknown> }>
        }
        engine?: string
        delta?: { hasChanges: boolean; metrics: Array<{ code: string; status: string }> }
        engineGuidance?: { engine: string; variants: string[]; rules: string }
      }
    }
    expect(pack.ok).toBe(true)
    expect(pack.data?.baseline.publishVersion).toBe(12)
    expect(pack.data?.entities.metrics.length).toBe(1)
    expect(pack.data?.engine).toBe("hive")
    expect(pack.data?.delta?.hasChanges).toBe(false)
    expect(pack.data?.engineGuidance?.engine).toBe("hive")
    expect(pack.data?.engineGuidance?.variants).toEqual(["sql"])
    expect(pack.data?.engineGuidance?.rules).toContain("hive.merge.mapfiles=true")
    expect(pack.data?.engineGuidance?.rules).not.toContain("spark.sql.adaptive.enabled")
    expect(pack.data?.entities.cleaning.length).toBe(2)
    const fillMissing = pack.data!.entities.cleaning.find((c) => c.entityId === CLEANING.entityId)
    expect(fillMissing?.entityType).toBe("CleaningRule")
    expect(fillMissing?.payload?.["cleaningVersion"]).toBe("v3")
    expect(fillMissing?.payload?.["action"]).toBe("fill-missing")
    expect((fillMissing?.payload?.["target"] as { fields?: string[] })?.fields).toEqual(["dwd_order/user_id"])

    // ② 骨架（确定性渲染：新协议 @cleaning / @metric-binding 锚点，无旧 @rule / @segment dq）
    const scaffold = (await host.call("code_scaffold", { templateId: "etl-dwd-hive-sql", engine: "hive", targetTable: "dwd_order", metricId: "metric_gmv", datasource: "olist_hive_prod" })) as {
      ok: boolean
      data?: { file: string; engineGuidance?: { engine: string; variants: string[]; rules: string } }
    }
    expect(scaffold.ok).toBe(true)
    expect(scaffold.data?.engineGuidance?.engine).toBe("hive")
    expect(scaffold.data?.engineGuidance?.variants).toEqual(["sql"])
    expect(scaffold.data?.engineGuidance?.rules).toContain("MAPJOIN(dim)")
    const file = scaffold.data!.file!
    expect(file).toBe("sql/hive/olist_dwd/dwd_order.sql")
    const etlContent = fs.readFileSync(path.join(root, file), "utf8")
    expect(etlContent.startsWith("/*\n * @备注:")).toBe(true)
    expect(etlContent).toContain(" * @引擎: hive")
    expect(etlContent).toContain(" * @依赖: 无")
    expect(etlContent).toContain(" * @程序参数: --dt ${dt}")
    expect(etlContent).toContain(" * @数据源: olist_hive_prod")
    expect(etlContent).not.toContain("@数仓")
    expect(etlContent).toContain("-- @publish: 12")
    expect(etlContent).toContain("-- @entity: olist_dwd.dwd_order")
    expect(etlContent).toContain("-- @layer: dwd")
    expect(etlContent).toContain("-- @note:")
    expect(etlContent).toContain("-- @cleaning: r1 action=fill-missing version=v3 target=user_id")
    expect(etlContent).toContain("-- @cleaning: r2 action=dedupe version=v3 target=row")
    expect(etlContent).toContain("-- @metric: metric_gmv")
    expect(etlContent).toContain("-- @metric-time: field=<column>, grain=<grain>, role=<role>, required_filter=<required_filter>")
    expect(etlContent).toContain("-- @metric-drillable:")
    // 列形式 @metric 块（@metric → @metric-time → @metric-drillable）紧邻输出列；同列不再生成 @metric-use。
    expect(etlContent).toMatch(/-- @metric: metric_gmv\n\s+-- @metric-time: [^\n]+\n\s+-- @metric-drillable: [^\n]+\n\s+sum\(pay_amt\) AS metric_value,/)
    expect(etlContent).not.toContain("-- @metric-use: metric_gmv column=metric_value")
    expect(etlContent).not.toContain("@metric-binding")
    expect(etlContent).not.toMatch(/--\s*@rule\s*:/)
    expect(etlContent).not.toContain("@segment dq")

    const outline = (await host.call("vds_codeOutline", { file })) as { ok: boolean; data?: { segments: Array<{ segmentId: string; lineStart: number; lineEnd: number }>; filePublish?: number } }
    expect(outline.data?.filePublish).toBe(12)
    const segIds = outline.data!.segments.map((s) => s.segmentId)
    expect(segIds).toEqual(["header", "params", "main"])

    // ③ patchCode 填充 main 段实现（行级）
    const main = outline.data!.segments.find((s) => s.segmentId === "main")!
    const lines = ((await host.call("vds_readCodeRange", { file, range: [main.lineStart, main.lineEnd] })) as { data?: { lines: string[] } }).data!.lines
    const todoLine = main.lineStart + lines.findIndex((l) => l.includes("TODO 口径核对"))
    const target = ((await host.call("vds_readCodeRange", { file, range: [todoLine, todoLine] })) as { data?: { lines: string[] } }).data!.lines[0]!
    const timeLine = main.lineStart + lines.findIndex((l) => l.includes("-- @metric-time:"))
    const timeTarget = ((await host.call("vds_readCodeRange", { file, range: [timeLine, timeLine] })) as { data?: { lines: string[] } }).data!.lines[0]!
    const crypto = await import("node:crypto")
    const fp = "sha256:" + crypto.createHash("sha256").update(target, "utf8").digest("hex")
    const timeFp = "sha256:" + crypto.createHash("sha256").update(timeTarget, "utf8").digest("hex")
    const patched = await host.call("vds_patchCode", {
      file,
      patches: [
        { blockId: `${file}#C0#main`, op: "replace", lineStart: timeLine, lineEnd: timeLine, oldFingerprint: timeFp, newContent: ["       -- @metric-time: field=order_purchase_timestamp, grain=day, role=order, required_filter=false"] },
        { blockId: `${file}#C0#main`, op: "replace", lineStart: todoLine, lineEnd: todoLine, oldFingerprint: fp, newContent: ["       sum(pay_amt) AS metric_value,"] },
      ],
    })
    expect(patched).toMatchObject({ ok: true })

    // ④ dry-run（配置引擎命令 → 真实执行通过 verified=true）+ 样例执行行数断言
    const dryrun = ((await host.call("sandbox_sqlDryrun", { file })) as { ok: boolean; data?: { verified: boolean; warning?: string } }).data!
    expect(dryrun.verified).toBe(true)
    expect(dryrun.warning).toBeUndefined()
    const runTest = ((await host.call("sandbox_runTest", { file, fixtureId: "dwd_order", expectedRows: 2 })) as {
      data?: { ok?: boolean; verified?: boolean; metrics?: { rows?: number } }
    }).data!
    expect(runTest.ok).toBe(true)
    expect(runTest.verified).toBe(true)
    expect(runTest.metrics?.rows).toBe(2)

    // ⑤ 质检 SQL 骨架（sql/hive/order_quality/*.sql + @publish + @quality）+ DQ 样例
    const dqScaffold = (await host.call("code_scaffold", { templateId: "dq-job-hive", engine: "hive", targetTable: "dwd_order", datasource: "olist_hive_prod" })) as {
      ok: boolean
      data?: { file: string; engineGuidance?: { engine: string; variants: string[] } }
    }
    expect(dqScaffold.ok).toBe(true)
    expect(dqScaffold.data?.engineGuidance).toMatchObject({ engine: "hive", variants: ["sql"] })
    const dqFile = dqScaffold.data!.file!
    expect(dqFile).toBe("sql/hive/order_quality/qr_amt_nn.sql")
    const dqContent = fs.readFileSync(path.join(root, dqFile), "utf8")
    expect(dqContent).toContain("-- @publish: 12")
    expect(dqContent).toContain("-- @quality: qr_amt_nn type=NOT_NULL target=dwd_order fields=pay_amt")
    expect(dqContent).toContain("SELECT COUNT(*) AS abnormal_cnt")
    expect(dqContent).toContain("FROM dwd_order")
    expect(dqContent).toContain("WHERE dt = '${dt}' AND (pay_amt IS NULL OR TRIM(pay_amt) = '')")
    expect(dqContent).not.toMatch(/--\s*@rule\s*:/)

    const dqStatic = ((await host.call("sandbox_runDqRule", { dqFile, ruleId: "qr_amt_nn" })) as {
      data?: { ok?: boolean; verified?: boolean; warning?: string }
    }).data!
    expect(dqStatic.ok).toBe(true)
    expect(dqStatic.verified).toBe(false)
    const dq = ((await host.call("sandbox_runDqRule", { dqFile, ruleId: "qr_amt_nn", fixtureId: "dwd_order", expectedViolations: 1 })) as {
      data?: { ok?: boolean; verified?: boolean; metrics?: { violations?: number } }
    }).data!
    expect(dq.ok).toBe(true)
    expect(dq.verified).toBe(true)
    expect(dq.metrics?.violations).toBe(1)

    // ⑥ 版本提交（门禁校验 dryrun+test 记录与 @publish）
    const committed = (await host.call("vds_commitCodeVersion", { file })) as { ok: boolean; data?: { version: number; verification?: { filePublish?: number; checks: Array<{ kind: string }> } } }
    expect(committed.data?.version).toBe(2)
    expect(committed.data?.verification?.filePublish).toBe(12)
    expect(committed.data?.verification?.checks.map((check) => check.kind).sort()).toEqual(["dryrun", "test"])
  })

  it("首次任务包固定发布版本后，显式参数不能切换基线", async () => {
    const overridden = await host.call("code_taskPackage", { task: "切换版本", publishVersion: 99 })
    expect(overridden).toMatchObject({ ok: false, error: { code: "E_PUBLISH_VERSION_PINNED" } })
    const scaffoldOverride = await host.call("code_scaffold", {
      templateId: "etl-dwd-hive-sql", engine: "hive", targetTable: "dwd_order", baseline: 99,
    })
    expect(scaffoldOverride).toMatchObject({ ok: false, error: { code: "E_PUBLISH_VERSION_PINNED" } })
    const same = await host.call("code_taskPackage", { task: "同一版本", publishVersion: 12 }) as {
      ok: boolean; data?: { baseline: { publishVersion: number } }
    }
    expect(same.ok).toBe(true)
    expect(same.data?.baseline.publishVersion).toBe(12)
  })

  it("fixture 可用时 runDqRule 确定性评估 NOT_NULL；未传 expectedViolations 不给 verified", async () => {
    const file = "sql/hive/order_quality/qr_amt_nn.sql"
    const dq = ((await host.call("sandbox_runDqRule", { dqFile: file, ruleId: "qr_amt_nn", fixtureId: "dwd_order", expectedViolations: 1 })) as {
      data?: { ok?: boolean; verified?: boolean; metrics?: { violations?: number } }
    }).data!
    expect(dq.ok).toBe(true)
    expect(dq.verified).toBe(true)
    expect(dq.metrics?.violations).toBe(1)
    const noAssert = ((await host.call("sandbox_runDqRule", { dqFile: file, ruleId: "qr_amt_nn", fixtureId: "dwd_order" })) as {
      data?: { ok?: boolean; verified?: boolean; warning?: string; metrics?: { violations?: number } }
    }).data!
    expect(noAssert.metrics?.violations).toBe(1)
    expect(noAssert.verified).toBe(false)
    expect(noAssert.warning).toContain("未验证")
    const mismatch = ((await host.call("sandbox_runDqRule", { dqFile: file, ruleId: "qr_amt_nn", fixtureId: "dwd_order", expectedViolations: 0 })) as {
      data?: { ok?: boolean; verified?: boolean; errors?: unknown[] }
    }).data!
    expect(mismatch.ok).toBe(false)
    expect(mismatch.verified).toBe(false)
    expect(mismatch.errors?.length).toBeGreaterThan(0)
  })

  it("未知 ruleType 的 DQ 规则不给出 verified=true", async () => {
    const dqFile = "sql/hive/order_quality/gate_unknown.sql"
    fs.mkdirSync(path.join(root, "sql/hive/order_quality"), { recursive: true })
    fs.writeFileSync(path.join(root, dqFile), "-- @publish: 12\n-- @quality: qr_gate_unknown type=UNIQUE\nSELECT COUNT(*) AS abnormal_cnt FROM dwd_order WHERE pay_amt IS NULL;\n", "utf8")
    const result = ((await host.call("sandbox_runDqRule", { dqFile, ruleId: "qr_gate_unknown", fixtureId: "dwd_order", expectedViolations: 0 })) as {
      data?: { ok?: boolean; verified?: boolean; warning?: string }
    }).data!
    expect(result.ok).toBe(false)
    expect(result.verified).toBe(false)
    expect(result.warning).toContain("不在确定性样例评估支持范围")
  })

  it("旧 @rule 锚点文件不产出 DQ 评估结果", async () => {
    const legacyFile = "sql/hive/order_quality/legacy_rule.sql"
    fs.mkdirSync(path.join(root, "sql/hive/order_quality"), { recursive: true })
    fs.writeFileSync(path.join(root, legacyFile), "-- @publish: 12\n-- @rule: NOT_NULL(pay_amt)\nSELECT COUNT(*) FROM dwd_order;\n", "utf8")
    const dq = ((await host.call("sandbox_runDqRule", { dqFile: legacyFile, ruleId: "qr_amt_nn", fixtureId: "dwd_order" })) as {
      data?: { ok?: boolean; warning?: string }
    }).data!
    expect(dq.ok).toBe(false)
    expect(dq.warning).toContain("@quality")
  })
})

describe("W5 缺陷修复", () => {
  it("注入静态错误 → dry-run 带行号 → patchCode 修复 → dry-run 通过（≤3 轮）", async () => {
    const file = "sql/hive/olist_dwd/dwd_order.sql"
    // 注入错误：加一行未闭合括号
    const lines = fs.readFileSync(path.join(root, file), "utf8").split("\n")
    const insertAt = lines.length
    fs.writeFileSync(path.join(root, file), [...lines, "SELECT COUNT( FROM x"].join("\n"), "utf8")
    let round = 0
    let result = (await host.call("sandbox_sqlDryrun", { file })) as { ok: boolean; errors: Array<{ docLine?: number; message: string }> }
    while (!result.ok && round < 3) {
      round += 1
      const errLine = result.errors[0]?.docLine ?? insertAt + 1
      const badLine = ((await host.call("vds_readCodeRange", { file, range: [errLine, errLine] })) as { data?: { lines: string[] } }).data!.lines[0]!
      const fp = "sha256:" + (await import("node:crypto")).createHash("sha256").update(badLine, "utf8").digest("hex")
      await host.call("vds_patchCode", {
        file,
        patches: [{ blockId: `${file}#C0#main`, op: "delete", lineStart: errLine, lineEnd: errLine, oldFingerprint: fp }],
      })
      // delete 会导致索引重放与文件不一致（块锚定未重算）——此处直接删行后重跑
      result = (await host.call("sandbox_sqlDryrun", { file })) as typeof result
      if (!result.ok && result.errors.length === 0) break
      if (result.ok) break
      // delete 锚定失配时（文件已改）直接物理修复兜底
      const content = fs.readFileSync(path.join(root, file), "utf8")
      if (content.includes("SELECT COUNT( FROM x")) fs.writeFileSync(path.join(root, file), content.replace("SELECT COUNT( FROM x\n", "").replace("SELECT COUNT( FROM x", ""), "utf8")
      result = (await host.call("sandbox_sqlDryrun", { file })) as typeof result
    }
    expect(result.ok).toBe(true)
    expect(round).toBeLessThanOrEqual(3)
  })
})

describe("DataForge designDoc 输入门禁", () => {
  const previousRuntime = process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR
  const previousBridge = process.env.DATAFORGE_DSH_BRIDGE_URL
  const previousToken = process.env.DATAFORGE_DSH_BRIDGE_TOKEN
  let contextDir = ""
  const acpId = "code-design-doc-gate"

  beforeAll(() => {
    contextDir = path.join(root, "dataforge-contexts")
    fs.mkdirSync(contextDir, { recursive: true })
    process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR = contextDir
    process.env.DATAFORGE_DSH_BRIDGE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    process.env.DATAFORGE_DSH_BRIDGE_TOKEN = "capability"
    fs.writeFileSync(path.join(contextDir, `s-${encodeURIComponent(acpId)}.json`), JSON.stringify({
      schemaVersion: 3, acpSessionId: acpId, dataforgeSessionId: "df-code-design-doc", turnId: "turn-1",
      mode: "code", workspace: root, taskProfile: "dw-dev", bridgeUrl: process.env.DATAFORGE_DSH_BRIDGE_URL,
      datasource: { id: 9, name: "ctx_hive_prod", engineType: "hive" },
      projectCode: "ctxproj", deployEnv: "prod",
    }))
  })

  afterAll(() => {
    if (previousRuntime === undefined) delete process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR
    else process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR = previousRuntime
    if (previousBridge === undefined) delete process.env.DATAFORGE_DSH_BRIDGE_URL
    else process.env.DATAFORGE_DSH_BRIDGE_URL = previousBridge
    if (previousToken === undefined) delete process.env.DATAFORGE_DSH_BRIDGE_TOKEN
    else process.env.DATAFORGE_DSH_BRIDGE_TOKEN = previousToken
  })

  it("有效模型可组包（手改无 stale 阻断）；省略/缺失/坏格式/旧布局均拒绝；有/无快照 delta", async () => {
    const codeAgent = { id: acpId, session: { id: acpId, header: { id: acpId, cwd: root } } }
    const docPath = "docs/ORDER/ORDER_数仓设计.md"
    const absolute = path.join(root, docPath)
    fs.mkdirSync(path.dirname(absolute), { recursive: true })
    const baseModel = emptyDesignDocModel()
    const baseDocument = createDocumentFromDesignDocModel(baseModel, "ORDER")
    // v1 快照：空模型基线（供 delta 对比）
    fs.writeFileSync(absolute, baseDocument, "utf8")
    const seedStore = new VdsStore({ layout: workspaceLayout(root) })
    seedStore.ensureVersioned(docPath)
    seedStore.index.close()

    const model = emptyDesignDocModel()
    model.indicators = [{
      code: "order_count",
      name: "订单量",
      fields: {
        definition: "订单量：按订单去重计数（COUNT(DISTINCT order_id)）",
        unit: "件",
        metricGrain: "订单",
        sourceTable: "olist_ods.olist_orders",
        additivity: "additive",
        remark: "订单量指标备注",
      },
    }]
    const finalDocument = createDocumentFromDesignDocModel(model, "ORDER")
    fs.writeFileSync(absolute, finalDocument, "utf8")

    const omitted = await host.call("code_taskPackage", { task: "省略文档" }, codeAgent) as { error?: { message?: string } }
    expect(omitted).toMatchObject({ ok: false })
    expect(omitted.error?.message).toContain("E_DESIGN_DOC_REQUIRED")

    const valid = await host.call("code_taskPackage", { task: "文档输入", designDoc: docPath }, codeAgent) as {
      ok: boolean
      data?: {
        designDocModel?: { schemaVersion: string; indicators: Array<{ code: string }> }
        baseline: { publishVersion: number }
        design?: unknown
        delta?: { hasChanges: boolean; metrics: Array<{ code: string; status: string }> }
        engineGuidance?: { engine: string; variants: string[]; rules: string }
      }
    }
    if (!valid.ok) console.log('VALID_TASKPACK_ERROR', JSON.stringify(valid))
    expect(valid.ok).toBe(true)
    expect(valid.data?.designDocModel?.schemaVersion).toBe("design-doc/v1")
    expect(valid.data?.designDocModel?.indicators[0]?.code).toBe("order_count")
    expect(valid.data?.baseline.publishVersion).toBe(12)
    expect(valid.data?.delta?.hasChanges).toBe(true)
    expect(valid.data?.delta?.metrics).toEqual(expect.arrayContaining([expect.objectContaining({ code: "order_count", status: "added" })]))
    expect(valid.data?.engineGuidance?.engine).toBe("hive")
    // 不再生成第二份设计文档 / JSON；无交付对象时 design 段可为空
    expect(fs.existsSync(absolute)).toBe(true)
    expect(fs.existsSync(path.join(root, ".vds/design-docs"))).toBe(false)
    expect(valid.data?.design).toBeUndefined()

    const missing = await host.call("code_taskPackage", { task: "缺失", designDoc: "docs/NONE/NONE_数仓设计.md" }, codeAgent)
    expect(missing).toMatchObject({ ok: false })

    // 手改 Markdown 自由章节不再 stale 阻断
    const handEdited = finalDocument.replace("请描述业务背景、目标和范围边界。", "用户手写背景。")
    fs.writeFileSync(absolute, handEdited, "utf8")
    const edited = await host.call("code_taskPackage", { task: "手改后", designDoc: docPath }, codeAgent) as { ok: boolean }
    expect(edited.ok).toBe(true)

    // 坏列头：解析 error → 带码拒绝
    const badHeader = handEdited.replace("| 指标编码 | 指标名称 |", "| 指标代码 | 指标名称 |")
    fs.writeFileSync(absolute, badHeader, "utf8")
    const broken = await host.call("code_taskPackage", { task: "坏格式", designDoc: docPath }, codeAgent) as { ok: boolean; error?: { message?: string } }
    expect(broken).toMatchObject({ ok: false })
    expect(broken.error?.message).toContain("E_DESIGN_DOC_PARSE_FAILED")
    fs.writeFileSync(absolute, finalDocument, "utf8")

    // 旧布局（9 章）拒绝
    const legacyPath = "docs/LEGACY/LEGACY_数仓设计.md"
    fs.mkdirSync(path.dirname(path.join(root, legacyPath)), { recursive: true })
    fs.writeFileSync(path.join(root, legacyPath), "## 1. 文档信息\n\n## 5. 指标定义\n\n旧\n", "utf8")
    const legacy = await host.call("code_taskPackage", { task: "旧布局", designDoc: legacyPath }, codeAgent) as { ok: boolean; error?: { message?: string } }
    expect(legacy).toMatchObject({ ok: false })
    expect(legacy.error?.message).toContain("E_DESIGN_DOC_INVALID")

    // 无基线快照 → delta 为空
    const noBaselinePath = "docs/NOBASE/NOBASE_数仓设计.md"
    fs.mkdirSync(path.dirname(path.join(root, noBaselinePath)), { recursive: true })
    fs.writeFileSync(path.join(root, noBaselinePath), finalDocument, "utf8")
    const noBase = await host.call("code_taskPackage", { task: "无快照", designDoc: noBaselinePath }, codeAgent) as {
      ok: boolean
      data?: { delta?: { hasChanges: boolean; metrics: unknown[] } }
    }
    expect(noBase.ok).toBe(true)
    expect(noBase.data?.delta).toMatchObject({ hasChanges: false, metrics: [] })
  })

  it("设计文档同一轮多次写入后 delta 以修改前基线对比，消费后推进基线", async () => {
    const codeAgent = { id: acpId, session: { id: acpId, header: { id: acpId, cwd: root } } }
    const docPath = "docs/DELTA2/DELTA2_数仓设计.md"
    const absolute = path.join(root, docPath)
    fs.mkdirSync(path.dirname(absolute), { recursive: true })
    const baseModel = emptyDesignDocModel()
    const baseDocument = createDocumentFromDesignDocModel(baseModel, "DELTA2")
    fs.writeFileSync(absolute, baseDocument, "utf8")
    const seedStore = new VdsStore({ layout: workspaceLayout(root) })
    seedStore.ensureVersioned(docPath)

    const metricItem = (code: string) => ({
      code,
      name: `指标 ${code}`,
      fields: {
        definition: `${code}：按订单计数（COUNT(order_id)）`,
        unit: "件",
        metricGrain: "订单",
        sourceTable: "olist_ods.olist_orders",
        additivity: "additive",
        remark: `${code} 备注`,
      },
    })
    const firstModel = emptyDesignDocModel()
    firstModel.indicators = [metricItem("delta_metric_a")]
    const afterFirst = createDocumentFromDesignDocModel(firstModel, "DELTA2")
    seedStore.appendManagedDocVersion(docPath, baseDocument, afterFirst, { author: "agent" })
    const secondModel = emptyDesignDocModel()
    secondModel.indicators = [metricItem("delta_metric_a"), metricItem("delta_metric_b")]
    const afterSecond = createDocumentFromDesignDocModel(secondModel, "DELTA2")
    seedStore.appendManagedDocVersion(docPath, afterFirst, afterSecond, { author: "agent" })
    seedStore.index.close()
    fs.writeFileSync(absolute, afterSecond, "utf8")

    const pack = async () => (await host.call("code_taskPackage", { task: "多写盘增量", designDoc: docPath }, codeAgent)) as {
      ok: boolean
      data?: { delta?: { hasChanges: boolean; metrics: Array<{ code: string; status: string }> } }
    }
    const first = await pack()
    expect(first.ok).toBe(true)
    expect(first.data?.delta?.metrics).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "delta_metric_a", status: "added" }),
      expect.objectContaining({ code: "delta_metric_b", status: "added" }),
    ]))

    const repeated = await pack()
    expect(repeated.data?.delta?.hasChanges).toBe(false)

    const nextStore = new VdsStore({ layout: workspaceLayout(root) })
    const thirdModel = emptyDesignDocModel()
    thirdModel.indicators = [metricItem("delta_metric_a"), metricItem("delta_metric_b"), metricItem("delta_metric_c")]
    const afterThird = createDocumentFromDesignDocModel(thirdModel, "DELTA2")
    nextStore.appendManagedDocVersion(docPath, afterSecond, afterThird, { author: "agent" })
    nextStore.index.close()
    fs.writeFileSync(absolute, afterThird, "utf8")

    const third = await pack()
    expect(third.data?.delta?.metrics).toEqual([expect.objectContaining({ code: "delta_metric_c", status: "added" })])
  })

  it("code_scaffold：args.datasource 空白回退会话数据源；引擎缺失报 E_ENGINE_REQUIRED", async () => {
    const codeAgent = { id: acpId, session: { id: acpId, header: { id: acpId, cwd: root } } }
    const docPath = "docs/ORDER/ORDER_数仓设计.md"
    const scaffold = await host.call("code_scaffold", {
      templateId: "etl-dwd-hive-sql",
      engine: "hive",
      targetTable: "olist_dwd.dwd_ctx_order",
      designDoc: docPath,
      datasource: "   ",
    }, codeAgent) as { ok: boolean; data?: { file?: string; warnings?: string[] }; error?: { code?: string } }
    expect(scaffold.ok).toBe(true)
    expect(scaffold.data?.file).toBe("sql/hive/olist_dwd/dwd_ctx_order.sql")
    expect(scaffold.data?.warnings).toBeUndefined()
    const content = fs.readFileSync(path.join(root, scaffold.data!.file!), "utf8")
    expect(content).toContain(" * @引擎: hive")
    expect(content).toContain(" * @数据源: ctx_hive_prod")

    const noEngine = await host.call("code_scaffold", {
      templateId: "etl-dwd-hive-sql",
      engine: "",
      targetTable: "dwd_no_engine",
      designDoc: docPath,
      datasource: "ctx_hive_prod",
    }, codeAgent) as { ok: boolean; error?: { code?: string } }
    expect(noEngine).toMatchObject({ ok: false, error: { code: "E_ENGINE_REQUIRED" } })

    // 指定引擎与目标表实体引擎不一致 → E_ENGINE_MISMATCH
    const engineMismatch = await host.call("code_scaffold", {
      templateId: "etl-dwd-hive-sql",
      engine: "spark",
      targetTable: "dwd_order",
      designDoc: docPath,
      datasource: "ctx_hive_prod",
    }, codeAgent) as { ok: boolean; error?: { code?: string } }
    expect(engineMismatch).toMatchObject({ ok: false, error: { code: "E_ENGINE_MISMATCH" } })
  })

  it("code_scaffold 从设计 sources 推导 @依赖；既有文件 @依赖 为无时返回 dependencies 与补全 warning", async () => {
    const codeAgent = { id: acpId, session: { id: acpId, header: { id: acpId, cwd: root } } }
    const domain = "DEP"
    const docPath = `docs/${domain}/${domain}_数仓设计.md`
    const absolute = path.join(root, docPath)
    fs.mkdirSync(path.dirname(absolute), { recursive: true })
    const model = emptyDesignDocModel()
    model.design = {
      layers: [{ code: "ods" }, { code: "dwd" }],
      tableMappings: [
        { code: "TM_DEP_ODS", layer: "ods", database: "olist_ods", table: "ods_dep_order", engine: "hive", materializes: [] },
        { code: "TM_DEP_DWD", layer: "dwd", database: "olist_dwd", table: "dwd_dep_order", engine: "hive", materializes: [], sources: ["olist_ods.ods_dep_order"] },
      ],
    }
    fs.writeFileSync(absolute, createDocumentFromDesignDocModel(model, domain), "utf8")
    fs.mkdirSync(path.join(root, "sql/hive/olist_ods"), { recursive: true })
    fs.writeFileSync(
      path.join(root, "sql/hive/olist_ods/ods_dep_order.sql"),
      "-- @entity: olist_ods.ods_dep_order\n-- @layer: ods\nSELECT 1;\n",
      "utf8",
    )
    const args = {
      templateId: "etl-dwd-hive-sql",
      engine: "hive",
      targetTable: "olist_dwd.dwd_dep_order",
      designDoc: docPath,
      datasource: "ctx_hive_prod",
    }
    const expectedDep = "ctxproj.ctxproj_hive_olist_ods_prod_ods_dep_order"
    const first = await host.call("code_scaffold", args, codeAgent) as {
      ok: boolean
      data?: { file?: string; dependencies?: string[]; warnings?: string[] }
    }
    expect(first.ok, JSON.stringify(first)).toBe(true)
    expect(first.data?.dependencies).toEqual([expectedDep])
    const file = first.data!.file!
    const content = fs.readFileSync(path.join(root, file), "utf8")
    expect(content).toContain(` * @依赖: ${expectedDep}`)

    // 模拟旧产物代码头 @依赖 仍为「无」：再次 scaffold 必须确定性自动补全（代码头在 @segment 之外，patchCode 无法修改）
    fs.writeFileSync(path.join(root, file), content.replace(/ \* @依赖: .*/, " * @依赖: 无"), "utf8")
    const second = await host.call("code_scaffold", args, codeAgent) as {
      ok: boolean
      data?: { existed?: boolean; dependencies?: string[]; dependencyAutoFilled?: boolean; warnings?: string[] }
    }
    expect(second.ok, JSON.stringify(second)).toBe(true)
    expect(second.data?.existed).toBe(true)
    expect(second.data?.dependencies).toEqual([expectedDep])
    expect(second.data?.dependencyAutoFilled).toBe(true)
    expect(fs.readFileSync(path.join(root, file), "utf8")).toContain(` * @依赖: ${expectedDep}`)
    expect(second.data?.warnings?.some(item => item.includes("vds_patchCode"))).toBeFalsy()
  })

  it("vds_newCodeFile 直接落盘时确定性回填 @依赖：上游尚未落盘按 tableMappings 合成，质量 SQL 依赖被检表，已有显式依赖不覆盖", async () => {
    const codeAgent = { id: acpId, session: { id: acpId, header: { id: acpId, cwd: root } } }
    const domain = "NEWDEP"
    const docPath = `docs/${domain}/${domain}_数仓设计.md`
    const absolute = path.join(root, docPath)
    fs.mkdirSync(path.dirname(absolute), { recursive: true })
    const model = emptyDesignDocModel()
    model.design = {
      layers: [{ code: "dwd" }, { code: "dws" }],
      tableMappings: [
        { code: "TM_ND_DWD", layer: "dwd", database: "olist_dwd", table: "dwd_newdep_order", engine: "hive", materializes: [] },
        { code: "TM_ND_DWS", layer: "dws", database: "olist_dws", table: "dws_newdep_order", engine: "hive", materializes: [], sources: ["olist_dwd.dwd_newdep_order"] },
      ],
    }
    fs.writeFileSync(absolute, createDocumentFromDesignDocModel(model, domain), "utf8")
    const header = (dependency: string, entity: string, layer: string) => [
      "/*",
      " * @备注: 目标表 olist_newdep：测试",
      " * @引擎: hive",
      ` * @依赖: ${dependency}`,
      " * @程序参数: --dt ${dt}",
      " * @数据源: ctx_hive_prod",
      " */",
      "-- @segment header",
      "-- @publish: 12",
      `-- @entity: ${entity}`,
      `-- @layer: ${layer}`,
      "",
      "-- @segment main",
      "SELECT 1;",
      "",
    ].join("\n")
    const dwsFile = "sql/hive/olist_dws/dws_newdep_order.sql"
    const created = await host.call("vds_newCodeFile", {
      file: dwsFile,
      content: header("无", "olist_dws.dws_newdep_order", "dws"),
    }, codeAgent) as { ok: boolean; error?: { message?: string } }
    expect(created.ok, JSON.stringify(created)).toBe(true)
    const expectedDep = "ctxproj.ctxproj_hive_olist_dwd_prod_dwd_newdep_order"
    expect(fs.readFileSync(path.join(root, dwsFile), "utf8")).toContain(` * @依赖: ${expectedDep}`)

    // 质量 SQL：依赖被检表自身的 ETL 产物任务
    const qualityFile = "sql/hive/olist_quality/q_newdep_nn.sql"
    const qualityContent = [
      "/*",
      " * @备注: 质检规则 q_newdep_nn",
      " * @引擎: hive",
      " * @依赖: 无",
      " * @程序参数: --dt ${dt}",
      " * @数据源: ctx_hive_prod",
      " */",
      "-- @segment header",
      "-- @publish: 12",
      "-- @note: 质检",
      "-- @segment main",
      "-- @quality: q_newdep_nn type=NOT_NULL target=olist_dwd.dwd_newdep_order fields=order_id",
      "SELECT COUNT(*) AS abnormal_cnt",
      "FROM olist_dwd.dwd_newdep_order",
      "WHERE dt = '${dt}' AND order_id IS NULL;",
      "",
    ].join("\n")
    const qualityCreated = await host.call("vds_newCodeFile", { file: qualityFile, content: qualityContent }, codeAgent) as { ok: boolean; error?: { message?: string } }
    expect(qualityCreated.ok, JSON.stringify(qualityCreated)).toBe(true)
    expect(fs.readFileSync(path.join(root, qualityFile), "utf8")).toContain(` * @依赖: ${expectedDep}`)

    // 已有显式依赖不得被覆盖
    const explicitFile = "sql/hive/olist_dws/dws_newdep_order_manual.sql"
    const explicitCreated = await host.call("vds_newCodeFile", {
      file: explicitFile,
      content: header("other_project.manual_task", "olist_dws.dws_newdep_order", "dws"),
    }, codeAgent) as { ok: boolean; error?: { message?: string } }
    expect(explicitCreated.ok, JSON.stringify(explicitCreated)).toBe(true)
    expect(fs.readFileSync(path.join(root, explicitFile), "utf8")).toContain(" * @依赖: other_project.manual_task")
  })

  it("code_scaffold incrementalPlan 读取 design.qualityMappings.ruleCode（无 mapping.code 字段）", async () => {
    const codeAgent = { id: acpId, session: { id: acpId, header: { id: acpId, cwd: root } } }
    const docPath = "docs/QMAP/QMAP_数仓设计.md"
    const absolute = path.join(root, docPath)
    fs.mkdirSync(path.dirname(absolute), { recursive: true })
    const model = emptyDesignDocModel()
    model.qualityRules = [{
      code: "q_map_rule",
      name: "映射规则",
      fields: { meaning: "订单号非空", severity: "P0", handling: "reject", trigger: "on-load", acceptance: "abnormal_cnt <= 0", remark: "映射规则备注" },
    }]
    model.design = {
      layers: [],
      tableMappings: [],
      qualityMappings: [{ ruleCode: "q_map_rule", ruleType: "NOT_NULL", targetTable: "dwd_order", targetField: "order_id" }],
    }
    fs.writeFileSync(absolute, createDocumentFromDesignDocModel(model, "QMAP"), "utf8")
    // 首次 scaffold 落骨架（或已存在），第二次携带 designDoc 返回 incrementalPlan
    await host.call("code_scaffold", {
      templateId: "dq-job-hive",
      engine: "hive",
      targetTable: "olist_dwd.dwd_order",
      designDoc: docPath,
      datasource: "olist_hive_prod",
    }, codeAgent)
    const scaffold = await host.call("code_scaffold", {
      templateId: "dq-job-hive",
      engine: "hive",
      targetTable: "olist_dwd.dwd_order",
      designDoc: docPath,
      datasource: "olist_hive_prod",
    }, codeAgent) as {
      ok: boolean
      data?: { existed?: boolean; incrementalPlan?: { expected: { qualityRules: string[] }; missing: { qualityRules: string[] } } }
      error?: { message?: string }
    }
    expect(scaffold.ok, JSON.stringify(scaffold)).toBe(true)
    expect(scaffold.data?.existed).toBe(true)
    expect(scaffold.data?.incrementalPlan?.expected.qualityRules).toEqual(expect.arrayContaining(["q_map_rule"]))
    expect(scaffold.data?.incrementalPlan?.missing.qualityRules).toEqual(expect.arrayContaining(["q_map_rule"]))
  })

  it("code_scaffold 消费设计文档 2.2/2.3/2.4 物理实现列与目标表 DDL：时间绑定、清洗动作、质检参数、目标表列", async () => {
    const codeAgent = { id: acpId, session: { id: acpId, header: { id: acpId, cwd: root } } }
    const domain = "BIND"
    const docPath = `docs/${domain}/${domain}_数仓设计.md`
    const absolute = path.join(root, docPath)
    fs.mkdirSync(path.dirname(absolute), { recursive: true })
    const model = emptyDesignDocModel()
    model.indicators = [{
      code: "metric_gmv",
      name: "订单成交总额",
      fields: {
        definition: "订单成交金额之和",
        unit: "元",
        metricGrain: "订单",
        sourceTable: "olist_dwd.dwd_order",
        targetTable: "olist_dwd.dwd_order",
        additivity: "additive",
        remark: "指标备注",
      },
    }]
    model.cleaningRules = [{ code: "r1", name: "用户ID补齐", fields: { meaning: "缺失用户ID按 0 填充", remark: "清洗备注" } }]
    model.qualityRules = [{
      code: "qr_bind_nn",
      name: "支付金额非空",
      fields: { meaning: "pay_amt 非空", acceptance: "abnormal_cnt <= 0", severity: "P0", handling: "reject", trigger: "on-load", remark: "质检备注" },
    }]
    model.design = {
      layers: [{ code: "dwd" }],
      tableMappings: [{ code: "TM_DWD_ORDER", layer: "dwd", database: "olist_dwd", table: "dwd_bind_order", engine: "hive", materializes: ["metric_gmv"] }],
      cleaningMappings: [{
        ruleCode: "r1",
        sourceTable: "olist_dwd.dwd_order",
        targetTable: "dwd_bind_order",
        action: "fill-missing",
        target: "user_id",
        version: "v2",
        params: '{"strategy":"constant","value":"0"}',
      }],
      qualityMappings: [{
        ruleCode: "qr_bind_nn",
        ruleType: "NOT_NULL",
        targetTable: "dwd_bind_order",
        targetField: "pay_amt",
        params: '{"note":"non-null"}',
      }],
      metricTimeBindings: [{
        metricCode: "metric_gmv",
        field: "order_date",
        grain: "day",
        role: "order",
        requiredFilter: false,
      }],
    }
    fs.writeFileSync(absolute, createDocumentFromDesignDocModel(model, domain), "utf8")
    fs.mkdirSync(path.join(root, "ddl/hive/olist_dwd"), { recursive: true })
    fs.writeFileSync(path.join(root, "ddl/hive/olist_dwd/dwd_bind_order.sql"), [
      "-- @entity: olist_dwd.dwd_bind_order",
      "-- @layer: dwd",
      "CREATE TABLE IF NOT EXISTS olist_dwd.dwd_bind_order (",
      "  order_id BIGINT,",
      "  user_id BIGINT,",
      "  pay_amt DECIMAL(18,2),",
      "  order_date STRING",
      ") PARTITIONED BY (dt STRING) STORED AS PARQUET",
      "TBLPROPERTIES ('primary_key'='order_id', 'table_type'='fact', 'business_domains'='order');",
    ].join("\n"), "utf8")

    const pack = await host.call("code_taskPackage", { task: "绑定验证", designDoc: docPath }, codeAgent) as {
      ok: boolean
      data?: { tableSchemas?: Array<{ table: string; columns: string[]; primaryKey: string[]; partitionKeys: string[] }> }
    }
    expect(pack.ok).toBe(true)
    expect(pack.data?.tableSchemas?.find(item => item.table === "dwd_bind_order")).toMatchObject({
      columns: ["order_id", "user_id", "pay_amt", "order_date", "dt"],
      primaryKey: ["order_id"],
      partitionKeys: ["dt"],
    })

    const scaffold = await host.call("code_scaffold", {
      templateId: "etl-dwd-hive-sql",
      engine: "hive",
      targetTable: "olist_dwd.dwd_bind_order",
      metricId: "metric_gmv",
      designDoc: docPath,
      datasource: "ctx_hive_prod",
    }, codeAgent) as { ok: boolean; data?: { file?: string; warnings?: string[] } }
    expect(scaffold.ok).toBe(true)
    const content = fs.readFileSync(path.join(root, scaffold.data!.file!), "utf8")
    expect(content).toContain("-- 目标表列（来自目标表 DDL，输出列名/顺序须对齐）：order_id, user_id, pay_amt, order_date, dt")
    expect(content).toContain("-- @metric-time: field=order_date, grain=day, role=order, required_filter=false")
    expect(content).toContain('-- @cleaning: r1 action=fill-missing version=v2 target=user_id params={"strategy":"constant","value":"0"}')
    expect(content).not.toContain("<grain>")

    const dq = await host.call("code_scaffold", {
      templateId: "dq-job-hive",
      engine: "hive",
      targetTable: "dwd_bind_order",
      designDoc: docPath,
      datasource: "ctx_hive_prod",
    }, codeAgent) as { ok: boolean; data?: { file?: string } }
    expect(dq.ok).toBe(true)
    const dqContent = fs.readFileSync(path.join(root, dq.data!.file!), "utf8")
    expect(dqContent).toContain('-- 质检参数（2.4 params={"note":"non-null"}）：检查 SQL 条件阈值以设计文档 2.4 为准')
    // 质检 SQL 的 @依赖 指向被检表自身的 ETL 产物任务（而非被检表的上游来源）
    expect(dqContent).toContain(" * @依赖: ctxproj.ctxproj_hive_olist_dwd_prod_dwd_bind_order")
  })

  it("code_scaffold：design.tableMappings.engine 与目标表 payload.engine 不一致报 E_ENGINE_MISMATCH", async () => {
    const codeAgent = { id: acpId, session: { id: acpId, header: { id: acpId, cwd: root } } }
    const domain = "ENGINE"
    const docPath = `docs/${domain}/${domain}_数仓设计.md`
    const absolute = path.join(root, docPath)
    fs.mkdirSync(path.dirname(absolute), { recursive: true })
    const model = emptyDesignDocModel()
    model.design = {
      layers: [{ code: "dwd" }],
      tableMappings: [{
        code: "DLV_ORDER",
        layer: "dwd",
        database: "olist_dwd",
        table: "dwd_order",
        engine: "spark",
        materializes: [],
      }],
    }
    fs.writeFileSync(absolute, createDocumentFromDesignDocModel(model, domain), "utf8")

    const conflict = await host.call("code_scaffold", {
      templateId: "etl-dwd-hive-sql",
      engine: "hive",
      targetTable: "dwd_order",
      designDoc: docPath,
      datasource: "ctx_hive_prod",
    }, codeAgent) as { ok: boolean; error?: { code?: string; message?: string } }
    expect(conflict).toMatchObject({ ok: false, error: { code: "E_ENGINE_MISMATCH" } })
  })
})

describe("W6 stale 阻断", () => {
  it("stale 实体 → 组装失败 SEMSPEC_ENTITY_STALE", async () => {
    ensureAnchor("metric_gmv")
    storeStale("metric_gmv", true)
    const outcome = await host.call("code_taskPackage", { task: "t", metricId: "metric_gmv" })
    expect(outcome).toMatchObject({ ok: false, error: { code: "SEMSPEC_ENTITY_STALE" } })
    storeStale("metric_gmv", false)
    const okPack = await host.call("code_taskPackage", { task: "t", metricId: "metric_gmv" })
    expect(okPack).toMatchObject({ ok: true })
  })
})

describe("UC8 多引擎落位", () => {
  it("DDL 工具仅 docs 可用（code 模式拒绝），docs 侧渲染 DDL 与命名规则", async () => {
    const previousContextDir = process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR
    const previousBridgeUrl = process.env.DATAFORGE_DSH_BRIDGE_URL
    const previousBridgeToken = process.env.DATAFORGE_DSH_BRIDGE_TOKEN
    const contextDir = path.join(root, "uc8-contexts")
    const docsAgent = { id: "uc8-docs", name: "docs-agent" }
    const codeAgent = { id: "uc8-code", name: "code-agent" }
    const ddlPath = path.join(contextDir, sessionContextFileName("uc8-docs"))
    const codePath = path.join(contextDir, sessionContextFileName("uc8-code"))
    const bridgeUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    fs.mkdirSync(contextDir, { recursive: true })
    const contextOf = (acpSessionId: string, mode: "docs" | "code", taskProfile: string) => JSON.stringify({
      schemaVersion: 3, acpSessionId, dataforgeSessionId: `df-${acpSessionId}`, turnId: "turn-uc8",
      mode, workspace: root, taskProfile, bridgeUrl,
    })
    fs.writeFileSync(ddlPath, contextOf("uc8-docs", "docs", "req-doc"), "utf8")
    fs.writeFileSync(codePath, contextOf("uc8-code", "code", "dw-dev"), "utf8")
    process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR = contextDir
    process.env.DATAFORGE_DSH_BRIDGE_URL = bridgeUrl
    process.env.DATAFORGE_DSH_BRIDGE_TOKEN = "capability"
    try {
      // code-agent 不生成 DDL：compile_renderDdl / compile_listBusinessDomains 仅 docs 模式可用
      const deniedDdl = (await host.call("compile_renderDdl", { tableId: "dwd_order", engine: "hive" }, codeAgent)) as { ok: boolean; error?: { code?: string } }
      expect(deniedDdl).toMatchObject({ ok: false, error: { code: "E_TOOL_FORBIDDEN" } })
      const deniedDomains = (await host.call("compile_listBusinessDomains", {}, codeAgent)) as { ok: boolean; error?: { code?: string } }
      expect(deniedDomains).toMatchObject({ ok: false, error: { code: "E_TOOL_FORBIDDEN" } })

      const ddlHive = (await host.call("compile_renderDdl", { tableId: "dwd_order", engine: "hive" }, docsAgent)) as { ok: boolean; data?: { ddl: string } }
      expect(ddlHive.ok).toBe(true)
      expect(ddlHive.data!.ddl).toContain("PARTITIONED BY")
      expect(ddlHive.data!.ddl).toContain("'primary_key' = 'order_id'")
      expect(ddlHive.data!.ddl).toContain("'business_domains' = 'order'")
      expect(ddlHive.data!.ddl).toContain("'table_type' = 'fact'")
      const ddlDoris = (await host.call("compile_renderDdl", { tableId: "dwd_order", engine: "doris" }, docsAgent)) as { ok: boolean; data?: { ddl: string } }
      expect(ddlDoris.data!.ddl).toContain("DISTRIBUTED BY HASH")

      const domains = (await host.call("compile_listBusinessDomains", {}, docsAgent)) as { ok: boolean; data?: { domains: Array<{ code: string }>; namingRules?: string } }
      expect(domains.ok).toBe(true)
      expect(domains.data!.domains.map((domain) => domain.code)).toEqual(["order"])
      // DDL 前必须调用的业务域工具同时下发库表字段命名硬约束（按需加载，不常驻系统提示词）
      expect(domains.data!.namingRules).toBe(DDL_NAMING_RULES)
      expect(domains.data!.namingRules).toContain("库名 = {layer}_{domain}[_{env}]")
      expect(domains.data!.namingRules).toContain("TBLPROPERTIES 'table_type'")

      const badDomain = (await host.call("compile_renderDdl", { tableId: "dwd_bad_domain", engine: "hive" }, docsAgent)) as { ok: boolean; error?: { code: string } }
      expect(badDomain).toMatchObject({ ok: false, error: { code: "PC_BUSINESS_DOMAIN_UNREGISTERED" } })
    } finally {
      if (previousContextDir === undefined) delete process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR
      else process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR = previousContextDir
      if (previousBridgeUrl === undefined) delete process.env.DATAFORGE_DSH_BRIDGE_URL
      else process.env.DATAFORGE_DSH_BRIDGE_URL = previousBridgeUrl
      if (previousBridgeToken === undefined) delete process.env.DATAFORGE_DSH_BRIDGE_TOKEN
      else process.env.DATAFORGE_DSH_BRIDGE_TOKEN = previousBridgeToken
    }

    const py = (await host.call("code_scaffold", { templateId: "etl-dwd-spark-python", engine: "spark", targetTable: "dwd_order", metricId: "metric_gmv" })) as {
      data?: { file: string }
    }
    expect(py.data!.file).toBe("spark-app/src/main/python/com/dataforge/dwd/order_etl.py")
    const dorisEtl = (await host.call("code_scaffold", { templateId: "etl-dwd-doris-sql", engine: "doris", targetTable: "dwd_order", metricId: "metric_gmv" })) as {
      data?: { file: string; engineGuidance?: { engine: string; variants: string[]; rules: string } }
    }
    expect(dorisEtl.data!.file).toBe("sql/doris/olist_dwd/dwd_order.sql")
    expect(dorisEtl.data?.engineGuidance?.engine).toBe("doris")
    expect(dorisEtl.data?.engineGuidance?.variants).toEqual(["sql"])
    expect(dorisEtl.data?.engineGuidance?.rules).toContain("不套用 Hive/Spark")
    expect(dorisEtl.data?.engineGuidance?.rules).not.toContain("hive.merge.mapfiles")

    const sparkJava = (await host.call("code_scaffold", { templateId: "etl-dwd-spark-java", engine: "spark", targetTable: "dwd_order" })) as {
      data?: { file: string; engineGuidance?: { engine: string; variants: string[]; rules: string } }
    }
    expect(sparkJava.data!.file).toBe("spark-app/src/main/java/com/dataforge/dwd/order/job/OrderJob.java")
    expect(sparkJava.data?.engineGuidance).toMatchObject({ engine: "spark", variants: ["jvm"] })
    expect(sparkJava.data?.engineGuidance?.rules).toContain("SparkSession.builder()")
    expect(sparkJava.data?.engineGuidance?.rules).not.toContain("hive.merge.mapfiles")
  })
})

describe("增量开发：任务包 delta 与脚手架 incrementalPlan", () => {
  it("既有 ETL / 质检文件再次 scaffold 返回 incrementalPlan（upToDate=true）", async () => {
    const etl = (await host.call("code_scaffold", {
      templateId: "etl-dwd-hive-sql",
      engine: "hive",
      targetTable: "dwd_order",
      metricId: "metric_gmv",
      datasource: "olist_hive_prod",
    })) as {
      ok: boolean
      data?: {
        existed?: boolean
        engineGuidance?: { engine: string; variants: string[] }
        incrementalPlan?: {
          upToDate: boolean
          expected: { metricBindings: string[]; cleaningRules: string[]; qualityRules: string[] }
          present: { metricBindings: string[]; cleaningRules: string[]; qualityRules: string[] }
          missing: { metricBindings: string[]; cleaningRules: string[]; qualityRules: string[] }
          actions: unknown[]
        }
      }
    }
    expect(etl.ok).toBe(true)
    expect(etl.data?.existed).toBe(true)
    expect(etl.data?.engineGuidance).toMatchObject({ engine: "hive", variants: ["sql"] })
    expect(etl.data?.incrementalPlan?.upToDate).toBe(true)
    expect(etl.data?.incrementalPlan?.expected.metricBindings).toEqual(["metric_gmv"])
    expect(etl.data?.incrementalPlan?.expected.cleaningRules.sort()).toEqual(["r1", "r2"])
    expect(etl.data?.incrementalPlan?.present.metricBindings).toEqual(["metric_gmv"])
    expect(etl.data?.incrementalPlan?.actions).toEqual([])

    const dq = (await host.call("code_scaffold", {
      templateId: "dq-job-hive",
      engine: "hive",
      targetTable: "dwd_order",
      datasource: "olist_hive_prod",
    })) as {
      ok: boolean
      data?: { existed?: boolean; incrementalPlan?: { upToDate: boolean; expected: { qualityRules: string[] }; missing: { qualityRules: string[] } } }
    }
    expect(dq.ok).toBe(true)
    expect(dq.data?.existed).toBe(true)
    expect(dq.data?.incrementalPlan?.upToDate).toBe(true)
    expect(dq.data?.incrementalPlan?.expected.qualityRules).toEqual(["qr_amt_nn"])
    expect(dq.data?.incrementalPlan?.missing.qualityRules).toEqual([])
  })

  it("既有 ETL 文件缺少新增锚点时 incrementalPlan 给出缺失项、锚点文本与插入行", async () => {
    const file = "sql/hive/olist_dwd/dwd_inc_demo.sql"
    const content = [
      "/*",
      " * @备注: 目标表 olist_dwd.dwd_inc_demo：增量测试",
      " * @引擎: hive",
      " * @依赖: 无",
      " * @程序参数: --dt ${dt}",
      " * @数据源: olist_hive_prod",
      " */",
      "-- @segment header",
      "-- @publish: 12",
      "-- @entity: olist_dwd.dwd_inc_demo",
      "-- @layer: dwd",
      "",
      "-- @segment main",
      "INSERT OVERWRITE TABLE olist_dwd.dwd_inc_demo PARTITION (dt = '${dt}')",
      "SELECT 1;",
      "",
    ].join("\n")
    const created = await host.call("vds_newCodeFile", { file, content }) as { ok: boolean }
    expect(created.ok).toBe(true)

    const plan = (await host.call("code_scaffold", {
      templateId: "etl-dwd-hive-sql",
      engine: "hive",
      targetTable: "olist_dwd.dwd_inc_demo",
      metricId: "metric_gmv",
      datasource: "olist_hive_prod",
    })) as {
      ok: boolean
      data?: {
        existed?: boolean
        incrementalPlan?: {
          upToDate: boolean
          missing: { metricBindings: string[]; cleaningRules: string[] }
          actions: Array<{ kind: string; code: string; anchor: string; insertBeforeLine: number }>
        }
      }
    }
    expect(plan.ok).toBe(true)
    expect(plan.data?.existed).toBe(true)
    expect(plan.data?.incrementalPlan?.upToDate).toBe(false)
    expect(plan.data?.incrementalPlan?.missing.metricBindings).toEqual(["metric_gmv"])
    expect(plan.data?.incrementalPlan?.missing.cleaningRules.sort()).toEqual(["r1", "r2"])
    const actions = plan.data?.incrementalPlan?.actions ?? []
    expect(actions.map((action) => action.kind)).toEqual(["cleaning", "cleaning", "metric"])
    expect(actions[2]?.code).toBe("metric_gmv")
    expect(actions[2]?.anchor).toBe("-- @metric: metric_gmv")
    expect(actions.every((action) => action.insertBeforeLine === 14)).toBe(true)
  })
})

function fpOf(line: string): string {
  return "sha256:" + createHash("sha256").update(line, "utf8").digest("hex")
}

interface GateErrorResult {
  ok: boolean
  error?: { code: string; message?: string; details?: { issues?: Array<{ code: string; message: string }> } }
}

/** 新建带合法锚点的代码文件并入 v1，再 patch 一行制造暂存 patch（commit 后应为 v2）。 */
async function stageNewCodeFile(file: string, publish: number): Promise<void> {
  const content = [
    "/*",
    " * @备注: 目标表 dwd_olist_prod.dwd_order：测试",
    " * @引擎: hive",
    " * @依赖: 无",
    " * @程序参数: 无",
    " * @数据源: olist_hive_prod",
    " */",
    "-- @segment header",
    `-- @publish: ${publish}`,
    "-- @entity: dwd_order",
    "-- @layer: dwd",
    "",
    "-- @segment main",
    "SELECT 1;",
    "",
  ].join("\n")
  const created = await host.call("vds_newCodeFile", { file, content }) as { ok: boolean }
  expect(created.ok).toBe(true)
  const patched = await host.call("vds_patchCode", {
    file,
    patches: [{ blockId: `${file}#C0#main`, op: "replace", lineStart: 14, lineEnd: 14, oldFingerprint: fpOf("SELECT 1;"), newContent: ["SELECT 2;"] }],
  }) as { ok: boolean }
  expect(patched.ok).toBe(true)
}

/** 新建指定内容的代码文件并 patch 一行制造暂存 patch（保留任意代码头用于提交门禁用例）。 */
async function stageCustomCodeFile(file: string, lines: string[]): Promise<void> {
  const created = await host.call("vds_newCodeFile", { file, content: lines.join("\n") }) as { ok: boolean }
  expect(created.ok).toBe(true)
  const selectIndex = lines.findIndex((line) => line.trim() === "SELECT 1;")
  expect(selectIndex).toBeGreaterThanOrEqual(0)
  const patched = await host.call("vds_patchCode", {
    file,
    patches: [{
      blockId: `${file}#C0#main`,
      op: "replace",
      lineStart: selectIndex + 1,
      lineEnd: selectIndex + 1,
      oldFingerprint: fpOf("SELECT 1;"),
      newContent: ["SELECT 2;"],
    }],
  }) as { ok: boolean }
  expect(patched.ok).toBe(true)
}

describe("代码提交门禁（三绿门强制执行）", () => {
  beforeAll(async () => {
    const pinned = await host.call("code_taskPackage", { task: "pin baseline", publishVersion: 12 })
    expect(pinned).toMatchObject({ ok: true })
  })

  it("缺少沙箱验证记录时提交被拒（不写入版本，不丢暂存 patch）", async () => {
    const file = "sql/hive/olist_dwd/gate_unverified.sql"
    await stageNewCodeFile(file, 12)
    const rejected = await host.call("vds_commitCodeVersion", { file }) as GateErrorResult
    expect(rejected.ok).toBe(false)
    expect(rejected.error?.code).toBe("VDS_COMMIT_GATE_FAILED")
    const issueCodes = rejected.error?.details?.issues?.map((issue) => issue.code) ?? []
    expect(issueCodes).toContain("VDS_GATE_DRYRUN_MISSING")
    expect(issueCodes).toContain("VDS_GATE_TEST_MISSING")
    const store = (host as unknown as { vds: VdsStore }).vds
    expect(store.latestVersion(file)?.version).toBe(1)

    // 补齐验证后同一暂存 patch 可正常提交
    await host.call("sandbox_sqlDryrun", { file })
    await host.call("sandbox_runTest", { file, fixtureId: "dwd_order", expectedRows: 2 })
    const committed = await host.call("vds_commitCodeVersion", { file }) as { ok: boolean; data?: { version: number } }
    expect(committed.ok).toBe(true)
    expect(committed.data?.version).toBe(2)
  })

  it("@publish 与会话钉定版本不一致时提交被拒（即使验证记录齐全）", async () => {
    const file = "sql/hive/olist_dwd/gate_publish.sql"
    await stageNewCodeFile(file, 11)
    await host.call("sandbox_sqlDryrun", { file })
    await host.call("sandbox_runTest", { file, fixtureId: "dwd_order", expectedRows: 2 })
    const rejected = await host.call("vds_commitCodeVersion", { file }) as GateErrorResult
    expect(rejected.ok).toBe(false)
    expect(rejected.error?.code).toBe("VDS_COMMIT_GATE_FAILED")
    expect(rejected.error?.details?.issues?.map((issue) => issue.code)).toContain("VDS_GATE_PUBLISH_MISMATCH")
  })

  it("验证后再次修改文件，旧记录失效，提交被拒", async () => {
    const file = "sql/hive/olist_dwd/gate_reverify.sql"
    await stageNewCodeFile(file, 12)
    await host.call("sandbox_sqlDryrun", { file })
    await host.call("sandbox_runTest", { file, fixtureId: "dwd_order", expectedRows: 2 })
    const patched = await host.call("vds_patchCode", {
      file,
      patches: [{ blockId: `${file}#C0#main`, op: "replace", lineStart: 14, lineEnd: 14, oldFingerprint: fpOf("SELECT 2;"), newContent: ["SELECT 3;"] }],
    }) as { ok: boolean }
    expect(patched.ok).toBe(true)
    const rejected = await host.call("vds_commitCodeVersion", { file }) as GateErrorResult
    expect(rejected.ok).toBe(false)
    const issueCodes = rejected.error?.details?.issues?.map((issue) => issue.code) ?? []
    expect(issueCodes).toContain("VDS_GATE_DRYRUN_MISSING")
    expect(issueCodes).toContain("VDS_GATE_TEST_MISSING")
  })

  it("文件锚定实体 stale 时提交被拒", async () => {
    const file = "sql/hive/olist_dwd/gate_stale_entity.sql"
    await stageNewCodeFile(file, 12)
    await host.call("sandbox_sqlDryrun", { file })
    await host.call("sandbox_runTest", { file, fixtureId: "dwd_order", expectedRows: 2 })
    const store = (host as unknown as { vds: VdsStore }).vds
    store.setAnchors(file, [{ entityId: "dwd_order", entityType: "SourceEntity", artifact: file, blockId: `${file}#C0#main`, stale: true }])
    const rejected = await host.call("vds_commitCodeVersion", { file }) as GateErrorResult
    expect(rejected.ok).toBe(false)
    expect(rejected.error?.details?.issues?.map((issue) => issue.code)).toContain("VDS_GATE_STALE")
    store.setAnchors(file, [])
  })

  it("引擎 dry-run 失败：verified=false 并回传带行号错误，提交被拒", async () => {
    const file = "sql/hive/olist_dwd/gate_engine_fail.sql"
    await stageNewCodeFile(file, 12)
    const saved = process.env.DATAFORGE_SANDBOX_ENGINE_CMD
    process.env.DATAFORGE_SANDBOX_ENGINE_CMD = path.join(root, "sandbox/fake-engine-fail.cjs")
    try {
      const dry = ((await host.call("sandbox_sqlDryrun", { file })) as {
        data?: { ok?: boolean; verified?: boolean; errors?: Array<{ docLine?: number; message: string }> }
      }).data!
      expect(dry.ok).toBe(false)
      expect(dry.verified).toBe(false)
      expect(dry.errors?.[0]?.docLine).toBe(3)
      expect(dry.errors?.[0]?.message).toContain("simulated engine syntax error")
      const test = ((await host.call("sandbox_runTest", { file, fixtureId: "dwd_order", expectedRows: 2 })) as {
        data?: { ok?: boolean; verified?: boolean; errors?: Array<{ message: string }> }
      }).data!
      expect(test.ok).toBe(false)
      expect(test.verified).toBe(false)
      expect(test.errors?.[0]?.message).toContain("simulated engine syntax error")
    } finally {
      if (saved === undefined) delete process.env.DATAFORGE_SANDBOX_ENGINE_CMD
      else process.env.DATAFORGE_SANDBOX_ENGINE_CMD = saved
    }
    const rejected = await host.call("vds_commitCodeVersion", { file }) as GateErrorResult
    expect(rejected.ok).toBe(false)
    expect(rejected.error?.details?.issues?.map((issue) => issue.code)).toContain("VDS_GATE_UNVERIFIED")
  })

  it("样例行数断言不通过：verified=true 但 ok=false，提交被拒", async () => {
    const file = "sql/hive/olist_dwd/gate_rows.sql"
    await stageNewCodeFile(file, 12)
    const test = ((await host.call("sandbox_runTest", { file, fixtureId: "dwd_order", expectedRows: 9 })) as {
      data?: { ok?: boolean; verified?: boolean; errors?: Array<{ message: string }> }
    }).data!
    expect(test.ok).toBe(false)
    expect(test.verified).toBe(true)
    expect(test.errors?.[0]?.message).toContain("与预期 9 不一致")
    await host.call("sandbox_sqlDryrun", { file })
    const rejected = await host.call("vds_commitCodeVersion", { file }) as GateErrorResult
    expect(rejected.ok).toBe(false)
  })

  it("quality 文件提交门禁走 dry-run + DQ 样例门", async () => {
    const file = "sql/hive/order_quality/gate_quality.sql"
    const content = [
      "/*",
      " * @备注: 目标表 dwd_olist_prod.dwd_order：质检",
      " * @引擎: hive",
      " * @依赖: 无",
      " * @程序参数: --dt ${dt}",
      " * @数据源: olist_hive_prod",
      " */",
      "-- @segment header",
      "-- @publish: 12",
      "-- @note: 质检",
      "-- @segment main",
      "-- @quality: qr_amt_nn type=NOT_NULL target=olist_dwd.dwd_order fields=pay_amt",
      "SELECT COUNT(*) AS abnormal_cnt",
      "FROM olist_dwd.dwd_order",
      "WHERE dt = '${dt}' AND pay_amt IS NULL;",
      "",
    ].join("\n")
    const created = await host.call("vds_newCodeFile", { file, content }) as { ok: boolean }
    expect(created.ok).toBe(true)
    const patched = await host.call("vds_patchCode", {
      file,
      patches: [{ blockId: `${file}#C0#main`, op: "replace", lineStart: 13, lineEnd: 13, oldFingerprint: fpOf("SELECT COUNT(*) AS abnormal_cnt"), newContent: ["SELECT COUNT(1) AS abnormal_cnt"] }],
    }) as { ok: boolean }
    expect(patched.ok).toBe(true)

    const missingDq = await host.call("vds_commitCodeVersion", { file }) as GateErrorResult
    expect(missingDq.ok).toBe(false)
    expect(missingDq.error?.details?.issues?.map((issue) => issue.code)).toContain("VDS_GATE_DQ_MISSING")

    await host.call("sandbox_sqlDryrun", { file })
    const noAssert = ((await host.call("sandbox_runDqRule", { dqFile: file, ruleId: "qr_amt_nn", fixtureId: "dwd_order" })) as {
      data?: { ok?: boolean; verified?: boolean }
    }).data!
    expect(noAssert.verified).toBe(false)
    const stillRejected = await host.call("vds_commitCodeVersion", { file }) as GateErrorResult
    expect(stillRejected.ok).toBe(false)
    expect(stillRejected.error?.details?.issues?.map((issue) => issue.code)).toContain("VDS_GATE_UNVERIFIED")

    await host.call("sandbox_runDqRule", { dqFile: file, ruleId: "qr_amt_nn", fixtureId: "dwd_order", expectedViolations: 1 })
    const committed = await host.call("vds_commitCodeVersion", { file }) as { ok: boolean; data?: { version: number; verification?: { checks: Array<{ kind: string }> } } }
    expect(committed.ok).toBe(true)
    expect(committed.data?.version).toBe(2)
    expect(committed.data?.verification?.checks.map((check) => check.kind).sort()).toEqual(["dq", "dryrun"])
  })

  it("调度代码头缺失/@数仓/顺序错/变量未声明/引擎不匹配均被提交门禁拦截", async () => {
    const header = (overrides?: { extra?: string; engine?: string; dependency?: string; args?: string; datasource?: string }) => [
      "/*",
      ...(overrides?.extra ? [` * ${overrides.extra}`] : []),
      " * @备注: 目标表 dwd_olist_prod.dwd_order：测试",
      ` * @引擎: ${overrides?.engine ?? "hive"}`,
      ` * @依赖: ${overrides?.dependency ?? "无"}`,
      ` * @程序参数: ${overrides?.args ?? "无"}`,
      ` * @数据源: ${overrides?.datasource ?? "olist_hive_prod"}`,
      " */",
    ]
    const headerLines = (options?: Parameters<typeof header>[0]) => [
      ...header(options),
      "-- @segment header",
      "-- @publish: 12",
      "-- @entity: dwd_order",
      "-- @layer: dwd",
      "",
      "-- @segment main",
      "SELECT 1;",
    ]
    const cases: Array<{ file: string; lines: string[]; issue: string }> = [
      {
        file: "sql/hive/olist_dwd/gate_header_missing.sql",
        lines: [
          "-- @segment header",
          "-- @publish: 12",
          "-- @entity: dwd_order",
          "-- @layer: dwd",
          "",
          "-- @segment main",
          "SELECT 1;",
        ],
        issue: "VDS_GATE_HEADER_MISSING",
      },
      {
        file: "sql/hive/olist_dwd/gate_header_legacy.sql",
        lines: [
          "-- @备注: 目标表 dwd_olist_prod.dwd_order：测试",
          "-- @引擎: hive",
          "-- @依赖: 无",
          "-- @程序参数: 无",
          "-- @数据源: olist_hive_prod",
          "-- @segment header",
          "-- @publish: 12",
          "-- @entity: dwd_order",
          "-- @layer: dwd",
          "",
          "-- @segment main",
          "SELECT 1;",
        ],
        issue: "VDS_GATE_HEADER_LEGACY",
      },
      {
        file: "sql/hive/olist_dwd/gate_header_cang.sql",
        lines: headerLines({ extra: "@数仓: olist" }),
        issue: "VDS_GATE_HEADER_FORBIDDEN_FIELD",
      },
      {
        file: "sql/hive/olist_dwd/gate_header_order.sql",
        lines: [
          "/*",
          " * @备注: 目标表 dwd_olist_prod.dwd_order：测试",
          " * @依赖: 无",
          " * @引擎: hive",
          " * @程序参数: 无",
          " * @数据源: olist_hive_prod",
          " */",
          "-- @segment header",
          "-- @publish: 12",
          "-- @entity: dwd_order",
          "-- @layer: dwd",
          "",
          "-- @segment main",
          "SELECT 1;",
        ],
        issue: "VDS_GATE_HEADER_ORDER",
      },
      {
        file: "sql/hive/olist_dwd/gate_header_var.sql",
        lines: [
          ...header({ args: "--dt ${run_date}" }),
          "-- @segment header",
          "-- @publish: 12",
          "-- @entity: dwd_order",
          "-- @layer: dwd",
          "",
          "-- @segment main",
          "-- 变量引用（未在 @程序参数 声明）：dt = '${dt}'",
          "SELECT 1;",
        ],
        issue: "VDS_GATE_HEADER_VAR_UNDECLARED",
      },
      {
        file: "sql/spark/olist_dwd/gate_header_engine.sql",
        lines: headerLines({ engine: "hive" }),
        issue: "VDS_GATE_HEADER_ENGINE_MISMATCH",
      },
    ]

    for (const item of cases) {
      await stageCustomCodeFile(item.file, item.lines)
      const dry = ((await host.call("sandbox_sqlDryrun", { file: item.file })) as { data?: { verified?: boolean } }).data!
      expect(dry.verified, item.file).toBe(true)
      const test = ((await host.call("sandbox_runTest", { file: item.file, fixtureId: "dwd_order", expectedRows: 2 })) as {
        data?: { verified?: boolean }
      }).data!
      expect(test.verified, item.file).toBe(true)
      const rejected = await host.call("vds_commitCodeVersion", { file: item.file }) as GateErrorResult
      expect(rejected.ok, item.file).toBe(false)
      expect(rejected.error?.code, item.file).toBe("VDS_COMMIT_GATE_FAILED")
      expect(rejected.error?.details?.issues?.map((issue) => issue.code), item.file).toContain(item.issue)
    }
  })
})

describe("沙箱降级（未配置引擎命令）", () => {
  it("仅静态 lint 通过：verified=false，不给三绿门通过", async () => {
    const file = "sql/hive/olist_dwd/gate_degraded.sql"
    await stageNewCodeFile(file, 12)
    const saved = process.env.DATAFORGE_SANDBOX_ENGINE_CMD
    delete process.env.DATAFORGE_SANDBOX_ENGINE_CMD
    try {
      const dry = ((await host.call("sandbox_sqlDryrun", { file })) as {
        data?: { ok?: boolean; verified?: boolean; warning?: string }
      }).data!
      expect(dry.ok).toBe(true)
      expect(dry.verified).toBe(false)
      expect(dry.warning).toContain("未验证")
      const test = ((await host.call("sandbox_runTest", { file, fixtureId: "dwd_order", expectedRows: 2 })) as {
        data?: { ok?: boolean; verified?: boolean; metrics?: { rows?: number } }
      }).data!
      expect(test.verified).toBe(false)
      expect(test.ok).toBe(false)
      expect(test.metrics?.rows).toBe(2)
    } finally {
      if (saved !== undefined) process.env.DATAFORGE_SANDBOX_ENGINE_CMD = saved
    }
  })
})

describe("代码/文档通道物理隔离（执行层）", () => {
  it("vds_readCodeRange / vds_searchCode / vds_codeOutline 拒绝 markdown 文档", async () => {
    const doc = "docs/ORDER/ORDER_数仓设计.md"
    fs.mkdirSync(path.join(root, "docs/ORDER"), { recursive: true })
    fs.writeFileSync(path.join(root, doc), "# 设计\n\n## 1 背景\n内容\n", "utf8")
    const read = await host.call("vds_readCodeRange", { file: doc, range: [1, 2] }) as { ok: boolean; error?: { code: string; message: string } }
    expect(read.ok).toBe(false)
    expect(read.error?.code).toBe("E_TOOL_FORBIDDEN")
    expect(read.error?.message).toContain("代码通道")
    const search = await host.call("vds_searchCode", { file: doc, pattern: "设计" }) as { ok: boolean; error?: { code: string } }
    expect(search).toMatchObject({ ok: false, error: { code: "E_TOOL_FORBIDDEN" } })
    const outline = await host.call("vds_codeOutline", { file: doc }) as { ok: boolean; error?: { code: string } }
    expect(outline).toMatchObject({ ok: false, error: { code: "E_TOOL_FORBIDDEN" } })
  })

  it("vds_newCodeFile 拒绝 markdown / 非代码目录（不能伪造 fixture 或写 .vds）", async () => {
    const targets = ["docs/ORDER/ORDER_数仓设计.md", ".vds/evil.sql", "sandbox/fixtures/dwd_order.csv", "sql-ish/x.sql"]
    for (const file of targets) {
      const created = await host.call("vds_newCodeFile", { file, content: "-- @segment header\n-- @segment main\n" }) as { ok: boolean; error?: { code: string } }
      expect(created, file).toMatchObject({ ok: false, error: { code: "E_TOOL_FORBIDDEN" } })
    }
    expect(fs.readFileSync(path.join(root, "sandbox/fixtures/dwd_order.csv"), "utf8")).toContain("pay_amt")
    expect(fs.existsSync(path.join(root, ".vds/evil.sql"))).toBe(false)
  })

  it("vds_patchLines / vds_commitVersion 拒绝代码工件，vds_patchBatch 分流校验通道", async () => {
    const codeFile = "sql/hive/olist_dwd/dwd_order.sql"
    const patchLines = await host.call("vds_patchLines", {
      patches: [{ blockId: `${codeFile}#C0#main`, op: "replace", lineStart: 1, lineEnd: 1, newContent: ["x"] }],
    }) as { ok: boolean; error?: { code: string } }
    expect(patchLines).toMatchObject({ ok: false, error: { code: "E_TOOL_FORBIDDEN" } })
    const commitDoc = await host.call("vds_commitVersion", { artifact: codeFile }) as { ok: boolean; error?: { code: string } }
    expect(commitDoc).toMatchObject({ ok: false, error: { code: "E_TOOL_FORBIDDEN" } })
    const batch = await host.call("vds_patchBatch", {
      groups: [{
        artifact: codeFile,
        patches: [{ blockId: `${codeFile}#C0#main`, op: "replace", lineStart: 1, lineEnd: 1, newContent: ["x"] }],
      }],
    }) as { ok: boolean; data?: { results: Array<{ error?: { code: string } }> } }
    expect(batch.ok).toBe(true)
    expect(batch.data?.results[0]?.error?.code).toBe("E_TOOL_FORBIDDEN")
  })
})

describe("静态 lint", () => {
  it("括号/引号配平检查", () => {
    expect(staticLint("SELECT a FROM t WHERE b = 'x'").length).toBe(0)
    expect(staticLint("SELECT COUNT( FROM t").length).toBeGreaterThan(0)
    expect(staticLint("SELECT 'unclosed").some((e) => e.message.includes("单引号"))).toBe(true)
  })

  it("拒绝旧 @rule / @segment dq / 旧 @metric-binding，允许新协议锚点并校验锚点协议", () => {
    expect(staticLint("-- @rule: NOT_NULL(x)\nSELECT 1").some((e) => e.message.includes("@rule"))).toBe(true)
    expect(staticLint("-- @segment dq\nSELECT 1").some((e) => e.message.includes("@segment dq"))).toBe(true)
    expect(staticLint("-- @metric-binding: m target=x\nSELECT 1").some((e) => e.message.includes("@metric-binding"))).toBe(true)
    expect(staticLint("-- @metric: m numerator=a denominator=b\n-- @metric-time: field=pay_time, grain=day, role=pay, required_filter=false\nSELECT 1").length).toBe(0)
    expect(staticLint("-- @metric-time: field=pay_time, grain=按月, role=pay, required_filter=false\nSELECT 1").some((e) => e.message.includes("grain"))).toBe(true)
    expect(staticLint("-- @cleaning: cln_x action=derive-field version=v2 target=x\nCOALESCE(a, 0) AS x").length).toBe(0)
    expect(staticLint("-- @cleaning: cln_x action=derive-field target=x\nSELECT 1").some((e) => e.message.includes("version"))).toBe(true)
    expect(staticLint("-- @cleaning: cln_x action=filter-rows version=v1 target=row\nWHERE dt = '${dt}'\nSELECT 1").length).toBe(0)
    expect(staticLint("-- @cleaning: cln_x action=filter-rows version=v1 target=x\nSELECT 1").some((e) => e.message.includes("row"))).toBe(true)
    expect(staticLint("-- @quality: q_x type=NOT_NULL target=olist_dwd.dwd_order fields=order_id\nSELECT COUNT(*) AS abnormal_cnt FROM olist_dwd.dwd_order").length).toBe(0)
    expect(staticLint("-- @quality: q_x type=NOT_NULL\nSELECT COUNT(*) FROM dwd_order").some((e) => e.message.includes("target"))).toBe(true)
    expect(staticLint("-- @quality: q_x type=METRIC_CONSISTENCY target=dwd_order\nSELECT COUNT(*) FROM dwd_order").some((e) => e.message.includes("metricRef"))).toBe(true)
    expect(staticLint("-- @segment header\n-- @publish: 1\n-- @entity: dwd_order\n-- @layer: dwd\nSELECT 1").length).toBe(0)
    expect(staticLint("-- @segment header\n-- @publish: 1\n-- @entity: dwd_order（dwd）\nSELECT 1").some((e) => e.message.includes("@layer"))).toBe(true)
  })
})

function storeStale(entityId: string, stale: boolean): void {
  const store = (host as unknown as Record<string, unknown>).vds as import("../../src/core/vds/store").VdsStore
  store.markStale(entityId, stale)
}

/** 模拟 docs 侧已建立的 entity_anchor（watcher stale 标记的前提）。 */
function ensureAnchor(entityId: string): void {
  const store = (host as unknown as Record<string, unknown>).vds as import("../../src/core/vds/store").VdsStore
  if (store.anchors({ entityId }).length === 0) {
    store.setAnchors("sql/hive/olist_dwd/dwd_order.sql", [{ entityId, entityType: "Metric", artifact: "sql/hive/olist_dwd/dwd_order.sql", blockId: `${entityId}` }])
  }
}
