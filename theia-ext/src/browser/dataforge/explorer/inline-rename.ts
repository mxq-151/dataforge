/**
 * 原地重命名（inline rename）的纯逻辑（不依赖 Theia / React，便于单测）。
 *
 * 与 IDEA 的重命名手感保持一致：
 * - 进入编辑时就选中「主文件名」，扩展名不选中，避免误改后缀；
 * - 名称没变化 / 空输入视为放弃，不产生任何磁盘操作；
 * - 只有真正要改名时才校验名称，输入过程中不弹「不能为空」这类噪音错误。
 */
import { validateEntryName } from './file-operations';

export interface SelectionRange {
  start: number;
  end: number;
}

/**
 * 进入编辑时应该选中的区间。
 *
 * - 文件夹：整名选中；
 * - 文件：选中最后一个点之前的主文件名（`Foo.bar.java` → `Foo.bar`）；
 * - 没有扩展名或以点开头的文件（`.gitignore`、`Makefile`）：整名选中。
 */
export function renameSelectionOf(name: string, isFolder: boolean): SelectionRange {
  const full: SelectionRange = { start: 0, end: name.length };
  if (isFolder) {
    return full;
  }
  const dot = name.lastIndexOf('.');
  if (dot <= 0) {
    return full;
  }
  return { start: 0, end: dot };
}

/** 提交时的目标名：去空白后为空或与原名相同都返回 undefined（表示放弃） */
export function renameValueOf(value: string, initialName: string): string | undefined {
  const trimmed = (value ?? '').trim();
  if (!trimmed || trimmed === initialName) {
    return undefined;
  }
  return trimmed;
}

/**
 * 字段级的校验提示：只有「确实要改成的名字」非法时才返回原因。
 * 空输入与同名输入不报错（它们本来就是放弃操作）。
 */
export function renameFieldError(value: string, initialName: string): string | undefined {
  const next = renameValueOf(value, initialName);
  return next === undefined ? undefined : validateEntryName(next);
}
