/**
 * 构建 DataForge 的 dsh 原生插件：dsh-agent/src/plugins/df-* →
 * resources/dsh-plugins/df-*。领域库与公共需求模型一起打入各 ESM bundle。
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const agentRoot = path.join(root, 'dsh-agent');
const sourcePlugins = path.join(agentRoot, 'dist', 'plugins');
const outputRoot = path.join(root, 'resources', 'dsh-plugins');

const contractsBuild = spawnSync(process.execPath, [path.join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '-b', path.join(root, 'contracts')], {
  cwd: path.join(root, 'contracts'),
  stdio: 'inherit',
  env: process.env
});
if (contractsBuild.status !== 0) process.exit(contractsBuild.status ?? 1);

const result = spawnSync(process.execPath, [path.join(agentRoot, 'scripts', 'build.mjs')], {
  cwd: agentRoot,
  stdio: 'inherit',
  env: process.env
});
if (result.status !== 0) process.exit(result.status ?? 1);

const ids = fs.readdirSync(path.join(agentRoot, 'src', 'plugins'))
  .filter(id => fs.existsSync(path.join(agentRoot, 'src', 'plugins', id, 'index.ts')))
  .sort();
fs.rmSync(outputRoot, { recursive: true, force: true });
fs.mkdirSync(outputRoot, { recursive: true });

for (const id of ids) {
  const source = path.join(sourcePlugins, id);
  const target = path.join(outputRoot, id);
  if (!fs.existsSync(path.join(source, 'index.mjs'))) {
    throw new Error(`[dsh-plugins] 缺少构建产物：${path.join(source, 'index.mjs')}`);
  }
  fs.cpSync(source, target, { recursive: true });
  console.log(`[dsh-plugins] 已生成 ${target}`);
}
console.log(`[dsh-plugins] 共 ${ids.length} 个插件`);
