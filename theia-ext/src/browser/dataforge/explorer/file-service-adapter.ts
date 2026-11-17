/**
 * 把 Theia FileService 适配成 file-operations 的 FileOpsAdapter。
 *
 * 纯逻辑层只认这个最小接口，因此单测可以用真实临时目录（node:fs）完整跑一遍
 * 新建/重命名/移动/删除/复制/拖入，而不需要启动 Theia 前端。
 */
import { URI } from '@theia/core/lib/common/uri';
import { BinaryBuffer } from '@theia/core/lib/common/buffer';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { DirUsage, FileOpsAdapter } from './file-operations';

/** 目录用量测量（拖入目录前的大小/条目限制），由调用方提供 */
export type DirMeasurer = (path: string) => Promise<DirUsage>;

export function createFileOpsAdapter(fileService: FileService, measureDir?: DirMeasurer): FileOpsAdapter {
    return {
        exists: path => fileService.exists(URI.fromFilePath(path)),
        async stat(path) {
            const stat = await fileService.resolve(URI.fromFilePath(path), { resolveMetadata: true });
            return {
                name: stat.name,
                isDirectory: stat.isDirectory,
                size: stat.size ?? 0
            };
        },
        async writeFile(path, content) {
            await fileService.writeFile(URI.fromFilePath(path), BinaryBuffer.wrap(content));
        },
        async createFolder(path) {
            await fileService.createFolder(URI.fromFilePath(path));
        },
        async move(from, to, overwrite) {
            await fileService.move(URI.fromFilePath(from), URI.fromFilePath(to), { overwrite });
        },
        async copy(from, to, overwrite) {
            await fileService.copy(URI.fromFilePath(from), URI.fromFilePath(to), { overwrite });
        },
        async remove(path, recursive) {
            await fileService.delete(URI.fromFilePath(path), { recursive });
        },
        measureDir
    };
}
