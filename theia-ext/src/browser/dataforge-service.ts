/**
 * 应用级共享状态：当前项目、页面（page）切换、侧栏/底部面板的显隐。
 *
 * 页面模型：
 * - 页面是比 dock 分组更高一层的显隐单位；
 * - 项目列表页、每个模块页 = 覆盖层页面，各自一个容器；
 * - 开发助手工作页 = 跨区域逻辑页面（左栏对话 + 主区文件浏览器/编辑器 + 底部输出），
 *   切走时整体折叠+覆盖，切回时恢复布局，编辑器实例不销毁。
 *
 * 本类只作为组合入口：页面导航、工作区、执行结果任务、Theia DOM/标签条适配
 * 分别由 services 下的四个组件承担，这里只保留当前项目状态并把原有公开成员全部委托过去。
 */
import { injectable, inject } from '@theia/core/shared/inversify';
import { ApplicationShell } from '@theia/core/lib/browser/shell/application-shell';
import { WidgetManager } from '@theia/core/lib/browser/widget-manager';
import { EditorManager } from '@theia/editor/lib/browser/editor-manager';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { LogEntry } from './mock-data';
import { ProjectInfo } from './dataforge/types/project';
import { TAB_TRACE_ENABLED, shellSnapshot, trace } from './dataforge-tab-trace';
import { OutputTaskService, OutputTaskState } from './dataforge/services/output-task-service';
import { WorkspaceService } from './dataforge/services/workspace-service';
import { PageNavigator } from './dataforge/services/page-navigator';
import { ShellChrome } from './dataforge/services/shell-chrome';
import { MarkdownDocumentService } from './dataforge/editor/markdown-document-service';
import { gitStore } from './dataforge/git/git-store';
import { formatGitBadge } from './dataforge/git/git-format';
import { ensureGitPanelMounted } from './dataforge/git/panel-mount';

export type { OutputTaskState } from './dataforge/services/output-task-service';

@injectable()
export class DataforgeService {
  protected currentProject: ProjectInfo | undefined;

  protected readonly projectChangedEmitter = new Emitter<ProjectInfo | undefined>();
  readonly onDidChangeProject: Event<ProjectInfo | undefined> = this.projectChangedEmitter.event;

  protected readonly logEmitter = new Emitter<LogEntry>();
  readonly onDidAppendLog: Event<LogEntry> = this.logEmitter.event;

  protected readonly workspace: WorkspaceService;
  protected readonly outputTasks: OutputTaskService;
  protected readonly chrome: ShellChrome;
  protected readonly pageNavigator: PageNavigator;

  /** 开发助手对话面板折叠态（ChatWidget 回报；ShellChrome 恢复工作页时据此决定左栏宽度） */
  protected chatPanelCollapsed = false;

  constructor(
    @inject(ApplicationShell) protected readonly shell: ApplicationShell,
    @inject(WidgetManager) protected readonly widgetManager: WidgetManager,
    @inject(EditorManager) protected readonly editorManager: EditorManager,
    @inject(FileService) protected readonly fileService: FileService,
    @inject(MarkdownDocumentService) protected readonly markdownDocuments: MarkdownDocumentService
  ) {
    this.workspace = new WorkspaceService(this.fileService);
    this.outputTasks = new OutputTaskService(this.shell, this.widgetManager);
    this.chrome = new ShellChrome(this.shell, this.widgetManager, {
      getProject: () => this.currentProject,
      snap: extra => this.snap(extra),
      isCurrentNavigation: token => this.pageNavigator.isCurrentNavigation(token),
      isChatCollapsed: () => this.chatPanelCollapsed,
      onBackToProjectList: () => {
        void this.showProjectList();
      },
      onReloadFileTree: () => this.reloadFileTree(),
      onOpenGitPanel: () => {
        ensureGitPanelMounted();
        gitStore.openPanel();
      }
    });
    this.pageNavigator = new PageNavigator(this.shell, this.widgetManager, this.editorManager, this.chrome, this.workspace, this.markdownDocuments, {
      getProject: () => this.currentProject,
      setProject: project => this.setProject(project),
      snap: extra => this.snap(extra),
      traceSettled: label => this.traceSettled(label),
      onProjectWorkspaceReady: (projectRoot, projectCode) => {
        // 不阻塞切页：ensure 内部已捕获全部异常（过期响应按 projectRoot 丢弃）
        void gitStore.ensureForProject(projectRoot, projectCode).catch(error => {
          console.warn('[git] 进入项目后初始化仓库失败:', error);
        });
      }
    });

    // git 状态变化 → 同步工作页 header 徽标（无项目 / 无状态时为 undefined 隐藏）
    gitStore.subscribe(() => {
      this.chrome.setWorkspaceGitBadge(formatGitBadge(gitStore.getSnapshot()));
    });
    // 文件树刷新（含返回/重载）→ 防抖刷新 git 状态
    this.workspace.onDidRequestTreeReload(() => {
      gitStore.scheduleRefresh();
    });
    this.chrome.setWorkspaceGitBadge(formatGitBadge(gitStore.getSnapshot()));
  }

  get workspaceRoot(): string | undefined {
    return this.workspace.workspaceRoot;
  }

  get projectWorkspaceRoot(): string | undefined {
    return this.workspace.projectWorkspaceRoot;
  }

  get onDidChangeWorkspaceRoot(): Event<string | undefined> {
    return this.workspace.onDidChangeWorkspaceRoot;
  }

  get onDidRequestTreeReload(): Event<void> {
    return this.workspace.onDidRequestTreeReload;
  }

  /** 切换工作目录（文件浏览器内打开/收起目录时调用）；不负责校验，调用方先确认目录存在且在项目根内 */
  setWorkspaceRoot(root: string | undefined): void {
    this.workspace.setWorkspaceRoot(root);
  }

  /**
   * 解析项目根目录并补齐目录结构。
   * 字段来源：backendHost=getApiHost()，仓库地址=设置页 gitRepoUrl/gitRepoDirName，
   * projectCode=项目列表接口的 projectCode（ProjectInfo.code）。
   */
  async resolveProjectWorkspace(project: ProjectInfo): Promise<string> {
    return this.workspace.resolveProjectWorkspace(project);
  }

  reloadFileTree(): void {
    this.workspace.reloadFileTree();
  }

  get selectedProject(): ProjectInfo | undefined {
    return this.currentProject;
  }

  isChatCollapsed(): boolean {
    return this.chatPanelCollapsed;
  }

  setChatCollapsed(collapsed: boolean): void {
    this.chatPanelCollapsed = collapsed;
  }

  appendLog(entry: LogEntry): void {
    this.logEmitter.fire(entry);
  }

  // ============================== 执行结果里的运行任务 ==============================

  /** 底部「执行结果」的当前任务变化（编译开始 / 输出追加 / 结束） */
  get onDidChangeOutputTask(): Event<OutputTaskState | undefined> {
    return this.outputTasks.onDidChangeOutputTask;
  }

  get outputTask(): OutputTaskState | undefined {
    return this.outputTasks.outputTask;
  }

  /** 开始一个新任务：清空上一轮输出，底部「执行结果」立即进入运行中状态 */
  startOutputTask(title: string): void {
    this.outputTasks.startOutputTask(title);
  }

  /** 追加实时输出：按帧合并，避免每个 chunk 都触发一次整块重绘 */
  appendOutputTask(chunk: string): void {
    this.outputTasks.appendOutputTask(chunk);
  }

  /** 结束任务：状态、耗时与结论一并落到界面 */
  finishOutputTask(status: 'success' | 'error', detail?: string): void {
    this.outputTasks.finishOutputTask(status, detail);
  }

  /** 清空任务；默认保留运行中的任务（避免丢掉正在滚动的日志），force 用于切项目等场景 */
  clearOutputTask(force = false): void {
    this.outputTasks.clearOutputTask(force);
  }

  /** 展开底部「执行结果」并切到该页签，让编译过程直接可见 */
  async revealOutput(): Promise<void> {
    return this.outputTasks.revealOutput();
  }

  /** 当前模块页对应的模块 id；为空表示处于开发助手页面 */
  get currentModuleId(): string | undefined {
    return this.pageNavigator.currentModuleId;
  }

  // ===== 以下均为临时诊断埋点（dataforge-tab-trace），只读状态、不改变导航行为 =====

  protected snap(extra?: Record<string, unknown>): Record<string, unknown> {
    return shellSnapshot(this.shell, {
      activeModuleId: this.pageNavigator.activeModuleId,
      activePageId: this.pageNavigator.activePageId ?? null,
      openPageIds: this.pageNavigator.pages.map(page => page.id),
      currentScreenId: this.chrome.currentScreen ? this.chrome.currentScreen.id : null,
      currentScreenDisposed: this.chrome.currentScreen ? this.chrome.currentScreen.isDisposed : null,
      navigationToken: this.pageNavigator.navigationToken,
      ...extra
    });
  }

  /** 导航返回后，按多个时间点补拍快照，观察 shell 的异步收敛过程 */
  protected traceSettled(label: string): void {
    if (!TAB_TRACE_ENABLED) {
      return;
    }
    for (const delay of [0, 60, 300, 1200]) {
      window.setTimeout(() => trace(label, this.snap({ delay })), delay);
    }
  }

  // ============================== 页面切换入口 ==============================

  /** 启动初始化：清掉旧布局恢复出来的 dock screen，打开项目列表页 */
  async initializeProjectList(): Promise<void> {
    return this.pageNavigator.initializeProjectList();
  }

  /**
   * 返回项目列表（根页面）：与原项目一致，清空当前项目；
   * 工作页只隐藏、不销毁编辑器实例，之后重新选项目会重新进入工作页。
   */
  async showProjectList(): Promise<void> {
    return this.pageNavigator.showProjectList();
  }

  /** 打开模块页（每个模块入口 = 一个页面） */
  async openModuleInMain(widgetId: string): Promise<void> {
    return this.pageNavigator.openModuleInMain(widgetId);
  }

  /** 开发助手入口：有项目 -> 工作页；无项目 -> 项目列表页 */
  async showDevAssistant(): Promise<void> {
    return this.pageNavigator.showDevAssistant();
  }

  /** 左侧面板回到开发助手（用户手势触发的展开，不改当前页面） */
  async focusChat(): Promise<void> {
    return this.pageNavigator.focusChat();
  }

  /**
   * 用户点击左侧「开发助手」入口时调用。
   * 只由活动栏的真实指针点击驱动（见 DataforgeContribution.installActivityBarNavigation）。
   */
  async onChatActivated(source = 'unknown'): Promise<void> {
    return this.pageNavigator.onChatActivated(source);
  }

  /** 进入项目工作页：文件浏览器 + 编辑器 + 左栏对话 + 底部输出，整页一起显示 */
  async openProject(project: ProjectInfo): Promise<void> {
    return this.pageNavigator.openProject(project);
  }

  protected setProject(project: ProjectInfo | undefined): void {
    const previousCode = this.currentProject?.code;
    this.currentProject = project;
    if (!project) {
      this.workspace.resetProjectRoot();
      // 返回项目列表：清空 git 状态并关闭面板
      gitStore.reset();
    } else if (previousCode && previousCode !== project.code) {
      // 切换项目时先清空上一项目的 git 状态，避免旧徽标/旧面板残留
      gitStore.reset();
    }
    this.projectChangedEmitter.fire(project);
  }
}
