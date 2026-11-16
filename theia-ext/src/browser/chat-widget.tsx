import * as React from '@theia/core/shared/react';
import { injectable, inject, postConstruct } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { codicon, Message } from '@theia/core/lib/browser/widgets/widget';
import { DataforgeService } from './dataforge-service';
import { CHAT_WIDGET_ID } from './widget-ids';
import { ChatView } from './views/chat-view';
import { ProjectInfo } from './mock-data';
import { trace } from './dataforge-tab-trace';

/** 智能体对话：左侧 side panel 里的 view widget（活动栏第一个图标） */
@injectable()
export class ChatWidget extends ReactWidget {

    static readonly ID = CHAT_WIDGET_ID;

    @inject(DataforgeService)
    protected readonly service: DataforgeService;

    protected project: ProjectInfo | undefined;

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

    @postConstruct()
    protected init(): void {
        this.toDispose.push(this.service.onDidChangeProject(project => {
            this.project = project;
            this.update();
        }));
        this.project = this.service.selectedProject;
        this.update();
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

    protected render(): React.ReactNode {
        if (!this.project) {
            return (
                <div className='df-chat df-chat--idle'>
                    <div className='df-placeholder'>
                        <div className='df-placeholder__title'>尚未选择项目</div>
                        <div className='df-placeholder__desc'>在主区选择或打开一个项目后，即可开始与开发助手对话。</div>
                    </div>
                </div>
            );
        }
        return (
            <ChatView
                key={this.project.id}
                project={this.project}
                onLog={entry => this.service.appendLog(entry)}
            />
        );
    }
}
