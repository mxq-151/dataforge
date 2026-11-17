import * as React from '@theia/core/shared/react';
import { injectable, postConstruct } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { codicon, Message } from '@theia/core/lib/browser/widgets/widget';
import { trace } from './dataforge-tab-trace';

// 原样使用 dataforge 的模块入口组件，目录层级保持 src/views/data-integration 一致
import DataIntegrationPanel from './dataforge/views/data-integration/DataIntegrationPanel';
import { DataforgeModuleHost } from './dataforge-module-host';

/** 数据集成模块在 Theia 中的宿主：外壳归 Theia，内容复用 dataforge 原模块。 */
@injectable()
export class DataIntegrationWidget extends ReactWidget {

    static readonly ID = 'dataforge.widget.integration.view';

    constructor() {
        super();
        this.id = DataIntegrationWidget.ID;
        this.title.label = '数据集成';
        this.title.caption = '数据集成';
        this.title.iconClass = codicon('plug');
        this.title.closable = false;
        this.addClass('df-widget');
        this.addClass('df-widget--integration');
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
                <DataIntegrationPanel />
            </DataforgeModuleHost>
        );
    }
}
