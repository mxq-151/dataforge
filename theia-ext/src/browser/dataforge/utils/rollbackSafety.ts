/**
 * 回滚安全检查（纯函数，无副作用、无 DOM 依赖，便于穷举测试）。
 *
 * 背景事故（2026-09-13）：`DevAssistantView.handleRollback` 把「发消息前拍摄的整目录内容快照」
 * 当作权威清单 —— 先按快照还原文件，再删除磁盘上所有不在快照中的文件。
 * 当快照与当前工作区不同源、或拍摄于文件树尚未加载完成时，快照退化为空集，
 * 「待删除集合」随之退化为「全部现存文件」，一次点击即抹掉整个工作区
 * （现场：71 个已提交文件被 fs.remove 直删，无备份、无日志、无回收站）。
 *
 * 本模块把「这次回滚能不能执行」的判定从 React 组件里抽出来，做成可穷举测试的纯函数：
 * 只有快照存在、可信、且与当前工作区同源时，才允许进入删除阶段；
 * 大比例删除属于「可能是误删」的可疑区间，需要调用方二次确认后才放行。
 */

/** 一次工作区快照：拍摄时刻的文件集合 + 当时的文件系统根路径 */


/** 待删除文件占现存文件的最大允许比例，超过则判定为可疑 */

/** 现存文件少于该数量时不做比例判定（小目录的比例没有统计意义，易误伤） */

/** 判定「大面积缺失」所需的最少缺失文件数 */

/** 判定「大面积缺失」所需的缺失比例 */


/** 回收站目录名。以 `.` 开头，`buildFileTree` 会过滤掉，不会出现在文件树里 */
export const TRASH_DIR_NAME = '.dataforge-trash';

/**
 * 路径比较键：统一分隔符、抹掉尾部斜杠、忽略大小写。
 *
 * 大小写统一小写：macOS/Windows 的默认文件系统都大小写不敏感，
 * 而 git 常见把盘符写成 `C:/` 与 `c:/` 两种形式，直接字符串比较会误判为不同源。
 */
export const pathCompareKey = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

/** 两次快照是否指向同一个目录 */


/** 回收站批次目录名：YYYYMMDD-HHmmss */
export function formatTrashStamp(d: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * 回收站内目标名：同名冲突时追加 `-1`、`-2`…
 *
 * 同一秒内回滚两次、或目录里同时存在 `a` 与 `a.sql` 时，
 * 直接把相对路径拼进回收站会互相覆盖，必须去重。
 */
export function uniqueTrashName(desired: string, taken: ReadonlySet<string>): string {
  if (!taken.has(desired)) return desired;
  for (let i = 1; i < 1000; i++) {
    const candidate = `${desired}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${desired}-${Date.now()}`;
}
