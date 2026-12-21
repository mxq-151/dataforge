/**
 * 全局测试清理钩子（Windows 文件锁适配）。
 *
 * 背景：Windows 上 node:sqlite 连接会持有 .db 文件句柄，
 * 测试用 `fs.rmSync(root, { recursive: true, force: true })` 删除临时目录时
 * 会因 EBUSY 失败（Unix 允许删除已打开的文件，Windows 不允许）。
 *
 * 单纯用 afterEach 关闭不可靠：部分测试文件的 afterEach(rmSync) 会在本钩子的
 * afterEach 之前执行。因此这里包装 fs.rmSync：任何 recursive 删除发生前，
 * 先关闭所有仍打开的 SQLite 索引连接。这覆盖所有测试文件，无需逐个修改。
 */
import fs from "node:fs"
import { closeAllIndexStores } from "../../src/core/vds/index-store"

const originalRmSync = fs.rmSync

// 仅包装 default 导出的 rmSync（测试文件统一 `import fs from "node:fs"`）。
;(fs as typeof fs & { rmSync: typeof fs.rmSync }).rmSync = function wrappedRmSync(
  ...args: Parameters<typeof fs.rmSync>
): ReturnType<typeof fs.rmSync> {
  const options = args[1]
  const recursive = typeof options === "object" && options !== null && (options as { recursive?: boolean }).recursive
  if (recursive) closeAllIndexStores()
  return originalRmSync.apply(fs, args)
} as typeof fs.rmSync
