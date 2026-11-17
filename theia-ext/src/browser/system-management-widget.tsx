import * as React from '@theia/core/shared/react';
import { injectable, postConstruct } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { codicon, Message } from '@theia/core/lib/browser/widgets/widget';
import { trace } from './dataforge-tab-trace';
import SystemManagementPanel from './dataforge/views/system-management/SystemManagementPanel';
import { DataforgeModuleHost } from './dataforge-module-host';

/** 系统管理模块宿主：外壳由 Theia 提供，内容复用 dataforge 原模块。 */
@injectable()
export class SystemManagementWidget extends ReactWidget {

    static readonly ID = 'dataforge.widget.system.view';

    constructor() {
        super();
        this.id = SystemManagementWidget.ID;
        this.title.label = '系统管理';
        this.title.caption = '系统管理';
        this.title.iconClass = codicon('shield');
        this.title.closable = false;
        this.addClass('df-widget');
        this.addClass('df-widget--system');
    }

    @postConstruct()
    protected init(): void {
        this.update();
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
                <SystemManagementPanel />
            </DataforgeModuleHost>
        );
    }
}
