/** 回滚结果摘要（供对话面板展示恢复/删除/冲突统计）。 */
import type { RevertResult } from '../../../common/agent/domain.js';

/** 回滚恢复磁盘文件后通知文件浏览器刷新（同渲染进程 window 事件）。 */
export const FILES_RESTORED_EVENT = 'dataforge:files-restored';

export function notifyFilesRestored(paths: string[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.dispatchEvent(new CustomEvent(FILES_RESTORED_EVENT, { detail: { paths } }));
  } catch {
    // 通知失败不影响回滚结果
  }
}

export function formatRevertSummary(result: RevertResult): string {
  const parts: string[] = [];
  if (result.mode.context) {
    parts.push(
      result.removedMessageIds.length > 0
        ? `移除 ${result.removedMessageIds.length} 条消息`
        : '对话上下文无需裁剪'
    );
  }
  if (result.mode.files) {
    const restored = result.restoredFiles.filter(item => item.action === 'restored').length;
    const recreated = result.restoredFiles.filter(item => item.action === 'recreated').length;
    const deleted = result.restoredFiles.filter(item => item.action === 'deleted').length;
    const conflicts = result.restoredFiles.filter(item => item.action === 'conflict-skipped');
    parts.push(`恢复文件 ${restored + recreated} 个、删除 ${deleted} 个`);
    if (conflicts.length > 0) {
      parts.push(`跳过冲突 ${conflicts.length} 个（${conflicts.map(item => item.path).join('、')}）`);
    }
  }
  const warnings = result.warnings ?? [];
  if (warnings.length > 0) {
    parts.push(`提示：${warnings.join('；')}`);
  }
  return `已回滚：${parts.join('；')}`;
}
