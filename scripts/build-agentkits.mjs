/**
 * 打包 agentkit/* → resources/<outDir>（随安装包分发的自包含产物）。
 *
 * 当前两套：
 *   agentkit/req-doc → resources/docagent   （需求文档）
 *   agentkit/dw-dev  → resources/dwagent    （数仓设计 + 作业代码）
 * outDir / stateDir 由各自的 kit.json 声明；新增套件只需加目录与 kit.json，不改脚本。
 *
 * 为什么用 esbuild 打成自包含 js：
 * opencode 2.4 只加载 plugin 入口；`.opencode/tool(s)` 下的旧 default export 不再自动注册。
 * 用户工作区也没有 node_modules——zod / @opencode/plugin 均无法从工作区解析，
 * 所以除 `node:*` 外全部内联，工具由每 kit 的唯一插件入口静态 import 并集中注册。
 *
 * 产物布局 = 工作区 `.opencode` 子树的镜像（fs/ 下的路径会被 1:1 复制过去）：
 *   resources/<outDir>/
 *     manifest.json          版本 + stateDir + 每个文件 sha256（物化与防篡改校验的事实源）
 *     fs/plugin/dataforge-tools-<kit>.js  该 kit 的工具注册入口（文件名必须全局唯一）
 *     fs/plugin/chunks/*.js               工具共享运行时与共享插件 chunks
 *     fs/plugin/guard.js                  所有 kit 共用的写盘闸（字节一致）
 *     fs/plugin/context-recorder.js       所有 kit 共用的上下文记录器（字节一致）
 *     fs/agent/*.md                       agent（frontmatter + prompt 全文）
 *     fs/command/*.md                     command
 *
 * 五套 kit 物化到同一个 ~/.dataforge/agents，因此工具入口绝不能同名；
 * 否则后物化的 kit 会覆盖先前者。旧 fs/tool/*.js 不再进入 manifest，
 * 物化器会按旧 state.json 的文件清单清理；即使残留，v2 也不会自动注册它们。
 *
 * 不生成 sourcemap：安装包体积优先；guard 属安全边界，不宜以可读源形式随包分发。
 */
import { build } from 'esbuild';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const kitRoot = path.join(root, 'agentkit');

function listFiles(dir, ext) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(ext))
    // 测试文件不是入口：误打包会把 vitest 与断言库带进运行时产物。
    .filter((entry) => !/\.(test|spec)\.[cm]?[jt]s$/.test(entry.name))
    .map((entry) => path.join(dir, entry.name))
    .sort();
}

function walk(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function copyMd(fromDir, toDir) {
  fs.mkdirSync(toDir, { recursive: true });
  for (const file of listFiles(fromDir, '.md')) {
    fs.copyFileSync(file, path.join(toDir, path.basename(file)));
  }
}

async function bundle(entryPoints, toDir, { splitting = true } = {}) {
  if (!entryPoints || Object.keys(entryPoints).length === 0) return;
  fs.mkdirSync(toDir, { recursive: true });
  await build({
    entryPoints,
    outdir: toDir,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    // 只外置 Node 内建模块；zod / @opencode/plugin / lib 全部内联。
    // @opencode/plugin 的运行时 define 是纯身份函数，内联后避免工作区解析依赖。
    external: ['node:*'],
    splitting,
    chunkNames: 'chunks/[name]-[hash]',
    minify: true,
    keepNames: true,
    legalComments: 'none',
    sourcemap: false,
    // 单行压缩包会让 `grep` 一次回显整个 chunk（实测一次 13KB 全量打印）。
    // 加行宽上限后，误查源码的代价从「整包」降到「几行」；不影响体积与执行。
    lineLimit: 200,
    logLevel: 'warning',
  });
}

function toolEntryName(kit) {
  return `dataforge-tools-${kit}`;
}

/**
 * 生成每 kit 的静态注册表。不能依赖运行时扫描源码，也不能让 56 个工具各自成为入口。
 * 每次构建都从 tool/*.ts 重新生成，新增/删除工具不会漏注册。
 */
function syncToolsEntry(srcDir) {
  const toolDir = path.join(srcDir, 'tool');
  const files = listFiles(toolDir, '.ts');
  if (files.length === 0) return null;
  const pluginDir = path.join(srcDir, 'plugin');
  const entry = path.join(pluginDir, 'tools.ts');
  const imports = files.map((file, index) => {
    const name = path.basename(file, '.ts');
    return { name, variable: `tool${index}`, specifier: `../tool/${name}` };
  });
  const source = [
    '/** 由 scripts/build-agentkits.mjs 自动生成；请勿手工维护工具清单。 */',
    'import { defineKitToolsPlugin } from "../../shared/lib/opencode"',
    ...imports.map((item) => `import ${item.variable} from ${JSON.stringify(item.specifier)}`),
    '',
    `export default defineKitToolsPlugin(${JSON.stringify(`dataforge-tools-${path.basename(srcDir)}`)}, [`,
    ...imports.map((item) => `  { name: ${JSON.stringify(item.name)}, definition: ${item.variable} },`),
    '])',
    '',
  ].join('\n');
  fs.mkdirSync(pluginDir, { recursive: true });
  const previous = fs.existsSync(entry) ? fs.readFileSync(entry, 'utf8') : null;
  if (previous !== source) fs.writeFileSync(entry, source);
  return entry;
}

function discoverKits() {
  if (!fs.existsSync(kitRoot)) throw new Error(`缺少 agentkit 目录：${kitRoot}`);
  return fs
    .readdirSync(kitRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(kitRoot, entry.name, 'kit.json')))
    .map((entry) => {
      const srcDir = path.join(kitRoot, entry.name);
      const kit = JSON.parse(fs.readFileSync(path.join(srcDir, 'kit.json'), 'utf8'));
      if (!kit.kit || !kit.kitVersion) throw new Error(`${entry.name}/kit.json 缺少 kit 或 kitVersion`);
      return { srcDir, kit, outDir: path.join(root, 'resources', kit.outDir) };
    })
    .sort((a, b) => a.kit.kit.localeCompare(b.kit.kit));
}

async function buildKit({ srcDir, kit, outDir }) {
  const fsDir = path.join(outDir, 'fs');
  const tag = `[${kit.outDir ?? kit.kit}]`;

  // 全量重建，避免套件删文件后安装包残留旧产物
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(fsDir, { recursive: true });

  // 共享插件单独构建且关闭 splitting：每个 kit 产出的 guard/recorder 必须字节一致，
  // 物化到同一目录时谁最后写入都不会改变规则。
  await bundle(
    {
      guard: path.join(kitRoot, 'shared', 'plugin', 'guard.ts'),
      'context-recorder': path.join(kitRoot, 'shared', 'plugin', 'context-recorder.ts'),
    },
    path.join(fsDir, 'plugin'),
    { splitting: false },
  );
  const toolsEntry = syncToolsEntry(srcDir);
  const uniqueEntry = toolEntryName(kit.kit);
  if (toolsEntry) {
    await bundle({ [uniqueEntry]: toolsEntry }, path.join(fsDir, 'plugin'));
  }
  const uniqueOutput = path.join(fsDir, 'plugin', `${uniqueEntry}.js`);
  // 旧版独立工具入口不再进入 manifest；删除本次重建目录中的残留，避免误打包。
  fs.rmSync(path.join(fsDir, 'tool'), { recursive: true, force: true });
  copyMd(path.join(srcDir, 'agent'), path.join(fsDir, 'agent'));
  copyMd(path.join(srcDir, 'command'), path.join(fsDir, 'command'));

  const files = walk(fsDir)
    .map((file) => {
      const content = fs.readFileSync(file);
      return {
        path: path.relative(fsDir, file).split(path.sep).join('/'),
        sha256: sha256(content),
        size: content.byteLength,
      };
    })
    .sort((a, b) => a.path.localeCompare(b.path));

  if (files.length === 0) throw new Error(`${kit.kit}: 构建产物为空，检查源目录`);
  if (fs.existsSync(uniqueOutput) !== Boolean(toolsEntry)) {
    throw new Error(`${kit.kit}: 工具插件入口构建结果异常：${path.basename(uniqueOutput)}`);
  }
  const entryCount = files.filter((file) => !file.path.includes('/chunks/')).length;

  fs.writeFileSync(
    path.join(outDir, 'manifest.json'),
    `${JSON.stringify(
      {
        kit: kit.kit,
        kitVersion: kit.kitVersion,
        stateDir: kit.stateDir ?? `.${kit.kit.replace(/[^a-z0-9]/g, '')}`,
        builtAt: new Date().toISOString(),
        files,
      },
      null,
      2,
    )}\n`,
  );

  const total = files.reduce((sum, file) => sum + file.size, 0);
  console.log(
    `${tag} ${kit.kit}@${kit.kitVersion} → ${path.relative(root, outDir)}：` +
      `${entryCount} 个文件 + ${files.length - entryCount} 个共享 chunk，${(total / 1024).toFixed(1)} KB`,
  );
}

async function main() {
  const kits = discoverKits();
  if (kits.length === 0) throw new Error('agentkit 下没有任何套件');
  for (const kit of kits) await buildKit(kit);
}

main().catch((error) => {
  console.error('[agentkit] 构建失败:', error);
  process.exit(1);
});
