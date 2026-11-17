/**
 * 指标管理 → 数据血线的跳转参数。
 *
 * 两个模块是独立的 Theia widget（独立 React root），不能用 props 直接串起来：
 * 指标模块写入待跳转目标并广播事件，血缘 widget 在挂载/收到事件时取用。
 */
export interface LineageJumpTarget {
    namespace: string;
    datasetName: string;
}

export const LINEAGE_JUMP_EVENT = 'dataforge:lineage-jump';

let pending: LineageJumpTarget | null = null;

export function requestLineageJump(target: LineageJumpTarget): void {
    pending = target;
    window.dispatchEvent(new CustomEvent(LINEAGE_JUMP_EVENT, { detail: target }));
}

/** 取走一次跳转目标（只消费一次，避免下次打开血缘时重复跳转） */
export function takePendingLineageJump(): LineageJumpTarget | undefined {
    if (!pending) {
        return undefined;
    }
    const target = pending;
    pending = null;
    return target;
}
