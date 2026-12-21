import { URI } from '@theia/core/lib/common/uri';

/**
 * 路径桥（Theia 版）。
 *
 * 原实现取 Electron 主进程返回的用户主目录 / 临时目录。
 * Theia 渲染进程没有该桥，这里保持原导出签名并在无桥时抛错，
 * 调用方（utils/workspacePath）已有平台兜底路径。
 */
/**
 * 把 EnvVariablesServer 返回的 homeDir URI 转成可用作文件路径的字符串。
 *
 * Theia 的 `URI.path.toString()` 在 Windows 上返回 `/c:/Users/xxx`（盘符前多一个 `/`），
 * 客户端拼成 `/c:/Users/xxx/.dataforge/<user>/individual` 发到网关后，Windows 的
 * fs.mkdirSync 会把它解析成 `C:\c:\Users\...`，触发 ENOENT 导致会话目录创建失败。
 * 这里去掉盘符前的 `/` 并大写盘符；POSIX 路径按原样返回。
 */
export function homeUriToPath(homeUri: string): string {
  const raw = new URI(homeUri).path.toString();
  const drive = /^\/([A-Za-z]):(?=\/|$)/.exec(raw);
  return drive ? `${drive[1].toUpperCase()}:${raw.slice(drive[0].length)}` : raw;
}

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
