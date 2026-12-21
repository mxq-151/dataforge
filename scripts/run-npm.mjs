#!/usr/bin/env node
/**
 * 跨平台 npm 子命令 runner，替代根 package.json 里的 bash 语法：
 *   PATH="${DATAFORGE_NODE22_BIN:-$HOME/.local/node22/bin}:$PATH" npm run build --prefix theia-ext
 *
 * 背景：Windows 的 npm 用 cmd.exe 执行脚本，bash 的 `PATH="..." cmd` 前缀语法
 * 不会被解析，子命令被跳过却返回 0（假成功）。本脚本：
 *   1. 若 node22 bin 目录存在，前置到 PATH（macOS/Linux 的历史约定）；
 *   2. 用当前 process.execPath 直接执行同 Node 安装下的 npm-cli.js，
 *      保证子命令与 runner 使用同一个 Node，且完全不依赖 shell 语法。
 *
 * 用法：node scripts/run-npm.mjs <npm 参数...>
 *   例：node scripts/run-npm.mjs run build --prefix theia-ext
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, delimiter, dirname } from 'node:path';
import { homedir } from 'node:os';

const nodeBin = dirname(process.execPath);
const env = { ...process.env };

// 可选：若显式指定或默认位置存在 node22 bin，前置到 PATH 以匹配原脚本语义。
const node22 = process.env.DATAFORGE_NODE22_BIN || join(homedir(), '.local', 'node22', 'bin');
if (existsSync(node22)) {
  env.PATH = node22 + delimiter + (env.PATH || env.Path || '');
}

// 定位 npm-cli.js：优先当前 Node 安装目录，其次全局 node_modules。
const npmCliCandidates = [
  join(nodeBin, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  join(dirname(nodeBin), 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')
];
const npmCli = npmCliCandidates.find(p => existsSync(p));
if (!npmCli) {
  console.error('[run-npm] 未找到 npm-cli.js（已尝试: ' + npmCliCandidates.join(', ') + '）');
  process.exit(1);
}

const args = process.argv.slice(2);
const result = spawnSync(process.execPath, [npmCli, ...args], {
  stdio: 'inherit',
  env,
  shell: false,
  windowsHide: true
});
if (result.error) {
  console.error('[run-npm] 启动失败:', result.error.message);
  process.exit(1);
}
process.exit(result.status ?? 1);
