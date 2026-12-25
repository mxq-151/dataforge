import { describe, expect, it } from "vitest"
import {
  BACKEND_TO_LOCAL_CODE,
  DESIGN_DOC_SCHEMA_VERSION,
  LOCAL_TO_BACKEND_CODE,
  backendCodeForLocalIssue,
  mapBackendDiagnosticsToLocalIssues,
  resolveLocalIssueCode,
  warehouseDesignSpecIssues,
  type DesignDocModel,
} from "@dataforge/contracts"
import { mapBackendDiagnosticsToPreflightIssues } from "../../src/core/design-doc-model/preflight"
import { validateRuleItem } from "../../src/core/design-doc-model/sql-rule-validation"

describe("诊断码双向映射（contracts/diagnostic-codes）", () => {
  it("P2 及既有本地码映射到真实后端诊断码", () => {
    expect(LOCAL_TO_BACKEND_CODE["metric-source-table-invalid"]).toBe("DESIGN_METRIC_MISSING")
    expect(LOCAL_TO_BACKEND_CODE["metric-source-spec-invalid"]).toBe("METRIC_SOURCE_SPEC_INVALID")
    expect(LOCAL_TO_BACKEND_CODE["metric-window-spec-invalid"]).toBe("DESIGN_WINDOW_SPEC_INVALID")
    expect(LOCAL_TO_BACKEND_CODE["metric-derivation-invalid"]).toBe("DESIGN_WINDOW_SPEC_INVALID")
    expect(LOCAL_TO_BACKEND_CODE["design-column-mismatch"]).toBe("DESIGN_COLUMN_MISMATCH")
    expect(LOCAL_TO_BACKEND_CODE["unresolved-source-table"]).toBe("DEPENDENCY_MISSING_DDL")
    expect(LOCAL_TO_BACKEND_CODE["unresolved-time-event-field"]).toBe("METRIC_TIME_FIELD_NOT_FOUND")
    expect(LOCAL_TO_BACKEND_CODE["unresolved-time-reference"]).toBe("METRIC_TIME_FIELD_IS_PARTITION")
    expect(LOCAL_TO_BACKEND_CODE["unresolved-window-field"]).toBe("DESIGN_FIELD_NOT_FOUND")
    expect(LOCAL_TO_BACKEND_CODE["metric-drill-missing"]).toBe("METRIC_DRILLABLE_MISSING")
    expect(LOCAL_TO_BACKEND_CODE["missing-remark"]).toBe("DESIGN_REMARK_REQUIRED")
    expect(LOCAL_TO_BACKEND_CODE["quality-acceptance-invalid"]).toBe("DESIGN_ACCEPTANCE_INVALID")
    expect(LOCAL_TO_BACKEND_CODE["VALUE_DOMAIN_INLINE_TOO_MANY"]).toBe("VALUE_DOMAIN_INLINE_TOO_MANY")
    expect(LOCAL_TO_BACKEND_CODE["field-hierarchy-cycle"]).toBe("DESIGN_HIERARCHY_CYCLE")
  })

  it("反向映射取主映射，覆盖关键后端码", () => {
    expect(BACKEND_TO_LOCAL_CODE["DESIGN_METRIC_MISSING"]).toBe("metric-source-table-invalid")
    expect(BACKEND_TO_LOCAL_CODE["DESIGN_WINDOW_SPEC_INVALID"]).toBe("metric-window-spec-invalid")
    expect(BACKEND_TO_LOCAL_CODE["DESIGN_COLUMN_MISMATCH"]).toBe("design-column-mismatch")
    expect(BACKEND_TO_LOCAL_CODE["DEPENDENCY_MISSING_DDL"]).toBe("unresolved-source-table")
    expect(BACKEND_TO_LOCAL_CODE["METRIC_SOURCE_SPEC_INVALID"]).toBe("metric-source-spec-invalid")
    expect(BACKEND_TO_LOCAL_CODE["METRIC_TIME_FIELD_NOT_FOUND"]).toBe("unresolved-time-event-field")
    expect(BACKEND_TO_LOCAL_CODE["METRIC_TIME_FIELD_IS_PARTITION"]).toBe("unresolved-time-reference")
    expect(BACKEND_TO_LOCAL_CODE["DESIGN_FIELD_NOT_FOUND"]).toBe("unresolved-drill-field")
    expect(BACKEND_TO_LOCAL_CODE["DESIGN_REMARK_REQUIRED"]).toBe("missing-remark")
    expect(BACKEND_TO_LOCAL_CODE["VALUE_DOMAIN_REFERENCE_TABLE_NOT_FOUND"]).toBe("value-domain-reference-table-missing")
  })

  it("helper 对未知 code 语义清晰：返回 undefined；反向主映射可往返", () => {
    expect(backendCodeForLocalIssue("metric-source-table-invalid")).toBe("DESIGN_METRIC_MISSING")
    expect(backendCodeForLocalIssue("local-code-without-backend")).toBeUndefined()
    expect(backendCodeForLocalIssue("")).toBeUndefined()
    expect(resolveLocalIssueCode("DESIGN_WINDOW_SPEC_INVALID")).toBe("metric-window-spec-invalid")
    expect(resolveLocalIssueCode("design_window_spec_invalid")).toBe("metric-window-spec-invalid")
    expect(resolveLocalIssueCode("NOT_A_REAL_BACKEND_CODE")).toBeUndefined()
    expect(resolveLocalIssueCode(undefined)).toBeUndefined()
    expect(resolveLocalIssueCode(backendCodeForLocalIssue("metric-window-spec-invalid")!)).toBe("metric-window-spec-invalid")
  })

  it("mapBackendDiagnosticsToLocalIssues：已知码映射、未知码保留原 code、severity/location 归一", () => {
    const mapped = mapBackendDiagnosticsToLocalIssues([
      { code: "DESIGN_WINDOW_SPEC_INVALID", severity: "error", message: "窗口规格非法" },
      { code: "METRIC_TIME_FIELD_NOT_FOUND", severity: "error", message: "时间字段缺失", relatedCode: "m01" },
      { code: "SQL_PARSE_ERROR", severity: "warning", message: "模拟解析告警", location: { filePath: "sql/hive/a.sql", line: 3 } },
      { code: "DEPENDENCY_MISSING_DDL", severity: "ERROR", message: "来源表没有 DDL" },
    ])
    expect(mapped).toHaveLength(4)
    expect(mapped[0]).toMatchObject({
      code: "metric-window-spec-invalid",
      backendCode: "DESIGN_WINDOW_SPEC_INVALID",
      severity: "error",
      message: "窗口规格非法",
    })
    expect(mapped[1]).toMatchObject({
      code: "unresolved-time-event-field",
      backendCode: "METRIC_TIME_FIELD_NOT_FOUND",
      relatedCode: "m01",
      severity: "error",
    })
    expect(mapped[2]).toMatchObject({
      code: "SQL_PARSE_ERROR",
      backendCode: "SQL_PARSE_ERROR",
      severity: "warning",
    })
    expect(mapped[2]!.location).toEqual({ filePath: "sql/hive/a.sql", line: 3 })
    expect(mapped[3]).toMatchObject({ code: "unresolved-source-table", backendCode: "DEPENDENCY_MISSING_DDL" })
    expect(mapBackendDiagnosticsToLocalIssues([])).toEqual([])
    expect(mapBackendDiagnosticsToLocalIssues(undefined)).toEqual([])
  })

  it("docs-agent preflight 可调用的后端诊断适配入口", () => {
    const issues = mapBackendDiagnosticsToPreflightIssues([
      { code: "METRIC_TIME_FIELD_IS_PARTITION", severity: "error", message: "不能使用分区列 dt", relatedCode: "m01" },
      { code: "UNKNOWN_BACKEND_CODE", severity: "warning", message: "未知诊断" },
    ])
    expect(issues[0]).toMatchObject({
      code: "unresolved-time-reference",
      backendCode: "METRIC_TIME_FIELD_IS_PARTITION",
      itemRef: "m01",
      severity: "error",
    })
    expect(issues[1]).toMatchObject({ code: "UNKNOWN_BACKEND_CODE", backendCode: "UNKNOWN_BACKEND_CODE", severity: "warning" })
  })
})

describe("design-spec issue.backendCode", () => {
  function specModel(fields: Record<string, string>): DesignDocModel {
    return {
      schemaVersion: DESIGN_DOC_SCHEMA_VERSION,
      documentHash: "a".repeat(64),
      indicators: [{
        code: "m01_gmv",
        name: "GMV",
        proposedId: "metric:m01_gmv",
        fields: {
          definition: "成交总额",
          unit: "元",
          metricGrain: "订单",
          sourceTable: "olist_dwd.dwd_order",
          targetTable: "olist_dws.dws_order_d",
          additivity: "additive",
          remark: "备注",
          sliceableBy: "olist_dim.dim_customer.customer_state",
          ...fields,
        },
      }],
      cleaningRules: [],
      qualityRules: [],
      acceptanceItems: [],
      deliveryObjects: [],
      openQuestions: [],
      design: {
        layers: [{ code: "dws" }],
        tableMappings: [{
          code: "TM01",
          layer: "dws",
          database: "olist_dws",
          table: "dws_order_d",
          materializes: ["m01_gmv"],
          sources: ["olist_dwd.dwd_order"],
        }],
      },
    } as DesignDocModel
  }

  it("design-spec 产生的 issue 在本地码有映射时填充 backendCode", () => {
    const sourceIssues = warehouseDesignSpecIssues(specModel({ sourceTable: "dwd_order" }))
    const sourceIssue = sourceIssues.find(issue => issue.code === "metric-source-table-invalid")
    expect(sourceIssue?.backendCode).toBe("DESIGN_METRIC_MISSING")

    const windowIssues = warehouseDesignSpecIssues(specModel({ derivation: "WINDOW" }))
    const windowIssue = windowIssues.find(issue => issue.code === "metric-window-spec-invalid")
    expect(windowIssue?.backendCode).toBe("DESIGN_WINDOW_SPEC_INVALID")

    const derivationIssues = warehouseDesignSpecIssues(specModel({ derivation: "ROLLING" }))
    const derivationIssue = derivationIssues.find(issue => issue.code === "metric-derivation-invalid")
    expect(derivationIssue?.backendCode).toBe("DESIGN_WINDOW_SPEC_INVALID")

    const noRemarkIssues = warehouseDesignSpecIssues(specModel({ remark: "" }))
    const remarkIssue = noRemarkIssues.find(issue => issue.code === "missing-remark")
    expect(remarkIssue?.backendCode).toBe("DESIGN_REMARK_REQUIRED")
  })

  it("本地码无后端映射时不强行填充 backendCode", () => {
    const issues = warehouseDesignSpecIssues(specModel({}))
    const unmapped = issues.find(issue => backendCodeForLocalIssue(issue.code) === undefined && issue.backendCode !== undefined)
    expect(unmapped).toBeUndefined()
  })
})

describe("SQL parse diagnostics 消费入口映射", () => {
  it("validateRuleItem 将后端诊断码映射为本地 code 并保留 backendCode", async () => {
    const item = { code: "m01", name: "m01", fields: {} } as const
    const result = await validateRuleItem({
      client: {
        parseSqlRules: async () => ({
          parserVersion: "v1",
          items: [{ entityType: "Metric", code: "m01", status: "READY" }],
          unmapped: [],
          diagnostics: [{ code: "DESIGN_WINDOW_SPEC_INVALID", severity: "error", message: "窗口规格非法" }],
        }),
      } as never,
      collection: "indicators",
      item: item as never,
      sourceOverride: { sql: "-- @metric: m01\nSELECT 1 AS value", businessInputs: {}, source: "fields.validationSql" },
    })
    const diagnosticIssue = result.issues.find(issue => issue.backendCode === "DESIGN_WINDOW_SPEC_INVALID")
    expect(diagnosticIssue?.code).toBe("metric-window-spec-invalid")
    expect(diagnosticIssue?.message).toContain("窗口规格非法")
  })
})
