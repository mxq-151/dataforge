import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { writeViolation } from "./guard"

const root = path.join(os.tmpdir(), "df-guard")

describe("writeViolation：req-doc 3.0.0 起放行需求文档，仍拦截受保护路径", () => {
  it("需求文档与章节文件放行（doc-writer 在写审循环中直接编辑）", () => {
    expect(writeViolation(root, "requirement-docs/销售渠道/销售渠道_开发需求.md")).toBeNull()
    expect(writeViolation(root, "requirement-docs/客户与会员/03_数据指标.md")).toBeNull()
    expect(writeViolation(root, path.join(root, "docs/订单域_开发需求.md"))).toBeNull()
  })

  it("证据包、状态目录、.git 与越界路径仍然拒绝", () => {
    expect(writeViolation(root, ".diag/runs/req-1/evidence/x.json")).toBe("evidence")
    expect(writeViolation(root, ".docagent/run.json")).toBe("state")
    expect(writeViolation(root, ".git/config")).toBe("blocked")
    expect(writeViolation(root, "../outside.md")).toBe("escape")
  })

  it("其他业务目录与交付映射放行", () => {
    expect(writeViolation(root, "outputs/domains/销售渠道/delivery-map.json")).toBeNull()
    expect(writeViolation(root, "notes/readme.md")).toBeNull()
  })
})
