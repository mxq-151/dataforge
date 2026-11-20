/**
 * Electron 主进程发送守卫（theiaExtensions.electronMain）。
 *
 * Theia 在窗口关闭 / 重载过程中仍会向 webContents 发送窗口事件（focus/maximize）、
 * 安全关闭询问（requestClose）以及键盘布局广播；此时渲染帧可能已被销毁。
 * Electron 会在主进程抛出并打印：
 *   Error sending from webContents: Render frame was disposed before WebFrameMain could be accessed
 * 同一发送失败还会中断关闭流程（等待回复的 Promise 永远不结束），导致重复尝试与成片错误日志。
 *
 * 修复分两层：
 * 1. 包装 TheiaRendererAPI 中「发出去后等回复」的方法：渲染帧不可用时直接返回安全值
 *    （关闭询问视为允许关闭），避免 Promise 悬挂；
 * 2. 给每个 WebContents 实例的 send 安装守卫：目标已销毁或 mainFrame 不可访问时跳过，
 *    其余发送异常原样抛出，不掩盖真实的 IPC 问题。
 */
import { ContainerModule } from '@theia/core/shared/inversify';
import { TheiaRendererAPI } from '@theia/core/lib/electron-main/electron-api-main';
import { app, webContents as allWebContents, type WebContents } from 'electron';
import { guardWebContentsSend, isUsableTarget } from './web-contents-guard.js';

/** 渲染帧仍在且可访问；关闭期 mainFrame 访问会抛出 disposed 错误。 */
function isUsable(contents: WebContents | undefined | null): contents is WebContents {
  return isUsableTarget(contents);
}

type MutableRendererApi = {
  sendWindowEvent: typeof TheiaRendererAPI.sendWindowEvent;
  openUrl: typeof TheiaRendererAPI.openUrl;
  sendAboutToClose: typeof TheiaRendererAPI.sendAboutToClose;
  requestClose: typeof TheiaRendererAPI.requestClose;
  requestSecondaryClose: typeof TheiaRendererAPI.requestSecondaryClose;
  __dataforgeGuarded?: boolean;
};

function patchRendererApi(): void {
  const api = TheiaRendererAPI as unknown as MutableRendererApi;
  if (api.__dataforgeGuarded) {
    return;
  }
  const { sendWindowEvent, openUrl, sendAboutToClose, requestClose, requestSecondaryClose } = api;
  api.sendWindowEvent = (wc, event) => {
    if (isUsable(wc)) {
      sendWindowEvent(wc, event);
    }
  };
  api.openUrl = (wc, url) => (isUsable(wc) ? openUrl(wc, url) : Promise.resolve(false));
  api.sendAboutToClose = wc => (isUsable(wc) ? sendAboutToClose(wc) : Promise.resolve());
  // 渲染帧已销毁时没有可询问的界面，允许关闭；否则关闭流程会等一个永远不来的回复。
  api.requestClose = (wc, reason) => (isUsable(wc) ? requestClose(wc, reason) : Promise.resolve(true));
  api.requestSecondaryClose = (mainWindow, secondaryWindow) =>
    isUsable(mainWindow) && isUsable(secondaryWindow) ? requestSecondaryClose(mainWindow, secondaryWindow) : Promise.resolve(true);
  api.__dataforgeGuarded = true;
}

patchRendererApi();
try {
  for (const contents of allWebContents.getAllWebContents()) {
    guardWebContentsSend(contents as unknown as Parameters<typeof guardWebContentsSend>[0]);
  }
} catch {
  // 应用未就绪时枚举失败不影响后续监听
}
app.on('web-contents-created', (_event, contents) =>
  guardWebContentsSend(contents as unknown as Parameters<typeof guardWebContentsSend>[0])
);

export default new ContainerModule(() => {
  // 守卫在模块加载时安装；容器无需额外绑定。
});
