/**
 * WebContents.send 守卫的纯逻辑（不依赖 electron，便于单测）。
 *
 * 关闭 / 重载窗口时渲染帧可能先被销毁，而主进程仍会发送窗口事件、
 * 关闭询问或键盘布局广播。此时访问 mainFrame / 调用 send 会抛：
 *   Render frame was disposed before WebFrameMain could be accessed
 * 这些消息本来也无法送达，直接跳过；其他发送异常仍要原样抛出。
 */

export interface WebContentsSendTarget {
  isDestroyed(): boolean;
  readonly mainFrame: unknown;
  send: ((channel: string, ...args: unknown[]) => void) & { __dataforgeGuarded?: boolean };
}

const DISPOSED_TARGET_PATTERNS = [/Render frame was disposed/i, /Object has been destroyed/i, /webContents.*destroyed/i];

/** 是否为「目标已被销毁」这一类已知的关闭期竞态错误。 */
export function isDisposedTargetError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return DISPOSED_TARGET_PATTERNS.some(pattern => pattern.test(message));
}

/** 目标仍可接收消息：未销毁且渲染帧可访问。 */
export function isUsableTarget(target: Pick<WebContentsSendTarget, 'isDestroyed' | 'mainFrame'> | null | undefined): boolean {
  if (!target || target.isDestroyed()) {
    return false;
  }
  try {
    void target.mainFrame;
    return true;
  } catch {
    return false;
  }
}

/** 给一个 send 目标安装守卫（幂等）。返回本次是否安装了守卫。 */
export function guardWebContentsSend(target: WebContentsSendTarget): boolean {
  const original = target.send;
  if (typeof original !== 'function' || original.__dataforgeGuarded) {
    return false;
  }
  const guarded = function (this: WebContentsSendTarget, channel: string, ...args: unknown[]): void {
    if (!isUsableTarget(this)) {
      return;
    }
    try {
      original.call(this, channel, ...args);
    } catch (error) {
      if (!isDisposedTargetError(error)) {
        throw error;
      }
    }
  } as WebContentsSendTarget['send'];
  guarded.__dataforgeGuarded = true;
  target.send = guarded;
  return true;
}
