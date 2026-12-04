/**
 * 仓库根解析（bundle 安全）。
 *
 * 同一份 node 代码有两种运行布局：
 * - tsc 产物：theia-ext/lib/node/agent/engines/*.js（固定 5 级向上是仓库根）；
 * - theia build 的 ESM bundle：electron-app/lib/backend/main.js（同样 5 级会跳到用户家目录）。
 *
 * 固定层数的向上跳转在 bundle 里必然算错，因此改为「从模块目录向上找含
 * electron-app 子目录的仓库根」；找不到（打包后的 app、任意 cwd）返回 null，
 * 由调用方回落到 DATAFORGE_* env 与 process.resourcesPath。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

/** import.meta.url → 模块目录；CJS（esbuild 测试 bundle）没有 import.meta 时返回 null。 */
export function moduleDir(importMetaUrl: unknown): string | null {
  try {
    if (typeof importMetaUrl === 'string' && importMetaUrl) {
      return path.dirname(fileURLToPath(importMetaUrl));
    }
  } catch {
    // CJS 环境没有 import.meta
  }
  return null;
}

/**
 * 向上最多 12 级找仓库根：判定标志是目录下存在 `electron-app/` 子目录。
 * - tsc 布局：theia-ext/lib/node/agent/engines → theia-ext → 仓库根 ✓
 * - bundle 布局：electron-app/lib/backend → electron-app → 仓库根 ✓
 * - 打包 app（Contents/Resources/app/lib/backend）：一路到 / 都没有该标志 → null
 *
 * 不做进程级缓存：单次最多 12 次 statSync，缓存反而会让不同入口的解析互相污染。
 */
export function findRepoRoot(fromDir?: string | null): string | null {
  let dir = fromDir ? path.resolve(fromDir) : null;
  for (let depth = 0; dir && depth < 12; depth += 1) {
    try {
      if (fs.statSync(path.join(dir, 'electron-app')).isDirectory()) {
        return dir;
      }
    } catch {
      // 不是仓库根，继续向上
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  return null;
}
