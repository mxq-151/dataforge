import * as React from '@theia/core/shared/react';
import { injectable, postConstruct } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { codicon, Message } from '@theia/core/lib/browser/widgets/widget';
import { trace } from './dataforge-tab-trace';

import { SettingsViewHost } from './dataforge/views/settings/settings-view-host';
import { DataforgeModuleHost } from './dataforge-module-host';

/** 设置模块在 Theia 中的宿主。 */
@injectable()
export class SettingsModuleWidget extends ReactWidget {

    static readonly ID = 'dataforge.widget.settings.view';

    constructor() {
        super();
        this.id = SettingsModuleWidget.ID;
        this.title.label = '设置';
        this.title.caption = '设置';
        this.title.iconClass = codicon('settings-gear');
        this.title.closable = false;
        this.addClass('df-widget');
        this.addClass('df-widget--settings');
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
                <SettingsViewHost />
            </DataforgeModuleHost>
        );
    }
}
