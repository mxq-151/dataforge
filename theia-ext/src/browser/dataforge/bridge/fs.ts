/**
 * 文件系统桥（Theia 版）。
 *
 * 原实现通过 window.dataforge.fs 调用 Electron 主进程的 Node fs。
 * Theia 渲染进程没有该桥，这里的函数保持与原文件一致的导出签名，
 * 在桥不存在时抛出错误，由调用方决定降级策略
 * （例如 hooks/useFileSystem 会回退到它自带的 Web FS 实现）。
 * 没有可用桥时 isAvailable() 返回 false，调用方据此提前选择降级路径。
 */

export interface DirEntry {
  name: string;
  isDirectory: boolean;
  isFile: boolean;
  isSymlink: boolean;
  children?: DirEntry[];
}

interface DataforgeFsBridge {
  fs: (op: string, args: Record<string, unknown>) => Promise<unknown>;
}

/** 只有存在 Electron 主进程文件系统桥时才可用 */
export function isAvailable(): boolean {
  const bridge = (window as unknown as { dataforge?: DataforgeFsBridge }).dataforge;
  return typeof bridge?.fs === 'function';
}

function fsCall(op: string, args: Record<string, unknown>): Promise<unknown> {
  const bridge = (window as unknown as { dataforge?: DataforgeFsBridge }).dataforge;
  if (typeof bridge?.fs !== 'function') {
    throw new Error('当前环境不支持本地文件系统（Theia 渲染进程无 Electron 文件系统桥）');
  }
  return bridge.fs(op, args);
}

function u8ToBase64(u8: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < u8.length; i += chunk) {
    binary += String.fromCharCode(...u8.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToU8(b64: string): Uint8Array {
  const binary = atob(b64);
  const u8 = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) u8[i] = binary.charCodeAt(i);
  return u8;
}

export async function readDir(path: string): Promise<DirEntry[]> {
  return fsCall('readDir', { path }) as Promise<DirEntry[]>;
}

/** 目录占用统计结果；`truncated` 为真表示达到 maxEntries 上限，结果为下界 */
export interface DirUsage {
  bytes: number;
  files: number;
  truncated: boolean;
}

/**
 * 递归统计目录占用（软链不跟随）。
 * 用于回收站按容量上限清理；统计失败或目录消失返回全 0，不抛错。
 */
export async function dirUsage(path: string, maxEntries = 20000): Promise<DirUsage> {
  try {
    return (await fsCall('du', { path, maxEntries })) as DirUsage;
  } catch {
    return { bytes: 0, files: 0, truncated: false };
  }
}

export async function readFile(path: string): Promise<Uint8Array> {
  const b64 = (await fsCall('readFile', { path })) as string;
  return base64ToU8(b64);
}

export async function writeFile(path: string, data: Uint8Array): Promise<void> {
  await fsCall('writeFile', { path, data: u8ToBase64(data) });
}

export async function mkdir(path: string, options?: { recursive?: boolean }): Promise<void> {
  await fsCall('mkdir', { path, recursive: options?.recursive ?? false });
}

export async function exists(path: string): Promise<boolean> {
  return fsCall('exists', { path }) as Promise<boolean>;
}

export async function remove(path: string, options?: { recursive?: boolean }): Promise<void> {
  await fsCall('remove', { path, recursive: options?.recursive ?? false });
}

export async function rename(oldPath: string, newPath: string): Promise<void> {
  await fsCall('rename', { oldPath, newPath });
}

/** 复制文件或目录（目录递归复制），src 保持不动，内容写至 dest */
export async function copy(src: string, dest: string): Promise<void> {
  await fsCall('copy', { src, dest });
}

/**
 * 创建/修复软链 linkPath -> target（幂等）。
 *
 * - target 是数据真身，必须是真实目录；若它当前是软链（如翻转方向前的旧悬空链接），
 *   主进程会先解除再重建为真实目录。
 * - linkPath 已是指向 target 的软链：跳过；指向别处：解除后重建；
 *   已是普通目录/文件：视为数据目录，保留不覆盖。
 */
export async function symlink(linkPath: string, target: string): Promise<void> {
  await fsCall('symlink', { linkPath, target });
}
