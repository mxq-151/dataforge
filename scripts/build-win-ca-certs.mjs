#!/usr/bin/env node
/**
 * 在 Windows 上准备 @vscode/windows-ca-certs 的 native addon（crypt32.node）。
 *
 * 背景：
 * - @theia/bundle-plugin 在 win32 构建时要求可解析 @vscode/windows-ca-certs，
 *   并把其中的 build/Release/crypt32.node 打进 bundle；缺包或缺 .node 会直接让
 *   `theia build` 失败（esbuild: Could not resolve path of module）。
 * - 该包 install 脚本是 `node-gyp rebuild`，binding.gyp 里强制
 *   "SpectreMitigation": "Spectre"，未安装 VS Spectre 缓解库的机器必然编译失败。
 *   它在依赖树里只是 optionalDependency，npm 会静默吞掉失败并把包删掉。
 * - 因此本脚本在 postinstall 阶段自行获取固定版本源码包、把 SpectreMitigation
 *   改为 false 后用 node-gyp 编译到 node_modules/@vscode/windows-ca-certs。
 *
 * 前置条件：Visual Studio Build Tools（含 MSVC）、Python 3、node-gyp。
 * 非 Windows 平台直接跳过（Theia 构建把该依赖标记为 external）。
 */
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  copyFileSync
} from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CA_CERTS_VERSION = '0.3.4';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const targetDir = join(root, 'node_modules', '@vscode', 'windows-ca-certs');
const nodeFile = join(targetDir, 'build', 'Release', 'crypt32.node');

if (process.platform !== 'win32') {
  console.log('[win-ca-certs] 非 Windows 平台，跳过。');
  process.exit(0);
}
if (existsSync(nodeFile)) {
  console.log('[win-ca-certs] crypt32.node 已存在，跳过。');
  process.exit(0);
}

function findNpmCli() {
  const nodeBin = dirname(process.execPath);
  const candidates = [
    join(nodeBin, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(dirname(nodeBin), 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')
  ];
  const found = candidates.find(p => existsSync(p));
  if (!found) {
    console.error('[win-ca-certs] 未找到 npm-cli.js: ' + candidates.join(', '));
    process.exit(1);
  }
  return found;
}

/** 与 build-ffmpeg-native.mjs 一致：优先用 node-gyp 已缓存的 Node headers。 */
function resolveNodeDir() {
  const cacheRoot = process.env.npm_config_cache
    ? join(process.env.npm_config_cache, '..', 'node-gyp', 'Cache')
    : join(homedir(), 'AppData', 'Local', 'node-gyp', 'Cache');
  const nodedir = join(cacheRoot, process.versions.node);
  if (!existsSync(join(nodedir, 'include', 'node', 'common.gypi'))) {
    return undefined;
  }
  const srcLib = join(nodedir, 'x64', 'node.lib');
  const dstLibDir = join(nodedir, 'Release');
  if (existsSync(srcLib)) {
    mkdirSync(dstLibDir, { recursive: true });
    const dstLib = join(dstLibDir, 'node.lib');
    if (!existsSync(dstLib)) copyFileSync(srcLib, dstLib);
  }
  return nodedir;
}

const tmp = mkdtempSync(join(tmpdir(), 'df-win-ca-certs-'));
try {
  const npmCli = findNpmCli();
  const fetched = spawnSync(
    process.execPath,
    [
      npmCli,
      'install',
      '--ignore-scripts',
      '--no-save',
      '--package-lock=false',
      '--legacy-peer-deps',
      '--no-audit',
      '--no-fund',
      `@vscode/windows-ca-certs@${CA_CERTS_VERSION}`
    ],
    { cwd: tmp, stdio: 'inherit', env: process.env, shell: false, windowsHide: true }
  );
  if (fetched.error) {
    console.error('[win-ca-certs] 获取源码包失败:', fetched.error.message);
    process.exit(1);
  }
  if (fetched.status !== 0) {
    console.error('[win-ca-certs] 获取源码包失败，退出码', fetched.status);
    process.exit(fetched.status ?? 1);
  }

  const fetchedPkg = join(tmp, 'node_modules', '@vscode', 'windows-ca-certs');
  if (!existsSync(join(fetchedPkg, 'package.json'))) {
    console.error('[win-ca-certs] 临时安装产物缺失:', fetchedPkg);
    process.exit(1);
  }

  rmSync(targetDir, { recursive: true, force: true });
  mkdirSync(dirname(targetDir), { recursive: true });
  cpSync(fetchedPkg, targetDir, { recursive: true });
  // 该包依赖 node-addon-api ^8（根目录 hoist 的是 7.x），随包放一份嵌套副本。
  const fetchedAddon = join(tmp, 'node_modules', 'node-addon-api');
  if (existsSync(join(fetchedAddon, 'package.json'))) {
    cpSync(fetchedAddon, join(targetDir, 'node_modules', 'node-addon-api'), { recursive: true });
  }

  // 去掉需要 VS Spectre 缓解库的强制配置（本机通常未安装该组件）。
  const gypPath = join(targetDir, 'binding.gyp');
  const gyp = readFileSync(gypPath, 'utf8');
  writeFileSync(gypPath, gyp.replace('"SpectreMitigation": "Spectre"', '"SpectreMitigation": "false"'));

  const nodedir = resolveNodeDir();
  const gypJs = join(root, 'node_modules', 'node-gyp', 'bin', 'node-gyp.js');
  if (!existsSync(gypJs)) {
    console.error('[win-ca-certs] 未找到 node-gyp:', gypJs, '（请先 npm install）');
    process.exit(1);
  }
  const args = [gypJs, 'rebuild', ...(nodedir ? ['--nodedir', nodedir] : [])];
  const build = spawnSync(process.execPath, args, {
    cwd: targetDir,
    stdio: 'inherit',
    env: process.env,
    shell: false,
    windowsHide: true
  });
  if (build.error) {
    console.error('[win-ca-certs] node-gyp 启动失败:', build.error.message);
    process.exit(1);
  }
  if (build.status !== 0 || !existsSync(nodeFile)) {
    console.error('[win-ca-certs] crypt32.node 编译失败，退出码', build.status);
    process.exit(build.status || 1);
  }
  console.log('[win-ca-certs] crypt32.node 编译完成:', nodeFile);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
