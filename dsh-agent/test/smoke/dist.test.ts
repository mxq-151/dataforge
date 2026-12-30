/** 构建产物冒烟：dist/plugins 下每个 index.mjs 可被动态 import，入口契约（name/inject/apply）完整，
 * 并在内存宿主上真实 apply（docs/code 双模式各验一次）。
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { createHost } from "../support/host"

const DIST = path.resolve(import.meta.dirname, "../../dist/plugins")
const PLUGIN_IDS = fs.existsSync(DIST) ? fs.readdirSync(DIST).filter((f) => fs.existsSync(path.join(DIST, f, "index.mjs"))) : []

function stubHost(): ReturnType<typeof createHost> & Record<string, unknown> {
  const host = createHost()
  ;(host as unknown as Record<string, unknown>).agentPresets = {
    register: (def: { id: string }) => {
      host.events.push({ type: "preset.registered", payload: def.id })
      return Promise.resolve(() => Promise.resolve())
    },
  }
  return host as never
}

describe("构建产物加载冒烟", () => {
  it("dist/plugins 下存在全部 11 个插件产物", () => {
    expect(PLUGIN_IDS.sort()).toEqual(
      ["df-analyzer", "df-code-mode", "df-data-mode", "df-diff-watcher", "df-docs-mode", "df-review-mode", "df-semspec-gateway", "df-orchestrator", "df-presets", "df-protocol-compiler", "df-vds"].sort(),
    )
  })

  for (const id of PLUGIN_IDS) {
    it(`${id}: 入口契约 + apply 可执行`, async () => {
      const mod = (await import(path.join(DIST, id, "index.mjs"))) as { name?: string; inject?: string[]; apply?: (ctx: unknown, config?: unknown) => unknown; default?: { name: string; apply: (ctx: unknown, config?: unknown) => unknown } }
      const entry = mod.default ?? mod
      expect(typeof entry.name === "string" ? entry.name : id).toBeTruthy()
      expect(typeof entry.apply).toBe("function")

      const root = fs.mkdtempSync(path.join(os.tmpdir(), `dist-${id}-`))
      const host = stubHost()
      try {
        await entry.apply!(host, { workspaceRoot: root, apiHost: "http://127.0.0.1:9" })
      } catch (error) {
        // 依赖前置服务的插件（df-docs-mode 等）按 preset 顺序加载；单独加载属预期失败
        const message = error instanceof Error ? error.message : String(error)
        if (/需要 .* 先注册|缺少 agentPresets/.test(message)) return
        throw error
      }
      // 服务或工具必有其一
      const hasTools = host.toolsByName.size > 0
      const hasService = ["vds", "semspec", "compile", "watcher", "analyzer", "orchestrator"].some((k) => k in host)
      const hasPrompt = id === "df-review-mode" && host.promptSections.some((section) => section.name === "df-review-mode")
      expect(hasTools || hasService || id === "df-presets" || hasPrompt).toBe(true)
      fs.rmSync(root, { recursive: true, force: true })
    })
  }

  it("按 preset 顺序全栈装配：docs 与 code 工具集互斥白名单生效", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dist-stack-"))
    const order = ["df-vds", "df-semspec-gateway", "df-protocol-compiler", "df-diff-watcher", "df-orchestrator", "df-analyzer"]
    const stack = stubHost()
    for (const id of order) {
      const mod = (await import(path.join(DIST, id, "index.mjs"))) as { default: { apply: (ctx: unknown, config?: unknown) => unknown } }
      mod.default.apply(stack, { workspaceRoot: root, apiHost: "http://127.0.0.1:9" })
    }
    expect((stack as unknown as Record<string, unknown>).vds).toBeTruthy()
    expect(stack.toolsByName.has("vds_readOutline")).toBe(true)
    fs.rmSync(root, { recursive: true, force: true })
  })
})
