import * as React from '@theia/core/shared/react';
import { injectable, postConstruct } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { codicon, Message } from '@theia/core/lib/browser/widgets/widget';
import { trace } from './dataforge-tab-trace';

// 原样使用 dataforge 的模块入口组件
import DataLineagePanel from './dataforge/views/data-lineage/DataLineagePanel';
import { DataforgeModuleHost } from './dataforge-module-host';
import { CONFIG_CHANGED_EVENT, readConfig } from './dataforge/config';
import { LINEAGE_JUMP_EVENT, takePendingLineageJump } from './dataforge/lineage-jump';

/** 数据血缘模块在 Theia 中的宿主：Marquez 地址来自 dataforge 配置（设置模块维护）。 */
@injectable()
export class DataLineageWidget extends ReactWidget {

    static readonly ID = 'dataforge.widget.lineage.view';

    constructor() {
        super();
        this.id = DataLineageWidget.ID;
        this.title.label = '数据血缘';
        this.title.caption = '数据血缘';
        this.title.iconClass = codicon('git-branch');
        this.title.closable = false;
        this.addClass('df-widget');
        this.addClass('df-widget--lineage');
    }

    @postConstruct()
    protected init(): void {
        this.update();
        window.addEventListener(CONFIG_CHANGED_EVENT, this.onConfigChanged);
        window.addEventListener(LINEAGE_JUMP_EVENT, this.onConfigChanged);
    }

    protected onConfigChanged = (): void => {
        this.update();
    };

    protected onBeforeDetach(msg: Message): void {
        trace('widget.detach', { widgetId: this.id });
        super.onBeforeDetach(msg);
    }

    protected render(): React.ReactNode {
        const config = readConfig();
        return (
            <DataforgeModuleHost>
                <DataLineagePanel marquezApiUrl={config.marquezApiUrl} jumpTarget={takePendingLineageJump()} />
            </DataforgeModuleHost>
        );
    }
}
