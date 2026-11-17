/**
 * 文件树的「单子目录链」拼接（纯逻辑，不依赖 Theia / React，便于单测）。
 *
 * 与 VS Code / IDEA 的 compact folders 一致：目录下只有一个子目录、且没有任何文件时，
 * 把它和子目录拼成一行（`java / com / bigdata`），避免逐层点击展开。
 *
 * 刻意只在「唯一子项且是目录」时拼接：中间层一旦出现任何文件（含隐藏文件）就不合并，
 * 保证不会把真实存在的条目藏起来。
 */

/** 拼接的最大层数（防御异常深的链或符号链接造成的环） */
export const MAX_COMPACT_DEPTH = 16;

export interface CompactNode {
    name: string;
    path: string;
    type: 'file' | 'folder';
}

/**
 * 从 node 开始沿「唯一子目录」向下收集目录链。
 * 只读调用方已缓存的目录内容：未探测过的层级按普通行展示（链到此为止）。
 */
export function compactChainOf<T extends CompactNode>(node: T, childrenOf: Map<string, T[]>): T[] {
    const chain: T[] = [node];
    const seen = new Set<string>([node.path]);
    while (chain.length < MAX_COMPACT_DEPTH) {
        const children = childrenOf.get(chain[chain.length - 1].path);
        if (!children || children.length !== 1) {
            break;
        }
        const only = children[0];
        if (only.type !== 'folder' || seen.has(only.path)) {
            break;
        }
        chain.push(only);
        seen.add(only.path);
    }
    return chain;
}
