/**
 * Java / Scala 编译服务（Node 侧，Maven 实现）。
 *
 * 流程：
 * 1. 从入口文件出发解析项目内依赖（source-dependency-resolver），拷贝真正需要的源码/资源
 * 2. 生成最小 pom（外部依赖 provided，不 shade），执行 `mvn package`
 * 3. 产出薄 jar（target/app.jar），只含项目自身 class 与资源
 *
 * 工具链：本机没有系统级 mvn，使用独立解压的 Apache Maven
 * （~/.dataforge/toolchain/apache-maven-3.9.16，可用 MAVEN_HOME 覆盖），不改系统环境。
 */
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
    ResolvedSources,
    deriveSourceRoot,
    resolveSourceClosure
} from './source-dependency-resolver.js';
import { prepareMavenProject, runMavenPackage } from './maven-build.js';

export interface CompileRequest {
    codeContent: string;
    codeType: 'java' | 'scala';
    /** 入口文件绝对路径；提供后会解析项目内依赖 */
    entryPath?: string;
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

const detectFramework = async (entryPath: string | undefined, files: string[], codeContent: string): Promise<'spark' | 'flink' | undefined> => {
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

/**
 * 编译并打包。失败时 success=false：
 * - 依赖解析缺失项在 missing 中逐条列出
 * - Maven 的 [ERROR] 段原样放在 error 中
 *
 * onOutput 会实时收到阶段提示与 Maven 的 stdout/stderr，供界面展示编译过程。
 */
export async function compileJavaScala(
    req: CompileRequest,
    onOutput?: (chunk: string) => void
): Promise<CompileResult> {
    const packageName = (req.packageName ?? extractPackageName(req.codeContent)).trim();
    const className = extractClassName(req.codeContent, req.codeType);
    const mainClass = packageName ? `${packageName}.${className}` : className;
    const sourceRoot = req.projectRoot || (req.entryPath ? deriveSourceRoot(req.entryPath, packageName) : '');
    const root = req.buildRoot ?? path.join(os.tmpdir(), 'dataforge-compile');
    const buildDir = path.join(root, req.projectCode || 'default', timestamp());
    const empty = (error: string, output = '', missing: string[] = [], sourceFiles: string[] = []): CompileResult => ({
        success: false, jarPath: '', output, error, packageName, className, mainClass,
        buildDir, command: '', sourceFiles, missing
    });

    if (!req.codeContent || !req.codeContent.trim()) {
        return empty('源代码为空，无法编译');
    }

    onOutput?.(`[compile] 入口：${req.entryPath || req.fileName || mainClass}\n`);
    onOutput?.(`[compile] 包名：${packageName || '(默认包)'} · 主类：${mainClass}\n`);

    let resolved: ResolvedSources;
    if (req.entryPath && sourceRoot) {
        onOutput?.('[compile] 解析项目内源码依赖…\n');
        try {
            resolved = await resolveSourceClosure({
                entryPath: req.entryPath,
                projectRoot: sourceRoot,
                sourceRoots: req.sourceRoots
            });
            if (resolved.files.length === 0) {
                resolved.files = [req.entryPath];
            }
            onOutput?.(`[compile] 已收集 ${resolved.files.length} 个源文件，缺失 ${resolved.missing.length} 项\n`);
        } catch (err) {
            return empty(`依赖解析失败：${err instanceof Error ? err.message : String(err)}`);
        }
    } else {
        // 兜底：没有入口路径时只编译单文件（调用方仍会收到 missing=[]）
        const fallback = path.join(buildDir, 'src', 'main', req.codeType, req.fileName || `${className}.${req.codeType}`);
        await fsp.mkdir(path.dirname(fallback), { recursive: true });
        await fsp.writeFile(fallback, req.codeContent, 'utf8');
        resolved = { files: [fallback], resources: [], missing: [], wildcardPackages: [] };
        onOutput?.('[compile] 未提供入口路径，按单文件编译\n');
    }

    const framework = req.framework ?? await detectFramework(req.entryPath, resolved.files, req.codeContent);
    const artifactId = (req.fileName || className).replace(/\.[^.]+$/, '').replace(/[^A-Za-z0-9_-]/g, '_') || 'app';
    try {
        await prepareMavenProject({
            files: resolved.files,
            resources: resolved.resources,
            sourceRoot,
            codeType: req.codeType,
            buildDir,
            artifactId,
            mainClass,
            framework
        });
        onOutput?.(`[compile] 已生成 Maven 工程（${framework ? `${framework} 依赖按 provided 引入` : '无框架依赖'}）\n\n`);
    } catch (err) {
        return empty(`准备 Maven 工程失败：${err instanceof Error ? err.message : String(err)}`, '', resolved.missing, resolved.files);
    }

    const maven = await runMavenPackage(buildDir, artifactId, req.mavenHome, undefined, onOutput);
    const missingNote = resolved.missing.length > 0
        ? `\n依赖解析未找到（项目内）：\n${resolved.missing.map(item => `  - ${item}`).join('\n')}`
        : '';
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
        missing: resolved.missing
    };
}
