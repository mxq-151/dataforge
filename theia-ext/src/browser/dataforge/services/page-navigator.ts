/**
 * 页面栈 / 页面注册与激活 / 导航入口。
 *
 * 页面模型：
 * - 页面是比 dock 分组更高一层的显隐单位；
 * - 项目列表页、每个模块页 = 覆盖层页面，各自一个容器；
 * - 开发助手工作页 = 跨区域逻辑页面（左栏对话 + 主区文件浏览器/编辑器 + 底部输出），
 *   切走时整体折叠+覆盖，切回时恢复布局，编辑器实例不销毁。
 */
import type { ApplicationShell } from '@theia/core/lib/browser/shell/application-shell';
import type { WidgetManager } from '@theia/core/lib/browser/widget-manager';
import type { EditorManager } from '@theia/editor/lib/browser/editor-manager';
import { BoxPanel } from '@theia/core/shared/@lumino/widgets';
import type { ProjectInfo } from '../types/project';
import { CHAT_WIDGET_ID, FILE_BROWSER_WIDGET_ID, OUTPUT_WIDGET_ID, PROJECT_LIST_WIDGET_ID } from '../../widget-ids';
import { trace } from '../../dataforge-tab-trace';
import type { ShellChrome } from './shell-chrome';
import type { WorkspaceService } from './workspace-service';
import type { MarkdownDocumentService } from '../editor/markdown-document-service';

/** 旧版本会把模块 screen 直接放进主区 dock；启动时清理这些遗留 widget */
const LEGACY_MODULE_SCREEN_IDS = [
  'dataforge.widget.semantic-management.view',
  'dataforge.widget.system.view',
  'dataforge.widget.integration.view',
  'dataforge.widget.lineage.view',
  'dataforge.widget.files.view',
  'dataforge.widget.assets.view',
  'dataforge.widget.settings.view',
  'dataforge.widget.schedule.view',
  'dataforge.widget.data-explore.view'
];

const PROJECT_LIST_PAGE_ID = 'dev.project-list';
const WORKSPACE_PAGE_ID = 'dev.workspace';

type PageKind = 'project-list' | 'workspace' | 'module';

interface PageDescriptor {
  id: string;
  kind: PageKind;
  /** 页面层级：工作页的父页面是项目列表；模块页没有父页面（活动栏一级页面） */
  parentId?: string;
  moduleId?: string;
  widgetId?: string;
}

/** PageNavigator 需要的宿主能力 */
export interface PageNavigatorHost {
  getProject(): ProjectInfo | undefined;
  setProject(project: ProjectInfo | undefined): void;
  snap(extra?: Record<string, unknown>): Record<string, unknown>;
  traceSettled(label: string): void;
  /**
   * 项目根目录解析完成且导航令牌仍有效后触发（不阻塞切页）。
   * 当前用于触发项目 git 仓库 ensure（DataforgeService 内部 catch，不向外抛）。
   */
  onProjectWorkspaceReady?: (projectRoot: string, projectCode: string) => void;
}

export class PageNavigator {
  /** 当前模块页对应的模块 id；为空表示处于开发助手页面 */
  activeModuleId: string | undefined;

  get currentModuleId(): string | undefined {
    return this.activeModuleId;
  }

  /** 已打开的页面（标签条顺序） */
  pages: PageDescriptor[] = [];

  /** 当前激活页面 */
  activePageId: string | undefined;

  /** 覆盖层页面容器：pageId -> BoxPanel */
  protected readonly pagePanels = new Map<string, BoxPanel>();

  /**
   * latest-wins 的导航令牌：每次用户意图自增一次。
   * 较旧的导航在每个 await 之后检查令牌，发现自己已被新意图取代就停止后续状态写入。
   */
  navigationToken = 0;

  constructor(
    protected readonly shell: ApplicationShell,
    protected readonly widgetManager: WidgetManager,
    protected readonly editorManager: EditorManager,
    protected readonly chrome: ShellChrome,
    protected readonly workspace: WorkspaceService,
    protected readonly documents: MarkdownDocumentService,
    protected readonly host: PageNavigatorHost
  ) {}

  beginNavigation(): number {
    return ++this.navigationToken;
  }

  isCurrentNavigation(token: number): boolean {
    return token === this.navigationToken;
  }

  // ============================== 页面切换入口 ==============================

  /** 启动初始化：清掉旧布局恢复出来的 dock screen，打开项目列表页 */
  async initializeProjectList(): Promise<void> {
    const token = this.beginNavigation();
    trace('page.initialize.enter', this.host.snap({ token }));
    this.host.setProject(undefined);
    this.activeModuleId = undefined;

    this.chrome.closeIfPresent(OUTPUT_WIDGET_ID);
    this.chrome.closeIfPresent(PROJECT_LIST_WIDGET_ID);
    this.chrome.closeIfPresent(FILE_BROWSER_WIDGET_ID);
    for (const id of LEGACY_MODULE_SCREEN_IDS) {
      this.chrome.closeIfPresent(id);
    }

    this.pages = [];
    this.pagePanels.clear();
    this.activePageId = undefined;
    this.chrome.workspaceView = {
      leftWidth: 390,
      leftExpanded: true,
      bottomExpanded: true,
      bottomSize: 260
    };
    this.registerPage(this.projectListPage());
    await this.activatePage(PROJECT_LIST_PAGE_ID, token);
    trace('page.initialize.exit', this.host.snap({ token }));
    this.host.traceSettled('page.initialize.settled');
  }

  /**
   * 返回项目列表（根页面）：与原项目一致，清空当前项目；
   * 工作页只隐藏、不销毁编辑器实例，之后重新选项目会重新进入工作页。
   */
  async showProjectList(): Promise<void> {
    this.host.setProject(undefined);
    this.activeModuleId = undefined;
    this.registerPage(this.projectListPage());
    await this.activatePage(PROJECT_LIST_PAGE_ID);
  }

  /** 打开模块页（每个模块入口 = 一个页面） */
  async openModuleInMain(widgetId: string): Promise<void> {
    const token = this.beginNavigation();
    const moduleId = widgetId.endsWith('.view') ? widgetId.slice(0, -'.view'.length) : widgetId;
    trace('page.openModule.enter', this.host.snap({ targetWidgetId: widgetId, moduleId, token }));

    const widget = await this.widgetManager.getOrCreateWidget(widgetId);
    if (widget.isDisposed || !this.isCurrentNavigation(token)) {
      trace('page.openModule.superseded', this.host.snap({ targetWidgetId: widgetId, moduleId, token }));
      return;
    }
    const page: PageDescriptor = {
      id: `module:${moduleId}`,
      kind: 'module',
      moduleId,
      widgetId
    };
    this.registerPage(page);
    await this.activatePage(page.id, token);
    trace('page.openModule.exit', this.host.snap({ targetWidgetId: widgetId, moduleId, token }));
    this.host.traceSettled('page.openModule.settled');
  }

  /** 开发助手入口：有项目 -> 工作页；无项目 -> 项目列表页 */
  async showDevAssistant(): Promise<void> {
    const token = this.beginNavigation();
    trace('page.showDevAssistant.enter', this.host.snap({ token }));
    if (this.host.getProject()) {
      this.registerPage(this.workspacePage());
      await this.activatePage(WORKSPACE_PAGE_ID, token);
    } else {
      this.registerPage(this.projectListPage());
      await this.activatePage(PROJECT_LIST_PAGE_ID, token);
    }
    trace('page.showDevAssistant.exit', this.host.snap({ token }));
  }

  /** 左侧面板回到开发助手（用户手势触发的展开，不改当前页面） */
  async focusChat(): Promise<void> {
    this.chrome.activateChatSidebar();
    this.chrome.setActivitySelection(undefined);
  }

  /**
   * 用户点击左侧「开发助手」入口时调用。
   * 只由活动栏的真实指针点击驱动（见 DataforgeContribution.installActivityBarNavigation）。
   */
  async onChatActivated(source = 'unknown'): Promise<void> {
    trace('page.onChatActivated.enter', this.host.snap({ source }));
    const active = this.activePageId ? this.pages.find(page => page.id === this.activePageId) : undefined;
    if (active && active.kind !== 'module') {
      if (active.kind === 'project-list' && this.host.getProject()) {
        // 项目列表页上点开发助手：进入该项目的工作页
        await this.showDevAssistant();
        return;
      }
      this.chrome.setActivitySelection(CHAT_WIDGET_ID);
      trace('page.onChatActivated.devPage', this.host.snap({ source }));
      return;
    }
    await this.showDevAssistant();
  }

  /** 进入项目工作页：文件浏览器 + 编辑器 + 左栏对话 + 底部输出，整页一起显示 */
  async openProject(project: ProjectInfo): Promise<void> {
    const token = this.beginNavigation();
    trace('page.openProject.enter', this.host.snap({ projectId: project.id, token }));
    this.host.setProject(project);
    // 进入/切换项目时清除上一会话的手动目录，加载期间不得残留旧路径
    this.workspace.setWorkspaceRoot(undefined);
    this.activeModuleId = undefined;
    // 先把项目根目录解析/补齐好再切页，避免文件浏览器与对话各自异步解析产生竞态
    const projectRoot = await this.workspace.resolveProjectWorkspace(project);
    if (!this.isCurrentNavigation(token)) {
      trace('page.openProject.superseded', this.host.snap({ projectId: project.id, token }));
      return;
    }
    // 项目根就绪后异步触发 git 仓库 ensure：不 await、不阻塞切页，异常只记日志
    try {
      this.host.onProjectWorkspaceReady?.(projectRoot, project.code);
    } catch (error) {
      console.warn('[page-navigator] 项目根就绪后回调执行失败:', error);
    }
    this.chrome.workspaceView = {
      leftWidth: 390,
      leftExpanded: true,
      bottomExpanded: true,
      bottomSize: this.chrome.workspaceView.bottomSize
    };

    // 切项目时清理上一个项目遗留的编辑器与文档视图（Markdown 文档不在 EditorManager 里），
    // 并等待关闭完成，避免新项目页面出现后仍挂着上一项目的标签。
    await this.closeProjectDocuments();
    trace('page.openProject.editorsClosed', this.host.snap({ projectId: project.id, token }));

    const switched = await this.chrome.showScreen(FILE_BROWSER_WIDGET_ID, token);
    if (!switched || !this.isCurrentNavigation(token)) {
      trace('page.openProject.superseded', this.host.snap({ projectId: project.id, token }));
      return;
    }
    this.registerPage(this.workspacePage());
    await this.activatePage(WORKSPACE_PAGE_ID, token);
    trace('page.openProject.exit', this.host.snap({ projectId: project.id, token }));
    this.host.traceSettled('page.openProject.settled');
  }

  // ============================== PageManager ==============================

  /** 关闭主区里所有编辑器与 Markdown 文档视图（SaveableService 包装后的 close 是异步的，需要逐个等待） */
  protected async closeProjectDocuments(): Promise<void> {
    const editors = this.editorManager.all.slice();
    for (const editor of editors) {
      try {
        await Promise.resolve(editor.close() as unknown);
      } catch {
        // 单个标签关闭失败不阻断项目切换
      }
    }
    await this.documents.closeAll();
  }

  protected projectListPage(): PageDescriptor {
    return {
      id: PROJECT_LIST_PAGE_ID,
      kind: 'project-list',
      widgetId: PROJECT_LIST_WIDGET_ID
    };
  }

  protected workspacePage(): PageDescriptor {
    return {
      id: WORKSPACE_PAGE_ID,
      kind: 'workspace',
      parentId: PROJECT_LIST_PAGE_ID
    };
  }

  protected registerPage(page: PageDescriptor): PageDescriptor {
    const existing = this.pages.find(candidate => candidate.id === page.id);
    if (existing) {
      return existing;
    }
    this.pages.push(page);
    trace('page.registered', this.host.snap({ pageId: page.id, kind: page.kind }));
    return page;
  }

  protected async activatePage(pageId: string, token = this.beginNavigation()): Promise<void> {
    const page = this.pages.find(candidate => candidate.id === pageId);
    if (!page) {
      trace('page.activate.missing', this.host.snap({ pageId, token }));
      return;
    }
    trace('page.activate.begin', this.host.snap({ pageId, kind: page.kind, token }));
    if (this.activePageId && this.activePageId !== pageId) {
      trace('page.deactivate', this.host.snap({ pageId: this.activePageId, nextPageId: pageId }));
    }

    // 工作页是项目列表的子页面，没有当前项目时回到父页面
    if (page.kind === 'workspace' && !this.host.getProject()) {
      trace('page.activate.noProject', this.host.snap({ pageId, token }));
      await this.activatePage(PROJECT_LIST_PAGE_ID, token);
      return;
    }

    // 离开工作页：先记录左栏/底部状态，再整页折叠并交给页面覆盖层遮住主区
    if (this.activePageId === WORKSPACE_PAGE_ID && pageId !== WORKSPACE_PAGE_ID) {
      this.chrome.captureWorkspaceView();
    }

    if (page.kind === 'workspace') {
      this.chrome.hidePageHost();
      this.activePageId = pageId;
      this.activeModuleId = undefined;
      this.chrome.setWorkspaceChromeActive(true);
      await this.chrome.restoreWorkspaceView();
      if (!this.isCurrentNavigation(token)) {
        trace('page.activate.superseded', this.host.snap({ pageId, token }));
        return;
      }
      this.chrome.refreshEditorTabBars();
    } else {
      const panel = await this.getPagePanel(page);
      if (!panel || !this.isCurrentNavigation(token)) {
        trace('page.activate.superseded', this.host.snap({ pageId, token }));
        return;
      }
      this.activePageId = pageId;
      this.activeModuleId = page.kind === 'module' ? page.moduleId : undefined;
      this.chrome.showPagePanel(panel);
      this.chrome.setWorkspaceChromeActive(false);
      await this.shell.collapsePanel('left');
      await this.shell.collapsePanel('bottom');
    }

    this.chrome.setActivitySelection(page.kind === 'module' ? page.moduleId : CHAT_WIDGET_ID);
    trace('page.activated', this.host.snap({ pageId, kind: page.kind, token }));
  }

  protected async getPagePanel(page: PageDescriptor): Promise<BoxPanel | undefined> {
    const existing = this.pagePanels.get(page.id);
    const existingWidget = existing ? existing.widgets[0] : undefined;
    if (existing && !existing.isDisposed && existingWidget && !existingWidget.isDisposed) {
      return existing;
    }
    if (existing) {
      this.pagePanels.delete(page.id);
      existing.dispose();
    }
    if (!page.widgetId) {
      return undefined;
    }
    const widget = await this.widgetManager.getOrCreateWidget(page.widgetId);
    if (widget.isDisposed) {
      return undefined;
    }
    if (widget.parent && widget.parent.layout) {
      widget.parent.layout.removeWidget(widget);
    }
    const panel = new BoxPanel({ direction: 'top-to-bottom' });
    panel.node.classList.add('df-page-panel');
    panel.addWidget(widget);
    this.pagePanels.set(page.id, panel);
    trace('page.panel.created', this.host.snap({ pageId: page.id, widgetId: widget.id }));
    return panel;
  }
}
