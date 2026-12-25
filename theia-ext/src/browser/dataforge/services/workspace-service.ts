/**
 * 工作区根目录：当前项目工作区根目录 / 项目根目录、目录解析、文件树刷新事件。
 */
import { Emitter, Event } from '@theia/core/lib/common/event';
import { URI } from '@theia/core/lib/common/uri';
import type { FileService } from '@theia/filesystem/lib/browser/file-service';
import type { ProjectInfo } from '../types/project';
import { readAgentConfig } from './agent-config';
import { buildProjectWorkspaceRoot } from '../utils/projectWorkspace';
import { getApiHost } from '../api';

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

  constructor(protected readonly fileService: FileService) {}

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
   * 解析项目根目录；目录不存在时自动创建（含缺失的父级目录）。
   * 字段来源：backendHost=getApiHost()，仓库地址=设置页 gitRepoUrl/gitRepoDirName，
   * projectCode=项目列表接口的 projectCode（ProjectInfo.code）。
   */
  async resolveProjectWorkspace(project: ProjectInfo): Promise<string> {
    const token = ++this.workspaceResolveToken;
    const config = readAgentConfig();
    const root = await buildProjectWorkspaceRoot(project.code, config.gitRepoUrl, config.gitRepoDirName, getApiHost());
    if (token !== this.workspaceResolveToken) {
      return root;
    }
    await this.ensureProjectDirectory(root);
    if (token !== this.workspaceResolveToken) {
      return root;
    }
    this.projectWorkspaceRootValue = root;
    this.setWorkspaceRoot(root);
    return root;
  }

  /** 项目目录不存在时按缺失的父级逐级创建（FileService.createFolder 内部递归 mkdirp） */
  protected async ensureProjectDirectory(root: string): Promise<void> {
    const uri = URI.fromFilePath(root);
    try {
      if (await this.fileService.exists(uri)) {
        return;
      }
      await this.fileService.createFolder(uri, { fromUserGesture: false });
    } catch (error) {
      // 创建失败不阻断进入项目：文件浏览器会按原样报出目录读取失败，便于定位权限等问题
      console.warn(`[workspace] 自动创建项目目录失败：${root}`, error);
    }
  }

  reloadFileTree(): void {
    this.treeReloadEmitter.fire();
  }
}
