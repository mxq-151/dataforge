/** docs 系统提示词只保留基础命名契约；完整库表字段硬约束改为 DDL 前按需下发（见 ddl-naming-rules.test.ts）。 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createHost, type TestHost } from "../support/host"
import { apply as applyVds } from "../../src/plugins/df-vds"
import { apply as applyGateway } from "../../src/plugins/df-semspec-gateway"
import { apply as applyCompiler } from "../../src/plugins/df-protocol-compiler"
import { apply as applyDocsMode } from "../../src/plugins/df-docs-mode"

let root: string
let host: TestHost
let prompt: string

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "docs-naming-prompt-"))
  host = createHost()
  const config = { workspaceRoot: root, apiHost: "http://127.0.0.1:9" } // 不可达端口 → 不触网
  applyVds(host, config)
  applyGateway(host, config)
  applyCompiler(host, config)
  applyDocsMode(host, config)
  prompt = host.promptSections.find(section => section.name === "df-docs-mode")?.text ?? ""
})

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

/** 仅取「命名契约」段，避免把自检 / 表格规范混入长度断言。 */
function namingContractBlock(): string {
  const start = prompt.indexOf("# 命名契约")
  const end = prompt.indexOf("# 提交前自检")
  expect(start).toBeGreaterThanOrEqual(0)
  expect(end).toBeGreaterThan(start)
  return prompt.slice(start, end)
}

describe("docs-agent 系统提示词命名契约（精简版）", () => {
  it("保留基础命名契约 a~c，删除版本号字段与升版纪律", () => {
    expect(prompt).toContain("# 命名契约")
    expect(prompt).toContain("a. 条目编码 = 语义规约资产 ID 末段")
    expect(prompt).toContain("{分层}_{业务域}_{维度}_{指标主题}[_{周期}]")
    expect(prompt).toContain("d/h/w/m/y/r/f")
    expect(prompt).toContain("ods 保留源表名")
    expect(prompt).toContain("c. 粒度书写")
    expect(prompt).not.toContain("c. 升版纪律")
    expect(prompt).not.toContain("caliberVersion")
    expect(prompt).not.toContain("cleaningVersion")
    expect(prompt).not.toContain("predecessorCleaning")
    expect(prompt).not.toContain("assetId/proposedId")
  })

  it("提示词体现 Markdown 单一事实源与 2.1/2.2~2.4 物理实现列归属", () => {
    expect(prompt).toContain("Markdown 是设计与结构化模型的唯一事实源")
    expect(prompt).not.toContain("禁止手改托管表格")
    expect(prompt).not.toContain("托管章节禁止手改")
    expect(prompt).not.toContain(".vds/design-docs/")
    expect(prompt).toContain("2.2~2.4 已分别合并指标时间绑定、清洗物理映射、质检物理映射列")
    expect(prompt).toContain("qualityMappings[].ruleType")
    expect(prompt).toContain("E_DESIGN_DOC_FIELD_NOT_ALLOWED")
    expect(prompt).toContain("2.1 为说明性章节，后端不解析")
    expect(prompt).toContain("caliber-silent-change")
    expect(prompt).toContain("operation=rebuild")
    expect(prompt).toContain("删除行即删除条目")
  })

  it("不再内嵌 DDL 阶段的库表字段命名硬约束（避免系统提示词膨胀）", () => {
    expect(prompt).not.toContain("e. 库表字段命名硬约束")
    expect(prompt).not.toContain("库名 = {layer}_{domain}[_{env}]")
    expect(prompt).not.toContain("TBLPROPERTIES 'table_type'")
    expect(prompt).not.toContain("后缀封闭：金额 _amt")
    expect(prompt).not.toContain("dw_create_time、dw_update_time、dw_batch_id")
    // 完整规范文档的展开章节 / 示例清单不进入系统提示词
    expect(prompt).not.toContain("## 0. 与附件的对齐与项目化调整")
    expect(prompt).not.toContain("## 九、实现与口径来源")
    expect(prompt).not.toContain("ads_olist_cust_region_order_delivery_report_d")
  })

  it("命名契约段保持精简", () => {
    const block = namingContractBlock()
    expect(block.length).toBeGreaterThan(500)
    expect(block.length).toBeLessThan(1600)
  })

  it("完整规范文档仍存在并作为 DDL 阶段命名规则的来源", () => {
    const spec = path.resolve(import.meta.dirname, "../../../docs/docs-agent-warehouse-naming-spec.md")
    expect(fs.existsSync(spec), spec).toBe(true)
  })

  it("包含源表 DDL 只读探查、多引擎目标表 DDL 写入与 docs_designDoc 分批纪律", () => {
    expect(prompt).toContain("docs_readSourceDdl")
    expect(prompt).toContain("docs_writeTargetDdl")
    expect(prompt).toContain("ddl/<engine>/<库名>/<表名>.sql")
    expect(prompt).toContain("ddl/hive/olist_dwd/")
    expect(prompt).toContain("一表一文件")
    expect(prompt).toContain("文件名=表名")
    expect(prompt).toContain("-- @entity: <库>.<表> 与 -- @layer: <层>")
    expect(prompt).toContain("不得覆盖源表 *_ods.sql")
    expect(prompt).toContain("workspace_list")
    expect(prompt).toContain("workspace_read")
    expect(prompt).toContain("workspace_search")
    expect(prompt).toContain("items 不超过 5 条")
    expect(prompt).toContain("operation=design 是整体替换语义，不能分批提交")
    // 多引擎 DDL 标准：只列存储引擎，Flink/Spark 明确为计算引擎
    expect(prompt).toContain("hive/doris/starrocks/clickhouse/mysql/pg")
    expect(prompt).toContain("Flink/Spark 是计算引擎")
    expect(prompt).toContain("Hive 用 TBLPROPERTIES")
    expect(prompt).toContain("Doris/StarRocks 用键模型+PROPERTIES")
    expect(prompt).toContain("MySQL/PG 用原生 PRIMARY KEY/FOREIGN KEY+表 COMMENT JSON")
    expect(prompt).toContain("ClickHouse 用 MergeTree+ORDER BY+COMMENT JSON")
    expect(prompt).toContain("COMMENT ON TABLE <表> IS")
  })

  it("2.2 指标定义表固定 21 列，2.3 12 列，2.4 14 列，2.5 8 列", () => {
    expect(prompt).toContain("单表固定 21 列")
    expect(prompt).toContain("单表固定 12 列")
    expect(prompt).toContain("单表固定 14 列")
    expect(prompt).toContain("单表固定 8 列")
    expect(prompt).toContain("2.2 不再输出计算口径、逻辑表达式、过滤谓词、关联路径、查询语义列")
    expect(prompt).toContain("@metric-time")
    expect(prompt).toContain("@metric-drillable")
    expect(prompt).toContain("@metric-use")
    expect(prompt).not.toContain("单表固定 15 列")
  })

  it("包含新规范对齐约束（业务定义合并口径/来源表主表/目标表条件必填/2.5 值域来源与 50 阈值/2.4 metricRef）", () => {
    expect(prompt).toContain("分析需求部分不得再建指标定义/数据清洗/质检规则表格")
    expect(prompt).toContain("2.2~2.7 的可选单元格未声明一律留空")
    expect(prompt).toContain("code=label（序号:n）")
    expect(prompt).toContain("不得写 canonical ID 或裸列名")
    expect(prompt).toContain("业务定义必填并合并口径要点")
    expect(prompt).toContain("来源表只写主表一张「库.表」")
    expect(prompt).toContain("目标表条件必填")
    expect(prompt).toContain("值域来源必填")
    expect(prompt).toContain("VALUE_DOMAIN_INLINE_LIMIT=50")
    expect(prompt).toContain("VALUE_DOMAIN_LOWER_LEVEL_MUST_REFERENCE_TABLE")
    expect(prompt).toContain("METRIC_CONSISTENCY 必填")
    expect(prompt).toContain("验收标准必填")
  })

  it("包含值域与设计内容的真实证据反编造约束", () => {
    expect(prompt).toContain("值域枚举（code/label/序号）必须来自真实证据")
    expect(prompt).toContain("禁止凭模型常识、地名/行业知识或经验补全码表")
    expect(prompt).toContain("无真实证据时不得登记该 ValueDomain")
    expect(prompt).toContain("value-domain-unused 会阻断")
    expect(prompt).toContain("指标、清洗、质检、字段层级、字段别名同样只写有证据的内容")
  })

  it("包含 ETL SQL 锚点位置硬约束与语料回写修复边界", () => {
    expect(prompt).toContain("【ETL SQL 锚点位置硬约束")
    expect(prompt).toContain("列形式 @metric-use 不是 @metric 块成员")
    expect(prompt).toContain("同列已有 @metric 定义时不再写 @metric-use column=<同一列>")
    expect(prompt).toContain("ANCHOR_PLACEMENT_INVALID")
    expect(prompt).toContain("不得通过删除 2.2 指标或改坏设计文档模型规避 SQL 锚点错误")
  })

  it("包含 2.2 指标时间绑定列、2.3/2.4 清洗质检实现语义与 2.1 表间关联/来源约束", () => {
    expect(prompt).toContain("指标时间绑定列")
    expect(prompt).toContain("时间字段/时间粒度/时间角色/必选过滤/时间备注")
    expect(prompt).toContain("表间关联")
    expect(prompt).toContain("sources 必填")
    expect(prompt).toContain("metricTimeBindings")
    expect(prompt).toContain("tableRelations")
    expect(prompt).toContain("动作/目标/版本/参数")
    expect(prompt).toContain("2.4 质检规则表的「参数」列写 JSON 对象字符串")
  })

  it("包含文档先落盘、用户手动回写语料的工作流约束", () => {
    expect(prompt).toContain("文档内容先落盘，不依赖语义规约后端是否已发布")
    expect(prompt).toContain("在文档右键「回写语义规约」手动触发")
    expect(prompt).toContain("E_CORPUS_PRECHECK_FAILED")
    expect(prompt).toContain("后端 dry-run 不可用时默认降级为 warning")
    expect(prompt).toContain("不写 blocking OpenQuestion、不阻断本地落盘")
    expect(prompt).not.toContain("指标逻辑契约后端硬门禁")
  })
})
