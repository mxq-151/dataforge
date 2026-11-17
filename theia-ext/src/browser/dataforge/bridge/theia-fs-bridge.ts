/**
 * Theia 版文件系统桥。
 *
 * 数据探索 / AgentKit 工具原本通过 `window.dataforge.fs(op, args)` 调用 Electron 主进程的 Node fs。
 * Theia 渲染进程没有该桥，`dataforge/bridge/fs.ts` 会因此返回“不支持本地文件系统”，
 * 上层（hooks/useFileSystem）就退回 localStorage 版 Web FS —— 那是模拟实现，
 * 与 opencode 真正改写的磁盘文件不是同一份。
 *
 * 这里用 Theia 的 FileService（浏览器端已通过后端 RPC 访问真实磁盘）实现同一套 op 契约，
 * 让数据探索的 SQL 文件、AgentKit 的工作目录都落在真实文件系统上。
 */
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { URI } from '@theia/core/lib/common/uri';
import { BinaryBuffer } from '@theia/core/lib/common/buffer';

type Args = Record<string, unknown>;

function toUri(path: string): URI {
    const normalized = path.replace(/\\/g, '/');
    return new URI(normalized.startsWith('/') ? `file://${normalized}` : `file:///${normalized}`);
}

function toBase64(bytes: Uint8Array): string {
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
}

function fromBase64(value: string): Uint8Array {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}

async function ensureParent(fileService: FileService, uri: URI): Promise<void> {
    const parent = uri.parent;
    if (!parent || parent.isEqual(uri)) {
        return;
    }
    if (!(await fileService.exists(parent))) {
        await mkdirRecursive(fileService, parent);
    }
}

async function mkdirRecursive(fileService: FileService, uri: URI): Promise<void> {
    if (await fileService.exists(uri)) {
        return;
    }
    const parent = uri.parent;
    if (parent && !parent.isEqual(uri) && !(await fileService.exists(parent))) {
        await mkdirRecursive(fileService, parent);
    }
    await fileService.createFolder(uri);
}

interface DirUsage {
    bytes: number;
    files: number;
    truncated: boolean;
}

async function measureUsage(fileService: FileService, uri: URI, maxEntries: number, acc: DirUsage): Promise<void> {
    if (acc.truncated) {
        return;
    }
    let stat;
    try {
        stat = await fileService.resolve(uri, { resolveMetadata: true });
    } catch {
        return;
    }
    const children = stat.children ?? [];
    for (const child of children) {
        if (acc.files >= maxEntries) {
            acc.truncated = true;
            return;
        }
        if (child.isDirectory && !child.isSymbolicLink) {
            await measureUsage(fileService, child.resource, maxEntries, acc);
        } else if (child.isFile) {
            acc.files += 1;
            const size = (child as { size?: number }).size;
            if (typeof size === 'number') {
                acc.bytes += size;
            }
        }
    }
}

async function handle(fileService: FileService, op: string, args: Args): Promise<unknown> {
    switch (op) {
        case 'readDir': {
            const uri = toUri(String(args.path));
            const stat = await fileService.resolve(uri);
            return (stat.children ?? []).map(child => ({
                name: child.name,
                isDirectory: child.isDirectory,
                isFile: child.isFile,
                isSymlink: child.isSymbolicLink,
            }));
        }
        case 'readFile': {
            const content = await fileService.readFile(toUri(String(args.path)));
            return toBase64(content.value.buffer);
        }
        case 'writeFile': {
            const uri = toUri(String(args.path));
            await ensureParent(fileService, uri);
            await fileService.writeFile(uri, BinaryBuffer.wrap(fromBase64(String(args.data ?? ''))));
            return undefined;
        }
        case 'mkdir': {
            const uri = toUri(String(args.path));
            if (args.recursive) {
                await mkdirRecursive(fileService, uri);
            } else {
                await fileService.createFolder(uri);
            }
            return undefined;
        }
        case 'exists':
            return fileService.exists(toUri(String(args.path)));
        case 'remove': {
            const uri = toUri(String(args.path));
            if (await fileService.exists(uri)) {
                await fileService.delete(uri, { recursive: args.recursive !== false });
            }
            return undefined;
        }
        case 'rename': {
            const source = toUri(String(args.oldPath));
            const target = toUri(String(args.newPath));
            await ensureParent(fileService, target);
            await fileService.move(source, target, { overwrite: true });
            return undefined;
        }
        case 'copy': {
            const source = toUri(String(args.src));
            const target = toUri(String(args.dest));
            await ensureParent(fileService, target);
            await fileService.copy(source, target, { overwrite: true });
            return undefined;
        }
        case 'du': {
            const acc: DirUsage = { bytes: 0, files: 0, truncated: false };
            const maxEntries = typeof args.maxEntries === 'number' ? args.maxEntries : 20000;
            await measureUsage(fileService, toUri(String(args.path)), maxEntries, acc);
            return acc;
        }
        case 'symlink':
            // Theia 的 FileService 没有创建软链的能力；不伪造成功，明确报错让调用方看到真实原因
            throw new Error('Theia 文件系统桥不支持创建软链（symlink）');
        default:
            throw new Error(`未实现的文件系统操作: ${op}`);
    }
}

/** 安装 window.dataforge.fs（幂等） */
export function installTheiaFsBridge(fileService: FileService): void {
    const target = window as unknown as { dataforge?: Record<string, unknown> };
    target.dataforge = {
        ...(target.dataforge ?? {}),
        fs: (op: string, args: Args) => handle(fileService, op, args ?? {}),
    };
    console.log('[dataforge] 已安装 Theia 文件系统桥（window.dataforge.fs）');
}
