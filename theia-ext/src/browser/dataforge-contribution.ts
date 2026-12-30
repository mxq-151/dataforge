import { injectable, inject } from '@theia/core/shared/inversify';
import { FrontendApplicationContribution } from '@theia/core/lib/browser/frontend-application-contribution';
import { FrontendApplicationStateService } from '@theia/core/lib/browser/frontend-application-state';
import { ApplicationShell } from '@theia/core/lib/browser/shell/application-shell';
import { Widget } from '@theia/core/shared/@lumino/widgets';
import { WidgetManager } from '@theia/core/lib/browser/widget-manager';
import { CommandContribution, CommandRegistry } from '@theia/core/lib/common/command';
import { MenuContribution, MenuModelRegistry, MenuPath } from '@theia/core/lib/common/menu';
import { MessageService } from '@theia/core/lib/common/message-service';
import { PreferenceScope, PreferenceService } from '@theia/core/lib/common/preferences';
import { codicon } from '@theia/core/lib/browser/widgets/widget';
import { DataforgeService } from './dataforge-service';
import { detectApiHost, getAuthToken, setAuthToken } from './dataforge/session';
import { migrateLegacyStorage } from './dataforge/config';
import { readAgentConfig } from './dataforge/services/agent-config';
import { ensureAgentEngine } from './dataforge/agent/client';
import { readSessionUser, notifyAuthChanged, AuthUser } from './dataforge/contexts/AuthContext';
import { installTheiaFsBridge } from './dataforge/bridge/theia-fs-bridge';
import { homeUriToPath } from './dataforge/bridge/path';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { EnvVariablesServer } from '@theia/core/lib/common/env-variables';
import { hideLoginOverlay, showLoginOverlay } from './login-overlay';
import { ConfirmDialog } from '@theia/core/lib/browser/dialogs';
import { CHAT_WIDGET_ID, SIDE_ENTRIES } from './widget-ids';
import { shouldHideActivityView } from './dataforge/shell/activity-views';
import { applyElectronMenuBarPolicy } from './dataforge/shell/menu-bar-policy';
import { TAB_TRACE_ENABLED, shellSnapshot, trace } from './dataforge-tab-trace';
import { installMemoryMonitor } from './dataforge/services/memory-monitor';

export namespace DataforgeCommands {
  export const SHOW_PROJECT_LIST = { id: 'dataforge.projects.show', label: '开发助手: 返回项目列表' };
  export const FOCUS_CHAT = { id: 'dataforge.chat.focus', label: '开发助手: 打开智能体对话' };
  export const USER_PROFILE = { id: 'dataforge.user.profile', label: '个人设置' };
  export const USER_ROLE = { id: 'dataforge.user.role', label: '切换角色' };
  export const USER_LOGOUT = { id: 'dataforge.user.logout', label: '退出登录' };
}

/** 活动栏底部头像菜单 */
const DATAFORGE_USER_MENU: MenuPath = ['dataforge/user'];

/**
 * 活动栏顶部品牌 logo 的菜单路径。
 *
 * Theia 的活动栏（side panel）只给顶部留了 topMenu 区（图标按钮区），没有「插入一张图」的 API，
 * 因此复用 addTopMenu：一项 = 一个 <i class={iconClass}>，图标由 CSS 的 .df-activity-logo 画成
 * PNG 背景（pointer-events: none，只作品牌标识，不响应点击/悬浮）。菜单路径本身不需要注册任何项。
 */
const DATAFORGE_LOGO_MENU: MenuPath = ['dataforge/logo'];

/**
 * 活动栏入口过滤见 `dataforge/shell/activity-views.ts`：
 * Theia 内置视图（资源管理器 / 搜索 / 源代码管理 / 调试 / 扩展 / 测试 / 偏好设置）
 * 与插件贡献的 Metals 视图容器都在那里按 id 排除。
 *
 * 依赖确认：DataForge 的文件浏览使用自研 FileBrowserWidget + Theia FileService/EditorManager，
 * 未引用 NavigatorService、SearchInWorkspaceService、SCM、Debug、VSX、Test 的服务或 widget。
 */

const PLACEHOLDER_DESCRIPTIONS: Record<string, string> = {
  'dataforge.widget.data-explore': '基于自然语言的数据探索与取数（演示未接入）。',
  'dataforge.widget.integration': '数据集成任务的编排与运行监控（演示未接入）。',
  'dataforge.widget.semantic-management': '术语词典与语义发布管理（演示未接入）。',
  'dataforge.widget.files': '跨项目的文件浏览入口（演示未接入）。',
  'dataforge.widget.schedule': '调度任务的提交、回滚与诊断（演示未接入）。',
  'dataforge.widget.lineage': '表级 / 字段级血缘图谱（演示未接入）。',
  'dataforge.widget.assets': '数据资产目录与质量评分（演示未接入）。',
  'dataforge.widget.system': '用户、权限与审计（演示未接入）。',
  'dataforge.widget.settings': '模型、工作目录等配置（演示未接入）。'
};

@injectable()
export class DataforgeContribution implements FrontendApplicationContribution, CommandContribution, MenuContribution {
  @inject(ApplicationShell)
  protected readonly shell: ApplicationShell;

  @inject(WidgetManager)
  protected readonly widgetManager: WidgetManager;

  @inject(DataforgeService)
  protected readonly dataforge: DataforgeService;

  @inject(FrontendApplicationStateService)
  protected readonly stateService: FrontendApplicationStateService;

  @inject(MessageService)
  protected readonly messages: MessageService;

  @inject(FileService)
  protected readonly fileService: FileService;

  @inject(EnvVariablesServer)
  protected readonly envVariables: EnvVariablesServer;

  @inject(PreferenceService)
  protected readonly preferenceService: PreferenceService;

  async onStart(): Promise<void> {
    // 渲染进程内存监控（诊断用）：常态 60s 采样，堆使用率 >=60% 时 10s 高频采样并写日志。
    installMemoryMonitor();
    // 存储收口（一次、无条件、不依赖登录页挂载）：
    // 1) 旧后端地址/血缘地址搬进单一真源并删除旧键；2) 清除旧版「记住密码」写入的明文密码。
    // 必须在 detectApiHost() 之前跑，否则探测会按旧键缺失直接落到默认端口。
    migrateLegacyStorage();
    // 与前端启动并行预热对话引擎：面板挂载时引擎通常已就绪，不再显示等待占位。
    this.prewarmAgentEngine();
    await this.shell.initialized;
    // 给 dataforge 模块的 fs 桥接真实磁盘（替代 localStorage 版 Web FS）
    installTheiaFsBridge(this.fileService);
    await this.installTheiaPathBridge();
    this.installMacTitleBar();
    await this.hideElectronMenuBar();
    this.installActivityBarNavigation();
    this.installTabDiagnostics();
    // 活动栏：每个一级入口一个 side panel widget（图标栏由 SidePanelHandler 的原生 tab bar 渲染）
    let rank = 1;
    for (const entry of SIDE_ENTRIES) {
      const widget = await this.widgetManager.getOrCreateWidget(entry.id);
      await this.shell.addWidget(widget, { area: 'left', rank: rank++ });
    }
    this.shell.leftPanelHandler.addBottomMenu({
      id: 'dataforge-user-avatar',
      iconClass: codicon('account'),
      title: '未登录',
      menuPath: DATAFORGE_USER_MENU,
      order: -100
    });
    this.installActivityBarLogo();

    // 右栏只有 monaco 自动挂载的 Outline，本演示用不到；关闭它以免右上角多出一条图标栏
    const closeRightWidgets = (): void => {
      for (const widget of this.shell.getWidgets('right')) {
        void widget.close();
      }
    };
    this.shell.onDidAddWidget(widget => {
      // 动态出现的内置视图 / 插件视图容器（命令、插件激活、布局恢复）也一并移出活动栏
      if (shouldHideActivityView(widget.id)) {
        window.setTimeout(() => this.hideBuiltinActivityView(widget), 0);
        return;
      }
      if (this.shell.getWidgets('right').indexOf(widget) !== -1) {
        void widget.close();
      }
    });
    this.hideBuiltinActivityViews();
    // 底部「设置齿轮」：Theia bottom menu（settings-menu）。它不属于活动栏 tab，
    // 需要在面板菜单层移除；构建 completion 后再兜底清一次，避免与通用前端贡献的注册顺序竞争。
    this.removeTheiaSettingsMenu();
    window.setTimeout(() => this.removeTheiaSettingsMenu(), 1000);
    closeRightWidgets();

    // 后端端口自适应：启动时探测 8082 / 8083，取第一个可用的写入 localStorage。
    // 全部不可用时给出明确提示（日志在 session.ts 里打印探测明细），避免模块静默空态。
    void detectApiHost().then(result => {
      if (!result.host) {
        this.messages.error(
          '未探测到 dataforge-server（已尝试 http://localhost:8082 与 http://localhost:8083）。' +
            '业务模块的数据将无法加载，请启动后端后重新打开应用。'
        );
      }
    });

    // 注意：不能在 onStart 里 await 'ready'，否则会与前端启动序列互相等待。
    // 这里用「ready 或 1s 兜底」的方式异步打开项目列表，不阻塞启动。
    void Promise.race([this.stateService.reachedState('ready'), new Promise<void>(resolve => window.setTimeout(resolve, 1000))]).then(() =>
      this.bootstrap()
    );
  }

  /**
   * 预热对话引擎（best-effort）。
   *
   * 读取应用内 LLM 配置后提前启动 dsh，让冷启动与前端启动重叠；面板挂载时
   * switchEngine 命中同一配置直接返回，不再显示「正在连接」占位。
   * 未登录（无 token）时不启动；失败也不阻断启动，打开面板时仍走原有连接逻辑。
   */
  protected prewarmAgentEngine(): void {
    void (async () => {
      try {
        if (!(await getAuthToken())) {
          return;
        }
        await ensureAgentEngine(readAgentConfig());
        console.log('[dataforge] 对话引擎预热完成');
      } catch (error) {
        console.warn('[dataforge] 对话引擎预热失败（打开对话时会重试）', error);
      }
    })();
  }

  /**
   * 启动门禁：与原 App.tsx 的 `if (!authenticated) return <LoginPage />` 等价。
   * 有有效会话直接进入项目列表，否则先显示登录覆盖层，登录成功后再初始化。
   */
  protected async bootstrap(): Promise<void> {
    const user = await readSessionUser();
    this.applySessionUi(user);
    if (user) {
      await this.dataforge.initializeProjectList();
      return;
    }
    hideLoginOverlay();
    showLoginOverlay(() => {
      void this.onLoggedIn();
    });
  }

  /** 登录成功：先打开项目列表，再按新会话刷新活动栏入口与用户菜单标题 */
  protected async onLoggedIn(): Promise<void> {
    await this.dataforge.initializeProjectList();
    this.applySessionUi(await readSessionUser());
  }

  // ============================== 会话驱动的全局 UI ==============================

  /** 一级入口 widgetId → 后端菜单权限码（与 types 的 MENU_CODE_MAP 对应） */
  protected static readonly SIDE_ENTRY_MENU_CODES: Record<string, string> = {
    [CHAT_WIDGET_ID]: 'dev_assist',
    'dataforge.widget.data-explore': 'data_explore',
    // 智能问数复用数据探索的一级菜单权限
    'dataforge.widget.ask-data': 'data_explore',
    'dataforge.widget.integration': 'data_integration',
    'dataforge.widget.semantic-management': 'semantic_management',
    'dataforge.widget.files': 'file_browser',
    'dataforge.widget.schedule': 'schedule_management',
    'dataforge.widget.lineage': 'data_lineage',
    'dataforge.widget.assets': 'asset_catalog',
    'dataforge.widget.system': 'system_management',
    'dataforge.widget.settings': 'settings'
  };

  /**
   * 计算当前会话可见的菜单权限码，规则与原 App.tsx / ActivityBar 一致：
   * 未登录或超级管理员 → 全部；无 menuTags → 仅设置；否则按 menuTags 过滤且设置始终可见。
   */
  protected visibleMenuCodes(user: AuthUser | null): string[] {
    const all = Object.values(DataforgeContribution.SIDE_ENTRY_MENU_CODES);
    if (!user || user.isSuperAdmin) {
      return all;
    }
    const tags = user.menuTags ?? [];
    if (tags.length === 0) {
      return ['settings'];
    }
    if (all.every(code => tags.includes(code))) {
      return all;
    }
    const visible = all.filter(code => tags.includes(code));
    if (visible.indexOf('settings') === -1) {
      visible.push('settings');
    }
    return visible;
  }

  /**
   * 把会话状态应用到活动栏：
   * 1. 无权限的一级入口在图标栏隐藏（只隐藏入口，不销毁 widget，切回后状态不变）；
   * 2. 头像菜单的悬浮标题显示当前登录人，未登录时不可点击出菜单内容。
   */
  protected applySessionUi(user: AuthUser | null): void {
    const visible = this.visibleMenuCodes(user);
    for (const entry of SIDE_ENTRIES) {
      const code = DataforgeContribution.SIDE_ENTRY_MENU_CODES[entry.id];
      const tab = document.getElementById(`shell-tab-${entry.id}`);
      tab?.classList.toggle('df-entry-hidden', !!code && visible.indexOf(code) === -1);
    }

    const handler = this.shell.leftPanelHandler;
    this.removeTheiaSettingsMenu();
    handler.removeBottomMenu('dataforge-user-avatar');
    handler.addBottomMenu({
      id: 'dataforge-user-avatar',
      iconClass: codicon('account'),
      title: user ? `${user.realName || user.username} · ${user.roles[0]?.roleName ?? '未分配角色'}` : '未登录',
      menuPath: DATAFORGE_USER_MENU,
      order: -100
    });
    trace('session.ui.applied', {
      user: user ? user.username : null,
      superAdmin: user ? user.isSuperAdmin : false,
      visibleMenuCodes: visible
    });
  }

  /** 把 Theia 内置视图从左侧活动栏移除（启动后先做一次全量清理） */
  protected hideBuiltinActivityViews(): void {
    for (const widget of this.shell.getWidgets('left')) {
      if (shouldHideActivityView(widget.id)) {
        this.hideBuiltinActivityView(widget);
      }
    }
  }

  /** 移除 Theia 底部「设置齿轮」（bottom menu: settings-menu），保留 DataForge 自己的设置入口 */
  protected removeTheiaSettingsMenu(): void {
    this.shell.leftPanelHandler.removeBottomMenu('settings-menu');
  }

  /**
   * 活动栏顶部品牌 logo（应用图标，与安装包图标同源）。
   *
   * 顶部菜单容器是 `flex-direction: column-reverse`（Theia 为底栏向上生长统一写的方向），
   * 因此 order 越大视觉位置越靠上；给一个足够大的 order 保证 logo 永远压在所有顶部菜单之上。
   * 只加一次：先 remove 再 add，避免 HMR / 重复 onStart 造成多次插入。
   */
  protected installActivityBarLogo(): void {
    const handler = this.shell.leftPanelHandler;
    handler.removeTopMenu('dataforge-logo');
    handler.addTopMenu({
      id: 'dataforge-logo',
      iconClass: 'df-activity-logo',
      title: 'DataForge',
      menuPath: DATAFORGE_LOGO_MENU,
      order: 1000
    });
  }

  /**
   * 从左侧 DockPanel 布局中移除内置视图 widget。
   * 走 Lumino 的布局移除（等价于用户关闭该视图），不修改 DOM 样式；
   * 若不在左侧面板（理论上不会发生），退回到 widget.close()。
   */
  protected hideBuiltinActivityView(widget: Widget): void {
    if (widget.isDisposed) {
      return;
    }
    const handler = this.shell.leftPanelHandler as unknown as {
      dockPanel?: { layout?: { removeWidget(widget: Widget): boolean } };
    };
    const layout = handler.dockPanel?.layout;
    if (layout?.removeWidget(widget)) {
      console.log(`[dataforge] 已从活动栏移除 Theia 内置视图: ${widget.id}`);
      return;
    }
    void widget.close();
  }

  /**
   * 用活动栏的真实指针信号驱动「回到开发助手」：
   * - 点击未选中的标签 → tabActivateRequested
   * - 点击已选中的当前标签 → collapseRequested（Theia 默认会先折叠左栏）
   * 程序化 activateWidget(CHAT) 不经过这两个信号，因此不会误触发主区回切。
   *
   * 同一次点击里，mousedown 先发 tabActivateRequested，mouseup 又会因为“点的是当前标签”
   * 发 collapseRequested；用一次手势内的标记区分，刚由这次点击切回开发助手时忽略随之而来的折叠。
   */
  protected chatSwitchedInGesture = false;

  /**
   * dataforge 的路径桥（window.dataforge.homeDir / tempDir）。
   * 原桌面版由 Electron 主进程返回；Theia 里改由后端环境变量服务提供真实值，
   * 避免上层 utils/workspacePath 退回到错误的 /Users/.dataforge 兜底路径。
   */
  protected async installTheiaPathBridge(): Promise<void> {
    try {
      const homeUri = await this.envVariables.getHomeDirUri();
      const home = homeUriToPath(homeUri);
      const tempValue = await this.envVariables.getValue('TMPDIR');
      const temp = tempValue?.value || '/tmp';
      const target = window as unknown as { dataforge?: Record<string, unknown> };
      target.dataforge = {
        ...(target.dataforge ?? {}),
        homeDir: async () => home,
        tempDir: async () => temp
      };
      console.log(`[dataforge] 路径桥已就绪：homeDir=${home} tempDir=${temp}`);
    } catch (error) {
      console.error('[dataforge] 安装路径桥失败（homeDir/tempDir 将不可用）:', error);
    }
  }

  /**
   * macOS 原生标题栏由系统绘制，CSS 改不了它的颜色；这里把 BrowserWindow 切成
   * titleBarStyle: 'hiddenInset'（见 electron-app/package.json），由 DataForge 自绘顶部标题区，
   * 背景取 DataForge 自己的工作区底色变量 --df-bg，与主工作区同源，不引入第三套颜色。
   *
   * Theia 的 Electron 菜单贡献在 macOS 上会隐藏原生 theia-top-panel 并改用系统菜单栏，
   * 因此这里在启动末期重新显示 top 区域，挂一个只负责标题与窗口拖动的 widget；
   * 系统菜单栏与红绿灯按钮保持原生行为。
   */
  protected installMacTitleBar(): void {
    const electron = (window as unknown as { electronTheiaCore?: unknown }).electronTheiaCore;
    if (!electron || !/Macintosh/i.test(navigator.userAgent)) {
      return;
    }
    const install = (): void => {
      this.shell.topPanel.show();
      if (!document.getElementById('df-titlebar')) {
        const titleBar = new Widget();
        titleBar.id = 'df-titlebar';
        titleBar.node.textContent = 'DataForge';
        void this.shell.addWidget(titleBar, { area: 'top' });
      }
      document.body.classList.add('df-macos-titlebar');
    };
    // 等 ElectronMenuContribution 的 hideTopPanel（启动时执行）结束后再接管顶部区域
    void this.stateService.reachedState('ready').then(install);
    window.setTimeout(install, 1500);
  }

  /**
   * 清掉 Windows / Linux 桌面端标题区里的应用菜单栏（File / Edit / Selection ...）。
   *
   * 自定义标题栏（window.titleBarStyle=custom）下 Theia 会把主菜单渲染进 top panel；
   * macOS 走系统菜单栏所以窗口内看不到，Windows / Linux 会一直挂在标题区左侧。
   * 这里以会话级偏好 `window.menuBarVisibility=hidden` 在运行时隐藏（不落盘、优先级最高），
   * Theia 的 ElectronMenuContribution / BrowserMenuBarContribution 收到偏好变更后会同时
   * 隐藏 Lumino 菜单与原生菜单栏，标题文字和窗口控制按钮保持可用。
   */
  protected async hideElectronMenuBar(): Promise<void> {
    const hasElectronBridge = !!(window as unknown as { electronTheiaCore?: unknown }).electronTheiaCore;
    if (!hasElectronBridge) {
      return;
    }
    try {
      // PreferenceServiceImpl 的 providers（含 Session）在 postConstruct 中异步初始化；
      // Electron 下 User/Workspace provider 走远程文件系统，就绪晚于 onStart 时
      // preferenceService.set 会抛 "Unable to write to Session Settings"，
      // 中断整个 DataforgeContribution.onStart，导致界面退化成 Theia 原生界面。
      await this.preferenceService.ready;
      const applied = await applyElectronMenuBarPolicy(
        this.preferenceService,
        PreferenceScope.Session,
        hasElectronBridge,
        navigator.userAgent
      );
      if (applied) {
        console.log('[dataforge] 已隐藏桌面端菜单栏（window.menuBarVisibility=hidden）');
      }
    } catch (error) {
      // 隐藏菜单栏只是外观优化，失败不能阻断活动栏、登录与项目列表等初始化
      console.warn('[dataforge] 隐藏桌面端菜单栏失败（忽略）', error);
    }
  }

  protected installActivityBarNavigation(): void {
    // 新手势开始（pointerdown 早于 mousedown）时清空上一次手势的标记
    document.addEventListener(
      'pointerdown',
      () => {
        this.chatSwitchedInGesture = false;
      },
      true
    );

    const tabBar = this.shell.leftPanelHandler.tabBar;
    tabBar.tabActivateRequested.connect((_, args) => {
      const ownerId = args.title ? args.title.owner.id : undefined;
      trace('trigger.activityBarTab', { ownerId });
      if (ownerId === CHAT_WIDGET_ID) {
        this.chatSwitchedInGesture = true;
        void this.dataforge.onChatActivated('activity-bar-tab');
      }
    });
    tabBar.collapseRequested.connect((_, title) => {
      const ownerId = title.owner.id;
      trace('trigger.activityBarCollapse', { ownerId, switchedInGesture: this.chatSwitchedInGesture });
      if (ownerId !== CHAT_WIDGET_ID) {
        return;
      }
      if (this.chatSwitchedInGesture) {
        // 这次点击已经切回开发助手，mouseup 的默认折叠不应生效
        this.chatSwitchedInGesture = false;
        void this.dataforge.focusChat();
        return;
      }
      void this.dataforge.onChatActivated('activity-bar-current');
    });
  }

  /**
   * 临时诊断：记录 shell 层的 widget/tab 变化，以及启动时被恢复的布局。
   * 只读取状态，不参与任何业务判断；移除本方法即可停止这部分日志。
   */
  protected installTabDiagnostics(): void {
    if (!TAB_TRACE_ENABLED) {
      return;
    }
    const snap = (extra?: Record<string, unknown>): Record<string, unknown> => shellSnapshot(this.shell, extra);

    let layoutKeys: string[] = [];
    try {
      layoutKeys = Object.keys(window.localStorage).filter(key => key.endsWith(':layout'));
    } catch {
      // 忽略：仅诊断信息
    }
    trace(
      'app.start.shellReady',
      snap({
        mainWidgetIds: this.shell.getWidgets('main').map(widget => widget.id),
        leftWidgetIds: this.shell.getWidgets('left').map(widget => widget.id),
        layoutKeys
      })
    );

    this.shell.onDidAddWidget(widget => {
      trace(
        'shell.widgetAdded',
        snap({
          widgetId: widget.id,
          label: widget.title.label,
          area: this.shell.getAreaFor(widget)
        })
      );
    });
    this.shell.onDidRemoveWidget(widget => {
      trace(
        'shell.widgetRemoved',
        snap({
          widgetId: widget.id,
          label: widget.title.label
        })
      );
    });
    this.shell.onDidChangeCurrentWidget(({ oldValue, newValue }) => {
      trace(
        'shell.currentWidgetChanged',
        snap({
          from: oldValue ? oldValue.id : null,
          to: newValue ? newValue.id : null
        })
      );
    });
    this.shell.onDidChangeActiveWidget(({ oldValue, newValue }) => {
      trace(
        'shell.activeWidgetChanged',
        snap({
          from: oldValue ? oldValue.id : null,
          to: newValue ? newValue.id : null
        })
      );
    });

    const mainPanel = this.shell.mainPanel;
    mainPanel.widgetAdded.connect((_, widget) => {
      trace('shell.main.widgetAdded', snap({ widgetId: widget.id }));
    });
    mainPanel.widgetRemoved.connect((_, widget) => {
      trace('shell.main.widgetRemoved', snap({ widgetId: widget.id }));
    });
    mainPanel.widgetActivated.connect((_, widget) => {
      trace('shell.main.widgetActivated', snap({ widgetId: widget.id }));
    });
    mainPanel.onDidChangeCurrent(title => {
      trace('shell.main.currentChanged', snap({ currentTitle: title ? title.owner.id : null }));
    });

    const leftHandler = this.shell.leftPanelHandler;
    leftHandler.tabBar.currentChanged.connect((_, args) => {
      trace(
        'shell.left.tabCurrentChanged',
        snap({
          currentTitle: args.currentTitle ? args.currentTitle.owner.id : null,
          currentIndex: args.currentIndex
        })
      );
    });
    leftHandler.dockPanel.widgetAdded.connect((_, widget) => {
      trace('shell.left.widgetAdded', snap({ widgetId: widget.id }));
    });
    leftHandler.dockPanel.widgetRemoved.connect((_, widget) => {
      trace('shell.left.widgetRemoved', snap({ widgetId: widget.id }));
    });
    leftHandler.dockPanel.widgetActivated.connect((_, widget) => {
      trace('shell.left.widgetActivated', snap({ widgetId: widget.id }));
    });
  }

  registerCommands(commands: CommandRegistry): void {
    commands.registerCommand(DataforgeCommands.SHOW_PROJECT_LIST, {
      execute: () => this.dataforge.showProjectList()
    });
    commands.registerCommand(DataforgeCommands.FOCUS_CHAT, {
      execute: async () => {
        const widget = await this.widgetManager.getOrCreateWidget(CHAT_WIDGET_ID);
        await this.shell.addWidget(widget, { area: 'left', rank: 1 });
        this.shell.expandPanel('left');
        this.shell.activateWidget(widget.id);
      }
    });
    commands.registerCommand(DataforgeCommands.USER_PROFILE, {
      execute: () => this.messages.info('演示环境：个人设置未接入后端。')
    });
    commands.registerCommand(DataforgeCommands.USER_ROLE, {
      execute: () => this.messages.info('演示环境：当前角色为「数据开发工程师」。')
    });
    commands.registerCommand(DataforgeCommands.USER_LOGOUT, {
      execute: async () => {
        // 与原 ActivityBar 一致：退出前弹确认框
        const confirmed = await new ConfirmDialog({
          title: '确认退出',
          msg: '确定要退出登录吗？',
          ok: '退出登录',
          cancel: '取消'
        }).open();
        if (!confirmed) {
          return;
        }
        await setAuthToken(null);
        notifyAuthChanged();
        this.applySessionUi(null);
        await this.dataforge.showProjectList();
        showLoginOverlay(() => {
          void this.onLoggedIn();
        });
      }
    });
  }

  registerMenus(menus: MenuModelRegistry): void {
    menus.registerMenuAction(DATAFORGE_USER_MENU, {
      commandId: DataforgeCommands.USER_ROLE.id,
      order: '1'
    });
    menus.registerMenuAction(DATAFORGE_USER_MENU, {
      commandId: DataforgeCommands.USER_LOGOUT.id,
      order: '2'
    });
  }
}

export { PLACEHOLDER_DESCRIPTIONS };
