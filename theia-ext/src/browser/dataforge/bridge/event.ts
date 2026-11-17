/**
 * 主进程 → 渲染层事件桥（Theia 版）。
 *
 * 原实现通过 window.dataforge.listen / emit 走 Electron IPC（通道 `df:event:<channel>`）。
 * Theia 渲染进程没有该桥，因此 listen 在无桥时退化为「订阅后不会有事件」的空订阅，
 * 返回的取消订阅函数仍可安全调用；emit 无桥时直接丢弃并记录一次告警。
 */

export interface Event<T> {
  event: string;
  id: number;
  payload: T;
}

export type UnlistenFn = () => void;

interface DataforgeEventBridge {
  listen: (event: string, handler: (payload: unknown) => void) => () => void;
  emit: (event: string, payload?: unknown) => void;
}

function getBridge(): DataforgeEventBridge | undefined {
  return (window as unknown as { dataforge?: DataforgeEventBridge }).dataforge;
}

export async function listen<T>(event: string, handler: (event: Event<T>) => void): Promise<UnlistenFn> {
  const bridge = getBridge();
  if (typeof bridge?.listen !== 'function') {
    console.warn(`[Bridge] 当前环境没有事件桥，跳过订阅: ${event}`);
    return () => {};
  }
  const unlisten = bridge.listen(event, (payload) => {
    handler({ event, id: 0, payload: payload as T });
  });
  return unlisten;
}

export async function emit(event: string, payload?: unknown): Promise<void> {
  const bridge = getBridge();
  if (typeof bridge?.emit !== 'function') {
    console.warn(`[Bridge] 当前环境没有事件桥，事件被丢弃: ${event}`);
    return;
  }
  bridge.emit(event, payload);
}
