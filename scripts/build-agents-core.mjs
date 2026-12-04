/**
 * 构建代码智能体库 → resources/agent-core/index.mjs。
 *
 * 产物由 Theia 的 opencode 适配器动态加载；LLM 调用仍走 opencode client，
 * 这里只包含状态机、工具实现与后端公共库。
 */
import { build } from "esbuild"
import fs from "node:fs"
import path from "node:path"

const root = path.resolve(import.meta.dirname, "..")
const entry = path.join(root, "agentkit", "agents", "index.ts")
const outDir = path.join(root, "resources", "agent-core")

if (!fs.existsSync(entry)) {
  console.error(`[agents-core] 缺少入口：${entry}`)
  process.exit(1)
}

fs.rmSync(outDir, { recursive: true, force: true })
fs.mkdirSync(outDir, { recursive: true })

await build({
  entryPoints: [entry],
  outfile: path.join(outDir, "index.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  external: ["node:*"],
  minify: false,
  sourcemap: false,
  legalComments: "none",
  logLevel: "warning",
})

const size = fs.statSync(path.join(outDir, "index.mjs")).size
console.log(`[agents-core] 已生成 resources/agent-core/index.mjs（${(size / 1024).toFixed(1)} KB）`)
