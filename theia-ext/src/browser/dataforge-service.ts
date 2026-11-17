/**
 * 应用级共享状态：当前项目、页面（page）切换、侧栏/底部面板的显隐。
 *
 * 页面模型：
 * - 页面是比 dock 分组更高一层的显隐单位；
 * - 项目列表页、每个模块页 = 覆盖层页面，各自一个容器；
 * - 开发助手工作页 = 跨区域逻辑页面（左栏对话 + 主区文件浏览器/编辑器 + 底部输出），
 *   切走时整体折叠+覆盖，切回时恢复布局，编辑器实例不销毁。
 */
import { injectable, inject } from '@theia/core/shared/inversify';
import { ApplicationShell } from '@theia/core/lib/browser/shell/application-shell';
import { WidgetManager } from '@theia/core/lib/browser/widget-manager';
import { EditorManager } from '@theia/editor/lib/browser/editor-manager';
import { MessageLoop } from '@theia/core/shared/@lumino/messaging';
import { BoxPanel, Widget } from '@theia/core/shared/@lumino/widgets';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { LogEntry, ProjectInfo } from './mock-data';
import { CHAT_WIDGET_ID, FILE_BROWSER_WIDGET_ID, OUTPUT_WIDGET_ID, PROJECT_LIST_WIDGET_ID } from './widget-ids';
import { TAB_TRACE_ENABLED, shellSnapshot, trace } from './dataforge-tab-trace';
import { readAgentConfig } from './dataforge/services/opencodeLifecycle';
import { buildProjectWorkspaceRoot } from './dataforge/utils/projectWorkspace';
import { ensureProjectLayout, ScaffoldFs } from './dataforge/services/projectScaffold';
import { getApiHost } from './dataforge/api';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { BinaryBuffer } from '@theia/core/lib/common/buffer';
import { URI } from '@theia/core/lib/common/uri';

/** 旧版本会把模块 screen 直接放进主区 dock；启动时清理这些遗留 widget */
const LEGACY_MODULE_SCREEN_IDS = [
    'dataforge.widget.knowledge.view',
    'dataforge.widget.indicators.view',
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

interface WorkspaceViewState {
    leftWidth: number;
    leftExpanded: boolean;
    bottomExpanded: boolean;
    bottomSize: number;
}

/** 底部「执行结果」里正在运行 / 最近一次运行的任务（编译等长耗时动作） */
export interface OutputTaskState {
    id: string;
    /** 展示用标题，例如「编译 Job.scala」 */
    title: string;
    status: 'running' | 'success' | 'error';
    /** 实时输出（Maven 的 stdout / stderr 原样） */
    output: string;
    startedAt: number;
    finishedAt?: number;
    /** 结束后的一行结论（主类、产物 jar、失败原因） */
    detail?: string;
}

/** 单个任务的输出上限：超出后保留尾部，避免长时间构建把内存撑爆 */
const MAX_OUTPUT_TASK_CHARS = 400_000;

@injectable()
export class DataforgeService {

    @inject(ApplicationShell)
    protected readonly shell: ApplicationShell;

    @inject(WidgetManager)
    protected readonly widgetManager: WidgetManager;

    @inject(EditorManager)
    protected readonly editorManager: EditorManager;

    @inject(FileService)
    protected readonly fileService: FileService;

    protected currentProject: ProjectInfo | undefined;

    protected readonly projectChangedEmitter = new Emitter<ProjectInfo | undefined>();
    readonly onDidChangeProject: Event<ProjectInfo | undefined> = this.projectChangedEmitter.event;

    protected readonly logEmitter = new Emitter<LogEntry>();
    readonly onDidAppendLog: Event<LogEntry> = this.logEmitter.event;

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
            const result = await ensureProjectLayout(root, {
                code: project.code,
                name: project.name,
                description: project.description
            }, this.scaffoldFs());
            if (result.createdDirs.length > 0 || result.pomsCreated.length > 0 || result.removedLegacyDirs.length > 0 || result.legacyPomKept) {
                const details = [
                    result.pomsCreated.length > 0 ? `生成 ${result.pomsCreated.map(item => item.slice(root.length + 1)).join('、')}` : '',
                    result.removedLegacyDirs.length > 0 ? `清理旧结构空目录 ${result.removedLegacyDirs.map(item => item.slice(root.length + 1)).join('、')}` : '',
                    result.legacyPomKept ? '保留已有根 pom.xml（需人工迁移到 spark-app/flink-app）' : ''
                ].filter(Boolean);
                this.appendLog({
                    time: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
                    level: result.legacyPomKept ? 'WARN' : 'INFO',
                    text: `[workspace] 已补齐项目目录 ${root}${details.length > 0 ? `（${details.join('；')}）` : ''}`
                });
            }
        } catch (error) {
            // 目录补齐失败不阻断打开项目，但错误必须可见
            console.error('[workspace] 补齐项目目录失败:', error);
            this.appendLog({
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
            mkdir: async path => { await this.fileService.createFolder(uriOf(path)); },
            writeFile: async (path, data) => { await this.fileService.writeFile(uriOf(path), BinaryBuffer.wrap(data)); },
            readDir: async path => {
                const stat = await this.fileService.resolve(uriOf(path));
                return (stat.children ?? []).map(child => ({ name: child.name, isDirectory: child.isDirectory }));
            },
            remove: async path => { await this.fileService.delete(uriOf(path)); }
        };
    }

    reloadFileTree(): void {
        this.treeReloadEmitter.fire();
    }

    get selectedProject(): ProjectInfo | undefined {
        return this.currentProject;
    }

    appendLog(entry: LogEntry): void {
        this.logEmitter.fire(entry);
    }

    // ============================== 执行结果里的运行任务 ==============================

    protected readonly outputTaskEmitter = new Emitter<OutputTaskState | undefined>();
    /** 底部「执行结果」的当前任务变化（编译开始 / 输出追加 / 结束） */
    readonly onDidChangeOutputTask: Event<OutputTaskState | undefined> = this.outputTaskEmitter.event;

    protected outputTaskValue: OutputTaskState | undefined;
    protected outputTaskBuffer = '';
    protected outputTaskTimer: number | undefined;

    get outputTask(): OutputTaskState | undefined {
        return this.outputTaskValue;
    }

    /** 开始一个新任务：清空上一轮输出，底部「执行结果」立即进入运行中状态 */
    startOutputTask(title: string): void {
        if (this.outputTaskTimer !== undefined) {
            window.clearTimeout(this.outputTaskTimer);
            this.outputTaskTimer = undefined;
        }
        this.outputTaskBuffer = '';
        this.outputTaskValue = {
            id: `task-${Date.now()}`,
            title,
            status: 'running',
            output: '',
            startedAt: Date.now()
        };
        this.outputTaskEmitter.fire(this.outputTaskValue);
    }

    /** 追加实时输出：按帧合并，避免每个 chunk 都触发一次整块重绘 */
    appendOutputTask(chunk: string): void {
        if (!this.outputTaskValue || this.outputTaskValue.status !== 'running' || !chunk) {
            return;
        }
        this.outputTaskBuffer += chunk;
        if (this.outputTaskTimer !== undefined) {
            return;
        }
        this.outputTaskTimer = window.setTimeout(() => {
            this.outputTaskTimer = undefined;
            this.flushOutputTask();
        }, 80);
    }

    /** 结束任务：状态、耗时与结论一并落到界面 */
    finishOutputTask(status: 'success' | 'error', detail?: string): void {
        if (this.outputTaskTimer !== undefined) {
            window.clearTimeout(this.outputTaskTimer);
            this.outputTaskTimer = undefined;
            this.flushOutputTask();
        }
        if (!this.outputTaskValue) {
            return;
        }
        this.outputTaskValue = { ...this.outputTaskValue, status, detail, finishedAt: Date.now() };
        this.outputTaskEmitter.fire(this.outputTaskValue);
    }

    /** 清空任务；默认保留运行中的任务（避免丢掉正在滚动的日志），force 用于切项目等场景 */
    clearOutputTask(force = false): void {
        if (!this.outputTaskValue || (!force && this.outputTaskValue.status === 'running')) {
            return;
        }
        if (this.outputTaskTimer !== undefined) {
            window.clearTimeout(this.outputTaskTimer);
            this.outputTaskTimer = undefined;
        }
        this.outputTaskValue = undefined;
        this.outputTaskBuffer = '';
        this.outputTaskEmitter.fire(undefined);
    }

    protected flushOutputTask(): void {
        if (!this.outputTaskValue || !this.outputTaskBuffer) {
            return;
        }
        const merged = this.outputTaskValue.output + this.outputTaskBuffer;
        this.outputTaskBuffer = '';
        this.outputTaskValue = {
            ...this.outputTaskValue,
            output: merged.length > MAX_OUTPUT_TASK_CHARS
                ? merged.slice(merged.length - MAX_OUTPUT_TASK_CHARS)
                : merged
        };
        this.outputTaskEmitter.fire(this.outputTaskValue);
    }

    /** 展开底部「执行结果」并切到该页签，让编译过程直接可见 */
    async revealOutput(): Promise<void> {
        const output = await this.widgetManager.getOrCreateWidget(OUTPUT_WIDGET_ID);
        if (!output.isAttached) {
            await this.shell.addWidget(output, { area: 'bottom' });
        }
        await this.shell.expandPanel('bottom');
        await this.shell.activateWidget(output.id);
    }

    /** 开发助手工作页里的主区 screen（文件浏览器） */
    protected currentScreen: Widget | undefined;

    /** 当前模块页对应的模块 id；为空表示处于开发助手页面 */
    protected activeModuleId: string | undefined;

    get currentModuleId(): string | undefined {
        return this.activeModuleId;
    }

    protected readonly screenWidgetIds: string[] = [FILE_BROWSER_WIDGET_ID];

    /** 已打开的页面（标签条顺序） */
    protected pages: PageDescriptor[] = [];

    /** 当前激活页面 */
    protected activePageId: string | undefined;

    /** 覆盖层页面容器：pageId -> BoxPanel */
    protected readonly pagePanels = new Map<string, BoxPanel>();

    protected pageHost: HTMLDivElement | undefined;
    protected visiblePagePanel: BoxPanel | undefined;
    protected workspaceHeader: HTMLDivElement | undefined;
    protected workspaceHeaderName: HTMLSpanElement | undefined;
    protected workspaceHeaderCode: HTMLSpanElement | undefined;
    protected editorTabSyncInstalled = false;

    /** 开发助手工作页最近一次可见时的左栏/底部状态，用于整页恢复 */
    protected workspaceView: WorkspaceViewState = {
        leftWidth: 390,
        leftExpanded: true,
        bottomExpanded: true,
        bottomSize: 260
    };

    /**
     * latest-wins 的导航令牌：每次用户意图自增一次。
     * 较旧的导航在每个 await 之后检查令牌，发现自己已被新意图取代就停止后续状态写入。
     */
    protected navigationToken = 0;

    protected beginNavigation(): number {
        return ++this.navigationToken;
    }

    protected isCurrentNavigation(token: number): boolean {
        return token === this.navigationToken;
    }

    // ===== 以下均为临时诊断埋点（dataforge-tab-trace），只读状态、不改变导航行为 =====

    protected snap(extra?: Record<string, unknown>): Record<string, unknown> {
        return shellSnapshot(this.shell, {
            activeModuleId: this.activeModuleId,
            activePageId: this.activePageId ?? null,
            openPageIds: this.pages.map(page => page.id),
            currentScreenId: this.currentScreen ? this.currentScreen.id : null,
            currentScreenDisposed: this.currentScreen ? this.currentScreen.isDisposed : null,
            navigationToken: this.navigationToken,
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
        const token = this.beginNavigation();
        trace('page.initialize.enter', this.snap({ token }));
        this.setProject(undefined);
        this.activeModuleId = undefined;

        this.closeIfPresent(OUTPUT_WIDGET_ID);
        this.closeIfPresent(PROJECT_LIST_WIDGET_ID);
        this.closeIfPresent(FILE_BROWSER_WIDGET_ID);
        for (const id of LEGACY_MODULE_SCREEN_IDS) {
            this.closeIfPresent(id);
        }

        this.pages = [];
        this.pagePanels.clear();
        this.activePageId = undefined;
        this.workspaceView = {
            leftWidth: 390,
            leftExpanded: true,
            bottomExpanded: true,
            bottomSize: 260
        };
        this.registerPage(this.projectListPage());
        await this.activatePage(PROJECT_LIST_PAGE_ID, token);
        trace('page.initialize.exit', this.snap({ token }));
        this.traceSettled('page.initialize.settled');
    }

    /**
     * 返回项目列表（根页面）：与原项目一致，清空当前项目；
     * 工作页只隐藏、不销毁编辑器实例，之后重新选项目会重新进入工作页。
     */
    async showProjectList(): Promise<void> {
        this.setProject(undefined);
        this.activeModuleId = undefined;
        this.registerPage(this.projectListPage());
        await this.activatePage(PROJECT_LIST_PAGE_ID);
    }

    /** 打开模块页（每个模块入口 = 一个页面） */
    async openModuleInMain(widgetId: string): Promise<void> {
        const token = this.beginNavigation();
        const moduleId = widgetId.endsWith('.view') ? widgetId.slice(0, -'.view'.length) : widgetId;
        trace('page.openModule.enter', this.snap({ targetWidgetId: widgetId, moduleId, token }));

        const widget = await this.widgetManager.getOrCreateWidget(widgetId);
        if (widget.isDisposed || !this.isCurrentNavigation(token)) {
            trace('page.openModule.superseded', this.snap({ targetWidgetId: widgetId, moduleId, token }));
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
        trace('page.openModule.exit', this.snap({ targetWidgetId: widgetId, moduleId, token }));
        this.traceSettled('page.openModule.settled');
    }

    /** 开发助手入口：有项目 -> 工作页；无项目 -> 项目列表页 */
    async showDevAssistant(): Promise<void> {
        const token = this.beginNavigation();
        trace('page.showDevAssistant.enter', this.snap({ token }));
        if (this.currentProject) {
            this.registerPage(this.workspacePage());
            await this.activatePage(WORKSPACE_PAGE_ID, token);
        } else {
            this.registerPage(this.projectListPage());
            await this.activatePage(PROJECT_LIST_PAGE_ID, token);
        }
        trace('page.showDevAssistant.exit', this.snap({ token }));
    }

    /** 左侧面板回到开发助手（用户手势触发的展开，不改当前页面） */
    async focusChat(): Promise<void> {
        this.activateChatSidebar();
        this.setActivitySelection(undefined);
    }

    /**
     * 用户点击左侧「开发助手」入口时调用。
     * 只由活动栏的真实指针点击驱动（见 DataforgeContribution.installActivityBarNavigation）。
     */
    async onChatActivated(source = 'unknown'): Promise<void> {
        trace('page.onChatActivated.enter', this.snap({ source }));
        const active = this.activePageId ? this.pages.find(page => page.id === this.activePageId) : undefined;
        if (active && active.kind !== 'module') {
            if (active.kind === 'project-list' && this.currentProject) {
                // 项目列表页上点开发助手：进入该项目的工作页
                await this.showDevAssistant();
                return;
            }
            this.setActivitySelection(CHAT_WIDGET_ID);
            trace('page.onChatActivated.devPage', this.snap({ source }));
            return;
        }
        await this.showDevAssistant();
    }

    /** 进入项目工作页：文件浏览器 + 编辑器 + 左栏对话 + 底部输出，整页一起显示 */
    async openProject(project: ProjectInfo): Promise<void> {
        const token = this.beginNavigation();
        trace('page.openProject.enter', this.snap({ projectId: project.id, token }));
        this.setProject(project);
        // 进入/切换项目时清除上一会话的手动目录，加载期间不得残留旧路径
        this.setWorkspaceRoot(undefined);
        this.activeModuleId = undefined;
        // 先把项目根目录解析/补齐好再切页，避免文件浏览器与对话各自异步解析产生竞态
        await this.resolveProjectWorkspace(project);
        if (!this.isCurrentNavigation(token)) {
            trace('page.openProject.superseded', this.snap({ projectId: project.id, token }));
            return;
        }
        this.workspaceView = {
            leftWidth: 390,
            leftExpanded: true,
            bottomExpanded: true,
            bottomSize: this.workspaceView.bottomSize
        };

        // 切项目时保持原行为：清理上一个项目遗留的编辑器
        for (const editor of this.editorManager.all.slice()) {
            editor.close();
        }
        trace('page.openProject.editorsClosed', this.snap({ projectId: project.id, token }));

        const switched = await this.showScreen(FILE_BROWSER_WIDGET_ID, token);
        if (!switched || !this.isCurrentNavigation(token)) {
            trace('page.openProject.superseded', this.snap({ projectId: project.id, token }));
            return;
        }
        this.registerPage(this.workspacePage());
        await this.activatePage(WORKSPACE_PAGE_ID, token);
        trace('page.openProject.exit', this.snap({ projectId: project.id, token }));
        this.traceSettled('page.openProject.settled');
    }

    // ============================== PageManager ==============================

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
        trace('page.registered', this.snap({ pageId: page.id, kind: page.kind }));
        return page;
    }

    protected async activatePage(pageId: string, token = this.beginNavigation()): Promise<void> {
        const page = this.pages.find(candidate => candidate.id === pageId);
        if (!page) {
            trace('page.activate.missing', this.snap({ pageId, token }));
            return;
        }
        trace('page.activate.begin', this.snap({ pageId, kind: page.kind, token }));
        if (this.activePageId && this.activePageId !== pageId) {
            trace('page.deactivate', this.snap({ pageId: this.activePageId, nextPageId: pageId }));
        }

        // 工作页是项目列表的子页面，没有当前项目时回到父页面
        if (page.kind === 'workspace' && !this.currentProject) {
            trace('page.activate.noProject', this.snap({ pageId, token }));
            await this.activatePage(PROJECT_LIST_PAGE_ID, token);
            return;
        }

        // 离开工作页：先记录左栏/底部状态，再整页折叠并交给页面覆盖层遮住主区
        if (this.activePageId === WORKSPACE_PAGE_ID && pageId !== WORKSPACE_PAGE_ID) {
            this.captureWorkspaceView();
        }

        if (page.kind === 'workspace') {
            this.hidePageHost();
            this.activePageId = pageId;
            this.activeModuleId = undefined;
            this.setWorkspaceChromeActive(true);
            await this.restoreWorkspaceView();
            if (!this.isCurrentNavigation(token)) {
                trace('page.activate.superseded', this.snap({ pageId, token }));
                return;
            }
            this.refreshEditorTabBars();
        } else {
            const panel = await this.getPagePanel(page);
            if (!panel || !this.isCurrentNavigation(token)) {
                trace('page.activate.superseded', this.snap({ pageId, token }));
                return;
            }
            this.activePageId = pageId;
            this.activeModuleId = page.kind === 'module' ? page.moduleId : undefined;
            this.showPagePanel(panel);
            this.setWorkspaceChromeActive(false);
            await this.shell.collapsePanel('left');
            await this.shell.collapsePanel('bottom');
        }

        this.setActivitySelection(page.kind === 'module' ? page.moduleId : CHAT_WIDGET_ID);
        trace('page.activated', this.snap({ pageId, kind: page.kind, token }));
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
        trace('page.panel.created', this.snap({ pageId: page.id, widgetId: widget.id }));
        return panel;
    }

    protected showPagePanel(panel: BoxPanel): void {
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

    protected hidePageHost(): void {
        if (this.visiblePagePanel) {
            Widget.detach(this.visiblePagePanel);
            this.visiblePagePanel = undefined;
        }
        if (this.pageHost) {
            this.pageHost.classList.remove('df-visible');
        }
    }

    protected captureWorkspaceView(): void {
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
        trace('page.workspace.capture', this.snap({ workspaceView: this.workspaceView }));
    }

    protected async restoreWorkspaceView(): Promise<void> {
        const state = this.workspaceView;
        this.activateChatSidebar();
        if (state.leftExpanded) {
            this.shell.leftPanelHandler.resize(state.leftWidth);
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
        trace('page.workspace.restored', this.snap({ workspaceView: state }));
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
            void this.showProjectList();
        });
        const name = document.createElement('span');
        name.className = 'df-workspace-header__name';
        const code = document.createElement('span');
        code.className = 'df-workspace-header__code';
        const refresh = document.createElement('button');
        refresh.type = 'button';
        refresh.className = 'df-workspace-header__refresh';
        refresh.title = '重新加载文件树';
        refresh.textContent = '⟳';
        refresh.addEventListener('click', () => this.reloadFileTree());
        header.appendChild(back);
        header.appendChild(name);
        header.appendChild(code);
        header.appendChild(refresh);

        const host = document.createElement('div');
        host.className = 'df-page-host';
        mainContent.appendChild(header);
        mainContent.appendChild(host);
        this.pageHost = host;
        this.workspaceHeader = header;
        this.workspaceHeaderName = name;
        this.workspaceHeaderCode = code;
        this.installEditorTabBarSync();
    }

    /** 只让编辑器分组的原生 tab 条可见；文件浏览器/模块等非编辑器分组保持隐藏 */
    protected installEditorTabBarSync(): void {
        if (this.editorTabSyncInstalled) {
            return;
        }
        this.editorTabSyncInstalled = true;
        this.shell.onDidAddWidget(() => this.refreshEditorTabBars());
        this.shell.onDidChangeCurrentWidget(() => this.refreshEditorTabBars());
        this.shell.mainPanel.layoutModified.connect(() => this.refreshEditorTabBars());
    }

    protected refreshEditorTabBars(): void {
        for (const widget of this.shell.getWidgets('main')) {
            const isEditor = widget.id.startsWith('code-editor-opener:');
            const tab = document.getElementById(`shell-tab-${widget.id}`);
            const bar = tab ? tab.closest('.lm-TabBar') as HTMLElement | null : null;
            if (isEditor) {
                bar?.classList.add('df-editor-tabs');
                widget.node.classList.add('df-editor-with-tabs');
                if (bar) {
                    // 用可见 tab 的高度而不是整条 TabBar 的包围盒：
                    // TabBar 可能包含不可见的附加行，直接用整条高度会把编辑器内容再往下推一截。
                    const tabNode = bar.querySelector('.lm-TabBar-tab') as HTMLElement | null;
                    const height = tabNode
                        ? Math.round(tabNode.getBoundingClientRect().height)
                        : Math.round(bar.getBoundingClientRect().height);
                    if (height > 0) {
                        widget.node.style.setProperty('--df-editor-tabbar-height', `${height}px`);
                    }
                }
            } else {
                bar?.classList.remove('df-editor-tabs');
                widget.node.classList.remove('df-editor-with-tabs');
                widget.node.style.removeProperty('--df-editor-tabbar-height');
            }
        }
    }

    /** 工作页 chrome：顶部 header + 编辑器分组 tab 条；模块/项目列表页完全隐藏 */
    protected setWorkspaceChromeActive(active: boolean): void {
        const mainContent = document.getElementById('theia-main-content-panel');
        mainContent?.classList.toggle('df-workspace-active', active);
        if (this.workspaceHeader) {
            this.workspaceHeader.classList.toggle('df-visible', active && !!this.currentProject);
        }
        if (this.workspaceHeaderName) {
            this.workspaceHeaderName.textContent = this.currentProject ? this.currentProject.name : '';
        }
        if (this.workspaceHeaderCode) {
            this.workspaceHeaderCode.textContent = this.currentProject ? this.currentProject.code : '';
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
    protected activateChatSidebar(): void {
        this.expandLeftNow(CHAT_WIDGET_ID);
        const startedAt = performance.now();
        void this.shell.activateWidget(CHAT_WIDGET_ID).then(() => {
            trace('chat.activationResolved', this.snap({
                elapsedMs: Math.round(performance.now() - startedAt)
            }));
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
            trace('left.activate.mismatch', this.snap({
                requestedWidgetId: widgetId,
                currentTitleId: current ? current.owner.id : null,
                widgetFound: !!widget
            }));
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
    protected setActivitySelection(widgetId: string | undefined): void {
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
    protected async showScreen(widgetId: string, token: number): Promise<boolean> {
        trace('screen.begin', this.snap({ requestedWidgetId: widgetId, token }));
        const widget = await this.widgetManager.getOrCreateWidget(widgetId);
        if (!this.isCurrentNavigation(token)) {
            trace('screen.supersededBeforeAdd', this.snap({ requestedWidgetId: widgetId, token }));
            return false;
        }

        const previous = this.reconcileCurrentScreen();
        trace('screen.widgetReady', this.snap({
            requestedWidgetId: widgetId,
            token,
            sameAsPrevious: previous === widget,
            widgetAttached: widget.isAttached,
            previousAttached: previous ? previous.isAttached : null
        }));

        if (previous === widget && !widget.isDisposed) {
            void this.shell.activateWidget(widget.id);
            trace('screen.sameWidgetActivated', this.snap({ requestedWidgetId: widgetId, token }));
            return true;
        }

        if (previous) {
            await this.shell.addWidget(widget, { area: 'main', ref: previous, mode: 'tab-replace' });
            trace('screen.addedWithReplace', this.snap({
                requestedWidgetId: widgetId,
                token,
                replacedWidgetId: previous.id
            }));
        } else if (!widget.isAttached) {
            await this.shell.addWidget(widget, { area: 'main' });
            trace('screen.addedFresh', this.snap({ requestedWidgetId: widgetId, token }));
        } else {
            void this.shell.activateWidget(widget.id);
            trace('screen.alreadyAttached', this.snap({ requestedWidgetId: widgetId, token }));
        }

        this.currentScreen = widget;
        widget.disposed.connect(() => {
            trace('screen.widgetDisposed', this.snap({ disposedWidgetId: widget.id }));
            if (this.currentScreen === widget) {
                this.currentScreen = undefined;
            }
        });

        void this.shell.activateWidget(widget.id);
        trace('screen.activated', this.snap({ requestedWidgetId: widgetId, token }));
        return this.isCurrentNavigation(token);
    }

    /**
     * 把 currentScreen 与 shell 主区的真实 widgets 对齐：
     * 记录值失效时，优先用主区当前 title 的 owner；再退化为已知 screen 中的一个。
     */
    protected reconcileCurrentScreen(): Widget | undefined {
        const mainWidgets = this.shell.getWidgets('main');
        const usable = (widget: Widget | undefined): widget is Widget => !!widget
            && !widget.isDisposed
            && widget.isAttached
            && mainWidgets.indexOf(widget) !== -1;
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
            const fallback = mainWidgets.slice().reverse().find(widget => this.screenWidgetIds.indexOf(widget.id) !== -1);
            reconciled = usable(fallback) ? fallback : undefined;
        }
        if (reconciled || recordedId) {
            trace('screen.reconciled', this.snap({
                recordedWidgetId: recordedId,
                reconciledWidgetId: reconciled ? reconciled.id : null
            }));
        }
        this.currentScreen = reconciled;
        return reconciled;
    }

    protected setProject(project: ProjectInfo | undefined): void {
        this.currentProject = project;
        if (!project) {
            this.projectWorkspaceRootValue = undefined;
            this.setWorkspaceRoot(undefined);
        }
        this.projectChangedEmitter.fire(project);
    }

    protected closeIfPresent(widgetId: string): void {
        const widget = this.widgetManager.tryGetWidget(widgetId);
        if (widget) {
            widget.close();
        }
    }
}
