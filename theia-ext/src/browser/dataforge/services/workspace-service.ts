/**
 * 工作区根目录：当前项目工作区根目录 / 项目根目录、目录解析与脚手架补齐、文件树刷新事件。
 */
import type { FileService } from '@theia/filesystem/lib/browser/file-service';
import { BinaryBuffer } from '@theia/core/lib/common/buffer';
import { URI } from '@theia/core/lib/common/uri';
import { Emitter, Event } from '@theia/core/lib/common/event';
import type { LogEntry } from '../../mock-data';
import type { ProjectInfo } from '../types/project';
import { readAgentConfig } from './opencodeLifecycle';
import { buildProjectWorkspaceRoot } from '../utils/projectWorkspace';
import { ensureProjectLayout, ScaffoldFs } from './projectScaffold';
import { getApiHost } from '../api';

/** WorkspaceService 需要的宿主能力 */
export interface WorkspaceServiceHost {
  appendLog(entry: LogEntry): void;
}

export class WorkspaceService {
  protected readonly treeReloadEmitter = new Emitter<void>();
  /** 工作页 header 的刷新按钮 → 文件浏览器重新读取目录树 */
  readonly onDidRequestTreeReload: Event<void> = this.treeReloadEmitter.event;

  /** 当前项目工作区根目录（文件浏览器树根 + 开发助手 cwd 的边界） */
  protected workspaceRootValue: string | undefined;
  /** 项目根目录：cwd 只能在它内部切换，进入/重开项目时 cwd 回到这里 */
  protected projectWorkspaceRootValue: string | undefined;
  protected readonly workspaceRootEmitter = new Emitter<string | undefined>();
  readonly onDidChangeWorkspaceRoot: Event<string | undefined> = this.workspaceRootEmitter.event;
  /** latest-wins：连续切项目时只允许最后一次解析结果落盘/广播 */
  protected workspaceResolveToken = 0;

  constructor(
    protected readonly fileService: FileService,
    protected readonly host: WorkspaceServiceHost
  ) {}

  get workspaceRoot(): string | undefined {
    return this.workspaceRootValue;
  }

  get projectWorkspaceRoot(): string | undefined {
    return this.projectWorkspaceRootValue;
  }

  /** 切换工作目录（文件浏览器内打开/收起目录时调用）；不负责校验，调用方先确认目录存在且在项目根内 */
  setWorkspaceRoot(root: string | undefined): void {
    if (root === this.workspaceRootValue) {
      return;
    }
    this.workspaceRootValue = root;
    this.workspaceRootEmitter.fire(root);
  }

  /** 清空项目根目录记录（返回项目列表页时） */
  resetProjectRoot(): void {
    this.projectWorkspaceRootValue = undefined;
    this.setWorkspaceRoot(undefined);
  }

  /**
   * 解析项目根目录并补齐目录结构。
   * 字段来源：backendHost=getApiHost()，仓库地址=设置页 gitRepoUrl/gitRepoDirName，
   * projectCode=项目列表接口的 projectCode（ProjectInfo.code）。
   */
  async resolveProjectWorkspace(project: ProjectInfo): Promise<string> {
    const token = ++this.workspaceResolveToken;
    const config = readAgentConfig();
    const root = await buildProjectWorkspaceRoot(project.code, config.gitRepoUrl, config.gitRepoDirName, getApiHost());
    try {
      const result = await ensureProjectLayout(
        root,
        {
          code: project.code,
          name: project.name,
          description: project.description
        },
        this.scaffoldFs()
      );
      if (result.createdDirs.length > 0 || result.pomsCreated.length > 0 || result.pomsRepaired.length > 0 || result.removedLegacyDirs.length > 0 || result.legacyPomKept) {
        const details = [
          result.pomsCreated.length > 0 ? `生成 ${result.pomsCreated.map(item => item.slice(root.length + 1)).join('、')}` : '',
          result.pomsRepaired.length > 0
            ? `修复旧版 Flink 依赖坐标 ${result.pomsRepaired.map(item => item.slice(root.length + 1)).join('、')}`
            : '',
          result.removedLegacyDirs.length > 0
            ? `清理旧结构空目录 ${result.removedLegacyDirs.map(item => item.slice(root.length + 1)).join('、')}`
            : '',
          result.legacyPomKept ? '保留已有根 pom.xml（需人工迁移到 spark-app/flink-app）' : ''
        ].filter(Boolean);
        this.host.appendLog({
          time: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
          level: result.legacyPomKept ? 'WARN' : 'INFO',
          text: `[workspace] 已补齐项目目录 ${root}${details.length > 0 ? `（${details.join('；')}）` : ''}`
        });
      }
    } catch (error) {
      // 目录补齐失败不阻断打开项目，但错误必须可见
      console.error('[workspace] 补齐项目目录失败:', error);
      this.host.appendLog({
        time: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
        level: 'WARN',
        text: `[workspace] 补齐项目目录失败：${error instanceof Error ? error.message : String(error)}`
      });
    }
    if (token !== this.workspaceResolveToken) {
      return root;
    }
    this.projectWorkspaceRootValue = root;
    this.setWorkspaceRoot(root);
    return root;
  }

  /** 脚手架的文件系统适配：走 Theia FileService（渲染进程无 Electron fs 桥） */
  protected scaffoldFs(): ScaffoldFs {
    const uriOf = (path: string): URI => URI.fromFilePath(path);
    return {
      exists: path => this.fileService.exists(uriOf(path)),
      mkdir: async path => {
        await this.fileService.createFolder(uriOf(path));
      },
      writeFile: async (path, data) => {
        await this.fileService.writeFile(uriOf(path), BinaryBuffer.wrap(data));
      },
      readFile: async path => {
        const { value } = await this.fileService.readFile(uriOf(path));
        return value.buffer;
      },
      readDir: async path => {
        const stat = await this.fileService.resolve(uriOf(path));
        return (stat.children ?? []).map(child => ({ name: child.name, isDirectory: child.isDirectory }));
      },
      remove: async path => {
        await this.fileService.delete(uriOf(path));
      }
    };
  }

  reloadFileTree(): void {
    this.treeReloadEmitter.fire();
  }
}
