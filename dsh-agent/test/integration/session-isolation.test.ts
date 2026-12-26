import fs from "node:fs"
import http from "node:http"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createHost } from "../support/host"
import { apply as applyVds } from "../../src/plugins/df-vds"
import { apply as applyGateway } from "../../src/plugins/df-semspec-gateway"
import { apply as applyCompiler } from "../../src/plugins/df-protocol-compiler"
import { apply as applyDocs } from "../../src/plugins/df-docs-mode"
import { apply as applyCode } from "../../src/plugins/df-code-mode"
import { sessionContextFileName, type DshSessionContext } from "@dataforge/contracts/agent/dsh-session-context"

/**
 * 创建符号链接；Windows 无开发者模式/管理员权限时 symlinkSync 抛 EPERM，
 * 该平台跳过依赖符号链接的安全用例（语义在非 Windows 平台照常验证）。
 */
function symlinkOrSkip(
  target: string,
  linkPath: string,
  type: "dir" | "file" | undefined,
  ctx: { skip: (msg: string) => never }
): void {
  try {
    fs.symlinkSync(target, linkPath, type)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") {
      ctx.skip("Windows 需要开发者模式/管理员权限才能创建符号链接")
    }
    throw error
  }
}

let root: string
let contextDir: string
let previousBridgeUrl: string | undefined
let previousContextDir: string | undefined
let previousBridgeToken: string | undefined
let bridgeServer: http.Server
let semspecServer: http.Server
let bridgeUrl = "http://127.0.0.1:1"
let semspecUrl = ""
const semspecAuth: string[] = []

function agent(id: string, cwd: string) {
  return { id, session: { id, header: { id, cwd } } }
}

function bind(id: string, mode: "docs" | "code", workspace: string, turnId = "turn-1", taskProfile?: string) {
  const value: DshSessionContext = {
    schemaVersion: 3,
    acpSessionId: id,
    dataforgeSessionId: `df-${id}`,
    turnId,
    mode,
    workspace,
    taskProfile: taskProfile ?? (mode === "docs" ? "req-doc" : "dw-dev"),
    bridgeUrl,
  }
  fs.writeFileSync(path.join(contextDir, sessionContextFileName(id)), JSON.stringify(value), { mode: 0o600 })
}

beforeAll(async () => {
  previousBridgeUrl = process.env.DATAFORGE_DSH_BRIDGE_URL
  previousContextDir = process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR
  previousBridgeToken = process.env.DATAFORGE_DSH_BRIDGE_TOKEN
  process.env.DATAFORGE_DSH_BRIDGE_TOKEN = "capability-token"
  root = fs.mkdtempSync(path.join(os.tmpdir(), "df-session-isolation-"))
  contextDir = path.join(root, "contexts")
  fs.mkdirSync(contextDir, { recursive: true })
  process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR = contextDir
  bridgeServer = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1")
    if (req.headers.authorization !== "Bearer capability-token") {
      res.writeHead(401).end(); return
    }
    const dfSession = url.searchParams.get("dataforgeSessionId") ?? ""
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ apiHost: semspecUrl, authToken: `token-for-${dfSession}` }))
  })
  await new Promise<void>(resolve => bridgeServer.listen(0, "127.0.0.1", () => {
    bridgeUrl = `http://127.0.0.1:${(bridgeServer.address() as AddressInfo).port}`
    resolve()
  }))
  process.env.DATAFORGE_DSH_BRIDGE_URL = bridgeUrl

  semspecServer = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1")
    if (url.pathname === "/api/semspec/assets/published" || url.pathname === "/api/semspec/releases/assets") {
      semspecAuth.push(String(req.headers.authorization ?? ""))
    }
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ code: 0, data: { total: 0, assets: [] } }))
  })
  await new Promise<void>(resolve => semspecServer.listen(0, "127.0.0.1", () => {
    semspecUrl = `http://127.0.0.1:${(semspecServer.address() as AddressInfo).port}`
    resolve()
  }))
})

afterAll(() => {
  if (previousBridgeUrl === undefined) delete process.env.DATAFORGE_DSH_BRIDGE_URL
  else process.env.DATAFORGE_DSH_BRIDGE_URL = previousBridgeUrl
  if (previousContextDir === undefined) delete process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR
  else process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR = previousContextDir
  if (previousBridgeToken === undefined) delete process.env.DATAFORGE_DSH_BRIDGE_TOKEN
  else process.env.DATAFORGE_DSH_BRIDGE_TOKEN = previousBridgeToken
  bridgeServer?.close()
  semspecServer?.close()
  fs.rmSync(root, { recursive: true, force: true })
})

describe("ACP 会话级工作区", () => {
  it("双会话分别初始化独立 .vds，模式白名单不依赖 agent.name", async () => {
    const docsRoot = path.join(root, "project-docs")
    const codeRoot = path.join(root, "project-code")
    fs.mkdirSync(docsRoot, { recursive: true })
    fs.mkdirSync(codeRoot, { recursive: true })
    bind("docs-a", "docs", docsRoot)
    bind("code-b", "code", codeRoot)

    const host = createHost()
    const config = { apiHost: "http://127.0.0.1:9" }
    applyVds(host, config)
    applyGateway(host, config)
    applyCompiler(host, config)
    applyDocs(host, config)
    applyCode(host, config)

    const docsAgent = agent("docs-a", docsRoot)
    const codeAgent = agent("code-b", codeRoot)
    const docsVisible = await host.registrationOptions.get("vds_readOutline")?.when?.({ agent: docsAgent, signal: new AbortController().signal })
    const codeCannotReadDocs = await host.registrationOptions.get("vds_readOutline")?.when?.({ agent: codeAgent, signal: new AbortController().signal })
    const codeVisible = await host.registrationOptions.get("vds_codeOutline")?.when?.({ agent: codeAgent, signal: new AbortController().signal })
    const docsCannotWriteCode = await host.registrationOptions.get("vds_patchCode")?.when?.({ agent: docsAgent, signal: new AbortController().signal })
    expect(docsVisible).toBe(true)
    expect(codeCannotReadDocs).toBe(false)
    expect(codeVisible).toBe(true)
    expect(docsCannotWriteCode).toBe(false)

    const scaffolded = await host.call("docs_scaffold", { kind: "design", domain: "ORDER" }, docsAgent)
    expect(scaffolded).toMatchObject({ ok: true })
    const artifact = (scaffolded as { data: { artifact: string } }).data.artifact
    expect(fs.existsSync(path.join(docsRoot, artifact))).toBe(true)
    expect(fs.existsSync(path.join(codeRoot, artifact))).toBe(false)
    expect(fs.existsSync(path.join(docsRoot, ".vds"))).toBe(true)
    expect(fs.existsSync(path.join(codeRoot, ".vds"))).toBe(false)

    const outline = await host.call("vds_readOutline", { artifact }, docsAgent)
    expect(outline).toMatchObject({ ok: true })
    const crossRead = await host.call("vds_readOutline", { artifact }, codeAgent)
    // 工具在真实 dsh 中不可见；即使绕过 when 直接调用，也只能在 codeRoot 中查找。
    expect(crossRead).toMatchObject({ ok: false })

    const missing = await host.call("vds_readOutline", { artifact }, agent("unbound-c", path.join(root, "missing")))
    expect(missing).toMatchObject({ ok: false, error: { code: "E_ARGS" } })
  })

  it("docs_readSourceDdl 只读读取 ddl/ 源表 DDL，拒绝非 DDL 路径与其他模式", async () => {
    const workspace = path.join(root, "source-ddl")
    fs.mkdirSync(path.join(workspace, "ddl/hive"), { recursive: true })
    fs.writeFileSync(path.join(workspace, "ddl/hive/olist_ods.sql"), "CREATE TABLE olist_orders (\n  order_id STRING\n);")
    bind("ddl-docs", "docs", workspace)
    bind("ddl-code", "code", workspace)
    const host = createHost()
    const config = { apiHost: "http://127.0.0.1:9" }
    applyVds(host, config)
    applyGateway(host, config)
    applyCompiler(host, config)
    applyDocs(host, config)
    applyCode(host, config)
    const docsAgent = agent("ddl-docs", workspace)
    const codeAgent = agent("ddl-code", workspace)

    const full = await host.call("docs_readSourceDdl", { file: "ddl/hive/olist_ods.sql" }, docsAgent) as {
      ok: boolean
      data?: { totalLines: number; lines: string[] }
    }
    expect(full).toMatchObject({ ok: true, data: { totalLines: 3 } })
    expect(full.data!.lines).toEqual(["CREATE TABLE olist_orders (", "  order_id STRING", ");"])

    const ranged = await host.call("docs_readSourceDdl", { file: "ddl/hive/olist_ods.sql", range: [2, 2] }, docsAgent) as {
      ok: boolean
      data?: { lines: string[]; lineStart: number; lineEnd: number }
    }
    expect(ranged).toMatchObject({ ok: true, data: { lineStart: 2, lineEnd: 2, lines: ["  order_id STRING"] } })

    expect(await host.call("docs_readSourceDdl", { file: "docs/X/X_数仓设计.md" }, docsAgent))
      .toMatchObject({ ok: false, error: { code: "E_TOOL_FORBIDDEN" } })
    expect(await host.call("docs_readSourceDdl", { file: "sql/hive/dwd/x.sql" }, docsAgent))
      .toMatchObject({ ok: false, error: { code: "E_TOOL_FORBIDDEN" } })
    expect(await host.call("docs_readSourceDdl", { file: "ddl/../sql/hive/x.sql" }, docsAgent))
      .toMatchObject({ ok: false, error: { code: "E_ARGS" } })
    expect(await host.call("docs_readSourceDdl", { file: "ddl/hive/missing.sql" }, docsAgent))
      .toMatchObject({ ok: false, error: { code: "VDS_NOT_FOUND" } })
    expect(await host.call("docs_readSourceDdl", { file: "ddl/hive/olist_ods.sql", range: [1, 99] }, docsAgent))
      .toMatchObject({ ok: false, error: { code: "VDS_BAD_RANGE" } })
    expect(await host.call("docs_readSourceDdl", { file: "ddl/hive/olist_ods.sql" }, codeAgent))
      .toMatchObject({ ok: false, error: { code: "E_TOOL_FORBIDDEN" } })
  })

  it("code_readDesignDoc 只读读取本地数仓设计文档，拒绝非设计文档与其他模式", async () => {
    const workspace = path.join(root, "code-read-design-doc")
    const docPath = "docs/ORDER/ORDER_数仓设计.md"
    fs.mkdirSync(path.dirname(path.join(workspace, docPath)), { recursive: true })
    fs.writeFileSync(path.join(workspace, docPath), "# 设计\n\n## 2.2 指标定义\n| 指标编码 |", "utf8")
    fs.writeFileSync(path.join(workspace, "docs/ORDER/notes.md"), "# 其他", "utf8")
    bind("design-code", "code", workspace)
    bind("design-docs", "docs", workspace)
    const host = createHost()
    const config = { apiHost: "http://127.0.0.1:9" }
    applyVds(host, config)
    applyGateway(host, config)
    applyCompiler(host, config)
    applyDocs(host, config)
    applyCode(host, config)
    const codeAgent = agent("design-code", workspace)
    const docsAgent = agent("design-docs", workspace)

    const full = await host.call("code_readDesignDoc", { designDoc: docPath }, codeAgent) as {
      ok: boolean
      data?: { totalLines: number; lines: string[] }
    }
    expect(full).toMatchObject({ ok: true, data: { totalLines: 4 } })
    expect(full.data!.lines).toEqual(["# 设计", "", "## 2.2 指标定义", "| 指标编码 |"])

    const ranged = await host.call("code_readDesignDoc", { designDoc: docPath, range: [3, 3] }, codeAgent) as {
      ok: boolean
      data?: { lineStart: number; lineEnd: number; lines: string[] }
    }
    expect(ranged).toMatchObject({ ok: true, data: { lineStart: 3, lineEnd: 3, lines: ["## 2.2 指标定义"] } })

    expect(await host.call("code_readDesignDoc", { designDoc: "docs/ORDER/notes.md" }, codeAgent))
      .toMatchObject({ ok: false, error: { code: "E_TOOL_FORBIDDEN" } })
    expect(await host.call("code_readDesignDoc", { designDoc: "sql/hive/dwd/x.sql" }, codeAgent))
      .toMatchObject({ ok: false, error: { code: "E_TOOL_FORBIDDEN" } })
    expect(await host.call("code_readDesignDoc", { designDoc: "docs/../sql/hive/x.sql" }, codeAgent))
      .toMatchObject({ ok: false, error: { code: "E_TOOL_FORBIDDEN" } })
    expect(await host.call("code_readDesignDoc", { designDoc: "docs/ORDER/missing_数仓设计.md" }, codeAgent))
      .toMatchObject({ ok: false, error: { code: "VDS_NOT_FOUND" } })
    expect(await host.call("code_readDesignDoc", { designDoc: docPath, range: [1, 99] }, codeAgent))
      .toMatchObject({ ok: false, error: { code: "VDS_BAD_RANGE" } })
    expect(await host.call("code_readDesignDoc", { designDoc: docPath }, docsAgent))
      .toMatchObject({ ok: false, error: { code: "E_TOOL_FORBIDDEN" } })
  })

  it("docs_writeTargetDdl 支持多引擎目标表 DDL（ddl/{engine}/{db}/），落盘前规范校验并拒绝源表覆盖/非法格式/未知引擎/其他模式", async () => {
    const workspace = path.join(root, "target-ddl")
    const sourceDdlFile = "ddl/hive/olist_ods/olist_ods.sql"
    fs.mkdirSync(path.dirname(path.join(workspace, sourceDdlFile)), { recursive: true })
    fs.writeFileSync(path.join(workspace, sourceDdlFile), "CREATE TABLE olist_orders (\n  order_id STRING\n);")
    bind("target-ddl-docs", "docs", workspace)
    bind("target-ddl-code", "code", workspace)
    const host = createHost()
    const config = { apiHost: "http://127.0.0.1:9" }
    applyVds(host, config)
    applyGateway(host, config)
    applyCompiler(host, config)
    applyDocs(host, config)
    applyCode(host, config)
    const docsAgent = agent("target-ddl-docs", workspace)
    const codeAgent = agent("target-ddl-code", workspace)

    const header = (entity: string, layer: string) => `-- @entity: ${entity}\n-- @layer: ${layer}\n\n`
    const ddl = `${header("olist_dwd.dwd_olist_order_item_sales_d", "dwd")}CREATE TABLE IF NOT EXISTS olist_dwd.dwd_olist_order_item_sales_d (
  order_id STRING COMMENT '订单ID',
  order_purchase_date TIMESTAMP COMMENT '下单时间',
  price DOUBLE COMMENT '商品价格'
)
PARTITIONED BY (dt STRING)
STORED AS PARQUET
TBLPROPERTIES (
  'primary_key'='order_id',
  'table_type'='fact',
  'business_domains'='order'
);`
    const hiveFile = "ddl/hive/olist_dwd/dwd_olist_order_item_sales_d.sql"
    const created = await host.call("docs_writeTargetDdl", { file: hiveFile, content: ddl }, docsAgent) as {
      ok: boolean
      data?: { file: string; engine?: string; version: number }
    }
    expect(created).toMatchObject({ ok: true, data: { file: hiveFile, engine: "hive", version: 1 } })
    expect(fs.readFileSync(path.join(workspace, hiveFile), "utf8")).toContain("dwd_olist_order_item_sales_d")

    const updated = await host.call("docs_writeTargetDdl", {
      file: hiveFile,
      content: ddl.replace("price DOUBLE", "price DOUBLE COMMENT '商品价格'\n  ,freight_value DOUBLE COMMENT '运费'"),
    }, docsAgent) as { ok: boolean; data?: { version: number } }
    expect(updated).toMatchObject({ ok: true, data: { version: 2 } })

    // 多引擎目标表 DDL：doris / clickhouse / mysql / pg（各自使用独立目标表，禁止跨引擎重复建表）
    const dorisDdl = `${header("olist_dwd.dwd_olist_doris_order_d", "dwd")}CREATE TABLE IF NOT EXISTS olist_dwd.dwd_olist_doris_order_d (
  \`order_id\` VARCHAR(64) COMMENT '订单ID',
  \`price\` DECIMAL(18, 2) COMMENT '商品价格'
) ENGINE=OLAP
UNIQUE KEY (\`order_id\`)
DISTRIBUTED BY HASH(\`order_id\`) BUCKETS 10
PROPERTIES (
  "business_domains" = "order",
  "table_type" = "fact"
);`
    expect(await host.call("docs_writeTargetDdl", { file: "ddl/doris/olist_dwd/dwd_olist_doris_order_d.sql", content: dorisDdl }, docsAgent))
      .toMatchObject({ ok: true, data: { engine: "doris" } })

    const clickhouseDdl = `${header("olist_dwd.dwd_olist_clickhouse_order_d", "dwd")}CREATE TABLE IF NOT EXISTS olist_dwd.dwd_olist_clickhouse_order_d (
  order_id String,
  price Decimal(18, 2)
) ENGINE = MergeTree()
ORDER BY (order_id)
COMMENT '{"business_domains":["order"],"table_type":"fact"}';`
    expect(await host.call("docs_writeTargetDdl", { file: "ddl/clickhouse/olist_dwd/dwd_olist_clickhouse_order_d.sql", content: clickhouseDdl }, docsAgent))
      .toMatchObject({ ok: true, data: { engine: "clickhouse" } })

    const mysqlDdl = `${header("olist_dwd.dwd_olist_mysql_order_d", "dwd")}CREATE TABLE IF NOT EXISTS olist_dwd.dwd_olist_mysql_order_d (
  \`order_id\` VARCHAR(64),
  \`price\` DECIMAL(18, 2),
  PRIMARY KEY (\`order_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='{"business_domains":["order"],"table_type":"fact"}';`
    expect(await host.call("docs_writeTargetDdl", { file: "ddl/mysql/olist_dwd/dwd_olist_mysql_order_d.sql", content: mysqlDdl }, docsAgent))
      .toMatchObject({ ok: true, data: { engine: "mysql" } })

    const pgDdl = `${header("olist_dwd.dwd_olist_pg_order_d", "dwd")}CREATE TABLE IF NOT EXISTS olist_dwd.dwd_olist_pg_order_d (
  order_id VARCHAR(64),
  price DECIMAL(18, 2),
  PRIMARY KEY (order_id)
);
COMMENT ON TABLE olist_dwd.dwd_olist_pg_order_d IS '{"business_domains":["order"],"table_type":"fact"}';`
    expect(await host.call("docs_writeTargetDdl", { file: "ddl/pg/olist_dwd/dwd_olist_pg_order_d.sql", content: pgDdl }, docsAgent))
      .toMatchObject({ ok: true, data: { engine: "pg" } })

    // 落盘前规范校验：缺少 @entity/@layer、多表、文件名与表名不一致、重复建表、格式不符都拒绝写盘
    const noAnchor = `CREATE TABLE IF NOT EXISTS olist_dwd.dwd_olist_no_anchor_d (
  order_id STRING
)
PARTITIONED BY (dt STRING)
STORED AS PARQUET
TBLPROPERTIES ('primary_key'='order_id','table_type'='fact','business_domains'='order');`
    expect(await host.call("docs_writeTargetDdl", { file: "ddl/hive/olist_dwd/dwd_olist_no_anchor_d.sql", content: noAnchor }, docsAgent))
      .toMatchObject({ ok: false, error: { code: "PC_SEMANTIC_INVALID" } })
    const before = fs.readFileSync(path.join(workspace, sourceDdlFile), "utf8")
    expect(await host.call("docs_writeTargetDdl", {
      file: "ddl/hive/olist_dwd/dwd_olist_multi_d.sql",
      content: `${header("olist_dwd.dwd_olist_multi_d", "dwd")}${ddl.slice(ddl.indexOf("CREATE")).replace("dwd_olist_order_item_sales_d", "dwd_olist_multi_d")}\n${ddl.slice(ddl.indexOf("CREATE")).replace("dwd_olist_order_item_sales_d", "dwd_olist_multi_2_d")}`,
    }, docsAgent)).toMatchObject({ ok: false, error: { code: "PC_SEMANTIC_INVALID" } })
    expect(await host.call("docs_writeTargetDdl", { file: "ddl/hive/olist_dwd/dwd_olist_order_item_sales_d_other.sql", content: ddl }, docsAgent))
      .toMatchObject({ ok: false, error: { code: "PC_SEMANTIC_INVALID" } })
    // 路径库目录必须与 @entity/CREATE TABLE 库名一致
    expect(await host.call("docs_writeTargetDdl", {
      file: "ddl/hive/olist_ods/dwd_olist_order_item_sales_d.sql",
      content: ddl,
    }, docsAgent)).toMatchObject({ ok: false, error: { code: "PC_SEMANTIC_INVALID" } })
    expect(await host.call("docs_writeTargetDdl", {
      file: "ddl/hive/olist_dwd/dwd_olist_duplicate_d.sql",
      content: ddl.replaceAll("dwd_olist_order_item_sales_d", "dwd_olist_duplicate_d"),
    }, docsAgent)).toMatchObject({ ok: true })
    expect(await host.call("docs_writeTargetDdl", { file: hiveFile, content: ddl }, docsAgent)).toMatchObject({ ok: true })
    fs.unlinkSync(path.join(workspace, "ddl/hive/olist_dwd/dwd_olist_duplicate_d.sql"))

    // 引擎与内容不匹配：Doris 语法写到 hive 路径、或 Doris 缺少 DISTRIBUTED BY
    expect(await host.call("docs_writeTargetDdl", { file: "ddl/hive/olist_dws/dws_olist_x_d.sql", content: dorisDdl }, docsAgent))
      .toMatchObject({ ok: false, error: { code: "PC_SEMANTIC_INVALID" } })
    expect(await host.call("docs_writeTargetDdl", {
      file: "ddl/doris/olist_dwd/dwd_olist_doris_order_d.sql",
      content: dorisDdl.replace(/DISTRIBUTED BY HASH[^\n]*\n/i, ""),
    }, docsAgent))
      .toMatchObject({ ok: false, error: { code: "PC_SEMANTIC_INVALID" } })
    expect(await host.call("docs_writeTargetDdl", { file: sourceDdlFile, content: ddl }, docsAgent))
      .toMatchObject({ ok: false, error: { code: "E_TOOL_FORBIDDEN" } })
    expect(fs.readFileSync(path.join(workspace, sourceDdlFile), "utf8")).toBe(before)
    expect(await host.call("docs_writeTargetDdl", { file: "ddl/hive/olist_dws/dws_olist_x.sql", content: "CREATE TABLE olist_dws.x (a STRING);" }, docsAgent))
      .toMatchObject({ ok: false, error: { code: "PC_SEMANTIC_INVALID" } })
    expect(await host.call("docs_writeTargetDdl", { file: "ddl/../sql/hive/x.sql", content: ddl }, docsAgent))
      .toMatchObject({ ok: false, error: { code: "E_TOOL_FORBIDDEN" } })
    expect(await host.call("docs_writeTargetDdl", { file: "ddl/oracle/olist_dwd/dwd_olist_order_item_sales_d.sql", content: ddl }, docsAgent))
      .toMatchObject({ ok: false, error: { code: "E_TOOL_FORBIDDEN" } })
    // Flink/Spark 是计算引擎，不是存储引擎，不作为目标表 DDL 目录
    expect(await host.call("docs_writeTargetDdl", { file: "ddl/spark/olist_dwd/dwd_olist_order_item_sales_d.sql", content: ddl }, docsAgent))
      .toMatchObject({ ok: false, error: { code: "E_TOOL_FORBIDDEN" } })
    expect(await host.call("docs_writeTargetDdl", { file: "ddl/flink/olist_dwd/dwd_olist_order_item_sales_d.sql", content: ddl }, docsAgent))
      .toMatchObject({ ok: false, error: { code: "E_TOOL_FORBIDDEN" } })
    // 旧式平铺 ddl/<engine>/<表名>.sql 不再允许写入
    expect(await host.call("docs_writeTargetDdl", { file: "ddl/hive/dwd_olist_order_item_sales_d.sql", content: ddl }, docsAgent))
      .toMatchObject({ ok: false, error: { code: "E_TOOL_FORBIDDEN" } })
    expect(await host.call("docs_writeTargetDdl", { file: hiveFile, content: ddl }, codeAgent))
      .toMatchObject({ ok: false, error: { code: "E_TOOL_FORBIDDEN" } })
  })

  it("拒绝越界路径和 ACP cwd 不一致", async () => {
    const workspace = path.join(root, "safe")
    const outside = path.join(root, "outside")
    fs.mkdirSync(workspace, { recursive: true })
    fs.mkdirSync(outside, { recursive: true })
    bind("safe-docs", "docs", workspace)
    const host = createHost()
    applyVds(host, {})
    const docsAgent = agent("safe-docs", workspace)
    const traversal = await host.call("vds_readOutline", { artifact: "../outside/a.md" }, docsAgent)
    expect(traversal).toMatchObject({ ok: false, error: { code: "E_ARGS" } })
    const wrongCwd = await host.call("vds_readOutline", { artifact: "docs/a.md" }, agent("safe-docs", outside))
    expect(wrongCwd).toMatchObject({ ok: false })
  })

  it("绕过 when 直接执行仍按会话模式拒绝，并阻止固定 .tmp 符号链接逃逸", async (ctx) => {
    const workspace = path.join(root, "execute-safe")
    const outside = path.join(root, "execute-outside")
    fs.mkdirSync(workspace, { recursive: true })
    fs.mkdirSync(outside, { recursive: true })
    bind("execute-docs", "docs", workspace)
    bind("execute-code", "code", workspace)
    bind("execute-diag", "code", workspace, "turn-diag", "diag")
    const host = createHost()
    const guards: Array<(exec: unknown) => unknown> = []
    ;(host as unknown as { tools: { guard: (guard: (exec: unknown) => unknown) => void } }).tools.guard = guard => { guards.push(guard) }
    const config = { apiHost: "http://127.0.0.1:9" }
    applyVds(host, config)
    applyGateway(host, config)
    applyCompiler(host, config)
    applyDocs(host, config)
    applyCode(host, config)
    const docsAgent = agent("execute-docs", workspace)
    const codeAgent = agent("execute-code", workspace)
    const diagAgent = agent("execute-diag", workspace)

    // 即使调用方绕过工具可见性直接 dispatch，执行层也必须复查模式。
    const docsCannotCode = await host.call("vds_newCodeFile", { file: "sql/hive/dwd/x.sql", content: "select 1" }, docsAgent)
    expect(docsCannotCode).toMatchObject({ ok: false, error: { code: "E_TOOL_FORBIDDEN" } })
    const codeCannotDocs = await host.call("docs_designDoc", { operation: "validate", docPath: "docs/X/X_数仓设计.md" }, codeAgent)
    expect(codeCannotDocs).toMatchObject({ ok: false, error: { code: "E_TOOL_FORBIDDEN" } })

    // 旧实现的可预测临时文件 x.sql.tmp 不能成为写出工作区的通道。
    const target = path.join(workspace, "sql/hive/dwd/escape.sql")
    fs.mkdirSync(path.dirname(target), { recursive: true })
    const outsideTemp = path.join(outside, "escaped.sql")
    fs.writeFileSync(outsideTemp, "outside", { mode: 0o600 })
    symlinkOrSkip(outsideTemp, `${target}.tmp`, undefined, ctx)
    const created = await host.call("vds_newCodeFile", { file: "sql/hive/dwd/escape.sql", content: "select 1" }, codeAgent)
    expect(created).toMatchObject({ ok: true })
    expect(fs.readFileSync(target, "utf8")).toBe("select 1")
    expect(fs.readFileSync(outsideTemp, "utf8")).toBe("outside")
    expect(fs.lstatSync(`${target}.tmp`).isSymbolicLink()).toBe(true)
    fs.unlinkSync(`${target}.tmp`)

    expect(guards).toHaveLength(1)
    const nativeWrite = guards[0]!({ name: "write", agent: codeAgent, arguments: { file_path: "/tmp/outside" } }) as string
    expect(nativeWrite).toContain("E_TOOL_FORBIDDEN")
    const nativeBash = guards[0]!({ name: "bash", agent: docsAgent, arguments: { command: "cat /etc/passwd" } }) as string
    expect(nativeBash).toContain("E_TOOL_FORBIDDEN")
    // docs/code 轮次允许只读探索：read/glob/grep 放行，但路径必须留在工作区内。
    for (const readonlyAgent of [docsAgent, codeAgent]) {
      for (const [name, args] of [
        ["read", { file_path: "docs/X/X_数仓设计.md" }],
        ["glob", { pattern: "sql/**/*.sql" }],
        ["grep", { pattern: "@metric", path: "sql/hive" }],
      ] as const) {
        expect(guards[0]!({ name, agent: readonlyAgent, arguments: args }), name).toBeUndefined()
      }
    }
    expect(guards[0]!({ name: "read", agent: codeAgent, arguments: { file_path: "../outside/secret.txt" } })).toContain("E_PATH_TRAVERSAL")
    expect(guards[0]!({ name: "read", agent: codeAgent, arguments: { file_path: "/etc/passwd" } })).toContain("E_PATH_TRAVERSAL")
    expect(guards[0]!({ name: "glob", agent: docsAgent, arguments: { pattern: "**/*", path: "../outside" } })).toContain("E_PATH_TRAVERSAL")
    // 诊断轮次（非 docs/code 业务 agent）仍不能用原生只读工具。
    expect(guards[0]!({ name: "read", agent: diagAgent, arguments: { file_path: "docs/a.md" } })).toContain("E_TOOL_FORBIDDEN")

    // 写入/执行类原生工具在 docs/code/diag 轮次一律拒绝：写入只能走受管 vds_* 工具。
    for (const nativeAgent of [docsAgent, codeAgent, diagAgent]) {
      for (const name of ["write", "bash", "apply_patch", "working_directory", "edit"]) {
        const blocked = guards[0]!({ name, agent: nativeAgent, arguments: { file_path: "notes/local.md" } }) as string
        expect(blocked).toContain("E_TOOL_FORBIDDEN")
      }
    }
  })

  it("拒绝旧 general 模式会话绑定，不提供降级通道", async () => {
    const workspace = path.join(root, "general-rejected")
    fs.mkdirSync(workspace, { recursive: true })
    const legacy = {
      schemaVersion: 3,
      acpSessionId: "legacy-general",
      dataforgeSessionId: "df-legacy-general",
      turnId: "legacy-turn",
      mode: "general",
      workspace,
      taskProfile: "diag",
      bridgeUrl,
    }
    fs.writeFileSync(path.join(contextDir, sessionContextFileName("legacy-general")), JSON.stringify(legacy), { mode: 0o600 })
    const host = createHost()
    applyVds(host, { apiHost: "http://127.0.0.1:9" })
    const result = await host.call("vds_readOutline", { artifact: "docs/a.md" }, agent("legacy-general", workspace))
    expect(result).toMatchObject({ ok: false, error: { code: "E_ARGS" } })
    expect((result as { error: { message: string } }).error.message).toContain("E_SESSION_CONTEXT_INVALID")
  })

  it("内部 .vds 符号链接和悬空 scaffold 链接均不能写出工作区", async (ctx) => {
    const workspace = path.join(root, "jail-safe")
    const outside = path.join(root, "jail-outside")
    fs.mkdirSync(workspace, { recursive: true })
    fs.mkdirSync(outside, { recursive: true })
    bind("jail-code", "code", workspace)
    bind("jail-docs", "docs", workspace)
    const host = createHost()
    const config = { apiHost: "http://127.0.0.1:9" }
    applyVds(host, config)
    applyGateway(host, config)
    applyCompiler(host, config)
    applyDocs(host, config)
    applyCode(host, config)

    const vdsLink = path.join(workspace, ".vds")
    symlinkOrSkip(outside, vdsLink, "dir", ctx)
    const codeAgent = agent("jail-code", workspace)
    const internalEscape = await host.call("vds_newCodeFile", { file: "sql/hive/dwd/x.sql", content: "select 1" }, codeAgent)
    expect(internalEscape).toMatchObject({ ok: false, error: { code: "E_PATH_ESCAPE" } })
    expect(fs.readdirSync(outside)).toHaveLength(0)
    fs.unlinkSync(vdsLink)

    const docsAgent = agent("jail-docs", workspace)
    const docRelative = "docs/LINK/LINK_数仓设计.md"
    const docAbsolute = path.join(workspace, docRelative)
    fs.mkdirSync(path.dirname(docAbsolute), { recursive: true })
    const outsideDoc = path.join(outside, "escaped-design.md")
    fs.writeFileSync(outsideDoc, "outside")
    fs.unlinkSync(outsideDoc)
    fs.symlinkSync(outsideDoc, docAbsolute)
    const dangling = await host.call("docs_scaffold", { kind: "design", domain: "LINK" }, docsAgent)
    expect(dangling).toMatchObject({ ok: false, error: { code: "E_PATH_ESCAPE" } })
    expect(fs.existsSync(outsideDoc)).toBe(false)
    expect(fs.lstatSync(docAbsolute).isSymbolicLink()).toBe(true)
  })

  it("发布 pin 按 DataForge 会话而不是 ACP id 恢复", async () => {
    const workspace = path.join(root, "pin-stable")
    fs.mkdirSync(workspace, { recursive: true })
    const context: DshSessionContext = {
      schemaVersion: 3, acpSessionId: "acp-old", dataforgeSessionId: "df-stable-session", turnId: "t1",
      mode: "code", workspace, taskProfile: "dw-dev", bridgeUrl,
    }
    fs.writeFileSync(path.join(contextDir, sessionContextFileName("acp-old")), JSON.stringify(context))
    const { runtimeFor } = await import("../../src/runtime/session-runtime")
    const { runWithAgent } = await import("../../src/sdk/execution")
    await runWithAgent(agent("acp-old", workspace), async () => {
      runtimeFor({}).publishVersion = 12
    })
    context.acpSessionId = "acp-new"
    context.turnId = "t2"
    fs.writeFileSync(path.join(contextDir, sessionContextFileName("acp-new")), JSON.stringify(context))
    await runWithAgent(agent("acp-new", workspace), async () => {
      expect(runtimeFor({}).publishVersion).toBe(12)
    })
    const pinFiles = fs.readdirSync(path.join(workspace, ".vds/sessions"))
    expect(pinFiles.some(name => name.includes("df-stable-session"))).toBe(true)
  })

  it("会话释放回调移除运行时且重复释放幂等，不删除工作区数据", async () => {
    const workspace = path.join(root, "release-session")
    fs.mkdirSync(workspace, { recursive: true })
    bind("release-acp", "code", workspace)
    const { runtimeFor } = await import("../../src/runtime/session-runtime")
    const { runWithAgent } = await import("../../src/sdk/execution")
    const { releaseSession } = await import("../../src/sdk/session-lifecycle")
    let previous: { publishVersion?: number } | undefined
    await runWithAgent(agent("release-acp", workspace), async () => {
      previous = runtimeFor({})
      previous.publishVersion = 19
    })
    releaseSession({ acpSessionId: "release-acp", dataforgeSessionId: "df-release-acp" })
    await runWithAgent(agent("release-acp", workspace), async () => {
      expect(runtimeFor({})).not.toBe(previous)
    })
    // 回调只清内存状态；绑定文件由 Theia 删除 ACP 会话时移除，工作区文件不受影响。
    expect(fs.existsSync(path.join(contextDir, sessionContextFileName("release-acp")))).toBe(true)
    fs.rmSync(path.join(contextDir, sessionContextFileName("release-acp")))
    const { requireSession } = await import("../../src/sdk/session-context")
    await expect(runWithAgent(agent("release-acp", workspace), async () => requireSession()))
      .rejects.toThrow("E_SESSION_CONTEXT_MISSING")
    expect(() => releaseSession({ acpSessionId: "release-acp", dataforgeSessionId: "df-release-acp" })).not.toThrow()
  })

  it("绑定文件缺失时按最后已知 DF id 释放运行时，而不是只清 ACP key", async () => {
    const workspace = path.join(root, "release-df-runtime")
    fs.mkdirSync(workspace, { recursive: true })
    bind("release-df", "code", workspace)
    const { runtimeFor } = await import("../../src/runtime/session-runtime")
    const { runWithAgent } = await import("../../src/sdk/execution")
    const { requireSession } = await import("../../src/sdk/session-context")
    let previous: { publishVersion?: number } | undefined
    await runWithAgent(agent("release-df", workspace), async () => {
      previous = runtimeFor({})
      previous.publishVersion = 23
    })
    fs.rmSync(path.join(contextDir, sessionContextFileName("release-df")))
    await expect(runWithAgent(agent("release-df", workspace), async () => requireSession()))
      .rejects.toThrow("E_SESSION_CONTEXT_MISSING")
    // 重新绑定同一 DF 会话后必须创建新 runtime；publishVersion=23 可从工作区
    // 持久化 pin 恢复，这是既有设计，不代表旧 runtime 对象仍被复用。
    bind("release-df", "code", workspace)
    await runWithAgent(agent("release-df", workspace), async () => {
      expect(runtimeFor({})).not.toBe(previous)
      expect(runtimeFor({}).publishVersion).toBe(23)
    })
  })

  it("诊断轮次直接 dispatch 共享写工具也被拒绝", async () => {
    const workspace = path.join(root, "diag-deny")
    fs.mkdirSync(workspace, { recursive: true })
    bind("diag-write", "code", workspace, "turn-diag", "diag")
    const host = createHost()
    const config = { apiHost: "http://127.0.0.1:9" }
    applyVds(host, config)
    applyGateway(host, config)
    applyCompiler(host, config)
    applyCode(host, config)
    const { apply: applyOrchestrator } = await import("../../src/plugins/df-orchestrator")
    const { apply: applyWatcher } = await import("../../src/plugins/df-diff-watcher")
    applyOrchestrator(host, config)
    applyWatcher(host, config)
    const diag = agent("diag-write", workspace)
    const queued = await host.call("orchestrator_enqueueCodeTasks", { publishVersion: 12 }, diag)
    expect(queued).toMatchObject({ ok: false, error: { code: "E_TOOL_FORBIDDEN" } })
    const refreshed = await host.call("watcher_refresh", {}, diag)
    expect(refreshed).toMatchObject({ ok: false, error: { code: "E_TOOL_FORBIDDEN" } })
  })

  it("不同会话的语义规约请求使用各自后端 token", async () => {
    const workspaceA = path.join(root, "backend-a")
    const workspaceB = path.join(root, "backend-b")
    fs.mkdirSync(workspaceA, { recursive: true })
    fs.mkdirSync(workspaceB, { recursive: true })
    bind("backend-docs", "docs", workspaceA, "turn-a")
    bind("backend-code", "code", workspaceB, "turn-b")
    const host = createHost()
    const config = { apiHost: semspecUrl }
    applyVds(host, config)
    applyGateway(host, config)
    semspecAuth.length = 0

    const docsResult = await host.call("semspec_publishedList", { entityType: "Metric" }, agent("backend-docs", workspaceA))
    const codeResult = await host.call("semspec_publishedList", { entityType: "Metric" }, agent("backend-code", workspaceB))
    expect(docsResult).toMatchObject({ ok: true })
    expect(codeResult).toMatchObject({ ok: true })
    expect(semspecAuth).toContain("Bearer token-for-df-backend-docs")
    expect(semspecAuth).toContain("Bearer token-for-df-backend-code")
    for (const id of ["backend-docs", "backend-code"]) {
      const raw = fs.readFileSync(path.join(contextDir, sessionContextFileName(id)), "utf8")
      expect(raw).not.toContain("token-for-df-")
      expect(raw).not.toContain("capability-token")
    }
  })
})
