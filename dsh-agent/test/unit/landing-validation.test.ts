/** 落盘前规范校验 + 工作区只读探索（workspace_list / 原生 read-only guard）。 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createHost } from "../support/host"
import { apply as applyVds } from "../../src/plugins/df-vds"
import { validateTargetDdl } from "../../src/core/protocol/target-ddl-validation"
import { staticLint } from "../../src/core/code/sandbox"
import { VdsStore } from "../../src/core/vds/store"
import { fingerprint } from "../../src/core/vds/fingerprint"
import { workspaceLayout } from "../../src/sdk/workspace"

const HIVE_DDL = `-- @entity: olist_dwd.dwd_order_d
-- @layer: dwd

CREATE TABLE IF NOT EXISTS olist_dwd.dwd_order_d (
  order_id STRING COMMENT '订单ID',
  pay_amt DECIMAL(18,2) COMMENT '支付金额'
)
PARTITIONED BY (dt STRING)
STORED AS PARQUET
TBLPROPERTIES (
  'primary_key'='order_id',
  'table_type'='fact',
  'business_domains'='order'
);`

function issueCodes(ddl: string, file = "ddl/hive/olist_dwd/dwd_order_d.sql", otherFiles: Array<{ file: string; content: string }> = []) {
  return validateTargetDdl({ file, engine: "hive", content: ddl, otherFiles }).map((issue) => issue.code)
}

describe("目标表 DDL 落盘前规范校验", () => {
  it("合法单表 DDL 通过", () => {
    expect(validateTargetDdl({ file: "ddl/hive/olist_dwd/dwd_order_d.sql", engine: "hive", content: HIVE_DDL })).toEqual([])
  })

  it("缺少 @entity/@layer、多表、路径/文件名不一致、@entity 格式非法均被拒绝", () => {
    expect(issueCodes(HIVE_DDL.replace("-- @entity: olist_dwd.dwd_order_d\n", ""))).toContain("ANCHOR_REQUIRED_MISSING")
    expect(issueCodes(HIVE_DDL.replace("-- @layer: dwd\n", ""))).toContain("ANCHOR_REQUIRED_MISSING")
    expect(issueCodes(HIVE_DDL.replace("-- @entity: olist_dwd.dwd_order_d", "-- @entity: table:hive/olist_dwd/dwd_order_d"))).toContain("ANCHOR_FORMAT_INVALID")
    expect(issueCodes(HIVE_DDL, "ddl/hive/olist_dwd/olist_dwd.sql")).toContain("DDL_ENTITY_MISMATCH")
    // 目录必须为 ddl/{engine}/{db}/<表名>.sql，且 db 目录必须与建表库名一致
    expect(issueCodes(HIVE_DDL, "ddl/hive/dwd_order_d.sql")).toContain("DDL_PATH_INVALID")
    expect(issueCodes(HIVE_DDL, "ddl/hive/olist_ods/dwd_order_d.sql")).toContain("DDL_ENTITY_MISMATCH")
    // 表名层前缀必须与 @layer 一致
    const layerMismatch = HIVE_DDL.replaceAll("dwd_order_d", "dws_order_d")
    expect(issueCodes(layerMismatch, "ddl/hive/olist_dwd/dws_order_d.sql")).toContain("DDL_ENTITY_MISMATCH")
    const multi = `${HIVE_DDL}\n${HIVE_DDL.replaceAll("dwd_order_d", "dwd_order_2_d")}`
    expect(issueCodes(multi)).toContain("SQL_UNSUPPORTED_CONSTRUCT")
    expect(issueCodes("")).toContain("SQL_SYNTAX_ERROR")
  })

  it("跨文件重复定义同一张表被拒绝", () => {
    const other = { file: "ddl/doris/olist_dwd/dwd_order_d.sql", content: HIVE_DDL }
    expect(issueCodes(HIVE_DDL, "ddl/hive/olist_dwd/dwd_order_d.sql", [other])).toContain("DDL_TABLE_DUPLICATE")
    expect(issueCodes(HIVE_DDL, "ddl/hive/olist_dwd/dwd_order_d.sql", [{ file: "ddl/hive/olist_dwd/dwd_order_d.sql", content: HIVE_DDL }])).not.toContain("DDL_TABLE_DUPLICATE")
  })
})

describe("SQL 锚点规范校验增强", () => {
  const metricBlock = [
    "-- @metric: m_gmv",
    "-- @metric-time: field=pay_time, grain=day, role=pay, timezone=UTC, alignment=start_inclusive_end_exclusive, required_filter=false",
  ]
  it("缺少 @metric-time 报 METRIC_TIME_MISSING；同列重复 @metric-use 或别名不一致被拒绝", () => {
    const prefix = ["INSERT OVERWRITE TABLE db.t PARTITION (dt = '${dt}')", "SELECT"]
    expect(staticLint(["-- @metric: m_gmv", "  sum(amt) AS gmv,", "SELECT 1"].join("\n")).some((issue) => issue.message.includes("METRIC_TIME_MISSING"))).toBe(true)
    const valid = [...prefix, ...metricBlock, "  sum(amt) AS gmv,", "  -- @metric-use: m_other column=other_gmv", "  sum(other_amt) AS other_gmv,", "FROM t"].join("\n")
    expect(staticLint(valid)).toEqual([])
    const dupUse = [...prefix, ...metricBlock, "  sum(amt) AS gmv,", "  -- @metric-use: m_gmv column=gmv", "  sum(amt) AS gmv,", "FROM t"].join("\n")
    expect(staticLint(dupUse).some((issue) => issue.message.includes("同列已有 @metric 定义"))).toBe(true)
    const aliasMismatch = [...prefix, ...metricBlock, "  sum(amt) AS gmv,", "  -- @metric-use: m_other column=other_gmv", "  sum(other_amt) AS wrong_alias,", "FROM t"].join("\n")
    expect(staticLint(aliasMismatch).some((issue) => issue.message.includes("必须等于所紧邻输出列的别名"))).toBe(true)
  })
})

describe("代码落盘前规范校验（VdsStore）", () => {
  let root: string
  let store: VdsStore
  const baseLines = (body: string) => [
    "/*",
    " * @备注: 目标表 dwd_olist_prod.dwd_order：测试",
    " * @引擎: hive",
    " * @依赖: 无",
    " * @程序参数: 无",
    " * @数据源: olist_hive_prod",
    " */",
    "-- @segment header",
    "-- @publish: 1",
    "-- @entity: dwd_olist_prod.dwd_order",
    "-- @layer: dwd",
    "-- @segment main",
    body,
  ]

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "landing-validation-"))
    fs.mkdirSync(path.join(root, "sql/hive/dwd_olist_prod"), { recursive: true })
    store = new VdsStore({ layout: workspaceLayout(root) })
  })

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  it("newCodeFile 拒绝不符合规范的 SQL 且不写盘", () => {
    const file = "sql/hive/dwd_olist_prod/bad.sql"
    expect(() => store.newCodeFile(file, baseLines("SELECT a FROM t ORDER BY a;").join("\n"))).toThrowError(/E_CODE_SPEC_INVALID/)
    expect(fs.existsSync(path.join(root, file))).toBe(false)
  })

  it("patchCode 拒绝引入新规范违规，允许修复既有违规", () => {
    const file = "sql/hive/dwd_olist_prod/fix.sql"
    const lines = baseLines("SELECT a FROM t ORDER BY a;")
    // 带既有违规（ORDER BY 无 LIMIT）的文件允许通过脚手架豁免路径创建
    store.newCodeFile(file, lines.join("\n"), { skipSpecValidation: true })
    // 修复既有违规：允许，且不引入新问题
    expect(() => store.patchCode(file, [{
      blockId: `${file}#C0#main`,
      op: "replace",
      lineStart: 13,
      lineEnd: 13,
      oldFingerprint: fingerprint("SELECT a FROM t ORDER BY a;"),
      newContent: ["SELECT a FROM t;"],
    }])).not.toThrow()
    expect(fs.readFileSync(path.join(root, file), "utf8")).toContain("SELECT a FROM t;")
    // 再引入新的违规（@metric 缺 @metric-time）被拒绝且不落盘
    const before = fs.readFileSync(path.join(root, file), "utf8")
    expect(() => store.patchCode(file, [{
      blockId: `${file}#C0#main`,
      op: "insert",
      lineStart: 13,
      lineEnd: 12,
      newContent: ["-- @metric: m1", "  sum(a) AS x,"],
    }])).toThrowError(/E_CODE_SPEC_INVALID/)
    expect(fs.readFileSync(path.join(root, file), "utf8")).toBe(before)
  })

  it("commitVersion 门禁包含规范校验（VDS_GATE_SPEC_INVALID）", () => {
    const file = "sql/hive/dwd_olist_prod/gate.sql"
    const lines = baseLines("SELECT a FROM t ORDER BY a;")
    store.newCodeFile(file, lines.join("\n"), { skipSpecValidation: true })
    // 仅修改 main 段行制造暂存 patch（不新增违规：ORDER BY 无 LIMIT 为既有规范问题）
    store.patchCode(file, [{
      blockId: `${file}#C0#main`,
      op: "replace",
      lineStart: 13,
      lineEnd: 13,
      oldFingerprint: fingerprint("SELECT a FROM t ORDER BY a;"),
      newContent: ["SELECT a FROM t ORDER BY a; -- staged"],
    }])
    const content = fs.readFileSync(path.join(root, file), "utf8")
    const contentHash = fingerprint(content)
    store.recordVerification({ file, kind: "dryrun", ok: true, verified: true, contentHash, recordedAt: "t" })
    store.recordVerification({ file, kind: "test", ok: true, verified: true, contentHash, rows: 1, recordedAt: "t" })
    try {
      store.commitVersion(file, { author: "agent", publishVersion: 1 })
      expect.unreachable()
    } catch (error) {
      expect((error as { code: string }).code).toBe("VDS_COMMIT_GATE_FAILED")
      expect((error as { message: string }).message).toContain("VDS_GATE_SPEC_INVALID")
    }
  })
})

describe("workspace_list 只读列举", () => {
  let root: string
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-list-"))
    fs.mkdirSync(path.join(root, "docs/olist"), { recursive: true })
    fs.mkdirSync(path.join(root, "sql/hive/dwd_olist_prod"), { recursive: true })
    fs.writeFileSync(path.join(root, "docs/olist/olist_数仓设计.md"), "# 设计", "utf8")
    fs.writeFileSync(path.join(root, "sql/hive/dwd_olist_prod/order.sql"), "SELECT 1;", "utf8")
  })
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  it("列举目录与文件、支持递归深度和数量上限、拒绝越界路径", async () => {
    const host = createHost()
    applyVds(host, { workspaceRoot: root })
    const rootList = await host.call("workspace_list", {}) as {
      ok: boolean
      data?: { path: string; entries: Array<{ path: string; type: string; size?: number }> }
    }
    expect(rootList.ok).toBe(true)
    expect(rootList.data?.path).toBe(".")
    const rootPaths = (rootList.data?.entries ?? []).map((entry) => `${entry.type}:${entry.path}`)
    expect(rootPaths).toContain("dir:docs")
    expect(rootPaths).toContain("dir:sql")
    expect(rootPaths.some((entry) => entry.includes(".vds") || entry.includes(".semspec-cache"))).toBe(false)
    const deep = await host.call("workspace_list", { depth: 4 }) as {
      data?: { entries: Array<{ path: string; type: string }> }
    }
    expect(deep.data?.entries.some((entry) => entry.path === "docs/olist/olist_数仓设计.md" && entry.type === "file")).toBe(true)
    expect(deep.data?.entries.some((entry) => entry.path === "sql/hive/dwd_olist_prod/order.sql" && entry.type === "file")).toBe(true)
    const capped = await host.call("workspace_list", { depth: 4, maxEntries: 2 }) as {
      data?: { entries: unknown[]; truncated: boolean }
    }
    expect(capped.data?.entries).toHaveLength(2)
    expect(capped.data?.truncated).toBe(true)
    const traversal = await host.call("workspace_list", { path: "../outside" }) as { ok: boolean; error?: { code: string } }
    expect(traversal.ok).toBe(false)
    expect(traversal.error?.code).toBe("E_PATH_TRAVERSAL")
  })

  it("workspace_read 读取文件/行区间/拒绝越界；workspace_search 按正则与 include 检索", async () => {
    const host = createHost()
    applyVds(host, { workspaceRoot: root })
    const read = await host.call("workspace_read", { file: "sql/hive/dwd_olist_prod/order.sql" }) as {
      ok: boolean
      data?: { file: string; totalLines: number; lines: string[]; truncated: boolean }
    }
    expect(read).toMatchObject({ ok: true, data: { file: "sql/hive/dwd_olist_prod/order.sql", totalLines: 1, lines: ["SELECT 1;"], truncated: false } })
    const missing = await host.call("workspace_read", { file: "sql/hive/dwd_olist_prod/missing.sql" }) as { ok: boolean; error?: { code: string } }
    expect(missing).toMatchObject({ ok: false, error: { code: "VDS_NOT_FOUND" } })
    expect(await host.call("workspace_read", { file: "../outside/x.sql" })).toMatchObject({ ok: false, error: { code: "E_PATH_TRAVERSAL" } })

    const searched = await host.call("workspace_search", { pattern: "SELECT\\s+1", include: "*.sql" }) as {
      ok: boolean
      data?: { matches: Array<{ file: string; line: number; text: string }>; totalMatches: number; truncated: boolean }
    }
    expect(searched.ok).toBe(true)
    expect(searched.data?.matches).toEqual([{ file: "sql/hive/dwd_olist_prod/order.sql", line: 1, text: "SELECT 1;" }])
    expect(searched.data?.totalMatches).toBe(1)
    const capped = await host.call("workspace_search", { pattern: "SELECT", maxMatches: 1 }) as { data?: { matches: unknown[]; truncated: boolean } }
    expect(capped.data?.matches).toHaveLength(1)
    expect(capped.data?.truncated).toBe(false)
    expect(await host.call("workspace_search", { pattern: "SELECT", path: "../outside" })).toMatchObject({ ok: false, error: { code: "E_PATH_TRAVERSAL" } })
  })
})
