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
import { app, powerMonitor, webContents as allWebContents, type WebContents } from 'electron';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { guardWebContentsSend, isUsableTarget } from './web-contents-guard.js';

/**
 * 打包态的语言插件目录。
 *
 * 开发态由 `npm start` 的 `--plugins=local-dir:./plugins` 指定；安装包没有启动参数，
 * Theia 的插件部署器就找不到随包的 vscode-java / scala 插件。这里在 electron 主进程
 * 尽早写入 THEIA_DEFAULT_PLUGINS（后端子进程继承环境变量），格式与 Theia 的
 * PluginRemoteCopyContribution 一致：逗号分隔的 `local-dir:<绝对路径>`。
 * 开发态不设置，保持原有启动参数行为。
 */
if (app.isPackaged && !process.env.THEIA_DEFAULT_PLUGINS) {
  const packagedPlugins = join(app.getAppPath(), 'plugins');
  if (existsSync(packagedPlugins)) {
    process.env.THEIA_DEFAULT_PLUGINS = `local-dir:${packagedPlugins}`;
  }
}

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

/**
 * 渲染进程异常/休眠唤醒诊断（仅写日志，不改变行为）。
 *
 * 用于定位「空闲后点击无反应」：下一次复现时终端日志可同时看到
 * 系统 suspend/resume、renderer unresponsive、render-process-gone 的精确时间点与原因。
 */
function diag(level: 'info' | 'warn' | 'error', message: string, details?: Record<string, unknown>): void {
  const line = `[DF-DIAG] ${new Date().toISOString()} ${message}${details ? ' ' + JSON.stringify(details) : ''}`;
  if (level === 'error') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
}

function installCrashDiagnostics(): void {
  app.on('render-process-gone', (_event, contents, details) => {
    let url = '';
    try {
      url = contents.getURL();
    } catch {
      // 进程已退出时 getURL 可能抛错，忽略
    }
    diag('error', 'render-process-gone', { reason: details.reason, exitCode: details.exitCode, url });
  });
  app.on('child-process-gone', (_event, details) => {
    diag('warn', 'child-process-gone', {
      type: details.type,
      reason: details.reason,
      exitCode: details.exitCode,
      serviceName: details.serviceName,
      name: details.name
    });
  });
  app.on('web-contents-created', (_event, contents) => {
    contents.on('unresponsive', () => diag('warn', 'renderer unresponsive', { id: contents.id }));
    contents.on('responsive', () => diag('info', 'renderer responsive', { id: contents.id }));
  });
  void app.whenReady().then(() => {
    try {
      powerMonitor.on('suspend', () => diag('info', 'power suspend'));
      powerMonitor.on('resume', () => diag('info', 'power resume'));
      powerMonitor.on('lock-screen', () => diag('info', 'power lock-screen'));
      powerMonitor.on('unlock-screen', () => diag('info', 'power unlock-screen'));
    } catch {
      // powerMonitor 不可用时不阻塞启动
    }
  });
}

installCrashDiagnostics();

export default new ContainerModule(() => {
  // 守卫在模块加载时安装；容器无需额外绑定。
});
