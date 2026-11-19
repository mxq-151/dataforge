/**
 * Java / Scala 包改名的源码联动（纯逻辑，不依赖 Theia / React，便于单测）。
 *
 * 与 IDEA 的 Rename Package 一致：改的是包，不只是目录 ——
 * - 包目录本身的最后一段改名（com.dataforge.ods → com.dataforge.dwd）；
 * - 该目录下所有源文件的 `package` 声明跟着改；
 * - 整个 `<module>/src` 下所有源文件的 `import` 语句跟着改。
 *
 * 只动语句级结构（`package` / `import` 行），不碰注释、字符串与全限定名引用：
 * 正则改写全限定名容易误伤，这类情况留给编译期报错让人工确认。
 */
import { stripPath } from './file-operations';
import { isPackageDir } from './package-label';
import { validatePackageSegments } from './package-creation';
import { renameValueOf } from './inline-rename';

/** 包目录 → 源码根 + 相对包路径 */
const PACKAGE_DIR_PATTERN = /^(.*\/src\/(?:main|test)\/(java|scala))\/(.+)$/;
/** 源码根 → <module>/src（import 扫描范围） */
const MODULE_SRC_PATTERN = /\/src\/(?:main|test)\/(?:java|scala)$/;

export type SourceFileLanguage = 'java' | 'scala';

/** Java / Scala 源文件（包声明与 import 都可能需要跟着改） */
export function isSourceFilePath(path: string): boolean {
  const lower = stripPath(path).toLowerCase();
  return lower.endsWith('.java') || lower.endsWith('.scala');
}

export function languageOfSourceFile(path: string): SourceFileLanguage | undefined {
  const lower = stripPath(path).toLowerCase();
  if (lower.endsWith('.java')) {
    return 'java';
  }
  if (lower.endsWith('.scala')) {
    return 'scala';
  }
  return undefined;
}

export interface PackageRenamePlan {
  /** 旧包目录 */
  dirPath: string;
  /** 新包目录（同一父目录下改名） */
  targetDir: string;
  language: SourceFileLanguage;
  /** 源码根：`<module>/src/(main|test)/(java|scala)` */
  sourceRoot: string;
  /** 旧包名（点号） */
  oldPackage: string;
  /** 新包名（点号） */
  newPackage: string;
  /** 包目录自身这一级（Scala `package object` 用） */
  oldLeaf: string;
  newLeaf: string;
  /** import 扫描根：`<module>/src` */
  scanRoot: string;
}

export type PackageRenamePlanResult =
  { kind: 'not-package' } | { kind: 'unchanged' } | { kind: 'invalid'; error: string } | { kind: 'ok'; plan: PackageRenamePlan };

/** 一个目录作为包的位置信息（改名与移动都要用） */
export interface PackageLocation {
  dirPath: string;
  sourceRoot: string;
  language: SourceFileLanguage;
  /** 相对源码根的包分段 */
  segments: string[];
  /** 点号包名 */
  packageName: string;
  /** `<module>/src`：import 扫描根 */
  scanRoot: string;
}

/**
 * 目录 → 包位置；不在源码根下（不是包）返回 undefined。
 *
 * 只接受**目录**：`/src/main/java/com/Foo.java` 这类文件路径同样满足包路径的形态，
 * 调用方（重命名 / 移动）必须先做一次 isDirectory 判断再进来。
 */
export function packageLocationOf(dirPath: string): PackageLocation | undefined {
  const dir = stripPath((dirPath ?? '').replace(/\\/g, '/'));
  if (!dir || !isPackageDir(dir)) {
    return undefined;
  }
  const match = PACKAGE_DIR_PATTERN.exec(dir);
  if (!match) {
    return undefined;
  }
  const segments = match[3].split('/').filter(Boolean);
  if (segments.length === 0) {
    return undefined;
  }
  return {
    dirPath: dir,
    sourceRoot: match[1],
    language: match[2] as SourceFileLanguage,
    segments,
    packageName: segments.join('.'),
    scanRoot: match[1].replace(MODULE_SRC_PATTERN, '/src')
  };
}

/**
 * 判断「这次改名是不是包改名」，并算出新旧包名。
 *
 * 非包目录（resources、src、target…）返回 not-package，调用方按普通改名处理；
 * 包目录但新名字不是合法包段时返回 invalid，调用方应直接拒绝改名，
 * 避免把包改成 `my-pkg` 这种无法编译的目录名。
 */
export function planPackageRename(dirPath: string, newName: string): PackageRenamePlanResult {
  const location = packageLocationOf(dirPath);
  if (!location) {
    return { kind: 'not-package' };
  }
  const leaf = location.segments[location.segments.length - 1];
  const trimmed = (newName ?? '').trim();
  if (!trimmed || trimmed === leaf) {
    return { kind: 'unchanged' };
  }
  const invalid = validatePackageSegments([trimmed]);
  if (invalid) {
    return { kind: 'invalid', error: invalid };
  }
  const parent = location.dirPath.slice(0, location.dirPath.length - leaf.length - 1);
  return {
    kind: 'ok',
    plan: {
      dirPath: location.dirPath,
      targetDir: `${parent}/${trimmed}`,
      language: location.language,
      sourceRoot: location.sourceRoot,
      oldPackage: location.packageName,
      newPackage: [...location.segments.slice(0, -1), trimmed].join('.'),
      oldLeaf: leaf,
      newLeaf: trimmed,
      scanRoot: location.scanRoot
    }
  };
}

/**
 * 目录被移动后的包联动：把包目录拖到另一个包下，包名会跟着父路径变。
 * 两端都必须落在源码根内，否则不当作包移动（返回 undefined）。
 */
export function planPackageMove(fromDir: string, toDir: string): PackageRenamePlan | undefined {
  const from = packageLocationOf(fromDir);
  const to = packageLocationOf(toDir);
  if (!from || !to || from.packageName === to.packageName) {
    return undefined;
  }
  return {
    dirPath: to.dirPath,
    targetDir: to.dirPath,
    language: to.language,
    sourceRoot: to.sourceRoot,
    oldPackage: from.packageName,
    newPackage: to.packageName,
    oldLeaf: from.segments[from.segments.length - 1],
    newLeaf: to.segments[to.segments.length - 1],
    scanRoot: to.scanRoot
  };
}

/** 同一个包在别的源码根下的目录（java ⇄ scala、main ⇄ test） */
export interface PackageDirPair {
  sourceRoot: string;
  from: string;
  to: string;
}

/**
 * 包改名时，同一模块里「其它源码根 + 同名包」的目录也要一起改名。
 *
 * Maven 工程常见 `src/main/java/com/dataforge/ods` 与
 * `src/main/scala/com/dataforge/ods` 并存：只改其中一个，会出现
 * 「目录还叫 ods、包里却写着 dwd」的错位。这里把四个源码根都列出来，
 * 由调用方按「存在才移动、目标已存在则跳过」处理。
 */
export function siblingPackageDirs(plan: PackageRenamePlan): PackageDirPair[] {
  const moduleRoot = plan.sourceRoot.replace(MODULE_SRC_PATTERN, '');
  const oldRelative = plan.oldPackage.split('.').join('/');
  const newRelative = plan.newPackage.split('.').join('/');
  const pairs: PackageDirPair[] = [];
  for (const relative of ['main/java', 'main/scala', 'test/java', 'test/scala']) {
    const sourceRoot = `${moduleRoot}/src/${relative}`;
    if (sourceRoot === plan.sourceRoot) {
      continue;
    }
    pairs.push({ sourceRoot, from: `${sourceRoot}/${oldRelative}`, to: `${sourceRoot}/${newRelative}` });
  }
  return pairs;
}

/** 包目录改名时的字段校验：空值 / 同名不报错，真要改名时必须是合法包段 */
export function packageRenameFieldError(value: string, initialName: string): string | undefined {
  const next = renameValueOf(value, initialName);
  return next === undefined ? undefined : validatePackageSegments([next]);
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export interface PackageRewriteResult {
  content: string;
  changed: boolean;
}

export interface PackageRewriteOptions {
  /**
   * Scala 的 `package object ods` 写法：包对象名和包目录同名，
   * 目录改名后这里也要跟着改。只在「被改名目录内」的文件上传入。
   */
  packageObjectLeaf?: { from: string; to: string };
}

/**
 * 把源码里的 `package` / `import` 语句从旧包名换成新包名。
 *
 * 只替换「包前缀」这一截：
 * - `package com.a.b.sub;`      → `package com.a.c.sub;`
 * - `import com.a.b.Foo;`       → `import com.a.c.Foo;`
 * - `import static com.a.b.Foo.bar;` / `import com.a.b._` / `import com.a.b.{X, Y}` 同样处理；
 * - `com.a.bc.Foo` 这类「前缀相同但不是同一个包」的写法不会误伤（要求前缀后面紧跟 . ; { 或行尾）。
 */
export function rewritePackageReferences(
  content: string,
  oldPackage: string,
  newPackage: string,
  options: PackageRewriteOptions = {}
): PackageRewriteResult {
  if (!content || !oldPackage || !newPackage || oldPackage === newPackage) {
    return { content, changed: false };
  }
  const prefix = escapeRegExp(oldPackage);
  // package 声明：包前缀后面必须是 . / ; / { 或行尾（Scala 支持 package a.b { } 写法）
  const packagePattern = new RegExp(`(^[\\t ]*package[\\t ]+)${prefix}(?=[\\t ]*(?:[.;{]|$))`, 'gm');
  // import 语句：包前缀后面必须是 .（import com.a.b.Foo / com.a.b._ / com.a.b.{X}）
  const importPattern = new RegExp(`(^[\\t ]*import[\\t ]+(?:static[\\t ]+)?)${prefix}(?=[\\t ]*\\.)`, 'gm');

  let changed = false;
  let rewritten = content
    .replace(packagePattern, (_match, head: string) => {
      changed = true;
      return `${head}${newPackage}`;
    })
    .replace(importPattern, (_match, head: string) => {
      changed = true;
      return `${head}${newPackage}`;
    });

  const leaf = options.packageObjectLeaf;
  if (leaf && leaf.from && leaf.from !== leaf.to) {
    // Scala 包对象：package object <leaf> { ... }
    const packageObjectPattern = new RegExp(`(^[\\t ]*package[\\t ]+object[\\t ]+)${escapeRegExp(leaf.from)}(?=[\\t ]*(?:[{:]|$))`, 'gm');
    rewritten = rewritten.replace(packageObjectPattern, (_match, head: string) => {
      changed = true;
      return `${head}${leaf.to}`;
    });
  }

  return changed ? { content: rewritten, changed } : { content, changed: false };
}
