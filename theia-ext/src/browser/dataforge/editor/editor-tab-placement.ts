/**
 * 标签原地重建时的落位信息（刷新文档内容、重命名 / 移动后跟随新路径等）。
 *
 * 关闭标签再重新打开时，默认落位会取主区当前激活的标签条：同名重命名或关闭后分组折叠时，
 * 容易把标签塞进文件浏览器所在分组，破坏原有分栏、出现「两个文件同时显示」的错位。
 * 这里在关闭前记录它所在分组的相邻标签（或相邻分组），重建时按原位置插回。
 */
import type { ApplicationShell } from '@theia/core/lib/browser/shell/application-shell';
import type { Widget } from '@theia/core/lib/browser/widgets/widget';

export type TabPlacementMode = 'tab-before' | 'tab-after' | 'split-left' | 'split-right';

/** 重建时使用的参照 widget 与插入方向 */
export interface TabPlacement {
  ref: Widget;
  mode: TabPlacementMode;
}

/** 编辑器 / 文档 widget 打开时的落位选项（传给 editorManager.open / shell.addWidget） */
export interface TabPlacementOptions {
  area: 'main';
  ref: Widget;
  mode: TabPlacementMode;
}

/**
 * 记录 widget 关闭后重建时应插入的位置：
 * 1. 同分组还有其它标签：优先插回后一个标签之前（保持原 tab 顺序），否则插到前一个标签之后；
 * 2. 该 widget 独占分组（关闭后分组会折叠）：记录相邻分组的当前标签，按原来的左右位置重建分栏。
 */
export function captureTabPlacement(shell: ApplicationShell, widget: Widget): TabPlacement | undefined {
  const tabBar = shell.getTabBarFor(widget);
  if (tabBar) {
    const titles = tabBar.titles;
    const index = titles.indexOf(widget.title);
    if (index !== -1) {
      const next = titles[index + 1]?.owner;
      if (next && next !== widget) {
        return { ref: next, mode: 'tab-before' };
      }
      const prev = titles[index - 1]?.owner;
      if (prev && prev !== widget) {
        return { ref: prev, mode: 'tab-after' };
      }
    }
  }
  const mainPanel = shell.mainPanel;
  const previousGroup = mainPanel.previousTabBarWidget(widget);
  if (previousGroup) {
    return { ref: previousGroup, mode: 'split-right' };
  }
  const nextGroup = mainPanel.nextTabBarWidget(widget);
  if (nextGroup) {
    return { ref: nextGroup, mode: 'split-left' };
  }
  return undefined;
}

/** 参照 widget 仍挂载时转成打开选项；已销毁 / 已脱离则返回 undefined，由调用方走默认落位 */
export function placementToOptions(placement: TabPlacement | undefined): TabPlacementOptions | undefined {
  if (!placement || placement.ref.isDisposed || !placement.ref.isAttached) {
    return undefined;
  }
  return { area: 'main', ref: placement.ref, mode: placement.mode };
}
