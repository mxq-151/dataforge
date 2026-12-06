/**
 * 构建宿主运行时库 → resources/agent-core/index.mjs。
 *
 * 入口是 agents/host-api.ts：只包含 DSH 运行锁、恢复台账与会话清理所需实现，
 * 不包含 coded runner 或直连模型的 LLM gateway（那部分仅供测试 harness）。
 */
import { build } from "esbuild"
import fs from "node:fs"
import path from "node:path"

const root = path.resolve(import.meta.dirname, "..")
const entry = path.join(root, "dsh-kit", "agents", "host-api.ts")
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
