/**
 * 把 resources/<dirName> 的四套 agentkit 物化到用户级 ~/.dataforge/agents。
 *
 * 为什么不手工 cp：物化会维护 `.diagagent/state.json` 的 sha 清单，
 * 手工复制会让 state 失配，下次物化把文件当「被用户改过」而走 overrides/修复分支。
 *
 * 用法：
 *   npm run materialize:agentkits                 # 全部四套
 *   npm run materialize:agentkits -- --kit diagagent   # 只同步诊断套件
 */
import { build } from 'esbuild';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '..');
const entry = path.join(root, 'theia-ext', 'src', 'node', 'agent-kit.ts');
const outfile = path.join(os.tmpdir(), `dataforge-agent-kit-${process.pid}.mjs`);

// guard/context-recorder 为各 kit 共用且应字节一致；工具入口按 kit 唯一命名。
// 只想更新某一套时用 --kit <dirName|kit> 精确同步。
const argv = process.argv.slice(2);
const filters = new Set();
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === '--kit' && argv[i + 1]) {
    filters.add(argv[i + 1]);
    i += 1;
  }
}

if (!fs.existsSync(entry)) {
  console.error(`[agentkit] 缺少物化模块：${entry}`);
  process.exit(1);
}

await build({
  entryPoints: [entry],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: ['node:*'],
  logLevel: 'warning',
});

const mod = await import(pathToFileURL(outfile).href);
const appVersion = process.env.npm_package_version ?? '0.1.0';
const kits = filters.size > 0
  ? mod.AGENT_KITS.filter((kit) => filters.has(kit.kit) || filters.has(kit.dirName))
  : mod.AGENT_KITS;
if (kits.length === 0) {
  console.error(`[agentkit] --kit ${[...filters].join(',')} 没有匹配的套件`);
  fs.rmSync(outfile, { force: true });
  process.exit(1);
}
let failed = 0;

for (const kit of kits) {
  const sourceDir = path.join(root, 'resources', kit.dirName);
  if (!fs.existsSync(sourceDir)) {
    console.warn(`[${kit.kit}] 缺少产物 ${path.relative(root, sourceDir)}，先执行 npm run build:agentkits`);
    failed += 1;
    continue;
  }
  const { materialized, link } = mod.materializeUserKit(sourceDir, os.homedir(), {
    appVersion,
    stateDir: kit.stateDir,
  });
  if (!materialized.ok) {
    console.error(`[${kit.kit}] 物化失败（${materialized.reason}）：${materialized.message ?? ''}`);
    failed += 1;
    continue;
  }
  console.log(
    `[${kit.kit}] ${materialized.kitVersion} → ~/.dataforge/agents：`
    + `写入 ${materialized.updated.length} / 修复 ${materialized.repaired.length} / 清理 ${materialized.removed.length}`
    + ` / 用户覆盖 ${materialized.overrides.length}（链接 ${link.method}）`,
  );
  for (const warning of materialized.warnings) console.warn(`  ${warning}`);
}

fs.rmSync(outfile, { force: true });
if (failed > 0) process.exit(1);
