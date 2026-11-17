/**
 * 文件树的条目屏蔽（纯逻辑，不依赖 Theia / React，便于单测）。
 *
 * `.metals`（Metals / Scala 语言服务的工作目录）与 `.bloop`（Bloop 编译服务）都是运行期
 * 产物，不属于项目源码：出现在文件浏览器里既多占层级，也容易被误当成业务目录点开。
 *
 * 只按名字命中这两个目录：其余点开头的条目（.gitignore / .env 等）照常展示，避免像
 * 「隐藏全部点文件」那样把正常要编辑的配置一起藏掉。
 */
export const HIDDEN_DIR_NAMES: ReadonlySet<string> = new Set(['.metals', '.bloop']);

/** 该条目是否应在文件浏览器中隐藏：只隐藏目录，同名的普通文件不受影响 */
export function isHiddenEntry(name: string, isDirectory: boolean): boolean {
  return isDirectory && HIDDEN_DIR_NAMES.has(name);
}
