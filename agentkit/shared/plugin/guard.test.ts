import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { writeViolation } from "./guard"

const root = path.join(os.tmpdir(), "df-guard")

describe("writeViolation：允许 finalize 落 requirement-docs/{domain}，拦截其他写入", () => {
  it("域目录与根目录的章节文件都拒绝直接写", () => {
    expect(writeViolation(root, "requirement-docs/销售渠道/01_需求背景.md")).toBe("doc")
    expect(writeViolation(root, "requirement-docs/01_需求背景.md")).toBe("doc")
    expect(writeViolation(root, path.join(root, "requirement-docs/客户与会员/03_数据指标.md"))).toBe("doc")
  })

  it("其他业务目录与交付映射不在禁止范围", () => {
    expect(writeViolation(root, "docs/订单域_开发需求.md")).toBe("doc")
    expect(writeViolation(root, "outputs/domains/销售渠道/delivery-map.json")).toBeNull()
    expect(writeViolation(root, "notes/readme.md")).toBeNull()
  })
})
