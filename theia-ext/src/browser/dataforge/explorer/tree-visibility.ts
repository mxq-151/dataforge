/**
 * 文件树的条目屏蔽（纯逻辑，不依赖 Theia / React，便于单测）。
 *
 * 隐藏三类「不属于项目交付内容」的条目：
 * 1. 工具 / 运行期内部目录：`.metals`、`.bloop`（语言服务）与 `.vds`、`.semspec-cache`、
 *    `.schema-cache`、`.ontology-cache`（工作区状态与缓存）；
 * 2. Git 仓库元数据：`.git` 目录（worktree / 子模块中可能是 `.git` 文件）与 `.gitignore` 文件；
 * 3. 项目根下的内部 / 旧版目录：`sandbox`（code-agent 样例与暂存区）与 `etl`（旧版落位目录，
 *    现行规范为 `sql/{engine}/{db}/`）。只在根级屏蔽，避免误伤源码里同名的业务包 / 目录。
 *
 * 目录按名字精确匹配；除上述 Git 元数据外，其它点开头的条目（.env 等）照常展示，避免像
 * 「隐藏全部点文件」那样把正常要编辑的配置一起藏掉。
 */
export const HIDDEN_DIR_NAMES: ReadonlySet<string> = new Set([
  '.git',
  '.metals',
  '.bloop',
  '.vds',
  '.semspec-cache',
  '.schema-cache',
  '.ontology-cache'
]);

/** 仅在项目根目录屏蔽的目录（其它层级允许出现同名业务目录） */
export const HIDDEN_ROOT_DIR_NAMES: ReadonlySet<string> = new Set(['sandbox', 'etl']);

/** 按名字屏蔽的文件（`.git` 在 worktree / 子模块里可能是文件；`.gitignore` 是平台维护的忽略规则） */
export const HIDDEN_FILE_NAMES: ReadonlySet<string> = new Set(['.git', '.gitignore']);

/** 该条目是否应在文件浏览器中隐藏 */
export function isHiddenEntry(name: string, isDirectory: boolean, atRoot = false): boolean {
  if (isDirectory) {
    return HIDDEN_DIR_NAMES.has(name) || (atRoot && HIDDEN_ROOT_DIR_NAMES.has(name));
  }
  return HIDDEN_FILE_NAMES.has(name);
}
