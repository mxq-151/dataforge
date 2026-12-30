import * as React from '@theia/core/shared/react';
import { injectable, inject } from '@theia/core/shared/inversify';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { URI } from '@theia/core/lib/common/uri';
import { MessageService } from '@theia/core/lib/common/message-service';
import { DataforgeService } from '../../dataforge-service';
import { readAgentConfig } from '../services/agent-config';
import { createRealDolphinSchedulerApi } from '../api/dolphinscheduler';
import type { DolphinSchedulerApi } from '../types/dolphinscheduler';
import { showOverlay } from '../components/overlay';
import type { ScheduleFile } from './schedule-shared';
import { SingleScheduleDialog } from './single-schedule-dialog';
import { FolderScheduleDialog } from './folder-schedule-dialog';
import { readSessionUser } from '../contexts/AuthContext';
import { canSubmitProdSchedule, canSubmitSchedule } from '../utils/roleAccess';
import { classifyScheduleFile, SUBMITTABLE_EXT } from './gate';
import { shouldSkipDirectory } from '../services/projectLayout';
import { checkDesignCodeChange, recordDesignCodeSnapshot } from './design-code-sync';
import { designCodeChangeMessage } from './design-code-md5';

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

  @inject(MessageService)
  protected readonly messages: MessageService;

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
    // 提交前用 MD5 对比检测设计文档是否变更：不依赖语义校验，只要设计文档 MD5 变了就提醒用户校验代码。
    if (projectRoot) {
      try {
        const change = await checkDesignCodeChange(this.fileService, projectRoot);
        const notice = designCodeChangeMessage(change);
        if (notice) {
          const action = await this.messages.warn(notice, '我已校验，继续提交', '取消');
          if (action !== '我已校验，继续提交') {
            return;
          }
        }
      } catch {
        // MD5 检测失败不阻断提交调度
      }
    }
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
            canSubmitSchedule={allowSchedule}
            canSubmitProd={allowProd}
            readFile={path => this.readFile(path)}
            readJarBytes={path => this.readJarBytes(path)}
            openlineageTransportUrl={(config as { openlineageTransportUrl?: string }).openlineageTransportUrl}
            onLog={(level, text) => this.dataforge.appendLog({ time: now(), level, text })}
            onSubmitted={() => this.recordSyncBaseline(projectRoot)}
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
          onSubmitted={() => this.recordSyncBaseline(projectRoot)}
          close={close}
        />
      );
    });
  }

  /** 提交调度成功后记录设计文档/代码 MD5 基线；记录失败不影响已完成的提交。 */
  protected async recordSyncBaseline(projectRoot: string): Promise<void> {
    if (!projectRoot) return;
    try {
      await recordDesignCodeSnapshot(this.fileService, projectRoot);
    } catch {
      // 记录失败不阻断提交流程
    }
  }

  protected async describeFile(path: string, projectRoot: string): Promise<ScheduleFile> {
    const stat = await this.fileService.resolve(new URI(`file://${path}`));
    const name = path.split('/').pop() ?? path;
    const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : '';
    return classifyScheduleFile({
      path,
      relativePath: this.relative(path, projectRoot),
      name,
      ext,
      size: stat.size ?? 0,
      code: await this.readSourceCode(path, ext)
    });
  }

  /** Java/Scala 需要正文做包名校验；读取失败交给弹窗展示真实读取错误 */
  protected async readSourceCode(path: string, ext: string): Promise<string | undefined> {
    if (ext !== 'java' && ext !== 'scala') {
      return undefined;
    }
    try {
      return await this.readFile(path);
    } catch {
      return undefined;
    }
  }

  /** 递归扫描文件夹：收集支持的文件；可提交与否由闸门逐项判定并给出原因 */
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
        const relativePath = this.relative(childPath, projectRoot);
        if (child.isDirectory) {
          if (child.name.startsWith('.') || SKIP_DIRS.has(child.name) || shouldSkipDirectory(relativePath)) {
            continue;
          }
          await walk(childPath);
          continue;
        }
        const ext = child.name.includes('.') ? child.name.split('.').pop()!.toLowerCase() : '';
        if (!(ext in SUBMITTABLE_EXT)) {
          continue;
        }
        if (result.length >= MAX_SCAN) {
          truncated = true;
          return;
        }
        result.push(
          classifyScheduleFile({
            path: childPath,
            relativePath,
            name: child.name,
            ext,
            size: child.size ?? 0,
            code: await this.readSourceCode(childPath, ext)
          })
        );
      }
    };

    await walk(dir);
    return { files: result, truncated };
  }

  protected relative(path: string, root: string): string {
    const normalizedPath = path.replace(/\\/g, '/');
    const normalizedRoot = (root ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
    if (normalizedRoot && normalizedPath.startsWith(`${normalizedRoot}/`)) {
      return normalizedPath.slice(normalizedRoot.length + 1);
    }
    return normalizedPath.split('/').pop() ?? normalizedPath;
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
