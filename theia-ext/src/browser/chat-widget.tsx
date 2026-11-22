import * as React from '@theia/core/shared/react';
import { injectable, inject, postConstruct } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { codicon, Message } from '@theia/core/lib/browser/widgets/widget';
import { URI } from '@theia/core/lib/common/uri';
import { EditorManager } from '@theia/editor/lib/browser/editor-manager';
import { ApplicationShell } from '@theia/core/lib/browser/shell/application-shell';
import { DataforgeService } from './dataforge-service';
import { CHAT_WIDGET_ID } from './widget-ids';
import { ProjectInfo } from './dataforge/types/project';
import type { LogEntry } from './mock-data';
import { trace } from './dataforge-tab-trace';
import { DataforgeModuleHost } from './dataforge-module-host';
import { DataSourceProvider } from './dataforge/contexts/DataSourceContext';
import { AgentChatHost } from './agent-chat-host';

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
    this.update();
  }

  /** 稳定的 onLog 引用，避免 AgentChatHost 的 effect 每次渲染重跑 */
  protected appendLog = (entry: LogEntry): void => {
    this.service.appendLog(entry);
  };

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
          />
        </DataSourceProvider>
      </DataforgeModuleHost>
    );
  }
}
