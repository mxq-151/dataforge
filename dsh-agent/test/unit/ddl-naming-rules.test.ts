/** DDL 阶段按需下发的库表字段命名硬约束（compile_listBusinessDomains 返回值 namingRules）。 */
import fs from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { DDL_NAMING_RULES, DDL_NAMING_SPEC_PATH } from "../../src/shared/naming-rules"

describe("DDL 命名硬约束（按需加载）", () => {
  it("库名硬约束：真实库名 + 禁止层编码当库名", () => {
    expect(DDL_NAMING_RULES).toContain("库名 = {layer}_{domain}[_{env}]")
    expect(DDL_NAMING_RULES).toContain("env 取 prod/test/gray")
    expect(DDL_NAMING_RULES).toContain("olist_ods/olist_dim/olist_dwd/olist_dws/olist_ads")
    expect(DDL_NAMING_RULES).toContain("禁止用 dws/dwd/ods 等层编码当库名")
    expect(DDL_NAMING_RULES).toContain("tableMappings.database 与 sources 的库段保持一致")
  })

  it("表名硬约束：分层集合、表类型落 DDL、禁止项与 tmp 清理", () => {
    expect(DDL_NAMING_RULES).toContain("分层仅 ods/dwd/dws/ads/dim/dqc/tmp，不产出 bak_")
    expect(DDL_NAMING_RULES).toContain("TBLPROPERTIES 'table_type'")
    expect(DDL_NAMING_RULES).toContain("_dim/_fact/_di/_df/_agg/_snap")
    expect(DDL_NAMING_RULES).toContain("order/user/group/select")
    expect(DDL_NAMING_RULES).toContain("table1/test/new/final/tmp1")
    expect(DDL_NAMING_RULES).toContain("负责人/部门/集群/引擎/路径名")
    expect(DDL_NAMING_RULES).toContain("tmp_ 表必须有清理周期且不被下游长期依赖")
    expect(DDL_NAMING_RULES).toContain("≤64 字符")
  })

  it("字段名硬约束：snake_case、禁止裸用、例外与封闭后缀", () => {
    expect(DDL_NAMING_RULES).toContain("snake_case（^[a-z][a-z0-9_]*$，≤64 字符）")
    expect(DDL_NAMING_RULES).toContain("禁止裸用 id/name/status/type/date/time/flag/code")
    expect(DDL_NAMING_RULES).toContain("ODS 源字段与已发布字段不改名")
    for (const suffix of ["_amt", "_cnt", "_qty", "_rate", "_pct", "_status", "_type", "_code", "_level", "is_xxx", "xxx_flag", "_date", "_time", "_ts", "_duration", "_json", "_list", "_map", "_ext", "_raw"]) {
      expect(DDL_NAMING_RULES, suffix).toContain(suffix)
    }
    expect(DDL_NAMING_RULES).toContain("周期指标后缀 _1d/_7d/_30d/_mtd/_ytd 置末")
    expect(DDL_NAMING_RULES).toContain("禁止混用 amt/amount/money、cnt/count/num、qty/quantity、uid/user_id")
    expect(DDL_NAMING_RULES).toContain("客户字段统一 customer_*")
  })

  it("分区、审计与枚举硬约束", () => {
    expect(DDL_NAMING_RULES).toContain("分区字段全库统一 dt（yyyyMMdd），小时分区 hr（HH）")
    expect(DDL_NAMING_RULES).toContain("dw_create_time、dw_update_time、dw_batch_id、dw_source、dw_is_deleted、dw_version")
    expect(DDL_NAMING_RULES).toContain("start_date/end_date/is_current")
    expect(DDL_NAMING_RULES).toContain("快照表 snap_date")
    expect(DDL_NAMING_RULES).toContain("PAID/REFUNDED/CANCELLED")
    expect(DDL_NAMING_RULES).toContain("ValueDomain 或字典说明")
  })

  it("规则为压缩版（1000~3000 字符），不整段搬运完整规范", () => {
    expect(DDL_NAMING_RULES).toContain(DDL_NAMING_SPEC_PATH)
    expect(DDL_NAMING_RULES.length).toBeGreaterThan(1000)
    expect(DDL_NAMING_RULES.length).toBeLessThan(3000)
    expect(DDL_NAMING_RULES).not.toContain("## 0. 与附件的对齐与项目化调整")
    expect(DDL_NAMING_RULES).not.toContain("ads_olist_cust_region_order_delivery_report_d")
  })

  it("指向的完整规范文档存在", () => {
    const spec = path.resolve(import.meta.dirname, "../../../", DDL_NAMING_SPEC_PATH)
    expect(fs.existsSync(spec), spec).toBe(true)
  })
})
