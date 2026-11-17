import * as React from '@theia/core/shared/react';
import { injectable, inject } from '@theia/core/shared/inversify';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { URI } from '@theia/core/lib/common/uri';
import { DataforgeService } from '../../dataforge-service';
import { readAgentConfig } from '../services/opencodeLifecycle';
import { createRealDolphinSchedulerApi } from '../api/dolphinscheduler';
import type { DolphinSchedulerApi } from '../types/dolphinscheduler';
import { showOverlay } from '../components/overlay';
import type { ScheduleFile } from './schedule-shared';
import { SingleScheduleDialog } from './single-schedule-dialog';
import { FolderScheduleDialog } from './folder-schedule-dialog';
import { readSessionUser } from '../contexts/AuthContext';
import { canSubmitProdSchedule, canSubmitSchedule } from '../utils/roleAccess';

const SUBMITTABLE_EXT: Record<string, 'SQL' | 'PYTHON' | 'SHELL' | 'SPARK'> = {
    sql: 'SQL',
    py: 'PYTHON',
    sh: 'SHELL',
    bash: 'SHELL',
    // 原项目默认把未声明 @引擎 的 Java/Scala 映射为 SPARK；提交前会编译并上传 JAR
    java: 'SPARK',
    scala: 'SPARK'
};

/** 递归扫描时跳过的目录 */
const SKIP_DIRS = new Set(['node_modules', 'target', 'build', 'dist', '.git']);
/** 递归扫描上限，避免超大目录卡死 UI */
const MAX_SCAN = 500;

const now = (): string => new Date().toLocaleTimeString('zh-CN', { hour12: false });

@injectable()
export class ScheduleSubmitService {

    @inject(FileService)
    protected readonly fileService: FileService;

    @inject(DataforgeService)
    protected readonly dataforge: DataforgeService;

    /** 文件/文件夹右键 → 提交调度弹窗（真实 DolphinScheduler） */
    async open(mode: 'file' | 'folder', targetPath: string): Promise<void> {
        const config = readAgentConfig();
        const apiUrl = (config.dolphinSchedulerApiUrl || '').trim();
        const token = (config.dolphinSchedulerToken || '').trim();
        let api: DolphinSchedulerApi | null = null;
        let configError: string | undefined;
        if (!apiUrl) {
            configError = '未配置 DolphinScheduler API 地址，请先在系统设置中填写（例如 http://127.0.0.1:12345/dolphinscheduler）。';
        } else if (!token) {
            configError = '未配置 DolphinScheduler Token，请先在系统设置中填写。';
        } else {
            api = createRealDolphinSchedulerApi(apiUrl, token);
        }

        const project = this.dataforge.selectedProject;
        const projectRoot = this.dataforge.projectWorkspaceRoot ?? this.dataforge.workspaceRoot ?? '';
        // 角色准入与原项目一致：灰度/测试需数据开发工程师及以上，生产仅运维/超管
        const user = await readSessionUser();
        const allowSchedule = canSubmitSchedule(user);
        const allowProd = canSubmitProdSchedule(user);

        let singleFile: ScheduleFile | undefined;
        let folderFiles: ScheduleFile[] = [];
        let folderTruncated = false;
        if (mode === 'file') {
            singleFile = await this.describeFile(targetPath, projectRoot);
        } else {
            const scanned = await this.scanFolder(targetPath, projectRoot);
            folderFiles = scanned.files;
            folderTruncated = scanned.truncated;
        }

        showOverlay(close => {
            if (mode === 'file') {
                return (
                    <SingleScheduleDialog
                        api={api}
                        configError={configError}
                        file={singleFile!}
                        projectRoot={projectRoot}
                        projectName={project?.name}
                        projectCode={project?.code}
                        readFile={path => this.readFile(path)}
                        readJarBytes={path => this.readJarBytes(path)}
                        openlineageTransportUrl={(config as { openlineageTransportUrl?: string }).openlineageTransportUrl}
                        onLog={(level, text) => this.dataforge.appendLog({ time: now(), level, text })}
                        close={close}
                    />
                );
            }
            return (
                <FolderScheduleDialog
                    api={api}
                    configError={configError}
                    folderPath={targetPath}
                    projectRoot={projectRoot}
                    files={folderFiles}
                    truncated={folderTruncated}
                    projectName={project?.name}
                    projectCode={project?.code}
                    canSubmitSchedule={allowSchedule}
                    canSubmitProd={allowProd}
                    readFile={path => this.readFile(path)}
                    readJarBytes={path => this.readJarBytes(path)}
                    openlineageTransportUrl={(config as { openlineageTransportUrl?: string }).openlineageTransportUrl}
                    onLog={(level, text) => this.dataforge.appendLog({ time: now(), level, text })}
                    close={close}
                />
            );
        });
    }

    protected async describeFile(path: string, projectRoot: string): Promise<ScheduleFile> {
        const stat = await this.fileService.resolve(new URI(`file://${path}`));
        const name = path.split('/').pop() ?? path;
        const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : '';
        const taskType = SUBMITTABLE_EXT[ext];
        return {
            path,
            relativePath: this.relative(path, projectRoot),
            name,
            ext,
            size: stat.size ?? 0,
            taskType,
            reason: taskType
                ? undefined
                : '仅支持 .sql / .py / .sh / .bash / .java / .scala'
        };
    }

    /** 递归扫描文件夹：收集 .sql/.py（可提交）与 .java/.scala（不可提交，给出原因） */
    protected async scanFolder(dir: string, projectRoot: string): Promise<{ files: ScheduleFile[]; truncated: boolean }> {
        const result: ScheduleFile[] = [];
        let truncated = false;

        const walk = async (current: string): Promise<void> => {
            if (truncated) {
                return;
            }
            const stat = await this.fileService.resolve(new URI(`file://${current}`));
            const children = (stat.children ?? []).slice().sort((a, b) => a.name.localeCompare(b.name));
            for (const child of children) {
                if (truncated) {
                    return;
                }
                const childPath = child.resource.path.toString();
                if (child.isDirectory) {
                    if (child.name.startsWith('.') || SKIP_DIRS.has(child.name)) {
                        continue;
                    }
                    await walk(childPath);
                    continue;
                }
                const ext = child.name.includes('.') ? child.name.split('.').pop()!.toLowerCase() : '';
                if (!(ext in SUBMITTABLE_EXT) && ext !== 'java' && ext !== 'scala') {
                    continue;
                }
                if (result.length >= MAX_SCAN) {
                    truncated = true;
                    return;
                }
                const taskType = SUBMITTABLE_EXT[ext];
                result.push({
                    path: childPath,
                    relativePath: this.relative(childPath, projectRoot),
                    name: child.name,
                    ext,
                    size: child.size ?? 0,
                    taskType,
                    reason: taskType
                        ? undefined
                        : '仅支持 .sql / .py / .sh / .bash / .java / .scala'
                });
            }
        };

        await walk(dir);
        return { files: result, truncated };
    }

    protected relative(path: string, root: string): string {
        if (root && path.startsWith(`${root}/`)) {
            return path.slice(root.length + 1);
        }
        return path.split('/').pop() ?? path;
    }

    protected async readFile(path: string): Promise<string> {
        const file = await this.fileService.read(new URI(`file://${path}`));
        return file.value;
    }

    /** 编译产物 jar 的字节读取（编译服务写在系统临时目录，Theia 后端可直接访问） */
    protected async readJarBytes(path: string): Promise<Uint8Array> {
        const file = await this.fileService.readFile(new URI(`file://${path}`));
        return new Uint8Array(file.value.buffer);
    }
}
