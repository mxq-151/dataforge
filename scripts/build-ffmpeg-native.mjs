#!/usr/bin/env node
/**
 * 在 Windows 上编译 @theia/ffmpeg 的 native addon（ffmpeg.node）。
 *
 * 背景：
 * - theia build 会调用 @theia/ffmpeg 的 checkFfmpeg()，它 require
 *   ../build/Release/ffmpeg.node 来读取 Electron 的 ffmpeg.dll codec 列表。
 * - npm 安装 @theia/ffmpeg 时不会编译这个 addon（它不在 install 脚本里），
 *   macOS/Linux 上 Theia 走另外的预编译路径；Windows 必须本地编译。
 * - 因此每次 npm install 后（尤其是 CI / 全新 clone）都要跑一次本脚本。
 *
 * 前置条件：Visual Studio Build Tools（含 MSVC）、Python 3、node-gyp。
 * node-gyp 使用其缓存的 Node headers（无需内置 node 发行版自带的 common.gypi）。
 *
 * 用法：node scripts/build-ffmpeg-native.mjs
 */
import { spawnSync } from 'node:child_process';
import { existsSync, copyFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const ffmpegDir = join(root, 'node_modules', '@theia', 'ffmpeg');
const gypBin = join(root, 'node_modules', '.bin', 'node-gyp' + (process.platform === 'win32' ? '.cmd' : ''));

if (process.platform !== 'win32') {
  console.log('[ffmpeg-native] 非 Windows 平台，跳过（Theia 走预编译路径）。');
  process.exit(0);
}
if (!existsSync(ffmpegDir)) {
  console.error('[ffmpeg-native] 未找到 @theia/ffmpeg，请先 npm install。');
  process.exit(1);
}
if (existsSync(join(ffmpegDir, 'build', 'Release', 'ffmpeg.node'))) {
  console.log('[ffmpeg-native] ffmpeg.node 已存在，跳过编译。');
  process.exit(0);
}

// node-gyp 缓存的 headers 目录（含 include/node + x64/node.lib）
const cacheRoot = process.env.npm_config_cache
  ? join(process.env.npm_config_cache, '..', 'node-gyp', 'Cache')
  : join(homedir(), 'AppData', 'Local', 'node-gyp', 'Cache');
const version = process.versions.node;
const nodedir = join(cacheRoot, version);
if (!existsSync(join(nodedir, 'include', 'node', 'common.gypi'))) {
  console.error(`[ffmpeg-native] 未找到 node-gyp headers 缓存: ${nodedir}`);
  console.error('  请先运行一次 `node-gyp install` 下载 headers。');
  process.exit(1);
}
// gyp 在 Windows 上期望 <nodedir>/Release/node.lib，但缓存里是 <nodedir>/x64/node.lib。
const srcLib = join(nodedir, 'x64', 'node.lib');
const dstLibDir = join(nodedir, 'Release');
if (existsSync(srcLib)) {
  mkdirSync(dstLibDir, { recursive: true });
  const dstLib = join(dstLibDir, 'node.lib');
  if (!existsSync(dstLib)) copyFileSync(srcLib, dstLib);
}

console.log(`[ffmpeg-native] 使用 headers: ${nodedir}`);
const result = spawnSync(gypBin, ['rebuild', '--nodedir', nodedir], {
  cwd: ffmpegDir,
  stdio: 'inherit',
  shell: process.platform === 'win32',
  windowsHide: true
});
if (result.error) {
  console.error('[ffmpeg-native] 启动失败:', result.error.message);
  process.exit(1);
}
if (result.status !== 0) {
  console.error('[ffmpeg-native] 编译失败，退出码', result.status);
  process.exit(result.status ?? 1);
}
console.log('[ffmpeg-native] ffmpeg.node 编译完成。');
