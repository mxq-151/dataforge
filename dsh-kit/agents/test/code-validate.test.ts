import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { planTool } from "../code-agent/tools/plan"
import { checkTool, writeTool } from "../code-agent/tools/write"
import { loadDocTool } from "../code-agent/tools/load-doc"
import { DOC_CHAPTERS } from "../docs-agent/tools/build-outline"
import {
  extractSqlTables,
  mergeWhitelist,
  normalizeTableName,
  resetWhitelistForTest,
  tableViolations,
} from "../code-agent/lib/whitelist"
import { runHarnessTool } from "../code-agent/tools/run-harness"
import { planValidateTool } from "../code-agent/tools/plan-validate"
import { planReportTool } from "../code-agent/tools/plan-report"
import { deriveStack, inferWorkloadFromText, processingModeFileIssues, recommendSparkStyle } from "../code-agent/lib/processing-mode"
import { parsePlanReport, validatePlanReport } from "../code-agent/lib/plan-contract"
import {
  extractEmbeddedSql,
  extractJoinKeyPairs,
  extractSqlAliases,
  joinPairVerdict,
  resetJoinEvidenceForTest,
  type JoinEvidenceIndex,
} from "../code-agent/lib/ontology-evidence"
import {
  extractDocMetricCodes,
  resetDocMetricsForTest,
  setDocMetrics,
} from "./support/legacy-doc-metrics"
import { readDocLedger } from "../code-agent/lib/doc-ledger"
import { writeModelForDocument } from "./support/requirement-model-fixture"
import { sha256 } from "../../shared/lib/util"

const sessionId = `code-validate-${Date.now()}`

afterEach(() => {
  resetWhitelistForTest(sessionId)
  resetDocMetricsForTest(sessionId)
  resetJoinEvidenceForTest(sessionId)
})

function ctx(input?: unknown, guardFacts: Record<string, unknown> = { docHash: "sha256:test-doc", processingMode: "spark-sql" }) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "code-validate-"))
  // 真实链路中 code-plan 只在 code-load-doc 之后（planning 阶段）执行；
  // 直达工具的夹具由 executePlan 补齐可读台账和真实 docHash。
  return { sessionId, runId: sessionId, agentId: "code-agent" as const, state: "plan", workspace, backend: undefined, input, guardFacts }
}

const PLAN_LEDGER_DOC = [
  "## 5. 指标定义",
  "| 指标编码 | 指标名称 | 计算口径 |",
  "| --- | --- | --- |",
  "| M001 | 销售额 | SUM(amount) |",
  "## 6. 数据清洗规则",
  "| 规则编码 | 规则名称 | 动作 |",
  "| --- | --- | --- |",
  "| C001 | 去重 | dedupe |",
  "## 7. 数据质检规则",
  "| 规则编码 | 规则名称 | 规则类型 |",
  "| --- | --- | --- |",
  "| Q001 | 非空 | not_null |",
  "## 8. 数据模型与数仓分层设计",
  "| 设计编码 | 目标表 | 分层 |",
  "| --- | --- | --- |",
  "| D001 | dwd_orders | dwd |",
].join("\n")

/** 旧的直达 plan 单测只关注白名单/指标等局部规则；补齐生产必需的台账映射。 */
async function executePlan(
  args: Parameters<typeof planTool.execute>[0],
  base: ReturnType<typeof ctx>,
  document = PLAN_LEDGER_DOC,
): Promise<unknown> {
  const docPath = "docs/test/test_开发需求.md"
  const written = writeModelForDocument(base.workspace, docPath, document)
  const docHash = `sha256:${written.docHash}`
  const ready = {
    ...base,
    input: { ...(base.input as Record<string, unknown> | undefined), docPath },
    guardFacts: { ...base.guardFacts, docPath, docHash },
  }
  const files = args.files ?? ["sqls/dwd/plan.sql"]
  const ledger = readDocLedger(base.workspace, docPath, docHash)!
  const requirementCoverage = ledger.requirements
    .filter((item) => item.type !== "delivery")
    .map((item) => ({ requirementId: item.id, plannedFiles: [files[0]] }))
  return planTool.execute({ ...args, files, requirementCoverage }, ready)
}

describe("code-plan 表白名单校验", () => {
  it("expectedTables 已交接：越界表直接失败（E_TABLE_NOT_DECLARED）", async () => {
    const result = await executePlan(
      { tables: ["dwd_orders", "ods_magic"], metrics: [], steps: ["建表"] },
      ctx({ expectedTables: ["dwd_orders"] }),
    )
    expect(typeof result).toBe("string")
    const text = String(result)
    expect(text).toContain("E_TABLE_NOT_DECLARED")
    expect(text).toContain("ods_magic")
    expect(text).toContain('"ok":false')
  })

  it("expectedTables 已交接且表都在白名单内：通过（资产清单读取失败的警告不影响结果）", async () => {
    const result = await executePlan(
      { tables: ["dwd_orders"], metrics: ["M001"], steps: ["建表"] },
      ctx({ expectedTables: ["dwd_orders"] }),
    )
    expect(result).toMatchObject({ tables: ["dwd_orders"] })
    const warnings = (result as { warnings: string[] }).warnings.join("\n")
    expect(warnings).not.toContain("不在白名单")
  })

  it("未交接 expectedTables：越界表降级为 warning，不阻断", async () => {
    const result = await executePlan(
      { tables: ["dwd_orders", "ods_magic"], metrics: [], steps: ["建表"], designTables: ["dwd_orders"] },
      ctx(),
    )
    expect(result).toMatchObject({ tables: ["dwd_orders", "ods_magic"] })
    const warnings = (result as { warnings: string[] }).warnings.join("\n")
    expect(warnings).toContain("ods_magic")
    expect(warnings).toContain("仅警告")
  })

  it("白名单不可用（无资产清单且未交接）：跳过校验并说明", async () => {
    const result = await executePlan({ tables: ["any_table"], metrics: [], steps: ["建表"] }, ctx())
    expect(result).toMatchObject({ tables: ["any_table"] })
    expect((result as { warnings: string[] }).warnings.join("\n")).toMatch(/表白名单不可用|发布版表清单读取失败/)
  })
})

describe("code-check SQL 表引用一致性", () => {
  it("expectedTables 已交接：引用白名单外的表 → E_SQL_TABLE_LEAK（error）", async () => {
    const workspace = ctx({ expectedTables: ["dwd_orders"] })
    mergeWhitelist(sessionId, ["dwd_orders"], true)
    await writeTool.execute({ files: [{ path: "sqls/ods/t1.sql", content: "SELECT 1 FROM dwd_orders;\nSELECT * FROM ods_magic;" }] }, workspace)
    const result = await checkTool.execute(
      { files: [{ path: "sqls/ods/t1.sql", content: "SELECT 1 FROM dwd_orders;\nSELECT * FROM ods_magic;" }] },
      workspace,
    )
    expect((result as { ok: boolean }).ok).toBe(false)
    const leak = (result as { issues: Array<{ code: string; message: string }> }).issues.find(
      (issue) => issue.code === "E_SQL_TABLE_LEAK",
    )
    expect(leak?.message).toContain("ods_magic")
  })

  it("CTE 别名与注释不误报；白名单内的表正常通过", async () => {
    const workspace = ctx({ expectedTables: ["dwd_orders"] })
    mergeWhitelist(sessionId, ["dwd_orders"], true)
    const content = [
      "-- @datasource: sales.orders",
      "-- @engine: spark",
      "-- @upstream: ods_sync_daily",
      "-- @params: dt=业务日期",
      "WITH tmp AS (SELECT 1 FROM dwd_orders)",
      "SELECT * FROM tmp;",
      "-- FROM ods_magic 注释里的表不算引用",
      "INSERT INTO dwd_orders SELECT * FROM tmp;",
    ].join("\n")
    await writeTool.execute({ files: [{ path: "sqls/dwd/t2.sql", content }] }, workspace)
    const result = await checkTool.execute({ files: [{ path: "sqls/dwd/t2.sql", content }] }, workspace)
    expect((result as { ok: boolean }).ok).toBe(true)
    expect(result).toMatchObject({ verificationStatus: "not-required", testStatus: "no-tests" })
    expect((result as { issues: Array<{ code: string }> }).issues.some((issue) => issue.code.includes("TABLE_LEAK"))).toBe(false)
  })

  it("未交接 expectedTables：越界引用降级为 W_SQL_TABLE_LEAK（warning）", async () => {
    const workspace = ctx()
    mergeWhitelist(sessionId, ["dwd_orders"], false)
    const content = [
      "-- @datasource: sales.orders",
      "-- @engine: spark",
      "-- @upstream: ods_sync_daily",
      "-- @params: dt=业务日期",
      "SELECT * FROM ods_magic;",
    ].join("\n")
    await writeTool.execute({ files: [{ path: "sqls/dwd/t3.sql", content }] }, workspace)
    const result = await checkTool.execute({ files: [{ path: "sqls/dwd/t3.sql", content }] }, workspace)
    expect((result as { ok: boolean }).ok).toBe(true)
    const leak = (result as { issues: Array<{ code: string; severity: string }> }).issues.find((issue) =>
      issue.code.includes("TABLE_LEAK"),
    )
    expect(leak?.code).toBe("W_SQL_TABLE_LEAK")
    expect(leak?.severity).toBe("warning")
  })
})

describe("load-doc 重置白名单（按 run 隔离）", () => {
  it("code-load-doc 执行后清空上一轮并入的白名单", async () => {
    const workspace = ctx()
    fs.mkdirSync(path.join(workspace.workspace, "docs/sales"), { recursive: true })
    const docPath = "docs/sales/sales_开发需求.md"
    writeModelForDocument(workspace.workspace, docPath, "# doc\n")
    mergeWhitelist(sessionId, ["stale_table"], true)
    const result = await loadDocTool.execute({ docPath }, workspace)
    expect(result).toMatchObject({ domain: "sales" })
    const violations = tableViolations(["stale_table"], mergeWhitelist(sessionId, [], false).tables)
    expect(violations).toEqual(["stale_table"])
  })
})

describe("指标对齐（文档第 5 章指标编码）", () => {
  function docWithMetrics(): string {
    // 第 5 章占位是最后一章标题前的一行，这里单独构造带真实第 5 章的文档。
    const chapters = DOC_CHAPTERS.map((chapter) => {
      if (chapter.no === 5) {
        return [
          `## 5. 指标定义`,
          `指标编码：M001`,
          `指标名称：销售额`,
          `指标编码：M002`,
          `| M003 | 下单量 | 天 |`,
          `| 指标编码 | 指标名称 |` /* 表头中文不进编码 */,
          `| --- | --- |` /* 分隔行不进编码 */,
          `| M004 | 支付转化率 |`,
        ].join("\n")
      }
      return `## ${chapter.no}. ${chapter.title}\n（略）`
    })
    return chapters.join("\n")
  }

  it("extractDocMetricCodes：冒号行 + 第 5 章表格行，排除中文表头与分隔行", () => {
    expect(extractDocMetricCodes(docWithMetrics())).toEqual(["M001", "M002", "M003", "M004"])
  })

  it("code-load-doc 提取 metricCodes 并缓存；plan.metrics ⊆ 文档编码时通过", async () => {
    const workspace = ctx()
    fs.mkdirSync(path.join(workspace.workspace, "docs/sales"), { recursive: true })
    const docPath = "docs/sales/sales_开发需求.md"
    const document = [
      "## 5. 指标定义",
      "| 指标编码 | 指标名称 | 计算口径 |",
      "| --- | --- | --- |",
      "| M001 | 指标1 | SUM(a) |",
      "| M002 | 指标2 | SUM(b) |",
      "| M003 | 指标3 | SUM(c) |",
      "| M004 | 指标4 | SUM(d) |",
      "## 6. 数据清洗规则",
      "| 规则编码 | 规则名称 | 动作 |",
      "| --- | --- | --- |",
      "| C001 | 去重 | dedupe |",
      "## 7. 数据质检规则",
      "| 规则编码 | 规则名称 | 规则类型 |",
      "| --- | --- | --- |",
      "| Q001 | 非空 | not_null |",
      "## 8. 数据模型与数仓分层设计",
      "| 设计编码 | 目标表 | 分层 |",
      "| --- | --- | --- |",
      "| D001 | dwd_orders | dwd |",
    ].join("\n")
    writeModelForDocument(workspace.workspace, docPath, document)
    const loaded = await loadDocTool.execute({ docPath }, workspace)
    expect((loaded as { metricCodes: string[] }).metricCodes).toEqual(["M001", "M002", "M003", "M004"])
    const result = await executePlan(
      { tables: ["dwd_orders"], metrics: ["m001", "M003"], steps: ["建表"] },
      { ...workspace, input: { expectedTables: ["dwd_orders"] } },
      document,
    )
    expect(result).toMatchObject({ metrics: ["m001", "M003"] })
  })

  it("plan.metrics 不在文档指标定义中 → E_METRIC_NOT_DECLARED", async () => {
    setDocMetrics(sessionId, ["M001", "M002"])
    const result = await executePlan(
      { tables: ["dwd_orders"], metrics: ["M001", "M999"], steps: ["建表"] },
      ctx(),
    )
    expect(typeof result).toBe("string")
    const text = String(result)
    expect(text).toContain("E_METRIC_NOT_DECLARED")
    expect(text).toContain("M999")
  })

  it("模型没有指标条目时按台账不完整阻断，不得当作空范围/零工作", async () => {
    const withoutMetrics = PLAN_LEDGER_DOC.replace(
      /\| M001 \| 销售额 \| SUM\(amount\) \|\n/,
      "",
    )
    const result = await executePlan(
      { tables: ["dwd_orders"], metrics: [], steps: ["建表"] },
      ctx(),
      withoutMetrics,
    )
    expect(String(result)).toContain("E_LEDGER_INCOMPLETE")
  })
})

describe("JOIN 键对与本体业务 Schema 对齐", () => {
  /** 手工构建证据索引（等价于 buildIndex 对 RESOLVED 关系的产出）。 */
  function evidence(): JoinEvidenceIndex {
    mergeWhitelist(sessionId, ["orders", "order_item", "customer"], false)
    const pairs = new Map<string, Set<string>>([
      // orders.order_id ↔ order_item.order_id（已建模）
      ["order_item|orders", new Set(["order_id|order_id"])],
      // customer.id ↔ orders.customer_id（已建模）
      ["customer|orders", new Set(["customer_id|id"])],
    ])
    return {
      tables: new Set(["orders", "order_item", "customer"]),
      pairs,
      relationCount: 2,
      entityTableCount: 3,
    }
  }

  it("extractSqlAliases：AS 与裸别名都识别，关键字不算别名", () => {
    const aliases = extractSqlAliases("FROM warehouse.orders o JOIN order_item AS it ON o.id = it.order_id WHERE 1=1")
    expect(aliases.get("o")).toBe("orders")
    expect(aliases.get("it")).toBe("order_item")
    expect(aliases.has("where")).toBe(false)
  })

  it("extractJoinKeyPairs：ON 多条件与 WHERE 隐式关联都能解析", () => {
    const sql = [
      "FROM orders o",
      "JOIN order_item it ON o.order_id = it.order_id AND o.status = it.status",
      "JOIN customer c ON o.customer_id = c.id",
      "WHERE o.amount = c.credit",
    ].join("\n")
    const pairs = extractJoinKeyPairs(sql)
    expect(pairs).toHaveLength(4)
    expect(pairs[0]).toEqual({ tableA: "orders", columnA: "order_id", tableB: "order_item", columnB: "order_id" })
  })

  it("键对匹配证据 → ok；建模表对但键不对 → mismatch；未建模表对 → unmodeled", () => {
    const index = evidence()
    expect(joinPairVerdict({ tableA: "orders", columnA: "order_id", tableB: "order_item", columnB: "order_id" }, index)).toBe("ok")
    expect(joinPairVerdict({ tableA: "orders", columnA: "amount", tableB: "order_item", columnB: "price" }, index)).toBe("mismatch")
    expect(joinPairVerdict({ tableA: "orders", columnA: "id", tableB: "customer", columnB: "customer_id" }, index)).toBe("ok")
    expect(joinPairVerdict({ tableA: "orders", columnA: "order_id", tableB: "dwd_orders", columnB: "order_id" }, index)).toBe("unmodeled")
  })

  it("checkTool：建模表对但键不对 → E_JOIN_KEY_NOT_IN_ONTOLOGY（error，阻断）", async () => {
    const workspace = ctx({ expectedTables: ["orders", "order_item"] })
    mergeWhitelist(sessionId, ["orders", "order_item"], true)
    // 本体证据不可用（测试环境无后端）时降级为警告——因此这里直接注入证据缓存
    // 验证 error 路径：先通过一次成功的 fetch 不可行，改用 verdict 单测覆盖 error 语义，
    // 本用例验证降级路径：键对存在但证据不可用 → W_JOIN_EVIDENCE_UNAVAILABLE 且不阻断。
    const content = [
      "-- @datasource: sales.orders",
      "-- @engine: spark",
      "-- @upstream: ods_sync_daily",
      "-- @params: dt=业务日期",
      "SELECT * FROM orders o JOIN order_item it ON o.amount = it.price;",
    ].join("\n")
    await writeTool.execute({ files: [{ path: "sqls/ods/j1.sql", content }] }, workspace)
    const result = await checkTool.execute({ files: [{ path: "sqls/ods/j1.sql", content }] }, workspace)
    expect((result as { ok: boolean }).ok).toBe(true)
    const warning = (result as { issues: Array<{ code: string }> }).issues.find((issue) => issue.code === "W_JOIN_EVIDENCE_UNAVAILABLE")
    expect(warning).toBeTruthy()
  })

  it("checkTool：scala 内嵌 SQL 字符串同样做表引用与 JOIN 键校验", async () => {
    const workspace = ctx({ expectedTables: ["orders", "order_item"] })
    mergeWhitelist(sessionId, ["orders", "order_item"], true)
    const content = [
      "object Job {",
      "  def run(spark: SparkSession) = {",
      "    spark.sql(\"\"\"SELECT * FROM ods_magic o JOIN orders o2 ON o.id = o2.id\"\"\")",
      "  }",
      "}",
    ].join("\n")
    await writeTool.execute({ files: [{ path: "spark-app/src/main/scala/com/dataforge/ods/Job.scala", content }] }, workspace)
    const result = await checkTool.execute({ files: [{ path: "spark-app/src/main/scala/com/dataforge/ods/Job.scala", content }] }, workspace)
    const issues = (result as { issues: Array<{ code: string; message: string }> }).issues
    // 内嵌 SQL 里的白名单外表被拦（未交接 → W_SQL_TABLE_LEAK；本例已交接 → E）
    expect(issues.some((issue) => issue.code === "E_SQL_TABLE_LEAK" && issue.message.includes("ods_magic"))).toBe(true)
    // orders ↔ order_item 建模过但键 id 不在证据里 → 键不匹配（本例证据不可用则降级，见上一用例）
    expect(issues.some((issue) => issue.code === "E_JOIN_KEY_NOT_IN_ONTOLOGY" || issue.code === "W_JOIN_EVIDENCE_UNAVAILABLE")).toBe(true)
  })

  it("checkTool：python 内嵌 SQL 的危险语句同样被拦", async () => {
    const workspace = ctx()
    const content = "sql = '''SELECT 1 FROM orders; TRUNCATE TABLE orders;'''"
    await writeTool.execute({ files: [{ path: "python/ods/job.py", content }] }, workspace)
    const result = await checkTool.execute({ files: [{ path: "python/ods/job.py", content }] }, workspace)
    expect((result as { ok: boolean }).ok).toBe(false)
    expect((result as { issues: Array<{ code: string }> }).issues.some((issue) => issue.code === "E_SQL_DANGEROUS")).toBe(true)
  })

  it("extractEmbeddedSql：三引号与普通引号都提取，短字符串不误收", () => {
    const content = [
      'spark.sql("""SELECT * FROM orders""")',
      'const q = "SELECT id FROM customer WHERE 1=1"',
      "val label = \"short\"",
    ].join("\n")
    const chunks = extractEmbeddedSql(content)
    expect(chunks).toHaveLength(2)
  })
})

describe("执行计划校验（code-run-harness + code-plan-validate）", () => {
  const PLAN_REPORT = JSON.stringify({
    source: "etl.SalesDailyEtl.build",
    tables: ["orders", "order_item", "ods_magic"],
    joins: [
      { leftTable: "orders", leftColumn: "order_id", rightTable: "order_item", rightColumn: "order_id" },
      { leftTable: "orders", leftColumn: "amount", rightTable: "order_item", rightColumn: "price" },
      { leftTable: "orders", leftColumn: "order_id", rightTable: "dwd_orders", rightColumn: "order_id" },
    ],
    outputs: ["sqls/ads/dwd_orders_daily.sql"],
    analysisError: null,
  })

  it("code-run-harness：非白名单命令直接拒绝", async () => {
    const result = await runHarnessTool.execute({ command: "rm", args: ["-rf", "/"] }, ctx())
    expect(typeof result).toBe("string")
    expect(String(result)).toContain("E_HARNESS_COMMAND")
  })

  it("code-run-harness：超时强杀并返回 E_HARNESS_TIMEOUT", async () => {
    const result = await runHarnessTool.execute(
      { command: "python3", args: ["-c", "import time; time.sleep(5)"], timeoutMs: 300 },
      ctx(),
    )
    expect(typeof result).toBe("string")
    expect(String(result)).toContain("E_HARNESS_TIMEOUT")
  })

  it("code-run-harness：非零退出返回 E_HARNESS_EXIT，不能形成成功事实", async () => {
    const result = await runHarnessTool.execute(
      { command: "python3", args: ["-c", "import sys; print('bad plan'); sys.exit(7)"] },
      ctx(),
    )
    expect(typeof result).toBe("string")
    expect(String(result)).toContain("E_HARNESS_EXIT")
    expect(String(result)).toContain("\"exitCode\":7")
  })

  it("code-run-harness：白名单命令正常执行并返回退出码与输出尾部", async () => {
    const result = JSON.parse(
      String(await runHarnessTool.execute({ command: "python3", args: ["-c", "print('plan-report-ok')"] }, ctx())),
    ) as { exitCode: number; stdoutTail: string; planReportFound: boolean }
    expect(result).toMatchObject({ exitCode: 0, planReportFound: false })
    expect(result.stdoutTail).toContain("plan-report-ok")
  })

  it("parsePlanReport：合法报告解析、形状错误给出可修复信息", () => {
    const parsedPlan = parsePlanReport(PLAN_REPORT)
    expect(parsedPlan.ok).toBe(true)
    if (!parsedPlan.ok) throw new Error("valid plan report did not parse")
    const analysisError = validatePlanReport(
      { ...parsedPlan.report, analysisError: "AnalysisException: cannot resolve column" },
      { tables: new Set(["orders", "order_item", "dwd_orders"]), strict: true, evidence: null },
    )
    expect(analysisError.ok).toBe(false)
    expect(analysisError.issues.some(issue => issue.code === "E_PLAN_ANALYSIS")).toBe(true)
    const broken = parsePlanReport("{ tables: }")
    expect(broken.ok).toBe(false)
    expect((broken as { message: string }).message).toContain("JSON")
    const missing = parsePlanReport(JSON.stringify({ joins: [] }))
    expect(missing.ok).toBe(false)
    expect((missing as { message: string }).message).toContain("tables")
  })

  it("validatePlanReport：计划表越界（strict）与 JOIN 键三态", () => {
    const index: JoinEvidenceIndex = {
      tables: new Set(["orders", "order_item"]),
      pairs: new Map([["order_item|orders", new Set(["order_id|order_id"])]]),
      relationCount: 1,
      entityTableCount: 2,
    }
    const strict = validatePlanReport(JSON.parse(PLAN_REPORT), {
      tables: new Set(["orders", "order_item"]),
      strict: true,
      evidence: index,
    })
    expect(strict.ok).toBe(false)
    expect(strict.issues.some((issue) => issue.code === "E_PLAN_TABLE_NOT_IN_WHITELIST" && issue.message.includes("ods_magic"))).toBe(true)
    expect(strict.issues.some((issue) => issue.code === "E_PLAN_JOIN_KEY_NOT_IN_ONTOLOGY" && issue.message.includes("amount"))).toBe(true)
    expect(strict.issues.some((issue) => issue.code === "W_PLAN_JOIN_PAIR_UNMODELED")).toBe(true)
    // 非严格：表越界降级 warning
    const nonStrict = validatePlanReport(JSON.parse(PLAN_REPORT), {
      tables: new Set(["orders", "order_item"]),
      strict: false,
      evidence: index,
    })
    expect(nonStrict.ok).toBe(false) // JOIN 键 mismatch 仍是 error
    expect(nonStrict.issues.some((issue) => issue.code === "W_PLAN_TABLE_NOT_IN_WHITELIST")).toBe(true)
    // 无证据：跳过 JOIN 对齐并说明
    const noEvidence = validatePlanReport(JSON.parse(PLAN_REPORT), { tables: new Set(["orders"]), strict: false, evidence: null })
    expect(noEvidence.issues.some((issue) => issue.code === "W_PLAN_EVIDENCE_UNAVAILABLE")).toBe(true)
  })

  it("code-plan-validate：缺报告/形状错/完整校验链路", async () => {
    const workspace = ctx({ expectedTables: ["orders", "order_item"] })
    mergeWhitelist(sessionId, ["orders", "order_item"], true)
    // 缺报告
    const missing = await planValidateTool.execute({}, workspace)
    expect(String(missing)).toContain("E_PLAN_REPORT_MISSING")
    // 形状错
    fs.mkdirSync(path.join(workspace.workspace, "plans"), { recursive: true })
    fs.writeFileSync(path.join(workspace.workspace, "plans/plan-report.json"), "{ broken")
    const invalid = await planValidateTool.execute({}, workspace)
    expect(String(invalid)).toContain("E_PLAN_REPORT_INVALID")
    // 完整报告：strict 表越界 + JOIN mismatch
    fs.writeFileSync(path.join(workspace.workspace, "plans/plan-report.json"), PLAN_REPORT)
    const value = JSON.parse(String(await planValidateTool.execute({}, workspace))) as {
      ok: boolean
      issues: Array<{ code: string; severity: string }>
      tables: string[]
    }
    expect(value.ok).toBe(false)
    expect(value.tables).toEqual(["orders", "order_item", "ods_magic"])
    expect(value.issues.some((issue) => issue.code === "E_PLAN_TABLE_NOT_IN_WHITELIST")).toBe(true)
    // 无后端环境证据不可用 → 按设计降级为警告说明（JOIN mismatch 的 error 路径由
    // validatePlanReport 注入证据的单测覆盖）。
    expect(value.issues.some((issue) => issue.code === "W_PLAN_EVIDENCE_UNAVAILABLE")).toBe(true)
  })
})

describe("目录结构与代码头规范", () => {
  it("旧扁平/未登记顶层目录直接失败（E_CODE_PATH 抛错）", async () => {
    for (const bad of ["sql/legacy.sql", "sql/tmp/x.sql", "etl/ods/x.py", "scripts/run.sh"]) {
      let code: string | undefined
      try {
        await writeTool.execute({ files: [{ path: bad, content: "SELECT 1;" }] }, ctx())
      } catch (error) {
        code = String((error as { code?: string }).code)
      }
      expect(code).toBe("E_CODE_PATH")
    }
  })

  it("新结构：ddls 由 docs-agent 产出（不在 code-agent 写入范围）", async () => {
    for (const bad of ["ddls/hive/ddl_orders.sql", "ddls/doris/x.sql"]) {
      let code: string | undefined
      try {
        await writeTool.execute({ files: [{ path: bad, content: "CREATE TABLE t (id BIGINT);" }] }, ctx())
      } catch (error) {
        code = String((error as { code?: string }).code)
      }
      expect(code).toBe("E_CODE_PATH")
    }
  })

  it("新结构：ddls/sqls/python/spark-app/flink-app 合法路径通过", async () => {
    const result = await writeTool.execute(
      {
        files: [
          { path: "sqls/ods/ods_orders.sql", content: "SELECT 1;" },
          { path: "python/ods/sync_orders.py", content: "print('etl')" },
          { path: "spark-app/src/main/java/com/dataforge/dwd/DwdOrdersJob.java", content: "class DwdOrdersJob {}" },
          { path: "spark-app/src/main/scala/com/dataforge/dwd/DwdOrdersJob.scala", content: "class DwdOrdersJob" },
          { path: "flink-app/src/main/scala/com/dataforge/dws/FlinkSummaryJob.scala", content: "class FlinkSummaryJob" },
          { path: "flink-app/src/main/java/com/dataforge/ads/AdsJob.java", content: "class AdsJob {}" },
        ],
      },
      ctx(),
    )
    expect(typeof result).not.toBe("string")
  })

  it("新结构：代码文件不落分层结构 → E_CODE_PATH", async () => {
    for (const bad of [
      "ddls/orders.sql", // 缺引擎段
      "ddls/Hive/x.sql", // 引擎段必须小写标识
      "sqls/x.sql", // 缺分层段
      "sqls/tmp/x.sql", // tmp 不是合法层级
      "python/x.py", // 缺分层段
      "spark-app/src/main/scala/X.scala", // 缺 groupId 与分层
      "spark-app/src/main/scala/ods/X.scala", // 缺 groupId
      "spark-app/src/main/java/com/dataforge/X.java", // 末段不是分层
      "flink-app/pom.xml/app.scala", // 未经 src/main/{java|scala}
    ]) {
      let code: string | undefined
      try {
        await writeTool.execute({ files: [{ path: bad, content: "SELECT 1;" }] }, ctx())
      } catch (error) {
        code = String((error as { code?: string }).code)
      }
      expect(code).toBe("E_CODE_PATH")
    }
  })

  it("非代码文件（build/配置/脚本/文档）在应用目录内自由放置", async () => {
    const result = await writeTool.execute(
      {
        files: [
          { path: "spark-app/build.sbt", content: "name := \"etl\"" },
          { path: "spark-app/src/main/resources/application.conf", content: "x" },
          { path: "flink-app/pom.xml", content: "<project/>" },
          { path: "python/requirements.txt", content: "pyspark>=3.3" },
          { path: "sqls/README.md", content: "# sqls" },
        ],
      },
      ctx(),
    )
    expect(typeof result).not.toBe("string")
  })

  it("工程模板：spark/flink pom.xml 存在且包含关键依赖与插件", async () => {
    const fsx = await import("node:fs")
    const sparkPom = fsx.readFileSync(
      path.join(__dirname, "../code-agent/templates/spark-app/pom.xml"),
      "utf8",
    )
    expect(sparkPom).toContain("spark-sql_${scala.binary.version}")
    expect(sparkPom).toContain("scala-maven-plugin")
    expect(sparkPom).toContain("maven-shade-plugin")
    expect(sparkPom).toContain("exec-maven-plugin")
    expect(sparkPom).toContain("<scope>provided</scope>")
    const flinkPom = fsx.readFileSync(
      path.join(__dirname, "../code-agent/templates/flink-app/pom.xml"),
      "utf8",
    )
    expect(flinkPom).toContain("flink-streaming-java")
    expect(flinkPom).toContain("flink-table-api-java-bridge")
    expect(flinkPom).toContain("flink-table-planner-loader")
    expect(flinkPom).toContain("maven-shade-plugin")
    expect(flinkPom).toContain("exec-maven-plugin")
  })

  it("代码头齐全 → 无 CODE_HEADER issue；python # 头同样解析", async () => {
    const workspace = ctx()
    const scalaHeader = [
      "// @datasource: sales.orders",
      "// @engine: spark",
      "// @upstream: ods_sync_daily",
      "// @params: dt=业务日期",
      "SELECT o.id FROM orders o",
    ].join("\n")
    await writeTool.execute({ files: [{ path: "sqls/dwd/dwd_orders.sql", content: scalaHeader }] }, workspace)
    const result = await checkTool.execute({ files: [{ path: "sqls/dwd/dwd_orders.sql", content: scalaHeader }] }, workspace)
    const issues = (result as { issues: Array<{ code: string }> }).issues
    expect(issues.some((issue) => issue.code.includes("CODE_HEADER"))).toBe(false)

    const pyHeader = [
      "# @datasource: sales.orders",
      "# @engine: flink",
      "# @upstream: ods_sync_daily",
      "# @params: dt=业务日期",
      "print('etl')",
    ].join("\n")
    await writeTool.execute({ files: [{ path: "python/ods/job.py", content: pyHeader }] }, workspace)
    const pyResult = await checkTool.execute({ files: [{ path: "python/ods/job.py", content: pyHeader }] }, workspace)
    expect((pyResult as { issues: Array<{ code: string }> }).issues.some((issue) => issue.code.includes("CODE_HEADER"))).toBe(false)
  })

  it("缺代码头/引擎越枚举 → E_CODE_HEADER_*（error，阻断）", async () => {
    const workspace = ctx()
    const noHeader = "SELECT 1 FROM orders o JOIN order_item it ON o.order_id = it.order_id"
    await writeTool.execute({ files: [{ path: "sqls/dwd/no_header.sql", content: noHeader }] }, workspace)
    const result = await checkTool.execute({ files: [{ path: "sqls/dwd/no_header.sql", content: noHeader }] }, workspace)
    expect((result as { ok: boolean }).ok).toBe(false)
    const codes = (result as { issues: Array<{ code: string; severity: string }> }).issues
      .filter((issue) => issue.code.startsWith("E_CODE_HEADER"))
      .map((issue) => issue.code)
    expect(codes).toContain("E_CODE_HEADER_MISSING")
    expect(codes.every((code) => code.startsWith("E_CODE_HEADER"))).toBe(true)

    const badEngine = [
      "-- @datasource: sales.orders",
      "-- @engine: flink9",
      "-- @upstream: etl/ods/a.sql",
      "-- @params: dt=业务日期",
      "SELECT 1",
    ].join("\n")
    await writeTool.execute({ files: [{ path: "sqls/dwd/bad_engine.sql", content: badEngine }] }, workspace)
    const result2 = await checkTool.execute({ files: [{ path: "sqls/dwd/bad_engine.sql", content: badEngine }] }, workspace)
    expect((result2 as { ok: boolean }).ok).toBe(false)
    expect(
      (result2 as { issues: Array<{ code: string }> }).issues.some(
        (issue) => issue.code === "E_CODE_HEADER_ENGINE" && issue.message.includes("flink9"),
      ),
    ).toBe(true)

    const pyEngine = [
      "# @datasource: sales.orders",
      "# @engine: python3",
      "# @upstream: ods_sync_daily",
      "# @params: dt=业务日期",
      "print('job')",
    ].join("\n")
    await writeTool.execute({ files: [{ path: "python/ods/py_engine.py", content: pyEngine }] }, workspace)
    const result3 = await checkTool.execute({ files: [{ path: "python/ods/py_engine.py", content: pyEngine }] }, workspace)
    expect(
      (result3 as { issues: Array<{ code: string }> }).issues.some((issue) => issue.code === "E_CODE_HEADER_ENGINE"),
    ).toBe(false)
  })

  it("parseCodeHeader：多 @ 字段同行混合解析", async () => {
    const { parseCodeHeader } = await import("../../shared/code-artifact/code-structure")
    const header = parseCodeHeader([
      "-- @datasource: sales.orders, sales.customers  @engine: flink  @params: dt=业务日期",
    ].join("\n"))
    expect(header.datasource).toContain("sales.orders")
    expect(header.engine).toBe("flink")
    expect(header.params).toContain("dt=业务日期")
  })

  it("@upstream 依赖图：缺文件 → E_UPSTREAM_MISSING；外部任务名跳过", async () => {
    const workspace = ctx()
    // 根文件：@upstream 是外部调度任务名（无路径）→ 跳过存在性校验
    const base = [
      "-- @datasource: sales.orders",
      "-- @engine: spark",
      "-- @upstream: ods_sync_daily",
      "-- @params: dt=业务日期",
      "SELECT 1 FROM dwd_orders",
    ].join("\n")
    await writeTool.execute({ files: [{ path: "sqls/ods/base.sql", content: base }] }, workspace)
    const baseResult = await checkTool.execute({ files: [{ path: "sqls/ods/base.sql", content: base }] }, workspace)
    expect((baseResult as { ok: boolean }).ok).toBe(true)
    expect(
      (baseResult as { issues: Array<{ code: string }> }).issues.some((issue) => issue.code === "E_UPSTREAM_MISSING"),
    ).toBe(false)

    // 子文件：upstream 指向不存在的文件 → E_UPSTREAM_MISSING
    const child = [
      "-- @datasource: sales.orders",
      "-- @engine: spark",
      "-- @upstream: sqls/ods/base.sql, sqls/ods/not_exist.sql",
      "-- @params: dt=业务日期",
      "SELECT 2 FROM dwd_orders",
    ].join("\n")
    await writeTool.execute({ files: [{ path: "sqls/dwd/child.sql", content: child }] }, workspace)
    const childResult = await checkTool.execute({ files: [{ path: "sqls/dwd/child.sql", content: child }] }, workspace)
    expect((childResult as { ok: boolean }).ok).toBe(false)
    const missing = (childResult as { issues: Array<{ code: string; message: string }> }).issues.find(
      (issue) => issue.code === "E_UPSTREAM_MISSING",
    )
    expect(missing?.message).toContain("sqls/ods/not_exist.sql")
  })

  it("@upstream 依赖图：成环 → E_UPSTREAM_CYCLE（error）", async () => {
    const workspace = ctx()
    const a = [
      "-- @datasource: sales.orders",
      "-- @engine: spark",
      "-- @upstream: sqls/ods/b.sql",
      "-- @params: dt=业务日期",
      "SELECT 1 FROM dwd_orders",
    ].join("\n")
    const b = [
      "-- @datasource: sales.orders",
      "-- @engine: spark",
      "-- @upstream: sqls/ods/a.sql",
      "-- @params: dt=业务日期",
      "SELECT 2 FROM dwd_orders",
    ].join("\n")
    await writeTool.execute({ files: [{ path: "sqls/ods/a.sql", content: a }, { path: "sqls/ods/b.sql", content: b }] }, workspace)
    const result = await checkTool.execute({ files: [{ path: "sqls/ods/a.sql", content: a }] }, workspace)
    expect((result as { ok: boolean }).ok).toBe(false)
    const cycle = (result as { issues: Array<{ code: string; message: string }> }).issues.find(
      (issue) => issue.code === "E_UPSTREAM_CYCLE",
    )
    expect(cycle?.message).toContain("→")
  })

  it("@upstream 依赖链正常（a→b→c 存在且不成环）→ 通过", async () => {
    const workspace = ctx()
    const mk = (up: string, body: string) => [
      "-- @datasource: sales.orders",
      "-- @engine: spark",
      `-- @upstream: ${up}`,
      "-- @params: dt=业务日期",
      body,
    ].join("\n")
    const c = mk("ods_sync_daily", "SELECT 3 FROM dwd_orders")
    const b = mk("sqls/dwd/c.sql", "SELECT 2 FROM dwd_orders")
    const a = mk("sqls/dwd/b.sql", "SELECT 1 FROM dwd_orders")
    await writeTool.execute(
      { files: [{ path: "sqls/dwd/c.sql", content: c }, { path: "sqls/dwd/b.sql", content: b }, { path: "sqls/dwd/a.sql", content: a }] },
      workspace,
    )
    const result = await checkTool.execute({ files: [{ path: "sqls/dwd/a.sql", content: a }] }, workspace)
    expect((result as { ok: boolean }).ok).toBe(true)
    expect(
      (result as { issues: Array<{ code: string }> }).issues.some((issue) => issue.code.startsWith("E_UPSTREAM")),
    ).toBe(false)
  })
})

describe("表引用提取与归一化", () => {
  it("normalizeTableName 去引号、取末段", () => {
    expect(normalizeTableName("`db`.`Tbl`")).toEqual({ full: "db.tbl", short: "tbl" })
    expect(normalizeTableName("DWD_Orders")).toEqual({ full: "dwd_orders", short: "dwd_orders" })
  })

  it("extractSqlTables：子查询与函数 as ( 不算 CTE 泄漏源", () => {
    const refs = extractSqlTables([
      "INSERT INTO dwd_a",
      "SELECT *, CAST(x AS DECIMAL(10,2)) FROM (SELECT * FROM src_t) t",
      "JOIN LATERAL (SELECT 1) x ON true",
    ].join("\n"))
    expect(refs).toEqual(["dwd_a", "src_t"])
  })

  it("tableViolations：全名或末段命中白名单即放行", () => {
    const tables = new Set(["db.dwd_orders", "dwd_orders"])
    expect(tableViolations(["DB.DWD_ORDERS", "dwd_orders", "ods_x"], tables)).toEqual(["ods_x"])
  })
})

describe("计划路径、部分写入与计划报告校验", () => {
  it("code-plan 拒绝不可写路径（python 根目录 / sqls 非法分层），允许 plans/*.json", async () => {
    const result = await executePlan(
      {
        tables: ["dwd_orders"],
        metrics: [],
        steps: ["实现作业"],
        files: ["python/order_job.py", "sqls/dim/dim_date.sql", "python/ads/order_job.py", "plans/plan-report.json"],
      },
      ctx({ expectedTables: ["dwd_orders"] }),
    )
    const text = String(result)
    expect(text).toContain("E_PLAN_FILE_PATH")
    expect(text).toContain("python/order_job.py")
    expect(text).toContain("sqls/dim/dim_date.sql")
    expect(text).not.toContain("E_CODE_PATH")
  })

  it("code-write 批量含非法路径：合法文件先落盘，错误信息只列非法路径", async () => {
    const workspace = ctx()
    let code: string | undefined
    let message = ""
    try {
      await writeTool.execute(
        {
          files: [
            { path: "sqls/ods/ods_ok.sql", content: "SELECT 1;" },
            { path: "python/order_job.py", content: "print('job')" },
          ],
        },
        workspace,
      )
    } catch (error) {
      code = String((error as { code?: string }).code)
      message = error instanceof Error ? error.message : String(error)
    }
    expect(code).toBe("E_CODE_PATH")
    expect(message).toContain("python/order_job.py")
    expect(fs.existsSync(path.join(workspace.workspace, "sqls/ods/ods_ok.sql"))).toBe(true)
    expect(fs.existsSync(path.join(workspace.workspace, "python/order_job.py"))).toBe(false)
  })

  it("code-check 接受 harness 生成的 plans/*.json，只校验存在性与 JSON", async () => {
    const workspace = ctx()
    fs.mkdirSync(path.join(workspace.workspace, "plans"), { recursive: true })
    fs.writeFileSync(
      path.join(workspace.workspace, "plans/plan-report.json"),
      JSON.stringify({ tables: ["dwd_orders"], joins: [] }),
    )
    const ok = await checkTool.execute({ files: [{ path: "plans/plan-report.json" }] }, workspace)
    expect((ok as { ok: boolean }).ok).toBe(true)

    fs.writeFileSync(path.join(workspace.workspace, "plans/plan-report.json"), "{not-json")
    const bad = await checkTool.execute({ files: [{ path: "plans/plan-report.json" }] }, workspace)
    const issues = (bad as { issues: Array<{ code: string }> }).issues
    expect(issues.some((issue) => issue.code === "E_FILE_JSON_INVALID")).toBe(true)
  })
})

describe("code-plan-report 确定性生成", () => {
  it("扫描 SQL 与内嵌 SQL，提取 tables/joins 并写 plans/plan-report.json", async () => {
    const workspace = ctx()
    const sql = [
      "-- @datasource: olist_orders, olist_order_items",
      "-- @engine: spark",
      "-- @upstream: ods_sync_daily",
      "-- @params: dt=业务日期",
      "SELECT o.order_id, i.order_id",
      "FROM olist_orders o",
      "JOIN olist_order_items i ON o.order_id = i.order_id;",
    ].join("\n")
    const py = [
      "# @datasource: olist_orders",
      "# @engine: python",
      "# @upstream: ods_sync_daily",
      "# @params: dt=业务日期",
      "SQL = 'SELECT COUNT(*) FROM dwd_trade_order_detail_di'",
    ].join("\n")
    fs.mkdirSync(path.join(workspace.workspace, "sqls/ods"), { recursive: true })
    fs.mkdirSync(path.join(workspace.workspace, "python/ads"), { recursive: true })
    fs.writeFileSync(path.join(workspace.workspace, "sqls/ods/ods_orders.sql"), sql)
    fs.writeFileSync(path.join(workspace.workspace, "python/ads/job.py"), py)

    const result = await planReportTool.execute({}, workspace)
    const value = JSON.parse(String(result)) as { ok?: boolean; tables?: string[]; joinCount?: number; planPath?: string }
    expect(value.ok).toBe(true)
    expect(value.planPath).toBe("plans/plan-report.json")
    expect(value.tables).toEqual(expect.arrayContaining(["olist_orders", "olist_order_items", "dwd_trade_order_detail_di"]))
    expect(value.joinCount).toBeGreaterThan(0)
    const report = JSON.parse(fs.readFileSync(path.join(workspace.workspace, "plans/plan-report.json"), "utf8"))
    expect(report.tables).toEqual(expect.arrayContaining(["olist_orders", "olist_order_items"]))
    expect(report.joins.length).toBeGreaterThan(0)

    const bad = await planReportTool.execute({ planPath: "not-plans/x.json" }, workspace)
    expect(String(bad)).toContain("E_PLAN_FILE_PATH")
  })
})

describe("集群技术栈 → processingMode", () => {
  it("批→Spark，实时→Flink；Kyuubi/OLAP 不作为处理引擎", () => {
    const kyuubi = deriveStack([{ clusterName: "kyuubi-local", clusterType: "kyuubi", status: 1 }], "batch")
    expect(kyuubi.recommendedMode).toBeNull()
    expect(kyuubi.capabilities.adhocQueryEngines).toContain("kyuubi-local")

    expect(
      deriveStack([{ clusterName: "spark", clusterType: "spark", status: 1 }], "batch").recommendedMode,
    ).toBe("spark-sql")
    expect(
      deriveStack([{ clusterName: "flink", clusterType: "flink", status: 1 }], "streaming").recommendedMode,
    ).toBe("flink-sql")
    expect(
      deriveStack([{ clusterName: "doris", clusterType: "doris", status: 1 }], "batch").recommendedMode,
    ).toBeNull()
    expect(
      deriveStack([{ clusterName: "doris", clusterType: "doris", status: 1 }], "batch").capabilities.olapStores,
    ).toContain("doris")
    expect(deriveStack([], "batch").recommendedMode).toBeNull()
  })

  it("Spark SQL/RDD 由步骤特征给出软建议", () => {
    expect(recommendSparkStyle(["按 order_id join 后聚合销售额"]).style).toBe("sql")
    expect(recommendSparkStyle(["迭代计算图算法并自定义分区"]).style).toBe("rdd")
  })

  it("从业务时效推断 workloadType，不把‘履约时效指标’误判为实时", () => {
    expect(inferWorkloadFromText("T+1 04:30 前完成，每日产出日报").workloadType).toBe("batch")
    expect(inferWorkloadFromText("实时大屏，秒级延迟，流式写入").workloadType).toBe("streaming")
    expect(inferWorkloadFromText("准实时，分钟级更新").workloadType).toBe("streaming")
    expect(inferWorkloadFromText("计算支付到交承运商平均时效").workloadType).toBeNull()
    expect(inferWorkloadFromText("小时级批量同步").workloadType).toBe("batch")
  })

  it("模式与计划文件类型不匹配时给出问题", () => {
    expect(processingModeFileIssues("spark-dataframe", ["python/ads/job.py"])).toContain(
      "该模式要求 spark-app/ 作业",
    )
    expect(processingModeFileIssues("flink-datastream", ["spark-app/src/main/scala/a/B.scala"])).toEqual(
      expect.arrayContaining([expect.stringContaining("不允许 spark-app")]),
    )
    expect(processingModeFileIssues("spark-sql", ["sqls/ods/a.sql", "python/ads/job.py"])).toEqual([])
  })

  it("code-plan 未确定 processingMode 或文件不匹配时拒绝", async () => {
    const missing = await executePlan(
      { tables: ["dwd_orders"], metrics: [], steps: ["建表"] },
      ctx({ expectedTables: ["dwd_orders"] }, { docHash: "sha256:test-doc" }),
    )
    expect(String(missing)).toContain("E_STACK_UNRESOLVED")

    const mismatch = await executePlan(
      {
        tables: ["dwd_orders"],
        metrics: [],
        steps: ["实现"],
        files: ["flink-app/src/main/scala/com/dataforge/dwd/A.scala"],
      },
      ctx({ expectedTables: ["dwd_orders"] }),
    )
    expect(String(mismatch)).toContain("E_PROCESSING_MODE_MISMATCH")
  })
})
