/**
 * Java / Scala 包的创建（纯逻辑，不依赖 Theia / React，便于 Node 单测）。
 *
 * 规则（与 IDE 的 New > Package 一致）：
 * - 右键目录位于 `<app>/src/main/<java|scala>` 下时，该源码根即包根，当前目录的
 *   相对路径就是包前缀，用户输入的子包名追加在包前缀后面；
 * - 语言与所在源码根不一致时（例如在 java 目录里新建 Scala 包），改在同级源码根下
 *   创建，包前缀保持不变；
 * - 右键目录不在源码根下时，退化到所在 `<app>`（spark-app / flink-app）的
 *   `src/main/<语言>`，仍判断不出就退化到项目默认的 `spark-app/src/main/<语言>`；
 * - 用户直接输入完整包名（与当前包前缀重复）时不再重复拼接。
 */
import { FileOpResult, isSameOrInside } from './file-operations';

export type SourceLanguage = 'java' | 'scala';

export const SOURCE_LANGUAGES: SourceLanguage[] = ['java', 'scala'];

/** 编译打包的应用目录（与 projectLayout 的 APP_AREAS 保持一致） */
const APP_DIR_NAMES = ['spark-app', 'flink-app'];

const SOURCE_ROOT_PATTERN = /^(.+)\/src\/main\/(java|scala)$/;
const IDENTIFIER_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** Java / Scala 关键字：不能作为包名分段 */
const RESERVED_KEYWORDS = new Set([
    'abstract', 'assert', 'boolean', 'break', 'byte', 'case', 'catch', 'char', 'class', 'const',
    'continue', 'default', 'do', 'double', 'else', 'enum', 'extends', 'false', 'final', 'finally',
    'float', 'for', 'goto', 'if', 'implements', 'import', 'instanceof', 'int', 'interface', 'long',
    'native', 'new', 'null', 'package', 'private', 'protected', 'public', 'return', 'short', 'static',
    'strictfp', 'super', 'switch', 'synchronized', 'this', 'throw', 'throws', 'transient', 'true',
    'try', 'void', 'volatile', 'while', 'def', 'val', 'var', 'object', 'trait', 'match', 'with',
    'yield', 'implicit', 'override', 'sealed', 'lazy'
]);

const normalize = (input: string): string => {
    const unified = (input ?? '').replace(/\\/g, '/').replace(/\/{2,}/g, '/');
    return unified.length > 1 ? unified.replace(/\/+$/, '') : unified;
};

const parentDirOf = (path: string): string => {
    const index = path.lastIndexOf('/');
    return index > 0 ? path.slice(0, index) : '/';
};

const baseNameOf = (path: string): string => path.split('/').filter(Boolean).pop() ?? '';

export interface SourceRootInfo {
    /** 源码根绝对路径，例如 /proj/spark-app/src/main/scala */
    path: string;
    language: SourceLanguage;
    /** 所属应用目录名（spark-app / flink-app），判断不出时为空 */
    app?: string;
}

/** 从目录开始向上找 `<app>/src/main/<java|scala>` 源码根 */
export function sourceRootOf(dirPath: string): SourceRootInfo | undefined {
    let cursor = normalize(dirPath);
    while (cursor && cursor !== '/') {
        const match = SOURCE_ROOT_PATTERN.exec(cursor);
        if (match) {
            return {
                path: cursor,
                language: match[2] as SourceLanguage,
                app: baseNameOf(match[1]) || undefined
            };
        }
        const next = parentDirOf(cursor);
        if (next === cursor) {
            break;
        }
        cursor = next;
    }
    return undefined;
}

/** 目录在源码根下对应的包前缀（分段形式）；不在源码根内返回空数组 */
export function packagePrefixOf(dirPath: string, sourceRoot: string): string[] {
    const dir = normalize(dirPath);
    const base = normalize(sourceRoot);
    if (!isSameOrInside(dir, base) || dir === base) {
        return [];
    }
    return dir.slice(base.length + 1).split('/').filter(Boolean);
}

export interface AppDirInfo {
    path: string;
    name: string;
}

/** 从目录开始向上找 spark-app / flink-app */
export function appDirOf(dirPath: string): AppDirInfo | undefined {
    let cursor = normalize(dirPath);
    while (cursor && cursor !== '/') {
        const name = baseNameOf(cursor);
        if (APP_DIR_NAMES.includes(name)) {
            return { path: cursor, name };
        }
        const next = parentDirOf(cursor);
        if (next === cursor) {
            break;
        }
        cursor = next;
    }
    return undefined;
}

/** 同级的另一种语言源码根（java ⇄ scala） */
export function switchSourceLanguage(sourceRoot: string, language: SourceLanguage): string {
    return normalize(sourceRoot).replace(/\/src\/main\/(java|scala)$/, `/src/main/${language}`);
}

/** 用户输入 → 包名分段：点号与斜杠都接受，忽略首尾多余的点 */
export function parsePackageInput(input: string): string[] {
    return (input ?? '')
        .trim()
        .replace(/[/\\]/g, '.')
        .replace(/^\.+|\.+$/g, '')
        .split('.')
        .map(segment => segment.trim());
}

/** 包名分段校验：空段、非法标识符、关键字都逐条给出原因 */
export function validatePackageSegments(segments: string[]): string | undefined {
    if (segments.length === 0 || segments.every(segment => !segment)) {
        return '请输入包名';
    }
    for (const segment of segments) {
        if (!segment) {
            return '包名不能包含空段（不能出现连续的点）';
        }
        if (!IDENTIFIER_PATTERN.test(segment)) {
            return `「${segment}」不是合法标识符：每段只能用字母、数字、_、$，且不能以数字开头`;
        }
        if (RESERVED_KEYWORDS.has(segment)) {
            return `「${segment}」是 Java / Scala 关键字，不能作为包名`;
        }
    }
    return undefined;
}

export interface PackagePlan {
    language: SourceLanguage;
    /** 点号形式的完整包名 */
    packageName: string;
    /** 要创建的包目录绝对路径 */
    dirPath: string;
    /** 使用的源码根 */
    sourceRoot: string;
    /** 右键目录对应的包前缀 */
    prefix: string[];
    /** 相对源码根的完整包分段（= 包名按点号切开） */
    segments: string[];
}

export interface PlanPackageOptions {
    rootPath: string;
    /** 右键所在目录（文件取其父目录） */
    anchorDir: string;
    language: SourceLanguage;
    /** 用户输入的包名（com.foo.bar 或 com/foo/bar） */
    input: string;
}

export type PlanPackageResult = { ok: true; plan: PackagePlan } | { ok: false; error: string };

/** 解析「在哪建、建成什么包」，不做任何落盘 */
export function planPackage(options: PlanPackageOptions): PlanPackageResult {
    const root = normalize(options.rootPath);
    if (!root) {
        return { ok: false, error: '当前没有打开的项目工作区' };
    }
    const anchor = normalize(options.anchorDir) || root;

    const segments = parsePackageInput(options.input);
    const invalid = validatePackageSegments(segments);
    if (invalid) {
        return { ok: false, error: invalid };
    }

    const anchorRoot = sourceRootOf(anchor);
    let sourceRoot: string;
    let prefix: string[] = [];
    if (anchorRoot) {
        prefix = packagePrefixOf(anchor, anchorRoot.path);
        sourceRoot = anchorRoot.language === options.language
            ? anchorRoot.path
            : switchSourceLanguage(anchorRoot.path, options.language);
    } else {
        const app = appDirOf(anchor);
        sourceRoot = app
            ? `${app.path}/src/main/${options.language}`
            : `${root}/spark-app/src/main/${options.language}`;
    }
    if (!isSameOrInside(sourceRoot, root)) {
        return { ok: false, error: `包目录必须位于项目根内：${sourceRoot}` };
    }

    /*
     * 输入按「当前包的子包」理解，除非它明显是完整包名：
     * - 以当前包前缀开头（com.dataforge.ods.job）→ 完整包名，直接落到源码根下；
     * - 首段与当前包首段相同（com.dataforge.dwd.job）→ 完整包名，避免拼成
     *   com.dataforge.ods.com.dataforge.dwd.job；
     * - 其余（job、night.job）→ 当前包的子包。
     */
    let effective = segments;
    if (prefix.length > 0) {
        const inputText = segments.join('.').toLowerCase();
        const prefixText = prefix.join('.').toLowerCase();
        if (inputText === prefixText) {
            return { ok: false, error: '当前包已存在，请输入子包名' };
        }
        const absolute = inputText.startsWith(`${prefixText}.`)
            || segments[0].toLowerCase() === prefix[0].toLowerCase();
        // 大小写沿用磁盘上已有的包目录，避免在大小写敏感的文件系统上建出重复目录
        const canonical = segments.map((segment, index) => (
            prefix[index] && prefix[index].toLowerCase() === segment.toLowerCase() ? prefix[index] : segment
        ));
        effective = absolute ? canonical : [...prefix, ...segments];
    }

    return {
        ok: true,
        plan: {
            language: options.language,
            packageName: effective.join('.'),
            dirPath: `${sourceRoot}/${effective.join('/')}`,
            sourceRoot,
            prefix,
            segments: effective
        }
    };
}

/** 创建包所需的文件系统能力（Theia 的 createFolder 会逐级 mkdirp） */
export interface PackageFs {
    exists(path: string): Promise<boolean>;
    createFolder(path: string): Promise<void>;
}

export interface CreatePackageResult extends FileOpResult {
    /** 创建后的完整包名 */
    packageName?: string;
    /** 包目录此前已存在（未重复创建） */
    existed?: boolean;
}

/** 创建包目录：目标已存在时按成功处理并标记 existed */
export async function createPackage(adapter: PackageFs, options: PlanPackageOptions): Promise<CreatePackageResult> {
    const planned = planPackage(options);
    if (!planned.ok) {
        return { ok: false, error: planned.error };
    }
    const { plan } = planned;
    try {
        if (await adapter.exists(plan.dirPath)) {
            return {
                ok: true,
                path: plan.dirPath,
                packageName: plan.packageName,
                existed: true,
                message: `包 ${plan.packageName} 已存在`
            };
        }
        await adapter.createFolder(plan.dirPath);
        return {
            ok: true,
            path: plan.dirPath,
            packageName: plan.packageName,
            message: `已创建包 ${plan.packageName}`
        };
    } catch (err) {
        return {
            ok: false,
            error: `创建包目录失败：${err instanceof Error ? err.message : String(err)}`,
            path: plan.dirPath,
            packageName: plan.packageName
        };
    }
}
