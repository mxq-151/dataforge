/**
 * 文件树内部拖拽的纯逻辑（不依赖 Theia / React，便于单测）。
 *
 * 与 IDEA / VS Code 的资源管理器一致：
 * - 拖到目录上 = 移动；按住 Alt（macOS 的 Finder 习惯）或 Ctrl = 复制；
 * - 落点非法时（拖到自身、拖进自己的子目录、原地拖回父目录）不显示落点、光标提示禁止；
 * - 与「系统拖入」（复制外部文件）用自定义 MIME 区分，互不干扰。
 */
import { isSameOrInside, parentOf, stripPath } from './file-operations';

/** 内部拖拽的私有 MIME：只有从本树拖出的 dataTransfer 才带它 */
export const TREE_DRAG_MIME = 'application/x-dataforge-tree-paths';

export type TreeDropAction = 'move' | 'copy' | 'none';

/** 被拒绝的原因（用于决定是否显示落点高亮） */
export type TreeDropReject = 'empty' | 'self' | 'inside-self' | 'same-parent';

export interface TreeDropPlan {
  action: TreeDropAction;
  reject?: TreeDropReject;
}

/** 拖动载荷：路径数组（当前单选，预留多选） */
export function encodeTreeDragPayload(paths: readonly string[]): string {
  return JSON.stringify(paths.map(stripPath).filter(Boolean));
}

/** 解析载荷：非 JSON、非数组、非字符串项一律丢弃，绝不抛错 */
export function decodeTreeDragPayload(raw: string | null | undefined): string[] {
  if (!raw) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((item): item is string => typeof item === 'string' && item.length > 0).map(stripPath);
  } catch {
    return [];
  }
}

export interface TreeDropOptions {
  /** 正在拖的条目路径 */
  dragPaths: readonly string[];
  /** 落点目录绝对路径 */
  targetDir: string;
  /** 是否按住复制修饰键 */
  copy?: boolean;
}

/**
 * 决定这次拖放要做什么。
 *
 * 多个条目（预留）只要有一个非法就整体拒绝：与 moveEntries 的「全量预检」保持一致，
 * 避免一半移动一半留在原地。
 */
export function planTreeDrop(options: TreeDropOptions): TreeDropPlan {
  const paths = options.dragPaths.map(stripPath).filter(Boolean);
  const target = stripPath(options.targetDir ?? '');
  // 空白落点（例如 currentDir 还没解析出来）直接拒绝；路径本身可能含空格，只判「全空白」
  if (paths.length === 0 || !target || !target.trim()) {
    return { action: 'none', reject: 'empty' };
  }
  // 分三轮判定：先「拖到自己」，再「拖进自己的子目录」，最后「原地拖回父目录」，
  // 这样多选时返回的原因与顺序无关。
  if (paths.some(path => path === target)) {
    return { action: 'none', reject: 'self' };
  }
  if (paths.some(path => isSameOrInside(target, path))) {
    return { action: 'none', reject: 'inside-self' };
  }
  if (paths.some(path => parentOf(path) === target)) {
    return { action: 'none', reject: 'same-parent' };
  }
  return { action: options.copy ? 'copy' : 'move' };
}

/** HTML5 拖拽事件里是否能识别出「本树内部拖动」 */
export function isTreeDragDataTransfer(types: readonly string[] | undefined): boolean {
  return !!types && Array.from(types).includes(TREE_DRAG_MIME);
}
