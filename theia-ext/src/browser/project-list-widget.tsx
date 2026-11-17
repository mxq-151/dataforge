import * as React from '@theia/core/shared/react';
import { injectable, inject, postConstruct } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { codicon, Message } from '@theia/core/lib/browser/widgets/widget';
import { trace } from './dataforge-tab-trace';
import { DataforgeService } from './dataforge-service';
import { PROJECT_LIST_WIDGET_ID } from './widget-ids';
import { ProjectListView } from './views/project-list-view';
import { DataforgeModuleHost } from './dataforge-module-host';
import { ProjectInfo } from './mock-data';

/** 项目列表：占满主区的 ReactWidget（Theia main area widget） */
@injectable()
export class ProjectListWidget extends ReactWidget {

    static readonly ID = PROJECT_LIST_WIDGET_ID;

    @inject(DataforgeService)
    protected readonly service: DataforgeService;

    constructor() {
        super();
        this.id = ProjectListWidget.ID;
        this.title.label = '开发项目';
        this.title.caption = '开发项目列表';
        this.title.iconClass = codicon('project');
        this.title.closable = false;
        this.addClass('df-widget');
        this.addClass('df-widget--projects');
    }

    protected onAfterAttach(msg: Message): void {
        super.onAfterAttach(msg);
        trace('widget.attach', { widgetId: this.id });
    }

    protected onBeforeDetach(msg: Message): void {
        trace('widget.detach', { widgetId: this.id });
        super.onBeforeDetach(msg);
    }

    protected render(): React.ReactNode {
        return (
            <DataforgeModuleHost>
                <ProjectListView onSelect={(project: ProjectInfo) => this.service.openProject(project)} />
            </DataforgeModuleHost>
        );
    }

    @postConstruct()
    protected init(): void {
        this.update();
    }
}
