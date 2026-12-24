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

/** 仅取「命名与版本契约」段，避免把自检 / 表格规范混入长度断言。 */
function namingContractBlock(): string {
  const start = prompt.indexOf("# 命名与版本契约")
  const end = prompt.indexOf("# 提交前自检")
  expect(start).toBeGreaterThanOrEqual(0)
  expect(end).toBeGreaterThan(start)
  return prompt.slice(start, end)
}

describe("docs-agent 系统提示词命名契约（精简版）", () => {
  it("保留基础命名与版本契约 a~d", () => {
    expect(prompt).toContain("# 命名与版本契约")
    expect(prompt).toContain("a. 条目编码 = 语义规约资产 ID 末段")
    expect(prompt).toContain("{分层}_{业务域}_{维度}_{指标主题}[_{周期}]")
    expect(prompt).toContain("d/h/w/m/y/r/f")
    expect(prompt).toContain("ods 保留源表名")
    expect(prompt).toContain("c. 升版纪律")
    expect(prompt).toContain("d. 粒度书写")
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
    expect(block.length).toBeGreaterThan(600)
    expect(block.length).toBeLessThan(1600)
  })

  it("完整规范文档仍存在并作为 DDL 阶段命名规则的来源", () => {
    const spec = path.resolve(import.meta.dirname, "../../../docs/docs-agent-warehouse-naming-spec.md")
    expect(fs.existsSync(spec), spec).toBe(true)
  })
})
