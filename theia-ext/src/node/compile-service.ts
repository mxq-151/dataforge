/**
 * Java / Scala 编译服务（Node 侧，Maven 实现）。
 *
 * 流程：
 * 1. 从入口文件出发解析项目内依赖（source-dependency-resolver），拷贝真正需要的源码/资源
 * 2. 生成最小 pom（外部依赖 provided，不 shade），执行 `mvn package`
 * 3. 产出 jar（target/app.jar）：默认薄 jar，只含项目自身 class 与资源；
 *    packageType=fat 时用 shade 把 app 的 pom.xml 里第三方依赖一起打进 jar
 *
 * 批量入口（entryPaths）：多个程序铺到同一个工程里，只跑一次 Maven、只产出一个 jar，
 * entries 返回每个入口的 package/class/mainClass，供各调度任务分别回填主类。
 *
 * 工具链：本机没有系统级 mvn，使用独立解压的 Apache Maven
 * （~/.dataforge/toolchain/apache-maven-3.9.16，可用 MAVEN_HOME 覆盖），不改系统环境。
 */
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { ResolvedSources, deriveSourceRoot, resolveSourceClosure } from './source-dependency-resolver.js';
import {
  BuildFramework,
  PackageType,
  PomDependency,
  prepareMavenProject,
  readPomDependencies,
  runMavenPackage
} from './maven-build.js';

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
  /** 项目源码根目录 */
  projectRoot?: string;
  sourceRoots?: string[];
  packageName?: string;
  fileName?: string;
  projectCode?: string;
  /** Maven 根目录；缺省按 MAVEN_HOME / ~/.dataforge/toolchain 查找 */
  mavenHome?: string;
  /** 临时编译目录根，默认系统临时目录/dataforge-compile */
  buildRoot?: string;
  /** 强制指定框架（spark-app / flink-app）；缺省按入口路径与源码 import 判断 */
  framework?: 'spark' | 'flink';
  /** thin（默认）/ fat：fat 会把 app pom 的第三方依赖打进 jar */
  packageType?: PackageType;
  /** app 的 pom.xml（读取第三方依赖）；缺省按框架在项目根下查找 {spark-app|flink-app}/pom.xml */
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
  const match = code.match(/^package\s+([\w.]+)\s*;?\s*$/m);
  return match ? match[1] : '';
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

/** 入口路径在 spark-app / flink-app 下时直接决定框架与依赖来源 */
const frameworkOfPath = (entryPath?: string): 'spark' | 'flink' | undefined => {
  if (!entryPath) {
    return undefined;
  }
  const normalized = entryPath.replace(/\\/g, '/');
  if (/\/spark-app\//.test(normalized)) {
    return 'spark';
  }
  if (/\/flink-app\//.test(normalized)) {
    return 'flink';
  }
  return undefined;
};

const detectFramework = async (
  entryPath: string | undefined,
  files: string[],
  codeContent: string
): Promise<'spark' | 'flink' | undefined> => {
  const byPath = frameworkOfPath(entryPath);
  if (byPath) {
    return byPath;
  }
  const sample = [codeContent];
  for (const file of files) {
    try {
      sample.push(await fsp.readFile(file, 'utf8'));
    } catch {
      // 单个文件读失败不影响整体判断
    }
  }
  const text = sample.join('\n');
  if (/org\.apache\.spark|SparkSession|SparkConf|spark-submit/.test(text)) {
    return 'spark';
  }
  if (/org\.apache\.flink|StreamExecutionEnvironment|ExecutionEnvironment|flink run/.test(text)) {
    return 'flink';
  }
  return undefined;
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

/** 项目根：入口路径里 /spark-app/ 或 /flink-app/ 之前的部分（未显式传 projectRoot 时用） */
const guessProjectRoot = (entryPath?: string): string => {
  if (!entryPath) {
    return '';
  }
  const normalized = entryPath.replace(/\\/g, '/');
  const hit = /\/(spark-app|flink-app)\//.exec(normalized);
  return hit ? normalized.slice(0, hit.index) : '';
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
  const sourceRoot = req.projectRoot || (primary.path ? deriveSourceRoot(primary.path, packageName) : '');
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

  let resolved: ResolvedSources;
  if (entryInputs.every(entry => !!entry.path) && sourceRoot) {
    onOutput?.('[compile] 解析项目内源码依赖…\n');
    const files = new Set<string>();
    const resources = new Set<string>();
    const missing: string[] = [];
    const wildcards = new Set<string>();
    try {
      for (const entry of entryInputs) {
        const one = await resolveSourceClosure({
          entryPath: entry.path,
          projectRoot: sourceRoot,
          sourceRoots: req.sourceRoots
        });
        one.files.forEach(file => files.add(file));
        one.resources.forEach(file => resources.add(file));
        one.missing.forEach(item => {
          if (!missing.includes(item)) {
            missing.push(item);
          }
        });
        one.wildcardPackages.forEach(item => wildcards.add(item));
      }
    } catch (err) {
      return empty(`依赖解析失败：${err instanceof Error ? err.message : String(err)}`);
    }
    resolved = {
      files: [...files],
      resources: [...resources],
      missing,
      wildcardPackages: [...wildcards]
    };
    if (resolved.files.length === 0) {
      resolved.files = entryInputs.map(entry => entry.path);
    }
    onOutput?.(`[compile] 已收集 ${resolved.files.length} 个源文件，缺失 ${resolved.missing.length} 项\n`);
  } else {
    // 兜底：没有入口路径时只编译传入的源码（调用方仍会收到 missing=[]）
    // 先落到 buildDir/.sources，再由 prepareMavenProject 按 package 铺到 src/main 下，
    // 避免同一文件既在源码根又在包目录里被编译两次
    const fallbackFiles: string[] = [];
    for (const entry of entryInputs) {
      const fallback = path.join(buildDir, '.sources', entry.codeType, entry.fileName);
      await fsp.mkdir(path.dirname(fallback), { recursive: true });
      await fsp.writeFile(fallback, entry.content, 'utf8');
      fallbackFiles.push(fallback);
    }
    resolved = { files: fallbackFiles, resources: [], missing: [], wildcardPackages: [] };
    onOutput?.('[compile] 未提供入口路径，按单文件编译\n');
  }

  // 框架取所有入口的并集：批量里 spark-app / flink-app 同时存在时都按 provided 引入
  const frameworks: BuildFramework[] = [];
  const addFramework = (framework: 'spark' | 'flink' | undefined): void => {
    if (framework && !frameworks.includes(framework)) {
      frameworks.push(framework);
    }
  };
  addFramework(req.framework);
  entryInputs.forEach(entry => addFramework(frameworkOfPath(entry.path)));
  if (frameworks.length === 0) {
    addFramework(await detectFramework(primary.path || undefined, resolved.files, primary.content));
  }

  // app 的 pom.xml 里声明的第三方依赖：始终参与编译，fat 时打进 jar
  const projectRoot = req.projectRoot || guessProjectRoot(primary.path) || sourceRoot;
  const pomPaths = req.appPomPath
    ? [req.appPomPath]
    : frameworks.map(framework => path.join(projectRoot, `${framework}-app`, 'pom.xml'));
  const extraDependencies: PomDependency[] = [];
  const seenDependency = new Set<string>();
  for (const pomPath of [...new Set(pomPaths)]) {
    for (const dep of await readPomDependencies(pomPath)) {
      const key = `${dep.groupId}:${dep.artifactId}`;
      if (!seenDependency.has(key)) {
        seenDependency.add(key);
        extraDependencies.push(dep);
      }
    }
  }

  const artifactBase =
    req.fileName || (entryInputs.length > 1 ? req.projectCode || 'batch-app' : className);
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
      frameworks,
      packageType,
      extraDependencies
    });
    const frameworkNote = frameworks.length > 0 ? `${frameworks.join('+')} 依赖按 provided 引入` : '无框架依赖';
    const dependencyNote = extraDependencies.length > 0 ? `，第三方依赖 ${extraDependencies.length} 条` : '';
    onOutput?.(`[compile] 已生成 Maven 工程（${frameworkNote}${dependencyNote}）\n\n`);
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

  return {
    success: true,
    jarPath: maven.jarPath,
    output: maven.output + (missingNote ? `\n${missingNote}` : ''),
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
