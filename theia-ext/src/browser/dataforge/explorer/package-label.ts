/**
 * Java / Scala 包的「点号」标签（纯逻辑，不依赖 Theia / React，便于单测）。
 *
 * IDEA 的 Project View 把源码根（`src/main/java|scala`）之下的包路径压成一个点号名
 * （`com.dataforge.ods`），层级仍然是真实目录。这里只负责把「目录链」翻译成
 * 「前缀目录 + 点号包名」，文件系统路径与树的展开行为都不受影响。
 *
 * 边界：
 * - 源码根本身（`.../src/main/java`）仍按普通目录展示，不加点号；
 * - 源码根之下任意一级都算包段，包括非法标识符的目录（展示层不做合法性判断）；
 * - `src/test/java|scala` 同样是源码根，测试包也按点号展示（与 IDEA 一致）；
 * - 链上只有部分段是包时（`src/main/scala/com/foo`），只有包段用点号。
 */

/** `<任意>/src/(main|test)/(java|scala)`：源码根，仍然按目录展示 */
const SOURCE_ROOT_PATTERN = /^(.*)\/src\/(?:main|test)\/(?:java|scala)$/;

/** 源码根之下至少一级：命中即包目录（`/src/main/java/com/foo` 也算） */
const PACKAGE_PATTERN = /\/src\/(?:main|test)\/(?:java|scala)\/.+$/;

/** 反斜杠统一成正斜杠并压掉重复分隔符（Windows 路径 / 手输路径都要能吃） */
export function normalizePackagePath(path: string): string {
  const unified = (path ?? '').replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  return unified.length > 1 ? unified.replace(/\/+$/, '') : unified;
}

/** 该目录是不是源码根 `.../src/(main|test)/(java|scala)` */
export function isSourceRootDir(path: string): boolean {
  return SOURCE_ROOT_PATTERN.test(normalizePackagePath(path));
}

/** 该目录是不是包目录（源码根之下至少一级） */
export function isPackageDir(path: string): boolean {
  const normalized = normalizePackagePath(path);
  return normalized.length > 0 && PACKAGE_PATTERN.test(normalized);
}

export interface ChainEntryLike {
  name: string;
  path: string;
}

export interface ChainLabelParts {
  /** 源码根以上的目录名（展示时用 / 连接） */
  dirs: string[];
  /** 包名（点号连接）；链上没有包段时为空 */
  packageName?: string;
}

/** 链上第一个「包段」的下标；没有包段返回 -1 */
export function packageStartIndex(entries: readonly ChainEntryLike[]): number {
  return entries.findIndex(entry => isPackageDir(entry.path));
}

/**
 * 把一条单子目录链拆成「前缀目录」+「点号包名」。
 *
 * 包段一定在链尾连续出现（源码根之后都是包），因此从第一个包段切一刀即可；
 * 不含包段的链原样返回全部目录名。
 */
export function chainLabelParts(entries: readonly ChainEntryLike[]): ChainLabelParts {
  if (entries.length === 0) {
    return { dirs: [] };
  }
  const start = packageStartIndex(entries);
  if (start < 0) {
    return { dirs: entries.map(entry => entry.name) };
  }
  const dirs = entries.slice(0, start).map(entry => entry.name);
  const packageName = entries
    .slice(start)
    .map(entry => entry.name)
    .join('.');
  return packageName ? { dirs, packageName } : { dirs };
}

/** 展示用的分段：`[{ text: 'src' }, …, { text: 'com.dataforge', package: true }]` */
export interface ChainLabelSegment {
  text: string;
  package: boolean;
}

/** 把链直接转成渲染分段，调用方只负责插分隔符 */
export function chainLabelSegments(entries: readonly ChainEntryLike[]): ChainLabelSegment[] {
  const parts = chainLabelParts(entries);
  const segments: ChainLabelSegment[] = parts.dirs.map(text => ({ text, package: false }));
  if (parts.packageName) {
    segments.push({ text: parts.packageName, package: true });
  }
  return segments;
}
