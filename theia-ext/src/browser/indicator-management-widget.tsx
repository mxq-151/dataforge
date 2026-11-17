import * as React from '@theia/core/shared/react';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { codicon, Message } from '@theia/core/lib/browser/widgets/widget';
import { trace } from './dataforge-tab-trace';
import { DataforgeService } from './dataforge-service';

// 原样使用 dataforge 的模块入口组件，目录层级保持 src/views/indicator-management 一致
import IndicatorManagementPanel from './dataforge/views/indicator-management/IndicatorManagementPanel';
import { DataforgeModuleHost } from './dataforge-module-host';
import { DataLineageWidget } from './data-lineage-widget';
import { requestLineageJump } from './dataforge/lineage-jump';

/**
 * 指标管理模块在 Theia 中的宿主：
 * 只负责「外壳」（标题、图标、占满主区 + Auth/Toast 上下文），
 * 内部渲染完全交给 dataforge 原来的 IndicatorManagementPanel。
 */
@injectable()
export class IndicatorManagementWidget extends ReactWidget {

    static readonly ID = 'dataforge.widget.indicators.view';

    constructor(@inject(DataforgeService) private readonly dataforge: DataforgeService) {
        super();
        this.id = IndicatorManagementWidget.ID;
        this.title.label = '指标管理';
        this.title.caption = '指标管理';
        this.title.iconClass = codicon('graph');
        this.title.closable = false;
        this.addClass('df-widget');
        this.addClass('df-widget--indicators');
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
                <IndicatorManagementPanel
                    onNavigateToLineage={target => {
                        requestLineageJump({ namespace: target.namespace, datasetName: target.datasetName });
                        void this.dataforge.openModuleInMain(DataLineageWidget.ID);
                    }}
                />
            </DataforgeModuleHost>
        );
    }
}
