/**
 * 文件树的条目屏蔽（纯逻辑，不依赖 Theia / React，便于单测）。
 *
 * 隐藏两类「不属于项目交付内容」的目录：
 * 1. 工具 / 运行期内部目录：`.metals`、`.bloop`（语言服务）与 `.vds`、`.semspec-cache`、
 *    `.schema-cache`、`.ontology-cache`（工作区状态与缓存）；
 * 2. 项目根下的内部 / 旧版目录：`sandbox`（code-agent 样例与暂存区）与 `etl`（旧版落位目录，
 *    现行规范为 `sql/{engine}/{layer}/`）。只在根级屏蔽，避免误伤源码里同名的业务包 / 目录。
 *
 * 只按名字命中目录：其余点开头的条目（.gitignore / .env 等）照常展示，避免像
 * 「隐藏全部点文件」那样把正常要编辑的配置一起藏掉。
 */
export const HIDDEN_DIR_NAMES: ReadonlySet<string> = new Set([
  '.metals',
  '.bloop',
  '.vds',
  '.semspec-cache',
  '.schema-cache',
  '.ontology-cache'
]);

/** 仅在项目根目录屏蔽的目录（其它层级允许出现同名业务目录） */
export const HIDDEN_ROOT_DIR_NAMES: ReadonlySet<string> = new Set(['sandbox', 'etl']);

/** 该条目是否应在文件浏览器中隐藏：只隐藏目录，同名的普通文件不受影响 */
export function isHiddenEntry(name: string, isDirectory: boolean, atRoot = false): boolean {
  if (!isDirectory) {
    return false;
  }
  return HIDDEN_DIR_NAMES.has(name) || (atRoot && HIDDEN_ROOT_DIR_NAMES.has(name));
}
