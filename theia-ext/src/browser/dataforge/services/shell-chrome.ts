/**
 * Theia DOM 与标签条适配：页面覆盖层容器、工作页 header、编辑器 tab 条可见性、
 * 左侧活动栏选中态与主区 screen 切换。
 */
import type { ApplicationShell } from '@theia/core/lib/browser/shell/application-shell';
import type { WidgetManager } from '@theia/core/lib/browser/widget-manager';
import { MessageLoop } from '@theia/core/shared/@lumino/messaging';
import { BoxPanel, Widget } from '@theia/core/shared/@lumino/widgets';
import type { ProjectInfo } from '../types/project';
import { CHAT_WIDGET_ID, FILE_BROWSER_WIDGET_ID, OUTPUT_WIDGET_ID, CHAT_COLLAPSED_LEFT_WIDTH } from '../../widget-ids';
import { isMarkdownDocumentWidgetId } from '../editor/markdown-document-ids';
import { trace } from '../../dataforge-tab-trace';

interface WorkspaceViewState {
  leftWidth: number;
  leftExpanded: boolean;
  bottomExpanded: boolean;
  bottomSize: number;
}

/** 工作页 header 的 Git 徽标信息（由 gitStore 状态统一驱动） */
export interface WorkspaceGitBadge {
  text: string;
  title?: string;
  tone?: 'ok' | 'warn' | 'error' | 'busy';
}

const GIT_BADGE_TONES: Array<NonNullable<WorkspaceGitBadge['tone']>> = ['ok', 'warn', 'error', 'busy'];

/** ShellChrome 需要的宿主能力 */
export interface ShellChromeHost {
  getProject(): ProjectInfo | undefined;
  snap(extra?: Record<string, unknown>): Record<string, unknown>;
  isCurrentNavigation(token: number): boolean;
  /** 开发助手对话面板是否处于折叠（窄条）态 */
  isChatCollapsed(): boolean;
  onBackToProjectList(): void;
  onReloadFileTree(): void;
  /** 点击 header 的 Git 徽标：打开版本管理面板 */
  onOpenGitPanel?: () => void;
}

export class ShellChrome {
  protected pageHost: HTMLDivElement | undefined;
  protected visiblePagePanel: BoxPanel | undefined;
  protected workspaceHeader: HTMLDivElement | undefined;
  protected workspaceHeaderName: HTMLSpanElement | undefined;
  protected workspaceHeaderCode: HTMLSpanElement | undefined;
  protected workspaceHeaderGit: HTMLButtonElement | undefined;
  /** header 尚未创建时先记住徽标，创建后补上 */
  protected pendingGitBadge: WorkspaceGitBadge | undefined;
  protected editorTabSyncInstalled = false;

  /** 开发助手工作页最近一次可见时的左栏/底部状态，用于整页恢复 */
  workspaceView: WorkspaceViewState = {
    leftWidth: 390,
    leftExpanded: true,
    bottomExpanded: true,
    bottomSize: 260
  };

  /** 开发助手工作页里的主区 screen（文件浏览器） */
  currentScreen: Widget | undefined;

  protected readonly screenWidgetIds: string[] = [FILE_BROWSER_WIDGET_ID];

  constructor(
    protected readonly shell: ApplicationShell,
    protected readonly widgetManager: WidgetManager,
    protected readonly host: ShellChromeHost
  ) {}

  captureWorkspaceView(): void {
    const left = document.getElementById('theia-left-content-panel');
    const bottom = document.getElementById('theia-bottom-content-panel');
    const leftWidth = left ? Math.round(left.getBoundingClientRect().width) : 0;
    const bottomHeight = bottom ? Math.round(bottom.getBoundingClientRect().height) : 0;
    this.workspaceView = {
      leftWidth: leftWidth > 60 ? leftWidth : this.workspaceView.leftWidth,
      leftExpanded: leftWidth > 60,
      bottomExpanded: bottomHeight > 30,
      bottomSize: bottomHeight > 30 ? bottomHeight : this.workspaceView.bottomSize
    };
    trace('page.workspace.capture', this.host.snap({ workspaceView: this.workspaceView }));
  }

  async restoreWorkspaceView(): Promise<void> {
    const state = this.workspaceView;
    this.activateChatSidebar();
    if (state.leftExpanded) {
      // 开发助手对话处于折叠（窄条）态时，恢复到窄条宽度而不是页面隐藏前的普通宽度，
      // 否则会出现「宽侧栏 + 28px 窄条」的大片空白
      const leftWidth = this.host.isChatCollapsed() ? CHAT_COLLAPSED_LEFT_WIDTH : state.leftWidth;
      this.shell.leftPanelHandler.resize(leftWidth);
    }

    const output = await this.widgetManager.getOrCreateWidget(OUTPUT_WIDGET_ID);
    if (!output.isAttached) {
      await this.shell.addWidget(output, { area: 'bottom' });
    }
    if (state.bottomExpanded) {
      await this.shell.expandPanel('bottom');
      void this.shell.activateWidget(output.id);
    } else {
      await this.shell.collapsePanel('bottom');
    }
    this.setActivitySelection(undefined);
    trace('page.workspace.restored', this.host.snap({ workspaceView: state }));
  }

  showPagePanel(panel: BoxPanel): void {
    this.ensurePageChrome();
    if (!this.pageHost) {
      return;
    }
    if (this.visiblePagePanel && this.visiblePagePanel !== panel) {
      Widget.detach(this.visiblePagePanel);
    }
    this.pageHost.classList.add('df-visible');
    if (!panel.isAttached) {
      Widget.attach(panel, this.pageHost);
    }
    this.visiblePagePanel = panel;
    MessageLoop.sendMessage(panel, Widget.ResizeMessage.UnknownSize);
  }

  hidePageHost(): void {
    if (this.visiblePagePanel) {
      Widget.detach(this.visiblePagePanel);
      this.visiblePagePanel = undefined;
    }
    if (this.pageHost) {
      this.pageHost.classList.remove('df-visible');
    }
  }

  protected ensurePageChrome(): void {
    if (this.pageHost) {
      return;
    }
    const mainContent = document.getElementById('theia-main-content-panel');
    if (!mainContent) {
      return;
    }
    const header = document.createElement('div');
    header.className = 'df-workspace-header';
    const back = document.createElement('button');
    back.type = 'button';
    back.className = 'df-workspace-header__back';
    back.title = '返回项目列表';
    back.textContent = '←';
    back.addEventListener('click', () => {
      this.host.onBackToProjectList();
    });
    const name = document.createElement('span');
    name.className = 'df-workspace-header__name';
    const code = document.createElement('span');
    code.className = 'df-workspace-header__code';
    const git = document.createElement('button');
    git.type = 'button';
    git.className = 'df-workspace-header__git';
    git.hidden = true;
    git.title = '版本管理';
    git.addEventListener('click', () => this.host.onOpenGitPanel?.());
    const refresh = document.createElement('button');
    refresh.type = 'button';
    refresh.className = 'df-workspace-header__refresh';
    refresh.title = '重新加载文件树';
    refresh.textContent = '⟳';
    refresh.addEventListener('click', () => this.host.onReloadFileTree());
    header.appendChild(back);
    header.appendChild(name);
    header.appendChild(code);
    header.appendChild(git);
    header.appendChild(refresh);

    const host = document.createElement('div');
    host.className = 'df-page-host';
    mainContent.appendChild(header);
    mainContent.appendChild(host);
    this.pageHost = host;
    this.workspaceHeader = header;
    this.workspaceHeaderName = name;
    this.workspaceHeaderCode = code;
    this.workspaceHeaderGit = git;
    if (this.pendingGitBadge) {
      this.applyGitBadge(this.pendingGitBadge);
    }
    this.installEditorTabBarSync();
  }

  /**
   * 设置 header 的 Git 徽标（分支 + ↑n ↓m + ●变更数，或初始化/异常提示）。
   * 传 undefined 隐藏按钮；实际显隐由 gitStore 状态统一驱动，
   * 工作页切换只做「无项目时隐藏」，不覆盖有项目时的 badge。
   */
  setWorkspaceGitBadge(info?: WorkspaceGitBadge): void {
    this.pendingGitBadge = info;
    this.applyGitBadge(info);
  }

  protected applyGitBadge(info?: WorkspaceGitBadge): void {
    const button = this.workspaceHeaderGit;
    if (!button) {
      return;
    }
    for (const tone of GIT_BADGE_TONES) {
      button.classList.remove(`df-workspace-header__git--${tone}`);
    }
    if (!info) {
      button.hidden = true;
      button.textContent = '';
      button.title = '版本管理';
      return;
    }
    button.textContent = info.text;
    button.title = info.title || info.text || '版本管理';
    if (info.tone) {
      button.classList.add(`df-workspace-header__git--${info.tone}`);
    }
    button.hidden = false;
  }

  /**
   * 只让「编辑器 / Markdown 文档」分组的原生 tab 条可见；文件浏览器等整页 screen 分组保持隐藏。
   *
   * Markdown 文档视图也要算作文档标签：它和编辑器同组共存，若按 screen 处理，
   * 打开 md 会把所在分组的 tab 条一起藏掉，文件浏览器的标签就再也点不回去。
   */
  protected installEditorTabBarSync(): void {
    if (this.editorTabSyncInstalled) {
      return;
    }
    this.editorTabSyncInstalled = true;
    this.shell.onDidAddWidget(() => this.refreshEditorTabBars());
    this.shell.onDidChangeCurrentWidget(() => this.refreshEditorTabBars());
    this.shell.mainPanel.layoutModified.connect(() => this.refreshEditorTabBars());
  }

  refreshEditorTabBars(): void {
    const widgets = this.shell.getWidgets('main');
    const barOf = new Map<string, HTMLElement>();
    const documentBars = new Set<HTMLElement>();
    for (const widget of widgets) {
      const tab = document.getElementById(`shell-tab-${widget.id}`);
      const bar = tab ? (tab.closest('.lm-TabBar') as HTMLElement | null) : null;
      if (!bar) {
        continue;
      }
      barOf.set(widget.id, bar);
      if (widget.id.startsWith('code-editor-opener:') || isMarkdownDocumentWidgetId(widget.id)) {
        documentBars.add(bar);
      }
    }

    // 按「分组」而不是按 widget 决定显隐：同一分组里只要有一个文档标签，
    // 整条 tab 条就要可见（否则同组的 screen 也会把 tab 条一起藏掉）
    for (const bar of new Set(barOf.values())) {
      bar.classList.toggle('df-editor-tabs', documentBars.has(bar));
    }

    for (const widget of widgets) {
      const bar = barOf.get(widget.id);
      if (bar && documentBars.has(bar)) {
        widget.node.classList.add('df-editor-with-tabs');
        // 用可见 tab 的高度而不是整条 TabBar 的包围盒：
        // TabBar 可能包含不可见的附加行，直接用整条高度会把内容再往下推一截。
        const tabNode = bar.querySelector('.lm-TabBar-tab') as HTMLElement | null;
        const height = tabNode ? Math.round(tabNode.getBoundingClientRect().height) : Math.round(bar.getBoundingClientRect().height);
        if (height > 0) {
          widget.node.style.setProperty('--df-editor-tabbar-height', `${height}px`);
        }
      } else {
        widget.node.classList.remove('df-editor-with-tabs');
        widget.node.style.removeProperty('--df-editor-tabbar-height');
      }
    }
  }

  /** 工作页 chrome：顶部 header + 编辑器分组 tab 条；模块/项目列表页完全隐藏 */
  setWorkspaceChromeActive(active: boolean): void {
    const project = this.host.getProject();
    const mainContent = document.getElementById('theia-main-content-panel');
    mainContent?.classList.toggle('df-workspace-active', active);
    if (this.workspaceHeader) {
      this.workspaceHeader.classList.toggle('df-visible', active && !!project);
    }
    if (this.workspaceHeaderName) {
      this.workspaceHeaderName.textContent = project ? project.name : '';
    }
    if (this.workspaceHeaderCode) {
      this.workspaceHeaderCode.textContent = project ? project.code : '';
    }
    // Git 徽标显隐由 gitStore 统一驱动；仅在无项目时兜底隐藏，有项目时不覆盖
    if (this.workspaceHeaderGit && !project) {
      this.workspaceHeaderGit.hidden = true;
    }
    this.refreshEditorTabBars();
    if (active) {
      window.requestAnimationFrame(() => this.refreshEditorTabBars());
      window.setTimeout(() => this.refreshEditorTabBars(), 120);
    }
  }

  // ============================== 其它辅助 ==============================

  /**
   * 展开左栏并选中开发助手，然后激活它。
   * 只发起激活、不等待：Theia 的 activateWidget 在目标不接受焦点时会等 2.25s 超时。
   */
  activateChatSidebar(): void {
    this.expandLeftNow(CHAT_WIDGET_ID);
    const startedAt = performance.now();
    void this.shell.activateWidget(CHAT_WIDGET_ID).then(() => {
      trace(
        'chat.activationResolved',
        this.host.snap({
          elapsedMs: Math.round(performance.now() - startedAt)
        })
      );
    });
  }

  /**
   * 展开左侧面板并选中指定 widget。
   * 用 SidePanelHandler 的公开 activate(id) 完成展开 + 选中；
   * 若当前标题已是它但面板仍处于折叠/展开中（expand 不会重复触发 refresh），
   * 调用公开的 refresh() 让面板按当前标题重新展开，而不是把 currentTitle 置空。
   */
  protected expandLeftNow(widgetId: string): void {
    const handler = this.shell.leftPanelHandler;
    const widget = handler.activate(widgetId);
    const current = handler.tabBar.currentTitle;
    const selected = !!current && current.owner.id === widgetId;
    if (!selected) {
      trace(
        'left.activate.mismatch',
        this.host.snap({
          requestedWidgetId: widgetId,
          currentTitleId: current ? current.owner.id : null,
          widgetFound: !!widget
        })
      );
      return;
    }
    if (String(handler.state.expansion) !== 'expanded') {
      handler.refresh();
    }
  }

  /**
   * 活动栏选中态：左栏折叠时 Theia 会清空 tabBar.currentTitle，
   * 但语义要求活动栏继续高亮当前页面所属模块，因此用独立 class 表示。
   */
  setActivitySelection(widgetId: string | undefined): void {
    const tabBarNode = this.shell.leftPanelHandler ? this.shell.leftPanelHandler.tabBar.node : undefined;
    if (!tabBarNode) {
      return;
    }
    const tabs = Array.from(tabBarNode.querySelectorAll<HTMLElement>('.lm-TabBar-tab'));
    for (const tab of tabs) {
      tab.classList.remove('df-activity-active');
    }
    if (!widgetId) {
      trace('activity.selection', { widgetId: null });
      return;
    }
    const targetId = `shell-tab-${widgetId}`;
    const target = tabs.find(tab => tab.id === targetId);
    if (target) {
      target.classList.add('df-activity-active');
    }
    trace('activity.selection', { widgetId, found: !!target });
  }

  /**
   * 开发助手工作页的主区 screen 切换入口（文件浏览器）。
   * ref + tab-replace = 在旧 screen 所在分组内替换并关闭它。
   */
  async showScreen(widgetId: string, token: number): Promise<boolean> {
    trace('screen.begin', this.host.snap({ requestedWidgetId: widgetId, token }));
    const widget = await this.widgetManager.getOrCreateWidget(widgetId);
    if (!this.host.isCurrentNavigation(token)) {
      trace('screen.supersededBeforeAdd', this.host.snap({ requestedWidgetId: widgetId, token }));
      return false;
    }

    const previous = this.reconcileCurrentScreen();
    trace(
      'screen.widgetReady',
      this.host.snap({
        requestedWidgetId: widgetId,
        token,
        sameAsPrevious: previous === widget,
        widgetAttached: widget.isAttached,
        previousAttached: previous ? previous.isAttached : null
      })
    );

    if (previous === widget && !widget.isDisposed) {
      void this.shell.activateWidget(widget.id);
      trace('screen.sameWidgetActivated', this.host.snap({ requestedWidgetId: widgetId, token }));
      return true;
    }

    if (previous) {
      await this.shell.addWidget(widget, { area: 'main', ref: previous, mode: 'tab-replace' });
      trace(
        'screen.addedWithReplace',
        this.host.snap({
          requestedWidgetId: widgetId,
          token,
          replacedWidgetId: previous.id
        })
      );
    } else if (!widget.isAttached) {
      await this.shell.addWidget(widget, { area: 'main' });
      trace('screen.addedFresh', this.host.snap({ requestedWidgetId: widgetId, token }));
    } else {
      void this.shell.activateWidget(widget.id);
      trace('screen.alreadyAttached', this.host.snap({ requestedWidgetId: widgetId, token }));
    }

    this.currentScreen = widget;
    widget.disposed.connect(() => {
      trace('screen.widgetDisposed', this.host.snap({ disposedWidgetId: widget.id }));
      if (this.currentScreen === widget) {
        this.currentScreen = undefined;
      }
    });

    void this.shell.activateWidget(widget.id);
    trace('screen.activated', this.host.snap({ requestedWidgetId: widgetId, token }));
    return this.host.isCurrentNavigation(token);
  }

  /**
   * 把 currentScreen 与 shell 主区的真实 widgets 对齐：
   * 记录值失效时，优先用主区当前 title 的 owner；再退化为已知 screen 中的一个。
   */
  protected reconcileCurrentScreen(): Widget | undefined {
    const mainWidgets = this.shell.getWidgets('main');
    const usable = (widget: Widget | undefined): widget is Widget =>
      !!widget && !widget.isDisposed && widget.isAttached && mainWidgets.indexOf(widget) !== -1;
    const recorded = this.currentScreen;
    const recordedId = recorded ? recorded.id : null;
    if (usable(recorded)) {
      return recorded;
    }
    const currentTitle = this.shell.mainPanel.currentTitle;
    const current = currentTitle ? currentTitle.owner : undefined;
    let reconciled: Widget | undefined;
    if (usable(current)) {
      reconciled = current;
    } else {
      const fallback = mainWidgets
        .slice()
        .reverse()
        .find(widget => this.screenWidgetIds.indexOf(widget.id) !== -1);
      reconciled = usable(fallback) ? fallback : undefined;
    }
    if (reconciled || recordedId) {
      trace(
        'screen.reconciled',
        this.host.snap({
          recordedWidgetId: recordedId,
          reconciledWidgetId: reconciled ? reconciled.id : null
        })
      );
    }
    this.currentScreen = reconciled;
    return reconciled;
  }

  closeIfPresent(widgetId: string): void {
    const widget = this.widgetManager.tryGetWidget(widgetId);
    if (widget) {
      widget.close();
    }
  }
}
