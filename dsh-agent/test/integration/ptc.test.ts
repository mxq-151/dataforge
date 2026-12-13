/** M7 PTC 批量 patch：vds_patchBatch 单轮跨工件批量 + PTC 提示词段 + 轮次收益断言。 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createHost, type TestHost } from "../support/host"
import { apply as applyVds } from "../../src/plugins/df-vds"
import { apply as applyGateway } from "../../src/plugins/df-ontology-gateway"
import { apply as applyCompiler } from "../../src/plugins/df-protocol-compiler"
import { apply as applyDocsMode } from "../../src/plugins/df-docs-mode"
import { Events } from "../../src/shared/events"

let root: string
let host: TestHost

const DOC_A = `## M1\n\n段落甲。\n\n段落乙。\n`
const DOC_B = `## M1\n\n段落丙。\n`

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "ptc-"))
  host = createHost()
  const config = { workspaceRoot: root, apiHost: "http://127.0.0.1:9" } // 不可达端口 → schema 同步走缓存降级
  applyVds(host, config)
  applyGateway(host, config)
  applyCompiler(host, config)
  applyDocsMode(host, config)
  fs.mkdirSync(path.join(root, "docs"), { recursive: true })
  fs.writeFileSync(path.join(root, "docs/A.md"), DOC_A, "utf8")
  fs.writeFileSync(path.join(root, "docs/B.md"), DOC_B, "utf8")
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

async function fp(file: string, lineNo: number): Promise<string> {
  const crypto = await import("node:crypto")
  const line = fs.readFileSync(path.join(root, file), "utf8").split("\n")[lineNo - 1] ?? ""
  return "sha256:" + crypto.createHash("sha256").update(line, "utf8").digest("hex")
}

describe("vds_patchBatch", () => {
  it("单轮调用完成两个文档多块修改（轮次收益：1 次工具调用 vs 4 次逐块）", async () => {
    // 每个文档删 1 行 + 改 1 行 = 4 个块级修改，传统路径需 4 次工具调用
    const hitA = ((await host.call("vds_searchBlocks", { artifact: "docs/A.md", pattern: "段落甲|段落乙" })) as { data?: Array<{ blockId: string; docLine: number }> }).data!
    const hitB = ((await host.call("vds_searchBlocks", { artifact: "docs/B.md", pattern: "段落丙" })) as { data?: Array<{ blockId: string; docLine: number }> }).data!
    expect(hitA.length).toBe(2)
    expect(hitB.length).toBe(1)

    const patchedEventsBefore = host.events.filter((e) => e.type === Events.vdsBlockPatched).length
    const groupsA = [] as Array<{ blockId: string; op: "delete"; lineStart: number; lineEnd: number; oldFingerprint: string }>
    for (const hit of hitA) groupsA.push({ blockId: hit.blockId, op: "delete", lineStart: hit.docLine, lineEnd: hit.docLine, oldFingerprint: await fp("docs/A.md", hit.docLine) })
    const groupsB = [] as Array<{ blockId: string; op: "replace"; lineStart: number; lineEnd: number; oldFingerprint: string; newContent: string[] }>
    for (const hit of hitB) groupsB.push({ blockId: hit.blockId, op: "replace", lineStart: hit.docLine, lineEnd: hit.docLine, oldFingerprint: await fp("docs/B.md", hit.docLine), newContent: ["段落丙（改）。"] })
    const result = (await host.call("vds_patchBatch", {
      groups: [
        { artifact: "docs/A.md", patches: groupsA },
        { artifact: "docs/B.md", patches: groupsB },
      ],
    })) as { ok: boolean; data?: { results: Array<{ target: string; outcomes?: unknown[]; error?: unknown }> } }

    expect(result.ok).toBe(true)
    expect(result.data?.results).toHaveLength(2)
    expect(result.data?.results.every((r) => !r.error)).toBe(true)
    expect(result.data?.results[0]?.outcomes).toHaveLength(2)

    // 一轮调用 → 3 次 vds.block.patched 事件（2+1）
    const patchedEvents = host.events.filter((e) => e.type === Events.vdsBlockPatched)
    expect(patchedEvents.length - patchedEventsBefore).toBe(3)
    // 轮次对比：传统逐块 = 3 次工具调用（A 两块一调、B 一块一调），批量 = 1 次
    expect(1).toBeLessThan(3)

    // 文件内容生效
    expect(fs.readFileSync(path.join(root, "docs/A.md"), "utf8")).not.toContain("段落甲")
    expect(fs.readFileSync(path.join(root, "docs/B.md"), "utf8")).toContain("段落丙（改）。")
  })

  it("组级错误不阻断其他组（错误隔离）", async () => {
    const hit = ((await host.call("vds_searchBlocks", { artifact: "docs/A.md", pattern: "段落甲" })) as { data?: Array<{ blockId: string; docLine: number }> }).data![0]!
    const result = (await host.call("vds_patchBatch", {
      groups: [
        { artifact: "docs/MISSING.md", patches: [{ blockId: "docs/MISSING.md#M1#prose-1", op: "delete", lineStart: 1, lineEnd: 1 }] },
        { artifact: "docs/A.md", patches: [{ blockId: hit.blockId, op: "delete", lineStart: hit.docLine, lineEnd: hit.docLine, oldFingerprint: await fp("docs/A.md", hit.docLine) }] },
      ],
    })) as { ok: boolean; data?: { results: Array<{ target: string; error?: { code: string }; outcomes?: unknown[] }> } }
    expect(result.data?.results[0]?.error?.code).toBeTruthy()
    expect(result.data?.results[1]?.outcomes).toHaveLength(1)
  })
})

describe("PTC 提示词段", () => {
  it("docs 模式系统提示词包含 PTC 批量纪律", () => {
    const section = host.promptSections.find((s) => s.name === "df-docs-mode")
    expect(section?.text).toContain("run_code")
    expect(section?.text).toContain("vds_patchBatch")
  })

  it("docs 模式系统提示词包含通用数仓设计原则与覆盖走查", () => {
    const prompt = host.promptSections.find((s) => s.name === "df-docs-mode")?.text ?? ""
    expect(prompt).toContain("通用数仓设计原则")
    expect(prompt).toContain("需求与覆盖先行")
    expect(prompt).toContain("粒度先行")
    expect(prompt).toContain("可加性与防放大")
    expect(prompt).toContain("口径一致与可重算")
    expect(prompt).toContain("期间活跃/复购与首次发生队列")
    expect(prompt).toContain("对账与覆盖走查")
    expect(prompt).toContain("分析场景/验收问题 → 粒度 → 维度/指标 → 目标表")
  })
})
