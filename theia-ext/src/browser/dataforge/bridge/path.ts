/**
 * 路径桥（Theia 版）。
 *
 * 原实现取 Electron 主进程返回的用户主目录 / 临时目录。
 * Theia 渲染进程没有该桥，这里保持原导出签名并在无桥时抛错，
 * 调用方（utils/workspacePath）已有平台兜底路径。
 */
interface DataforgePathBridge {
  homeDir: () => Promise<string>;
  tempDir: () => Promise<string>;
}

function getBridge(): DataforgePathBridge | undefined {
  return (window as unknown as { dataforge?: DataforgePathBridge }).dataforge;
}

export async function homeDir(): Promise<string> {
  const bridge = getBridge();
  if (typeof bridge?.homeDir !== 'function') {
    throw new Error('当前环境无法获取用户主目录（Theia 渲染进程无 Electron 路径桥）');
  }
  return bridge.homeDir();
}

export async function tempDir(): Promise<string> {
  const bridge = getBridge();
  if (typeof bridge?.tempDir !== 'function') {
    throw new Error('当前环境无法获取临时目录（Theia 渲染进程无 Electron 路径桥）');
  }
  return bridge.tempDir();
}
