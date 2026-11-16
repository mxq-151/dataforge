import * as React from '@theia/core/shared/react';
import { injectable, inject, postConstruct } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { codicon } from '@theia/core/lib/browser/widgets/widget';
import { DataforgeService } from './dataforge-service';
import { OUTPUT_WIDGET_ID } from './widget-ids';
import { OutputView } from './views/output-view';
import { initialLogs, LogEntry, ProjectInfo } from './mock-data';

/** 执行结果：Theia 原生 bottom panel 里的 widget */
@injectable()
export class OutputWidget extends ReactWidget {

    static readonly ID = OUTPUT_WIDGET_ID;

    @inject(DataforgeService)
    protected readonly service: DataforgeService;

    protected project: ProjectInfo | undefined;
    protected logs: LogEntry[] = [];

    constructor() {
        super();
        this.id = OutputWidget.ID;
        this.title.label = '执行结果';
        this.title.caption = '执行结果 / 模拟运行日志';
        this.title.iconClass = codicon('output');
        this.title.closable = false;
        this.addClass('df-widget');
        this.addClass('df-widget--output');
    }

    @postConstruct()
    protected init(): void {
        this.toDispose.push(this.service.onDidChangeProject(project => {
            this.project = project;
            this.logs = project ? initialLogs(project) : [];
            this.update();
        }));
        this.toDispose.push(this.service.onDidAppendLog(entry => {
            this.logs = [...this.logs, entry];
            this.update();
        }));

        this.project = this.service.selectedProject;
        this.logs = this.project ? initialLogs(this.project) : [];
        this.update();
    }

    protected render(): React.ReactNode {
        return (
            <OutputView
                project={this.project}
                logs={this.logs}
                onClear={() => {
                    this.logs = [];
                    this.update();
                }}
            />
        );
    }
}
