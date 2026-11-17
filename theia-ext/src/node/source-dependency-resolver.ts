/**
 * 项目内源码依赖解析：从入口文件出发，按 import / 同包引用递归收集真正需要的源文件。
 *
 * 解析规则：
 * - 显式 import（Java `import a.b.C;`、Scala `import a.b.C`、`import a.b.{C, D}`）→ 映射到
 *   <sourceRoot>/a/b/C.java|scala
 * - 通配 import（`a.b.*` / `a.b._`）→ 扫描 a/b 目录，只拷贝代码里实际出现的类名
 * - 同包无 import 引用 → 扫描入口所在包目录，按标识符匹配文件名
 * - 内部类/静态导入：`a.b.Outer.Inner`、`import static a.b.C.method` 都归到 Outer/C 源文件
 * - 外部前缀（java./javax./scala./org.apache.spark. 等）视为 provided 依赖，不算缺失
 * - 解析不到的项目内符号不静默忽略：写入 missing，编译失败时由调用方列出
 * - 资源：扫描源码里的字符串字面量，命中 .properties/.json/.xml/.csv/.txt/.yaml 等且文件存在时一并拷贝
 */
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';

export interface ResolveSourceOptions {
    entryPath: string;
    /** 源码根目录（默认为入口所在包的推导根） */
    projectRoot: string;
    /** 额外源码根，按顺序尝试 */
    sourceRoots?: string[];
}

export interface ResolvedSources {
    /** 入口 + 传递依赖的绝对路径（去重、稳定顺序） */
    files: string[];
    /** 被引用的项目内资源绝对路径 */
    resources: string[];
    /** 解析不到的依赖（符号/文件），编译失败时展示 */
    missing: string[];
    /** 命中过的通配 import 包 */
    wildcardPackages: string[];
}

const EXTERNAL_PREFIXES = [
    'java.', 'javax.', 'jdk.', 'sun.', 'scala.', 'scala.', 'kotlin.',
    'org.apache.spark.', 'org.apache.hadoop.', 'org.apache.hive.', 'org.apache.flink.',
    'org.slf4j.', 'org.apache.log', 'com.google.', 'org.junit.', 'org.mockito.',
    'io.openlineage.', 'org.apache.commons.', 'com.fasterxml.', 'org.springframework.'
];

const RESOURCE_EXT = new Set(['.properties', '.json', '.xml', '.csv', '.txt', '.yaml', '.yml', '.conf', '.sql']);

export const isExternalSymbol = (name: string): boolean => EXTERNAL_PREFIXES.some(prefix => name.startsWith(prefix));

export function parsePackage(code: string): string {
    const match = code.match(/^\s*package\s+([\w.]+)\s*;?\s*$/m);
    return match ? match[1] : '';
}

export interface ParsedImports {
    explicit: string[];
    wildcards: string[];
    samePackageCandidates: string[];
}

/** 抽取 import（含 Scala 的 `{A, B}` 与 `_` 通配） */
export function parseImports(code: string): ParsedImports {
    const explicit: string[] = [];
    const wildcards: string[] = [];
    const importRe = /^\s*import\s+(static\s+)?([\w.$*{}_,\s]+?)\s*;?\s*$/gm;
    let match: RegExpExecArray | null;
    while ((match = importRe.exec(code)) !== null) {
        let target = match[2].trim();
        if (target.endsWith('*') || target.endsWith('_')) {
            wildcards.push(target.replace(/[.*_]$/, '').replace(/\.$/, ''));
            continue;
        }
        const brace = target.match(/^(.*?)\.\{([^}]+)\}$/);
        if (brace) {
            const prefix = brace[1];
            brace[2].split(',').map(item => item.trim()).filter(Boolean).forEach(item => {
                explicit.push(item.includes('.') ? item : `${prefix}.${item}`);
            });
            continue;
        }
        target = target.replace(/\s+/g, '');
        if (target) {
            explicit.push(target);
        }
    }
    return { explicit, wildcards, samePackageCandidates: [] };
}

/** Java/Scala 源文件里出现的标识符（粗粒度但足够做同包匹配） */
function identifiersOf(code: string): Set<string> {
    const words = code.match(/\b[A-Z][A-Za-z0-9_]*\b/g) ?? [];
    return new Set(words);
}

async function exists(target: string): Promise<boolean> {
    try {
        await fsp.stat(target);
        return true;
    } catch {
        return false;
    }
}

const SOURCE_EXT = ['.java', '.scala'];

async function findSourceFile(dir: string, simpleName: string): Promise<string | undefined> {
    const first = simpleName.split('.')[0];
    for (const ext of SOURCE_EXT) {
        const candidate = path.join(dir, `${first}${ext}`);
        if (await exists(candidate)) {
            return candidate;
        }
    }
    return undefined;
}

async function listSources(dir: string): Promise<string[]> {
    try {
        const entries = await fsp.readdir(dir, { withFileTypes: true });
        return entries.filter(e => e.isFile() && SOURCE_EXT.some(ext => e.name.endsWith(ext)))
            .map(e => path.join(dir, e.name));
    } catch {
        return [];
    }
}

/** 由入口文件路径与 package 推导源码根（package a.b + /root/a/b/X.java → /root） */
export function deriveSourceRoot(entryPath: string, packageName: string): string {
    const segments = packageName.split('.').filter(Boolean);
    let dir = path.dirname(entryPath);
    for (let i = segments.length - 1; i >= 0; i--) {
        dir = path.dirname(dir);
    }
    return dir;
}

async function collectResources(file: string, sourceRoot: string, sink: Set<string>): Promise<void> {
    let code: string;
    try {
        code = await fsp.readFile(file, 'utf8');
    } catch {
        return;
    }
    const literals = code.match(/["']([^"'\n]{1,200})["']/g) ?? [];
    const roots = [path.dirname(file), sourceRoot, path.join(sourceRoot, 'src', 'main', 'resources'), path.join(sourceRoot, 'resources')];
    for (const literal of literals) {
        const raw = literal.slice(1, -1);
        if (!RESOURCE_EXT.has(path.extname(raw).toLowerCase())) {
            continue;
        }
        for (const root of roots) {
            const candidate = path.resolve(root, raw);
            if (candidate.startsWith(path.resolve(sourceRoot)) && await exists(candidate)) {
                sink.add(candidate);
                break;
            }
        }
    }
}

export async function resolveSourceClosure(options: ResolveSourceOptions): Promise<ResolvedSources> {
    const entry = path.resolve(options.entryPath);
    const entryCode = await fsp.readFile(entry, 'utf8');
    const packageName = parsePackage(entryCode);
    const primaryRoot = path.resolve(options.projectRoot || deriveSourceRoot(entry, packageName));
    const roots = [primaryRoot, ...(options.sourceRoots ?? []).map(root => path.resolve(root))]
        .filter((root, index, all) => all.indexOf(root) === index);

    const files = new Set<string>([entry]);
    const missing: string[] = [];
    const missingSet = new Set<string>();
    const wildcardPackages = new Set<string>();
    const resources = new Set<string>();
    const queue: { file: string; code: string; packageName: string; root: string }[] = [{ file: entry, code: entryCode, packageName, root: primaryRoot }];
    const visited = new Set<string>([entry]);

    const addMissing = (label: string): void => {
        if (!missingSet.has(label)) {
            missingSet.add(label);
            missing.push(label);
        }
    };

    const tryFind = async (symbol: string, rootHint?: string): Promise<string | undefined> => {
        const parts = symbol.split('.');
        const simpleName = parts[parts.length - 1];
        const pkgPath = parts.slice(0, -1);
        for (const root of roots) {
            const dir = path.join(root, ...pkgPath);
            const hit = await findSourceFile(dir, simpleName);
            if (hit) {
                return hit;
            }
        }
        if (rootHint) {
            return findSourceFile(rootHint, simpleName);
        }
        return undefined;
    };

    while (queue.length > 0) {
        const current = queue.shift()!;
        const imports = parseImports(current.code);

        // 显式 import
        for (const symbol of imports.explicit) {
            if (isExternalSymbol(symbol)) {
                continue;
            }
            const hit = await tryFind(symbol);
            if (!hit) {
                addMissing(`import ${symbol}`);
                continue;
            }
            if (!visited.has(hit)) {
                visited.add(hit);
                files.add(hit);
                const code = await fsp.readFile(hit, 'utf8');
                queue.push({ file: hit, code, packageName: parsePackage(code), root: current.root });
            }
        }

        // 通配 import：只取代码里实际出现的类
        for (const pkg of imports.wildcards) {
            if (isExternalSymbol(pkg)) {
                continue;
            }
            wildcardPackages.add(pkg);
            const used = identifiersOf(current.code);
            for (const root of roots) {
                const dir = path.join(root, ...pkg.split('.').filter(Boolean));
                for (const candidate of await listSources(dir)) {
                    const base = path.basename(candidate).replace(/\.(java|scala)$/, '');
                    if (!used.has(base) || visited.has(candidate)) {
                        continue;
                    }
                    visited.add(candidate);
                    files.add(candidate);
                    const code = await fsp.readFile(candidate, 'utf8');
                    queue.push({ file: candidate, code, packageName: parsePackage(code), root });
                }
            }
        }

        // 同包无 import 引用
        const pkgDir = path.join(current.root, ...current.packageName.split('.').filter(Boolean));
        const used = identifiersOf(current.code);
        for (const candidate of await listSources(pkgDir)) {
            const base = path.basename(candidate).replace(/\.(java|scala)$/, '');
            if (candidate === current.file || visited.has(candidate) || !used.has(base)) {
                continue;
            }
            visited.add(candidate);
            files.add(candidate);
            const code = await fsp.readFile(candidate, 'utf8');
            queue.push({ file: candidate, code, packageName: parsePackage(code), root: current.root });
        }

        await collectResources(current.file, current.root, resources);
    }

    return {
        files: [...files],
        resources: [...resources],
        missing,
        wildcardPackages: [...wildcardPackages]
    };
}
