import * as React from '@theia/core/shared/react';
import { injectable, inject, postConstruct } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { codicon } from '@theia/core/lib/browser/widgets/widget';
import { DataforgeService, OutputTaskState } from './dataforge-service';
import { OUTPUT_WIDGET_ID } from './widget-ids';
import { OutputView } from './views/output-view';
import { LogEntry, ProjectInfo } from './mock-data';

/** 执行结果：Theia 原生 bottom panel 里的 widget */
@injectable()
export class OutputWidget extends ReactWidget {

    static readonly ID = OUTPUT_WIDGET_ID;

    @inject(DataforgeService)
    protected readonly service: DataforgeService;

    protected project: ProjectInfo | undefined;
    protected logs: LogEntry[] = [];
    protected task: OutputTaskState | undefined;

    constructor() {
        super();
        this.id = OutputWidget.ID;
        this.title.label = '执行结果';
        this.title.caption = '执行结果 / 编译与运行输出';
        this.title.iconClass = codicon('output');
        this.title.closable = false;
        this.addClass('df-widget');
        this.addClass('df-widget--output');
    }

    @postConstruct()
    protected init(): void {
        this.toDispose.push(this.service.onDidChangeProject(project => {
            this.project = project;
            this.logs = [];
            // 编译任务属于上一个项目，切项目时一并清掉
            this.service.clearOutputTask(true);
            this.task = undefined;
            this.update();
        }));
        this.toDispose.push(this.service.onDidAppendLog(entry => {
            this.logs = [...this.logs, entry];
            this.update();
        }));
        // 编译等长耗时任务的实时输出：直接驱动面板刷新，不需要用户手动切页签
        this.toDispose.push(this.service.onDidChangeOutputTask(task => {
            this.task = task;
            this.update();
        }));

        this.project = this.service.selectedProject;
        this.task = this.service.outputTask;
        this.logs = [];
        this.update();
    }

    protected render(): React.ReactNode {
        return (
            <OutputView
                project={this.project}
                logs={this.logs}
                task={this.task}
                onClear={() => {
                    this.logs = [];
                    this.service.clearOutputTask();
                    this.update();
                }}
            />
        );
    }
}
