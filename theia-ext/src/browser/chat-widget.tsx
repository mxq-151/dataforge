import * as React from '@theia/core/shared/react';
import { injectable, inject, postConstruct } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { codicon, Message } from '@theia/core/lib/browser/widgets/widget';
import { URI } from '@theia/core/lib/common/uri';
import { EditorManager } from '@theia/editor/lib/browser/editor-manager';
import { ApplicationShell } from '@theia/core/lib/browser/shell/application-shell';
import { MessageLoop } from '@theia/core/shared/@lumino/messaging';
import { Widget } from '@theia/core/shared/@lumino/widgets';
import { DataforgeService } from './dataforge-service';
import { CHAT_WIDGET_ID, CHAT_COLLAPSED_LEFT_WIDTH, CHAT_DEFAULT_LEFT_WIDTH } from './widget-ids';
import { ProjectInfo } from './dataforge/types/project';
import type { LogEntry } from './mock-data';
import { trace } from './dataforge-tab-trace';
import { DataforgeModuleHost } from './dataforge-module-host';
import { DataSourceProvider } from './dataforge/contexts/DataSourceContext';
import { AgentChatHost } from './agent-chat-host';

/** 折叠（向左缩进）态 class：豁免 Theia .lm-DockPanel-widget 默认的 min-width: 100px */
const CHAT_COLLAPSED_CLASS = 'df-widget--chat--collapsed';

/** 智能体对话：左侧 side panel 里的 view widget（活动栏第一个图标） */
@injectable()
export class ChatWidget extends ReactWidget {
  static readonly ID = CHAT_WIDGET_ID;

  @inject(DataforgeService)
  protected readonly service: DataforgeService;

  @inject(EditorManager)
  protected readonly editorManager: EditorManager;

  @inject(ApplicationShell)
  protected readonly shell: ApplicationShell;

  protected project: ProjectInfo | undefined;

  /** AIPanel 当前折叠态（onCollapsedChange 回报，含挂载初值） */
  protected chatCollapsed = false;

  /** 折叠前记录的左栏展开宽度，展开时恢复 */
  protected lastExpandedLeftWidth = CHAT_DEFAULT_LEFT_WIDTH;

  /**
   * 上一次渲染使用的对话目录（= 项目根；项目未解析完成时为 undefined）。
   *
   * 用于区分「项目根就绪/变化」和「文件浏览器进了子目录」：
   * 前者需要重渲染（否则会一直停在“正在准备项目目录”），后者与对话无关，必须忽略。
   */
  protected lastChatRoot: string | undefined;

  constructor() {
    super();
    this.id = ChatWidget.ID;
    this.title.label = '开发助手';
    this.title.caption = '开发助手 · 智能体对话';
    this.title.iconClass = codicon('comment-discussion');
    this.title.closable = false;
    this.addClass('df-widget');
    this.addClass('df-widget--chat');
  }

  /** 对话固定工作目录：项目根解析完成才可用（workspaceRoot 仅作就绪信号）。 */
  protected chatWorkingDirectory(): string | undefined {
    return this.service.workspaceRoot ? this.service.projectWorkspaceRoot : undefined;
  }

  @postConstruct()
  protected init(): void {
    this.toDispose.push(
      this.service.onDidChangeProject(project => {
        this.project = project;
        this.update();
      })
    );
    // 文件浏览器进入/收起子目录会触发 workspaceRoot 变化，但对话目录（项目根）没变，
    // 这里只在「对话目录真正变化」时重渲染，浏览操作不会打断对话。
    this.toDispose.push(
      this.service.onDidChangeWorkspaceRoot(() => {
        const root = this.chatWorkingDirectory();
        if (root !== this.lastChatRoot) {
          this.lastChatRoot = root;
          this.update();
        }
      })
    );
    this.project = this.service.selectedProject;
    this.lastChatRoot = this.chatWorkingDirectory();
    // 折叠态下切换左栏视图：切回开发助手重新收窄，切到其他视图恢复展开宽度。
    // 依赖 Theia activate → currentTitle 赋值（同步触发本信号，此时 dockPanel 尚未显示）
    // → refresh() 的顺序：此时 resize 只会写入 lastPanelSize，由 refresh 按它展开。
    // 与 DataforgeContribution 的活动栏监听一致：应用生命周期信号，随应用退出释放。
    this.shell.leftPanelHandler.tabBar.currentChanged.connect((_, args) => {
      if (!this.chatCollapsed) {
        return;
      }
      const currentId = args.currentTitle ? args.currentTitle.owner.id : undefined;
      this.syncLeftPanelMinWidth();
      this.resizeLeftPanel(currentId === CHAT_WIDGET_ID ? CHAT_COLLAPSED_LEFT_WIDTH : this.lastExpandedLeftWidth);
    });
    this.update();
  }

  /** 稳定的 onLog 引用，避免 AgentChatHost 的 effect 每次渲染重跑 */
  protected appendLog = (entry: LogEntry): void => {
    this.service.appendLog(entry);
  };

  /**
   * AIPanel 折叠状态变化（含挂载初值）：
   * 折叠 → 把 Theia 左栏收窄为「活动栏 + 对话窄条」，展开 → 恢复之前的展开宽度。
   * 收窄仅在开发助手是左栏当前视图时执行，避免影响其他侧栏视图；
   * 仅处理「折叠 ↔ 展开」的实际变化，挂载/重渲染时不重置用户调好的宽度。
   */
  protected handleChatCollapsedChange = (collapsed: boolean): void => {
    const wasCollapsed = this.chatCollapsed;
    this.chatCollapsed = collapsed;
    this.service.setChatCollapsed(collapsed);
    // 折叠态在 widget 节点上打标：Theia 的 .lm-DockPanel-widget 默认 min-width: 100px，
    // 不豁免的话左栏内容区最小仍是 100px，28px 窄条右侧会留下约 72px 空白。
    this.node.classList.toggle(CHAT_COLLAPSED_CLASS, collapsed);
    if (collapsed) {
      this.captureLeftPanelWidth();
      if (this.isChatCurrent()) {
        this.syncLeftPanelMinWidth();
        this.resizeLeftPanel(CHAT_COLLAPSED_LEFT_WIDTH);
      }
    } else if (wasCollapsed) {
      this.syncLeftPanelMinWidth();
      this.resizeLeftPanel(this.lastExpandedLeftWidth);
    }
  };

  /**
   * 让 Lumino 按当前折叠 class 重新计算左栏最小宽度约束。
   *
   * DockPanel 的 min-width 来自子 widget 的 computed style，并以内联 min-width 汇总到
   * 侧栏容器；折叠/展开切换 class 后必须同步触发 FitRequest，否则 resize() 仍会被
   * 旧的 min-width（149px = 活动栏 48 + 边框 1 + 对话 100）钳住。
   */
  protected syncLeftPanelMinWidth(): void {
    MessageLoop.sendMessage(this.shell.leftPanelHandler.dockPanel, Widget.Msg.FitRequest);
  }

  /** 开发助手是否为左栏当前视图 */
  protected isChatCurrent(): boolean {
    const current = this.shell.leftPanelHandler.tabBar.currentTitle;
    return !!current && current.owner.id === CHAT_WIDGET_ID;
  }

  /** 记录当前左栏宽度作为展开宽度（低于折叠总宽说明已处于窄条态，忽略） */
  protected captureLeftPanelWidth(): void {
    const left = document.getElementById('theia-left-content-panel');
    const width = left ? Math.round(left.getBoundingClientRect().width) : 0;
    if (width > CHAT_COLLAPSED_LEFT_WIDTH) {
      this.lastExpandedLeftWidth = width;
    }
  }

  protected resizeLeftPanel(width: number): void {
    this.shell.leftPanelHandler.resize(width);
  }

  /**
   * 这里不再驱动主区导航：
   * 程序化 activateWidget(CHAT) 与用户点击活动栏都会走到 onActivateRequest，无法区分，
   * 容易把“打开模块时自己激活左栏”误判成用户要回开发助手。
   * 用户点击改由 DataforgeContribution 监听活动栏的真实指针信号显式驱动。
   */
  protected onActivateRequest(msg: Message): void {
    super.onActivateRequest(msg);
    trace('trigger.chatWidgetActivate');
  }

  /** 打开 AI 提到的文件到主区编辑器（与文件浏览器的打开策略一致） */
  protected openFile = (path: string): void => {
    const uri = new URI(`file://${path}`);
    const editors = this.editorManager.all;
    const currentIsEditor = !!this.shell.currentWidget && editors.indexOf(this.shell.currentWidget as never) !== -1;
    if (editors.length === 0) {
      void this.editorManager.open(uri, { mode: 'activate', widgetOptions: { mode: 'split-right' } });
    } else if (currentIsEditor) {
      void this.editorManager.open(uri, { mode: 'activate' });
    } else {
      void this.shell.activateWidget(editors[0].id);
      window.setTimeout(() => void this.editorManager.open(uri, { mode: 'activate' }), 150);
    }
  };

  protected render(): React.ReactNode {
    if (!this.project) {
      return (
        <div className="df-chat df-chat--idle">
          <div className="df-placeholder">
            <div className="df-placeholder__title">尚未选择项目</div>
            <div className="df-placeholder__desc">在主区选择或打开一个项目后，即可开始与开发助手对话。</div>
          </div>
        </div>
      );
    }
    // 对话固定使用项目工作区根目录：与文件浏览器当前浏览到哪个子目录无关。
    // 这样点击/展开目录既不会重建 opencode client，也不会让正在进行的对话消失。
    const workingDirectory = this.chatWorkingDirectory();
    // 记录本次渲染使用的目录：workspaceRoot 事件据此判断是否需要重渲染
    this.lastChatRoot = workingDirectory;
    if (!workingDirectory) {
      return (
        <div className="df-chat df-chat--idle">
          <div className="df-placeholder">
            <div className="df-placeholder__title">正在准备项目目录</div>
            <div className="df-placeholder__desc">待项目工作目录解析完成后即可开始对话。</div>
          </div>
        </div>
      );
    }
    return (
      <DataforgeModuleHost>
        <DataSourceProvider>
          <AgentChatHost
            key={this.project.id}
            project={this.project}
            workingDirectory={workingDirectory}
            onLog={this.appendLog}
            onOpenFile={this.openFile}
            onCollapsedChange={this.handleChatCollapsedChange}
          />
        </DataSourceProvider>
      </DataforgeModuleHost>
    );
  }
}
