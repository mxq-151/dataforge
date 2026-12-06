/**
 * 构建 dsh 原生插件：dsh-kit/dataforge-tools → resources/dsh-plugins/dataforge-tools。
 *
 * @deepseek-ai/dsh-tools 必须 external：运行时从 profile 目录解析。
 */
import { build } from 'esbuild';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const plugins = [
  { id: 'dataforge-tools', external: ['@deepseek-ai/dsh-tools'] },
  // docs 插件不依赖任何 DSH npm 导入：使用原始 ToolDefinition 和消息对象。
  { id: 'dataforge-docs', external: [] },
];

for (const plugin of plugins) {
  const source = path.join(root, 'dsh-kit', plugin.id, 'index.ts');
  const outDir = path.join(root, 'resources', 'dsh-plugins', plugin.id);
  if (!fs.existsSync(source)) {
    console.warn(`[dsh-plugins] 跳过：未找到 ${source}`);
    continue;
  }

  fs.mkdirSync(outDir, { recursive: true });
  await build({
    entryPoints: [source],
    outfile: path.join(outDir, 'index.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    external: plugin.external,
    logLevel: 'info'
  });
  fs.copyFileSync(
    path.join(root, 'dsh-kit', plugin.id, 'package.json'),
    path.join(outDir, 'package.json')
  );
  console.log(`[dsh-plugins] 已生成 ${outDir}`);
}
