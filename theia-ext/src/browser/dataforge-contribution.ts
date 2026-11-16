import { injectable, inject } from '@theia/core/shared/inversify';
import { FrontendApplicationContribution } from '@theia/core/lib/browser/frontend-application-contribution';
import { FrontendApplicationStateService } from '@theia/core/lib/browser/frontend-application-state';
import { ApplicationShell } from '@theia/core/lib/browser/shell/application-shell';
import { WidgetManager } from '@theia/core/lib/browser/widget-manager';
import { CommandContribution, CommandRegistry } from '@theia/core/lib/common/command';
import { MenuContribution, MenuModelRegistry, MenuPath } from '@theia/core/lib/common/menu';
import { MessageService } from '@theia/core/lib/common/message-service';
import { codicon } from '@theia/core/lib/browser/widgets/widget';
import { DataforgeService } from './dataforge-service';
import { detectApiHost } from './dataforge/session';
import { CHAT_WIDGET_ID, SIDE_ENTRIES } from './widget-ids';
import { TAB_TRACE_ENABLED, shellSnapshot, trace } from './dataforge-tab-trace';

export namespace DataforgeCommands {
    export const SHOW_PROJECT_LIST = { id: 'dataforge.projects.show', label: '开发助手: 返回项目列表' };
    export const FOCUS_CHAT = { id: 'dataforge.chat.focus', label: '开发助手: 打开智能体对话' };
    export const USER_PROFILE = { id: 'dataforge.user.profile', label: '个人设置' };
    export const USER_ROLE = { id: 'dataforge.user.role', label: '切换角色' };
    export const USER_LOGOUT = { id: 'dataforge.user.logout', label: '退出登录' };
}

/** 活动栏底部头像菜单 */
const DATAFORGE_USER_MENU: MenuPath = ['dataforge/user'];

const PLACEHOLDER_DESCRIPTIONS: Record<string, string> = {
    'dataforge.widget.data-explore': '基于自然语言的数据探索与取数（演示未接入）。',
    'dataforge.widget.indicators': '指标定义、口径与血缘的统一管理（演示未接入）。',
    'dataforge.widget.integration': '数据集成任务的编排与运行监控（演示未接入）。',
    'dataforge.widget.knowledge': '项目文档与规范知识库检索（演示未接入）。',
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

    async onStart(): Promise<void> {
        await this.shell.initialized;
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
            title: '张一鸣 · 数据开发工程师',
            menuPath: DATAFORGE_USER_MENU,
            order: -100
        });

        // 右栏只有 monaco 自动挂载的 Outline，本演示用不到；关闭它以免右上角多出一条图标栏
        const closeRightWidgets = (): void => {
            for (const widget of this.shell.getWidgets('right')) {
                void widget.close();
            }
        };
        this.shell.onDidAddWidget(widget => {
            if (this.shell.getWidgets('right').indexOf(widget) !== -1) {
                void widget.close();
            }
        });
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
        void Promise.race([
            this.stateService.reachedState('ready'),
            new Promise<void>(resolve => window.setTimeout(resolve, 1000))
        ]).then(() => this.dataforge.initializeProjectList());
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

    protected installActivityBarNavigation(): void {
        // 新手势开始（pointerdown 早于 mousedown）时清空上一次手势的标记
        document.addEventListener('pointerdown', () => {
            this.chatSwitchedInGesture = false;
        }, true);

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
        trace('app.start.shellReady', snap({
            mainWidgetIds: this.shell.getWidgets('main').map(widget => widget.id),
            leftWidgetIds: this.shell.getWidgets('left').map(widget => widget.id),
            layoutKeys
        }));

        this.shell.onDidAddWidget(widget => {
            trace('shell.widgetAdded', snap({
                widgetId: widget.id,
                label: widget.title.label,
                area: this.shell.getAreaFor(widget)
            }));
        });
        this.shell.onDidRemoveWidget(widget => {
            trace('shell.widgetRemoved', snap({
                widgetId: widget.id,
                label: widget.title.label
            }));
        });
        this.shell.onDidChangeCurrentWidget(({ oldValue, newValue }) => {
            trace('shell.currentWidgetChanged', snap({
                from: oldValue ? oldValue.id : null,
                to: newValue ? newValue.id : null
            }));
        });
        this.shell.onDidChangeActiveWidget(({ oldValue, newValue }) => {
            trace('shell.activeWidgetChanged', snap({
                from: oldValue ? oldValue.id : null,
                to: newValue ? newValue.id : null
            }));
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
            trace('shell.left.tabCurrentChanged', snap({
                currentTitle: args.currentTitle ? args.currentTitle.owner.id : null,
                currentIndex: args.currentIndex
            }));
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
            execute: () => this.messages.warn('演示环境：不执行真实退出登录。')
        });
    }

    registerMenus(menus: MenuModelRegistry): void {
        menus.registerMenuAction(DATAFORGE_USER_MENU, {
            commandId: DataforgeCommands.USER_PROFILE.id,
            order: '0'
        });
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
