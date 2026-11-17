/**
 * 文件浏览器文件操作的纯逻辑层。
 *
 * 只依赖一个最小的文件系统适配器（真实实现由 FileBrowserWidget 用 Theia
 * FileService 提供），因此可以在 Node 单测里用真实临时目录完整验证：
 * 新建 / 重命名 / 移动 / 复制 / 删除、路径越界、同名冲突、自动改名、
 * 拖入文件的目录判定与大小限制。
 */

export interface FsEntryInfo {
    name: string;
    isDirectory: boolean;
    size: number;
}

export interface DirUsage {
    bytes: number;
    files: number;
    truncated: boolean;
}

export interface FileOpsAdapter {
    exists(path: string): Promise<boolean>;
    stat(path: string): Promise<FsEntryInfo>;
    writeFile(path: string, content: Uint8Array): Promise<void>;
    createFolder(path: string): Promise<void>;
    move(from: string, to: string, overwrite: boolean): Promise<void>;
    copy(from: string, to: string, overwrite: boolean): Promise<void>;
    remove(path: string, recursive: boolean): Promise<void>;
    /** 目录用量，用于拖入目录时的大小/条目限制；缺失时不做目录限额 */
    measureDir?(path: string): Promise<DirUsage>;
}

export interface MovePair {
    from: string;
    to: string;
}

export interface FileOpResult {
    ok: boolean;
    error?: string;
    message?: string;
    /** 落地/重命名后的路径 */
    path?: string;
    /** 因同名自动改名时的最终名称 */
    renamedTo?: string;
    /** 移动实际生效的 (源, 目标) 列表，用于让编辑器标签跟随 */
    moves?: MovePair[];
}

export interface ImportLimits {
    maxFileBytes: number;
    maxTotalBytes: number;
    maxEntries: number;
}

export const DEFAULT_IMPORT_LIMITS: ImportLimits = {
    maxFileBytes: 2 * 1024 * 1024 * 1024,
    maxTotalBytes: 5 * 1024 * 1024 * 1024,
    maxEntries: 5000
};

/** 去掉路径末尾的分隔符（根路径 `/` 保留） */
export const stripPath = (path: string): string => (path.length > 1 ? path.replace(/[/\\]+$/, '') : path);

export const joinPath = (dir: string, name: string): string => `${stripPath(dir)}/${name}`;

export const nameOf = (path: string): string => stripPath(path).split('/').pop() ?? path;

export const parentOf = (path: string): string => {
    const stripped = stripPath(path);
    const idx = stripped.lastIndexOf('/');
    return idx > 0 ? stripped.slice(0, idx) : '/';
};

export const isSameOrInside = (path: string, dir: string): boolean => {
    const target = stripPath(path);
    const base = stripPath(dir);
    return target === base || target.startsWith(`${base}/`);
};

/** 名称合法性：跨平台保守校验，真正的落盘错误仍由 FileService 如实返回 */
export function validateEntryName(name: string): string | undefined {
    const trimmed = name.trim();
    if (!trimmed) {
        return '名称不能为空';
    }
    if (trimmed === '.' || trimmed === '..') {
        return '名称不能是 . 或 ..';
    }
    if (/[/\\]/.test(trimmed)) {
        return '名称不能包含斜杠 / 或反斜杠 \\';
    }
    if (/[\u0000-\u001f]/.test(trimmed)) {
        return '名称不能包含控制字符';
    }
    if (trimmed.length > 200) {
        return '名称不能超过 200 个字符';
    }
    return undefined;
}

export function checkInsideRoot(root: string | undefined, path: string): string | undefined {
    if (!root) {
        return '当前没有打开的项目工作区';
    }
    return isSameOrInside(path, root) ? undefined : `路径不在项目根内：${path}`;
}

/** 目标目录下的不冲突名称：name、name (1)、name (2)…；目录不拆扩展名 */
export async function uniqueDest(
    adapter: FileOpsAdapter,
    targetDir: string,
    name: string,
    isDirectory: boolean
): Promise<string> {
    const dot = name.lastIndexOf('.');
    const base = !isDirectory && dot > 0 ? name.slice(0, dot) : name;
    const ext = !isDirectory && dot > 0 ? name.slice(dot) : '';
    for (let index = 0; index < 1000; index++) {
        const candidate = index === 0 ? name : `${base} (${index})${ext}`;
        const full = joinPath(targetDir, candidate);
        if (!(await adapter.exists(full))) {
            return full;
        }
    }
    throw new Error(`无法为「${name}」生成不冲突的名称`);
}

export interface CreateEntryOptions {
    root: string | undefined;
    parentDir: string;
    name: string;
    kind: 'file' | 'folder';
    content?: Uint8Array;
}

/** 新建文件 / 文件夹：目标同名时拒绝，不覆盖 */
export async function createEntry(adapter: FileOpsAdapter, options: CreateEntryOptions): Promise<FileOpResult> {
    const invalid = checkInsideRoot(options.root, options.parentDir) ?? validateEntryName(options.name);
    if (invalid) {
        return { ok: false, error: invalid };
    }
    if (!(await adapter.exists(options.parentDir))) {
        return { ok: false, error: `父目录不存在：${options.parentDir}` };
    }
    const target = joinPath(options.parentDir, options.name.trim());
    if (await adapter.exists(target)) {
        return { ok: false, error: `「${options.name.trim()}」已存在，请换一个名称（不会覆盖已有文件）` };
    }
    try {
        if (options.kind === 'file') {
            await adapter.writeFile(target, options.content ?? new Uint8Array());
        } else {
            await adapter.createFolder(target);
        }
        return { ok: true, path: target };
    } catch (err) {
        return { ok: false, error: `创建失败：${err instanceof Error ? err.message : String(err)}` };
    }
}

export interface RenameOptions {
    root: string | undefined;
    path: string;
    newName: string;
}

/** 重命名：同名目标拒绝；大小写-only 改名允许覆盖自身 */
export async function renameEntry(adapter: FileOpsAdapter, options: RenameOptions): Promise<FileOpResult> {
    const invalid = checkInsideRoot(options.root, options.path) ?? validateEntryName(options.newName);
    if (invalid) {
        return { ok: false, error: invalid };
    }
    const root = options.root ? stripPath(options.root) : undefined;
    if (root && stripPath(options.path) === root) {
        return { ok: false, error: '项目根目录不能重命名' };
    }
    const target = joinPath(parentOf(options.path), options.newName.trim());
    if (stripPath(target) === stripPath(options.path)) {
        return { ok: false, error: '名称没有变化' };
    }
    const caseOnly = target.toLowerCase() === options.path.toLowerCase();
    if (!caseOnly && await adapter.exists(target)) {
        return { ok: false, error: `「${options.newName.trim()}」已存在，重命名不会覆盖已有文件` };
    }
    try {
        await adapter.move(options.path, target, caseOnly);
        return { ok: true, path: target };
    } catch (err) {
        return { ok: false, error: `重命名失败：${err instanceof Error ? err.message : String(err)}` };
    }
}

export interface DeleteOptions {
    root: string | undefined;
    paths: string[];
}

/** 删除：逐项执行，返回失败明细；不允许删项目根 */
export async function deleteEntries(adapter: FileOpsAdapter, options: DeleteOptions): Promise<FileOpResult> {
    if (options.paths.length === 0) {
        return { ok: false, error: '没有选中要删除的项' };
    }
    const root = options.root ? stripPath(options.root) : undefined;
    for (const path of options.paths) {
        const invalid = checkInsideRoot(options.root, path);
        if (invalid) {
            return { ok: false, error: invalid };
        }
        if (root && stripPath(path) === root) {
            return { ok: false, error: '不能删除项目根目录' };
        }
    }
    const failures: string[] = [];
    for (const path of options.paths) {
        try {
            await adapter.remove(path, true);
        } catch (err) {
            failures.push(`${nameOf(path)}：${err instanceof Error ? err.message : String(err)}`);
        }
    }
    return failures.length > 0 ? { ok: false, error: `部分删除失败：${failures.join('；')}` } : { ok: true };
}

export interface TransferOptions {
    root: string | undefined;
    paths: string[];
    targetDir: string;
}

/** 移动：先做全量冲突预检，任一冲突则整体不执行；已位于目标目录视为无操作 */
export async function moveEntries(adapter: FileOpsAdapter, options: TransferOptions): Promise<FileOpResult> {
    const invalid = checkInsideRoot(options.root, options.targetDir);
    if (invalid) {
        return { ok: false, error: invalid };
    }
    if (!(await adapter.exists(options.targetDir))) {
        return { ok: false, error: `目标目录不存在：${options.targetDir}` };
    }
    const root = options.root ? stripPath(options.root) : undefined;
    for (const path of options.paths) {
        const pathInvalid = checkInsideRoot(options.root, path);
        if (pathInvalid) {
            return { ok: false, error: pathInvalid };
        }
        if (root && stripPath(path) === root) {
            return { ok: false, error: '不能移动项目根目录' };
        }
        if (isSameOrInside(options.targetDir, path)) {
            return { ok: false, error: `不能把「${nameOf(path)}」移动到自身或其子目录` };
        }
    }
    const conflicts: string[] = [];
    for (const path of options.paths) {
        const target = joinPath(options.targetDir, nameOf(path));
        if (target.toLowerCase() !== path.toLowerCase() && await adapter.exists(target)) {
            conflicts.push(`${nameOf(path)} → ${target}`);
        }
    }
    if (conflicts.length > 0) {
        return { ok: false, error: `目标目录已存在同名项，移动未执行：\n${conflicts.join('\n')}` };
    }
    const moves: MovePair[] = [];
    const failures: string[] = [];
    for (const path of options.paths) {
        const target = joinPath(options.targetDir, nameOf(path));
        if (target.toLowerCase() === path.toLowerCase()) {
            continue;
        }
        try {
            await adapter.move(path, target, false);
            moves.push({ from: path, to: target });
        } catch (err) {
            failures.push(`${nameOf(path)}：${err instanceof Error ? err.message : String(err)}`);
        }
    }
    if (failures.length > 0) {
        return { ok: false, error: `部分移动失败：${failures.join('；')}`, path: moves[0]?.to, moves };
    }
    if (moves.length === 0) {
        return { ok: false, error: '所选项目已位于目标目录，未执行移动' };
    }
    return { ok: true, path: moves[0]?.to, moves };
}

/** 复制：同名自动改名，逐项继续；失败明细汇总返回 */
export async function copyEntries(adapter: FileOpsAdapter, options: TransferOptions): Promise<FileOpResult> {
    const invalid = checkInsideRoot(options.root, options.targetDir);
    if (invalid) {
        return { ok: false, error: invalid };
    }
    if (!(await adapter.exists(options.targetDir))) {
        return { ok: false, error: `目标目录不存在：${options.targetDir}` };
    }
    const renamed: string[] = [];
    const failures: string[] = [];
    let copied = 0;
    for (const path of options.paths) {
        const pathInvalid = checkInsideRoot(options.root, path);
        if (pathInvalid) {
            failures.push(pathInvalid);
            continue;
        }
        if (isSameOrInside(options.targetDir, path)) {
            failures.push(`不能把「${nameOf(path)}」复制到自身或其子目录`);
            continue;
        }
        try {
            const stat = await adapter.stat(path);
            const dest = await uniqueDest(adapter, options.targetDir, nameOf(path), stat.isDirectory);
            await adapter.copy(path, dest, false);
            copied += 1;
            if (nameOf(dest) !== nameOf(path)) {
                renamed.push(`${nameOf(path)} → ${nameOf(dest)}`);
            }
        } catch (err) {
            failures.push(`${nameOf(path)}：${err instanceof Error ? err.message : String(err)}`);
        }
    }
    if (copied === 0) {
        return { ok: false, error: `复制失败：${failures.join('；') || '没有可复制的项'}` };
    }
    const notes: string[] = [];
    if (renamed.length > 0) {
        notes.push(`存在同名项，已自动改名：${renamed.join('、')}`);
    }
    if (failures.length > 0) {
        notes.push(`部分失败：${failures.join('；')}`);
    }
    return { ok: true, message: notes.join('；') || undefined };
}

/** 拖入落点：目录行取自身，文件行取父目录，空白处取当前工作目录 */
export function resolveDropTarget(nodePath: string | null, nodeIsFolder: boolean, currentDir: string): string {
    if (!nodePath) {
        return currentDir;
    }
    return nodeIsFolder ? nodePath : parentOf(nodePath);
}

export interface ImportPathOptions {
    root: string | undefined;
    sourcePath: string;
    targetDir: string;
    limits?: ImportLimits;
}

/** 拖入一个外部路径（文件或目录）：真实路径 → 落盘 */
export async function importFromPath(adapter: FileOpsAdapter, options: ImportPathOptions): Promise<FileOpResult> {
    const invalid = checkInsideRoot(options.root, options.targetDir);
    if (invalid) {
        return { ok: false, error: invalid };
    }
    if (!(await adapter.exists(options.targetDir))) {
        return { ok: false, error: `目标目录不存在：${options.targetDir}` };
    }
    const limits = options.limits ?? DEFAULT_IMPORT_LIMITS;
    let stat: FsEntryInfo;
    try {
        stat = await adapter.stat(options.sourcePath);
    } catch (err) {
        return { ok: false, error: `无法读取拖入项：${err instanceof Error ? err.message : String(err)}` };
    }
    const name = stat.name || nameOf(options.sourcePath);
    if (stat.isDirectory && isSameOrInside(options.targetDir, options.sourcePath)) {
        return { ok: false, error: '不能把文件夹导入到它自己或其子目录' };
    }
    if (stat.isDirectory) {
        const usage = adapter.measureDir ? await adapter.measureDir(options.sourcePath) : undefined;
        if (usage && (usage.truncated || usage.files > limits.maxEntries)) {
            return { ok: false, error: `目录内文件数超过 ${limits.maxEntries} 个上限，请改用命令行拷贝` };
        }
        if (usage && usage.bytes > limits.maxTotalBytes) {
            return { ok: false, error: `目录大小超过 ${Math.round(limits.maxTotalBytes / 1024 / 1024 / 1024)} GB 上限` };
        }
    } else if (stat.size > limits.maxFileBytes) {
        return { ok: false, error: `文件大小超过 ${Math.round(limits.maxFileBytes / 1024 / 1024 / 1024)} GB 上限` };
    }
    try {
        const dest = await uniqueDest(adapter, options.targetDir, name, stat.isDirectory);
        await adapter.copy(options.sourcePath, dest, false);
        return {
            ok: true,
            path: dest,
            renamedTo: nameOf(dest) !== name ? nameOf(dest) : undefined
        };
    } catch (err) {
        return { ok: false, error: `导入失败：${err instanceof Error ? err.message : String(err)}` };
    }
}
