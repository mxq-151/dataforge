import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { isKitSourceForbidden, writeViolation } from "../tools/guard"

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

describe("isKitSourceForbidden：套件实现不可作为契约参考", () => {
  it("绝对路径、相对路径（cd/等号拼接）与物化产物都拦截", () => {
    // e2e 实测：模型用 shell 读开发仓库源码反推 MetricSpec schema
    expect(isKitSourceForbidden("sed -n '1,200p' /Users/mxq/Desktop/dataforge-new/agentkit/req-doc/lib/align.ts")).toBe(true)
    expect(isKitSourceForbidden("cd /Users/mxq/Desktop/dataforge-new && grep -n indicatorKind agentkit/req-doc/lib/spec-validate.ts")).toBe(true)
    expect(isKitSourceForbidden("cd agentkit && sed -n '1,80p' req-doc/lib/spec.ts")).toBe(true)
    expect(isKitSourceForbidden("grep -rn --include=*.ts indicatorKind --path=agentkit")).toBe(true)
    // 物化产物：用户级 agents / 工作区 .opencode / 安装包 resources
    expect(isKitSourceForbidden("cat ~/.dataforge/agents/tool/req-align.js")).toBe(true)
    expect(isKitSourceForbidden("cat .dataforge/agents/tool/req-align.js")).toBe(true)
    expect(isKitSourceForbidden("cat .opencode/tool/req-align.js")).toBe(true)
    expect(isKitSourceForbidden("cat resources/docagent/tool/req-align.js")).toBe(true)
  })

  it("普通业务路径不误拦", () => {
    expect(isKitSourceForbidden("grep -rn indicatorKind requirement-docs/交易域")).toBe(false)
    expect(isKitSourceForbidden("cat my-agentkit-notes.md")).toBe(false)
    expect(isKitSourceForbidden("cat agentkit-backup.json")).toBe(false)
    expect(isKitSourceForbidden(".diag/runs/req-1/evidence/summary.json")).toBe(false)
  })
})
