import * as React from '@theia/core/shared/react';
import { injectable, postConstruct } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { codicon, Message } from '@theia/core/lib/browser/widgets/widget';
import { trace } from './dataforge-tab-trace';

// 原样使用 dataforge 的模块入口组件
import AssetCatalogPanel from './dataforge/views/asset-catalog/AssetCatalogPanel';
import { DataforgeModuleHost } from './dataforge-module-host';

/** 资产管理模块在 Theia 中的宿主。 */
@injectable()
export class AssetCatalogWidget extends ReactWidget {

    static readonly ID = 'dataforge.widget.assets.view';

    constructor() {
        super();
        this.id = AssetCatalogWidget.ID;
        this.title.label = '资产管理';
        this.title.caption = '资产管理';
        this.title.iconClass = codicon('library');
        this.title.closable = false;
        this.addClass('df-widget');
        this.addClass('df-widget--assets');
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
                <AssetCatalogPanel />
            </DataforgeModuleHost>
        );
    }
}
