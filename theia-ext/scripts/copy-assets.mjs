#!/usr/bin/env node
/**
 * 跨平台静态资源复制脚本（替代原 build 中依赖 Linux/macOS 的 mkdir/cp/rsync）。
 *
 * 等价复现原 build 命令里的两步：
 *   1) mkdir -p lib/browser/style && cp src/browser/style/*.css src/browser/style/*.png lib/browser/style/
 *   2) rsync -a --include='所有目录' --include='*.css' --exclude='*' src/browser/dataforge/ lib/browser/dataforge/
 *      （原命令的目录 include 通配写作 '星号/斜杠'，此处为避免闭合块注释而改写）
 *
 * - style/ 是平铺目录，只复制 .css / .png。
 * - dataforge/ 是多级子树：rsync 的目录 include 会连同空目录一起创建，
 *   CSS include 只复制 CSS，exclude 通配跳过其余文件；这里逐一等价实现。
 *
 * 路径基于脚本自身位置推导，不依赖调用时的 cwd。
 */
import { cpSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const extRoot = resolve(scriptDir, '..'); // theia-ext/
const srcBrowser = join(extRoot, 'src', 'browser');
const libBrowser = join(extRoot, 'lib', 'browser');

function copyFlatAssets(srcDir, destDir, exts) {
  mkdirSync(destDir, { recursive: true });
  for (const name of readdirSync(srcDir)) {
    if (!exts.includes(extname(name).toLowerCase())) continue;
    const src = join(srcDir, name);
    if (statSync(src).isFile()) cpSync(src, join(destDir, name));
  }
}

function copyCssTree(srcDir, destDir) {
  mkdirSync(destDir, { recursive: true }); // 对应 rsync 的 --include='*/'
  for (const name of readdirSync(srcDir)) {
    const src = join(srcDir, name);
    if (statSync(src).isDirectory()) {
      copyCssTree(src, join(destDir, name));
    } else if (extname(name).toLowerCase() === '.css') {
      cpSync(src, join(destDir, name));
    }
  }
}

copyFlatAssets(join(srcBrowser, 'style'), join(libBrowser, 'style'), ['.css', '.png']);
copyCssTree(join(srcBrowser, 'dataforge'), join(libBrowser, 'dataforge'));
