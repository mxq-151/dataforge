/**
 * Java / Scala 编译服务（Node 侧，Maven 实现）。
 *
 * 流程：
 * 1. 入口文件在带 pom.xml 的 Maven 模块里（spark-app / flink-app / 任意子模块）时，
 *    **整个模块**的 src/main/{java,scala} 与 src/main/resources 一起交给 Maven 编译——
 *    依赖解析、哪些类要进 jar 全部交给 Maven，不再用正则/前缀表挑选源码
 * 2. 生成最小 pom（框架依赖 provided，第三方依赖取自模块 pom），执行 `mvn package`
 * 3. 产出 jar（target/app.jar）：thin 只含项目 class；packageType=fat 时用 shade
 *    把模块 pom 里的第三方依赖一起打进 jar
 *
 * 不在模块里的散落文件退化为「只编译该文件」。
 *
 * 批量入口（entryPaths）：多个程序铺到同一个工程里，只跑一次 Maven、只产出一个 jar，
 * entries 返回每个入口的 package/class/mainClass，供各调度任务分别回填主类。
 *
 * 工具链：本机没有系统级 mvn，使用独立解压的 Apache Maven
 * （~/.dataforge/toolchain/apache-maven-3.9.16，可用 MAVEN_HOME 覆盖），不改系统环境。
 */
import { existsSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { packageOfSource } from '../common/package-name.js';
import {
  PackageType,
  PomDependency,
  ProjectResource,
  pomJavaRelease,
  prepareMavenProject,
  runMavenPackage
} from './maven-build.js';
import { parsePomDependencies } from './maven-build.js';

export interface CompileRequest {
  codeContent: string;
  /** 单文件编译的语言；批量时按每个入口的扩展名判断，可不传 */
  codeType?: 'java' | 'scala';
  /** 入口文件绝对路径；提供后会解析项目内依赖 */
  entryPath?: string;
  /** 批量入口：一次构建一个 jar（与 entryPath 二选一，批量时 codeContent 可为空） */
  entryPaths?: string[];
  /** 批量入口对应源码（键=绝对路径）；缺省读磁盘，界面有未保存修改时可传 */
  entryContents?: Record<string, string>;
  /** 项目源码根目录（仅作 pom 兜底查找与模块查找的起点提示；源码集合由 Maven 模块决定） */
  projectRoot?: string;
  packageName?: string;
  fileName?: string;
  projectCode?: string;
  /** Maven 根目录；缺省按 MAVEN_HOME / ~/.dataforge/toolchain 查找 */
  mavenHome?: string;
  /** 临时编译目录根，默认系统临时目录/dataforge-compile */
  buildRoot?: string;
  /** thin（默认）/ fat：fat 会把模块 pom 里 compile/runtime 依赖打进 jar */
  packageType?: PackageType;
  /** 模块 pom.xml（读取依赖与版本）；缺省用入口所在 Maven 模块的 pom.xml */
  appPomPath?: string;
}

/** 单个入口的编译元信息（批量时每个任务节点据此回填 mainClass） */
export interface CompileEntryInfo {
  entryPath: string;
  fileName: string;
  codeType: 'java' | 'scala';
  packageName: string;
  className: string;
  mainClass: string;
}

export interface CompileResult {
  success: boolean;
  jarPath: string;
  output: string;
  error: string;
  packageName: string;
  className: string;
  mainClass: string;
  buildDir: string;
  command: string;
  /** 解析到的项目内源文件 */
  sourceFiles: string[];
  /** 解析不到的依赖 */
  missing: string[];
  /** 每个入口的 package / class / mainClass（单入口时长度为 1） */
  entries: CompileEntryInfo[];
}


/** 从源码里取 package 声明 */
export function extractPackageName(code: string): string {
  // 连续 package 子句按嵌套语义拼接（Scala 的 `package a` + `package b` = a.b）
  return packageOfSource(code);
}

/** 取第一个 class/object 名（与原项目 compile.ts 一致） */
export function extractClassName(code: string, codeType: 'java' | 'scala'): string {
  for (const lineRaw of code.split('\n')) {
    const trimmed = lineRaw.trim();
    if (codeType === 'scala') {
      for (const prefix of ['object ', 'class ']) {
        if (trimmed.startsWith(prefix)) {
          const name = trimmed.slice(prefix.length).trim().split(/\s+/)[0];
          if (name && /^[A-Za-z_]/.test(name)) {
            return name;
          }
        }
      }
    } else {
      let rest = trimmed;
      for (const modifier of ['public', 'private', 'protected', 'static', 'final', 'abstract', 'strictfp']) {
        if (rest.startsWith(`${modifier} `)) {
          rest = rest.slice(modifier.length + 1).trim();
        }
      }
      for (const prefix of ['class ', 'interface ', 'enum ']) {
        if (rest.startsWith(prefix)) {
          const name = rest.slice(prefix.length).trim().split(/\s+/)[0];
          if (name && /^[A-Za-z_]/.test(name)) {
            return name;
          }
        }
      }
    }
  }
  return 'App';
}

const timestamp = (): string => {
  const d = new Date();
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
};

/** 同一秒内多次构建（如批量里 spark/flink 两个分组）时目录不冲突 */
let buildSequence = 0;

/** 批量入口的中间结构 */
interface EntryInput {
  path: string;
  fileName: string;
  codeType: 'java' | 'scala';
  content: string;
  packageName: string;
  className: string;
  mainClass: string;
}

const readTextFile = async (file: string): Promise<string> => {
  try {
    return await fsp.readFile(file, 'utf8');
  } catch {
    return '';
  }
};

const entryOf = (input: { path: string; content: string; codeType: 'java' | 'scala'; fileName?: string }): EntryInput => {
  const packageName = extractPackageName(input.content).trim();
  const className = extractClassName(input.content, input.codeType);
  return {
    path: input.path,
    fileName: input.fileName || path.basename(input.path),
    codeType: input.codeType,
    content: input.content,
    packageName,
    className,
    mainClass: packageName ? `${packageName}.${className}` : className
  };
};

/** 收集到的源码/资源（交给 Maven 编译，missing 保留字段兼容旧返回结构，恒为空） */
interface CollectedSources {
  files: string[];
  resources: ProjectResource[];
  missing: string[];
}

const pathExists = async (target: string): Promise<boolean> => {
  try {
    await fsp.access(target);
    return true;
  } catch {
    return false;
  }
};

/**
 * 入口文件所属的 Maven 模块根：从入口目录向上找最近的「pom.xml + src/main」组合。
 * 找到即以它为单位编译——依赖、源码集合都交给 Maven，不再人工挑选。
 * 注意不按 projectRoot 截断：调用方可能传的是 src/main/xxx 这类源码根，
 * 模块（spark-app 等）在其上层，所以一路向上直到文件系统根（最多 12 层）。
 */
const findModuleRoot = async (entryPath: string): Promise<string | undefined> => {
  let dir = path.dirname(path.resolve(entryPath));
  for (let depth = 0; depth < 12 && path.dirname(dir) !== dir; depth += 1) {
    if ((await pathExists(path.join(dir, 'pom.xml'))) && (await pathExists(path.join(dir, 'src', 'main')))) {
      return dir;
    }
    dir = path.dirname(dir);
  }
  return undefined;
};

const listFilesRecursively = async (dir: string, filter?: (file: string) => boolean): Promise<string[]> => {
  const result: string[] = [];
  const walk = async (current: string): Promise<void> => {
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fsp.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const target = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(target);
      } else if (entry.isFile() && (!filter || filter(target))) {
        result.push(target);
      }
    }
  };
  await walk(dir);
  return result;
};

const MODULE_LANGUAGE_DIRS = ['java', 'scala'] as const;
const SOURCE_FILE_SUFFIX = new Set(['.java', '.scala']);

/**
 * 收集模块的**全部**源码与资源：
 * - src/main/java 与 src/main/scala 下所有 .java/.scala（标准 Maven 布局，Maven 自己决定哪些参与编译）
 * - src/main/resources 下所有文件，entryName 保持相对路径（资源在 jar 里照常出现在根路径）
 */
const collectModuleSources = async (
  moduleRoot: string
): Promise<{ files: string[]; resources: ProjectResource[] }> => {
  const files: string[] = [];
  for (const language of MODULE_LANGUAGE_DIRS) {
    const found = await listFilesRecursively(path.join(moduleRoot, 'src', 'main', language), file =>
      SOURCE_FILE_SUFFIX.has(path.extname(file).toLowerCase())
    );
    files.push(...found);
  }
  const resourcesRoot = path.join(moduleRoot, 'src', 'main', 'resources');
  const resources = (await listFilesRecursively(resourcesRoot)).map(file => ({
    path: file,
    entryName: path.relative(resourcesRoot, file).replace(/\\/g, '/')
  }));
  return { files, resources };
};

/**
 * 编译并打包。失败时 success=false：
 * - 依赖解析缺失项在 missing 中逐条列出
 * - Maven 的 [ERROR] 段原样放在 error 中
 *
 * 批量（entryPaths）：所有入口源码铺到同一个 Maven 工程，只跑一次 Maven、只产出一个 jar；
 * entries 返回每个入口的主类，调用方按节点回填 mainClass。
 *
 * onOutput 会实时收到阶段提示与 Maven 的 stdout/stderr，供界面展示编译过程。
 */
export async function compileJavaScala(req: CompileRequest, onOutput?: (chunk: string) => void): Promise<CompileResult> {
  const entryPaths = [...new Set([...(req.entryPaths ?? []), ...(req.entryPath ? [req.entryPath] : [])].filter(Boolean))];
  const root = req.buildRoot ?? path.join(os.tmpdir(), 'dataforge-compile');
  const buildDir = path.join(root, req.projectCode || 'default', `${timestamp()}_${buildSequence++}`);
  const packageType: PackageType = req.packageType === 'fat' ? 'fat' : 'thin';

  // 入口源码：优先用调用方传入的内容（可能含未保存修改），否则读磁盘
  const entryInputs: EntryInput[] = [];
  for (const entryPath of entryPaths) {
    const provided = req.entryContents?.[entryPath];
    const content = provided !== undefined ? provided : await readTextFile(entryPath);
    const ext = path.extname(entryPath).replace('.', '').toLowerCase();
    entryInputs.push(entryOf({ path: entryPath, content, codeType: ext === 'java' ? 'java' : 'scala' }));
  }
  if (entryInputs.length === 0) {
    if (!req.codeContent || !req.codeContent.trim()) {
      return {
        success: false,
        jarPath: '',
        output: '',
        error: '源代码为空，无法编译',
        packageName: '',
        className: 'App',
        mainClass: '',
        buildDir,
        command: '',
        sourceFiles: [],
        missing: [],
        entries: []
      };
    }
    entryInputs.push(
      entryOf({
        path: '',
        content: req.codeContent,
        codeType: req.codeType ?? 'scala',
        fileName: req.fileName || `App.${req.codeType ?? 'scala'}`
      })
    );
  }

  const primary = entryInputs[0];
  const packageName = (req.packageName ?? primary.packageName).trim();
  const className = primary.className;
  const mainClass = packageName ? `${packageName}.${className}` : className;
  const sourceRoot = req.projectRoot || (primary.path ? path.dirname(primary.path) : '');
  const entries: CompileEntryInfo[] = entryInputs.map(entry => ({
    entryPath: entry.path,
    fileName: entry.fileName,
    codeType: entry.codeType,
    packageName: entry.packageName,
    className: entry.className,
    mainClass: entry.packageName ? `${entry.packageName}.${entry.className}` : entry.className
  }));
  const empty = (
    error: string,
    output = '',
    missing: string[] = [],
    sourceFiles: string[] = [],
    resultEntries: CompileEntryInfo[] = entries
  ): CompileResult => ({
    success: false,
    jarPath: '',
    output,
    error,
    packageName,
    className,
    mainClass,
    buildDir,
    command: '',
    sourceFiles,
    missing,
    entries: resultEntries
  });

  onOutput?.(
    entryInputs.length > 1
      ? `[compile] 批量编译 ${entryInputs.length} 个入口，只构建一次、只产出一个 jar\n`
      : `[compile] 入口：${primary.path || primary.fileName}\n`
  );
  onOutput?.(`[compile] 包名：${packageName || '(默认包)'} · 主类：${mainClass}\n`);
  onOutput?.(`[compile] 打包方式：${packageType === 'fat' ? 'fat jar（含 app pom 的第三方依赖）' : 'thin jar（只含项目 class）'}\n`);

  // 交给 Maven：入口在 Maven 模块里时收集**整个模块**的源码/资源（不再按 import 挑文件），
  // 依赖解析与「哪些类进 jar」全部由 Maven 决定
  let resolved: CollectedSources;
  const moduleRoot = entryInputs.every(entry => !!entry.path) ? await findModuleRoot(primary.path) : undefined;
  if (moduleRoot) {
    onOutput?.(`[compile] 按 Maven 模块编译：${moduleRoot}\n`);
    const collected = await collectModuleSources(moduleRoot);
    const files = [...collected.files];
    for (const entry of entryInputs) {
      if (entry.path && !files.includes(entry.path)) {
        files.push(entry.path);
      }
    }
    resolved = { files, resources: collected.resources, missing: [] };
    onOutput?.(`[compile] 收集模块源码 ${files.length} 个、资源 ${resolved.resources.length} 个\n`);
  } else {
    // 兜底：入口不在 Maven 模块里时只编译传入的源码（调用方仍会收到 missing=[]）
    // 先落到 buildDir/.sources，再由 prepareMavenProject 按 package 铺到 src/main 下，
    // 避免同一文件既在源码根又在包目录里被编译两次
    const fallbackFiles: string[] = [];
    for (const entry of entryInputs) {
      const fallback = path.join(buildDir, '.sources', entry.codeType, entry.fileName);
      await fsp.mkdir(path.dirname(fallback), { recursive: true });
      await fsp.writeFile(fallback, entry.content, 'utf8');
      fallbackFiles.push(fallback);
    }
    resolved = { files: fallbackFiles, resources: [], missing: [] };
    onOutput?.('[compile] 未找到 Maven 模块，按单文件编译\n');
  }

  // 依赖与版本全部来自模块 pom（不再写死任何框架/版本）：
  // - provided 依赖参与编译、不进 jar（thin/fat 同语义，由 Maven 保证）
  // - compile/runtime 依赖参与编译，fat 时由 shade 打进 jar
  // - scala 版本取模块 pom 的 scala-library 声明；Java 编译版本取 maven.compiler.{release,target,source}
  const pomPaths = req.appPomPath ? [req.appPomPath] : moduleRoot ? [path.join(moduleRoot, 'pom.xml')] : [];
  const dependencies: PomDependency[] = [];
  const seenDependency = new Set<string>();
  let modulePomXml = '';
  for (const pomPath of [...new Set(pomPaths)]) {
    let pomXml = '';
    try {
      pomXml = await fsp.readFile(pomPath, 'utf8');
    } catch {
      pomXml = '';
    }
    if (pomXml && !modulePomXml) {
      modulePomXml = pomXml;
    }
    for (const dep of parsePomDependencies(pomXml)) {
      // test/system 依赖与编译、运行无关；provided 保留（编译需要，shade 不会打进 jar）
      if (dep.scope === 'test' || dep.scope === 'system') {
        continue;
      }
      const key = `${dep.groupId}:${dep.artifactId}`;
      if (!seenDependency.has(key)) {
        seenDependency.add(key);
        dependencies.push(dep);
      }
    }
  }

  const hasScalaSources = resolved.files.some(file => file.toLowerCase().endsWith('.scala'));
  const scalaVersion = dependencies.find(
    dep => dep.groupId === 'org.scala-lang' && dep.artifactId === 'scala-library'
  )?.version;
  if (hasScalaSources && !scalaVersion) {
    return empty(
      '工程包含 Scala 源码，但模块 pom.xml 未声明 scala-library，无法确定 Scala 版本；请在模块 pom 的 <dependencies> 里声明 org.scala-lang:scala-library（版本与集群一致）'
    );
  }
  const javaRelease = pomJavaRelease(modulePomXml);

  const artifactBase = req.fileName || (entryInputs.length > 1 ? req.projectCode || 'batch-app' : className);
  const artifactId = artifactBase.replace(/\.[^.]+$/, '').replace(/[^A-Za-z0-9_-]/g, '_') || 'app';
  try {
    await prepareMavenProject({
      files: resolved.files,
      resources: resolved.resources,
      sourceRoot,
      codeType: req.codeType ?? primary.codeType,
      buildDir,
      artifactId,
      mainClass,
      packageType,
      dependencies,
      hasScala: hasScalaSources,
      scalaVersion,
      javaRelease
    });
    // 依赖为 0 时把查找过的 pom 打出来，便于区分「真没有第三方依赖」和「pom 路径没找到」
    const dependencyNote =
      dependencies.length > 0
        ? `依赖 ${dependencies.length} 条（取自 ${[...new Set(pomPaths)].join('、') || '未指定'}）`
        : `未发现依赖（查找过：${[...new Set(pomPaths)].join('、') || '未指定'}）`;
    onOutput?.(
      `[compile] 已生成 Maven 工程（${hasScalaSources ? `scala ${scalaVersion ?? '?'} + ` : ''}java${javaRelease ? ` ${javaRelease}` : ''}，${dependencyNote}）\n\n`
    );
  } catch (err) {
    return empty(`准备 Maven 工程失败：${err instanceof Error ? err.message : String(err)}`, '', resolved.missing, resolved.files);
  }

  const maven = await runMavenPackage(buildDir, artifactId, req.mavenHome, undefined, onOutput);
  const missingNote =
    resolved.missing.length > 0 ? `\n依赖解析未找到（项目内）：\n${resolved.missing.map(item => `  - ${item}`).join('\n')}` : '';
  if (!maven.success) {
    onOutput?.(`\n[compile] 编译失败：${maven.error}${missingNote}\n`);
    return {
      ...empty(`${maven.error}${missingNote}`, maven.output, resolved.missing, resolved.files),
      command: maven.output.split('\n')[0] ?? ''
    };
  }
  onOutput?.(`\n[compile] 编译成功，产物：${maven.jarPath}\n`);

  // 类级闭包裁剪（JDK jdeps）：入口没引用到的本项目类与第三方类都不进 jar。
  // 反射加载（如 kafka 的 key.serializer 按类名字符串 Class.forName）字节码看不见，
  // 由扫描 class 常量池中的类名字符串补回——见 pruneJarByEntryClosure。
  const pruned = await pruneJarByEntryClosure({
    jarPath: maven.jarPath,
    entryClasses: entries.map(entry => entry.mainClass),
    onOutput
  });

  return {
    success: true,
    jarPath: maven.jarPath,
    output: maven.output + (missingNote ? `\n${missingNote}` : '') + (pruned ? '\n[compile] 已按入口引用裁剪未使用的类\n' : ''),
    error: '',
    packageName,
    className,
    mainClass,
    buildDir,
    command: maven.output.split('\n')[0] ?? '',
    sourceFiles: resolved.files,
    missing: resolved.missing,
    entries
  };
}
/**
 * JDK 工具（jdeps / jar）：显式 JAVA_HOME / DATAFORGE_JDK17_HOME → PATH 中 java 所属的 java.home
 * → 兜底用 PATH 裸名。
 * Windows 的 Oracle javapath 只提供 java/javac，没有 jdeps/jar；JAVA_HOME 未设置时必须从
 * `java -XshowSettings:properties` 反查 java.home，否则 jdeps 永远 ENOENT、类裁剪被静默跳过。
 */
let cachedJavaHome: string | undefined | null;

function resolveJavaHome(): string | undefined {
  if (cachedJavaHome !== undefined) {
    return cachedJavaHome ?? undefined;
  }
  const exe = process.platform === 'win32' ? 'java.exe' : 'java';
  for (const home of [process.env.JAVA_HOME, process.env.DATAFORGE_JDK17_HOME]) {
    const trimmed = home?.trim();
    if (trimmed && existsSync(path.join(trimmed, 'bin', exe))) {
      cachedJavaHome = trimmed;
      return trimmed;
    }
  }
  try {
    const probe = spawnSync('java', ['-XshowSettings:properties', '-version'], { encoding: 'utf8' });
    const text = `${probe.stdout ?? ''}${probe.stderr ?? ''}`;
    const home = text.match(/^\s*java\.home\s*=\s*(.+)$/m)?.[1]?.trim();
    if (home && existsSync(path.join(home, 'bin', exe))) {
      cachedJavaHome = home;
      return home;
    }
  } catch {
    // 无 java：退回 PATH 裸名
  }
  cachedJavaHome = null;
  return undefined;
}

const jdkTool = (name: 'jdeps' | 'jar'): string => {
  const home = resolveJavaHome();
  if (!home) {
    return name;
  }
  const tool = path.join(home, 'bin', process.platform === 'win32' ? `${name}.exe` : name);
  return existsSync(tool) ? tool : name;
};

interface CommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

const runCommand = (command: string, args: string[], cwd?: string): Promise<CommandResult> =>
  new Promise(resolve => {
    const child = spawn(command, args, { cwd, env: { ...process.env } });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', chunk => {
      stdout += String(chunk);
    });
    child.stderr?.on('data', chunk => {
      stderr += String(chunk);
    });
    child.on('error', err => {
      resolve({ ok: false, stdout, stderr: `${stderr}${err.message}` });
    });
    child.on('close', code => {
      resolve({ ok: code === 0, stdout, stderr });
    });
  });

/** class 文件在 jar 里的 entry → 全限定类名；`META-INF/versions/<n>/` 前缀剥掉并归并 */
const fqcnOfEntry = (entry: string): string | undefined => {
  if (!entry.endsWith('.class') || entry.endsWith('/')) {
    return undefined;
  }
  const normalized = entry.replace(/^META\/INF\/versions\/\d+\//, '');
  if (normalized.endsWith('/')) {
    return undefined;
  }
  return normalized.slice(0, -'.class'.length).replace(/\//g, '.');
};

/** 从 jdeps `-verbose:class -filter:none` 输出解析「类 -> 类」依赖边（只保留 jar 内两端的边） */
const jdepsEdgesOf = (output: string, jarClasses: Set<string>): Map<string, Set<string>> => {
  const edges = new Map<string, Set<string>>();
  for (const rawLine of output.split('\n')) {
    const match = /^\s*([\w.$]+)\s+->\s+([\w.$]+)/.exec(rawLine);
    if (!match) {
      continue;
    }
    if (!jarClasses.has(match[1]) || !jarClasses.has(match[2])) {
      continue;
    }
    const set = edges.get(match[1]) ?? new Set<string>();
    set.add(match[2]);
    edges.set(match[1], set);
  }
  return edges;
};

/**
 * 解析 .class 文件的常量池，取出所有 UTF8 字符串常量。
 * 用于发现「按类名字符串反射加载」的类（如 kafka 的 key.serializer），jdeps 的字节码边看不到它们。
 */
const stringConstantsOf = (classFile: Buffer): string[] => {
  if (classFile.length < 10 || classFile.readUInt32BE(0) !== 0xcafebabe) {
    return [];
  }
  const count = classFile.readUInt16BE(8);
  let offset = 10;
  const strings: string[] = [];
  for (let index = 1; index < count && offset + 2 <= classFile.length; index += 1) {
    const tag = classFile[offset];
    offset += 1;
    switch (tag) {
      case 1: {
        // Utf8
        const length = classFile.readUInt16BE(offset);
        offset += 2;
        strings.push(classFile.subarray(offset, offset + length).toString('utf8'));
        offset += length;
        break;
      }
      case 5:
      case 6:
        // long / double 占两个常量池槽位
        offset += 8;
        index += 1;
        break;
      case 15:
        // MethodHandle：tag(u1) + reference_kind(u1) + reference_index(u2)
        offset += 3;
        break;
      case 3:
      case 4:
        offset += 4;
        break;
      case 9:
      case 10:
      case 11:
      case 12:
      case 17:
      case 18:
        offset += 4;
        break;
      case 7:
      case 8:
      case 16:
      case 19:
      case 20:
        offset += 2;
        break;
      default:
        // 未知 tag：放弃该文件剩余部分
        return strings;
    }
  }
  return strings;
};

/** 形如 `a.b.C` 的类名字符串（至少两段，允许内部类 `$`） */
const CLASS_NAME_STRING = /^[A-Za-z_$][\w$]*(?:\.[\w$]+)+$/;

/**
 * 类级闭包裁剪（JDK jdeps + 常量池反射扫描）：
 * - 字节码闭包：从入口 mainClass 沿 jdeps 依赖边可达的类才保留；
 * - 反射补回：扫描保留类的常量池字符串，形如类名且 jar 中存在的 → 加入闭包（迭代到不动点），
 *   kafka serializer/partitioner、Class.forName 这类运行期按类名加载的类不会被误删；
 * - ServiceLoader：META-INF/services/* 里点名的实现类全部保留（文件按行加载，
 *   缺任何一个都会抛 ServiceConfigurationError，如 spark 的 DataSourceRegister）；
 * - 未引用的本项目类与第三方类一律剔除；资源与 META-INF（含 multi-release）原样保留。
 * jdeps 不可用 / 分析失败时跳过裁剪，产物退回未裁剪版本，不阻塞编译。
 */
const pruneJarByEntryClosure = async (options: {
  jarPath: string;
  entryClasses: string[];
  onOutput?: (chunk: string) => void;
}): Promise<boolean> => {
  const { jarPath, entryClasses, onOutput } = options;
  const jdepsBin = jdkTool('jdeps');
  const jarBin = jdkTool('jar');
  const skip = (reason: string): boolean => {
    onOutput?.(`[compile] 跳过类裁剪：${reason}\n`);
    return false;
  };

  try {
    const listing = await runCommand(jarBin, ['tf', jarPath]);
    if (!listing.ok) {
      return skip('无法读取 jar 内容');
    }
    const entries = listing.stdout.split('\n').map(line => line.trim()).filter(Boolean);
    const classEntries: Array<{ entry: string; fqcn: string }> = [];
    for (const entry of entries) {
      const fqcn = fqcnOfEntry(entry);
      if (fqcn) {
        classEntries.push({ entry, fqcn });
      }
    }
    const jarClasses = new Set(classEntries.map(item => item.fqcn));

    // -filter:none：jdeps 默认过滤同包依赖，会导致闭包漏掉同包引用的类
    let jdeps = await runCommand(jdepsBin, ['--multi-release', '17', '-verbose:class', '-filter:none', jarPath]);
    if (!jdeps.ok) {
      // 旧版 JDK 的 jdeps 不认识 --multi-release，去掉重试一次
      jdeps = await runCommand(jdepsBin, ['-verbose:class', '-filter:none', jarPath]);
    }
    if (!jdeps.ok) {
      return skip('jdeps 分析失败');
    }
    const edges = jdepsEdgesOf(jdeps.stdout, jarClasses);

    // 入口字节码闭包（BFS）
    const keep = new Set<string>();
    const queue = [...new Set(entryClasses)].filter(className => jarClasses.has(className));
    if (queue.length === 0) {
      return skip('入口主类不在 jar 中');
    }
    while (queue.length > 0) {
      const className = queue.pop()!;
      if (keep.has(className)) {
        continue;
      }
      keep.add(className);
      for (const target of edges.get(className) ?? []) {
        if (!keep.has(target)) {
          queue.push(target);
        }
      }
    }

    // 解包一次，供「删除裁剪类」「常量池扫描」「services 解析」共用
    const extractDir = `${jarPath}.prune`;
    await fsp.rm(extractDir, { recursive: true, force: true });
    await fsp.mkdir(extractDir, { recursive: true });
    const unzip = await runCommand(jarBin, ['xf', path.resolve(jarPath)], extractDir);
    if (!unzip.ok) {
      return skip('jar 解包失败');
    }

    // ServiceLoader：META-INF/services/* 点名的实现类必须保留（按行加载，缺任何一个都会抛
    // ServiceConfigurationError，如 spark 的 DataSourceRegister → KafkaSourceProvider）
    const serviceNamedClasses = new Set<string>();
    for (const entry of entries) {
      if (!entry.startsWith('META-INF/services/') || entry.endsWith('/')) {
        continue;
      }
      try {
        const content = await fsp.readFile(path.join(extractDir, entry), 'utf8');
        for (const line of content.split('\n')) {
          const name = line.trim();
          if (!name || name.startsWith('#')) {
            continue;
          }
          if (jarClasses.has(name)) {
            serviceNamedClasses.add(name);
          }
        }
      } catch {
        // 读不了的 services 文件跳过
      }
    }
    // services 点名的类同样进入「待扩展队列」：它们引用的 KafkaSourceRDD/KafkaConsumer 等
    // 必须沿依赖边一并保留，否则 ServiceLoader 加载成功、运行时照样 ClassNotFoundException
    const reflectAdded = new Set<string>();
    for (const name of serviceNamedClasses) {
      if (!keep.has(name)) {
        keep.add(name);
        reflectAdded.add(name);
      }
    }

    // 反射补回：扫描保留类的常量池类名字符串，命中 jar 内未保留的类 → 加入闭包，迭代到不动点
    const scanned = new Set<string>();
    let grew = reflectAdded.size > 0;
    while (grew) {
      grew = false;
      const keepOwners = new Set([...keep].map(className => className.split('$')[0]));
      for (const { entry, fqcn } of classEntries) {
        if (scanned.has(entry) || !keepOwners.has(fqcn.split('$')[0])) {
          continue;
        }
        scanned.add(entry);
        let buffer: Buffer;
        try {
          buffer = await fsp.readFile(path.join(extractDir, entry));
        } catch {
          continue;
        }
        for (const text of stringConstantsOf(buffer)) {
          if (!CLASS_NAME_STRING.test(text) || !jarClasses.has(text) || keep.has(text)) {
            continue;
          }
          keep.add(text);
          reflectAdded.add(text);
          grew = true;
        }
      }
      if (grew) {
        // 新加入的类沿字节码依赖边继续扩展
        const pending = [...reflectAdded];
        while (pending.length > 0) {
          const className = pending.pop()!;
          for (const target of edges.get(className) ?? []) {
            if (!keep.has(target)) {
              keep.add(target);
              pending.push(target);
            }
          }
        }
      }
    }

    // 最终保留集：顶层类名（`$` 之前）一致的 class 文件整体跟随（内部类 / Scala 伴生对象 / 匿名函数）
    const keepOwners = new Set([...keep].map(className => className.split('$')[0]));
    const remove: string[] = [];
    let keptCount = 0;
    for (const { entry, fqcn } of classEntries) {
      if (keepOwners.has(fqcn.split('$')[0])) {
        keptCount += 1;
      } else {
        remove.push(entry);
      }
    }
    if (remove.length === 0) {
      onOutput?.('[compile] 类裁剪：所有 class 都被入口引用，无需裁剪\n');
      await fsp.rm(extractDir, { recursive: true, force: true });
      return true;
    }
    onOutput?.(
      `[compile] 类裁剪（jdeps 闭包 + 反射扫描）：入口 ${entryClasses.length} 个主类 → 保留 ${keptCount}/${jarClasses.size} 个 class，剔除 ${remove.length} 个` +
        (reflectAdded.size > 0 ? `（反射补回 ${reflectAdded.size} 个）` : '') +
        (serviceNamedClasses.size > 0 ? `（ServiceLoader 实现 ${serviceNamedClasses.size} 个）` : '') +
        '\n'
    );

    for (const entry of remove) {
      await fsp.rm(path.join(extractDir, entry), { force: true });
    }
    // 类删掉后父目录会变成空目录，jar 会把它们当目录项存下来；自底向上清理
    const removeEmptyDirs = async (dir: string): Promise<void> => {
      for (const child of await fsp.readdir(dir, { withFileTypes: true })) {
        if (!child.isDirectory()) {
          continue;
        }
        const sub = path.join(dir, child.name);
        await removeEmptyDirs(sub);
        if ((await fsp.readdir(sub)).length === 0) {
          await fsp.rmdir(sub);
        }
      }
    };
    await removeEmptyDirs(extractDir);
    const tmpJar = `${jarPath}.tmp`;
    const repack = await runCommand(jarBin, ['cfM', tmpJar, '-C', extractDir, '.']);
    if (!repack.ok) {
      await fsp.rm(tmpJar, { force: true });
      return skip('jar 重打包失败');
    }
    await fsp.rename(tmpJar, jarPath);
    await fsp.rm(extractDir, { recursive: true, force: true });
    return true;
  } catch (err) {
    return skip(err instanceof Error ? err.message : String(err));
  }
};
