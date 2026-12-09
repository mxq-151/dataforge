/** 逐插件 esbuild 打包（bundle，minify 关）：dist/plugins/<id>/index.mjs。
 * 运行时依赖（cordis/cosmokit/yaml/ajv）全部打入，与 dataforge dsh-plugins 产物同构
 * （cordis-plugin-loader 按 file://…/index.mjs 加载，入口导出 name/inject/apply）。
 * 依赖：node_modules 中的 ajv/yaml；@deepseek-ai/cordis 等仅类型引用（sdk 层消费子集），
 * 不打入运行时（插件在 dsh 进程内运行，宿主提供能力）。
 */
import { build } from "esbuild"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.dirname(fileURLToPath(import.meta.url)) + "/.."
const srcPlugins = path.join(root, "src/plugins")
const outRoot = path.join(root, "dist/plugins")

const pluginIds = fs
  .readdirSync(srcPlugins)
  .filter((f) => fs.existsSync(path.join(srcPlugins, f, "index.ts")))

fs.rmSync(outRoot, { recursive: true, force: true })

let failed = 0
for (const id of pluginIds) {
  const outfile = path.join(outRoot, id, "index.mjs")
  try {
    await build({
      entryPoints: [path.join(srcPlugins, id, "index.ts")],
      outfile,
      bundle: true,
      minify: false,
      sourcemap: false,
      platform: "node",
      format: "esm",
      target: "node20",
      logLevel: "warning",
      banner: {
        js: "import { createRequire as __dfCreateRequire } from 'node:module'; const require = __dfCreateRequire(import.meta.url);",
      },
      external: [
        // 宿主（dsh / Electron-as-Node）提供的内置能力
        "node:*",
      ],
    })
    // package.json（loader 兼容目录形态）
    fs.writeFileSync(path.join(outRoot, id, "package.json"), JSON.stringify({ name: id, private: true, type: "module", main: "index.mjs" }, null, 2))
    console.log(`✓ ${id} → dist/plugins/${id}/index.mjs`)
  } catch (error) {
    failed += 1
    console.error(`✗ ${id}: ${error.message}`)
  }
}

if (failed > 0) {
  console.error(`build failed: ${failed}/${pluginIds.length}`)
  process.exit(1)
}
console.log(`built ${pluginIds.length} plugins → dist/plugins/`)
