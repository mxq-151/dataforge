import * as React from '@theia/core/shared/react';
import { injectable } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { codicon, Message } from '@theia/core/lib/browser/widgets/widget';
import { PlaceholderView } from './views/placeholder-view';
import { trace } from './dataforge-tab-trace';

/** 其余一级入口的占位 widget（活动栏图标 + 侧栏内容） */
@injectable()
export class PlaceholderWidget extends ReactWidget {

    constructor(
        readonly widgetId: string,
        readonly label: string,
        readonly icon: string,
        readonly description: string
    ) {
        super();
        this.id = widgetId;
        this.title.label = label;
        this.title.caption = label;
        this.title.iconClass = codicon(icon);
        this.title.closable = false;
        this.addClass('df-widget');
        this.addClass('df-widget--placeholder');
        this.update();
    }

    protected onActivateRequest(msg: Message): void {
        super.onActivateRequest(msg);
        // 诊断：占位模块只激活左栏 widget，不会调用 DataforgeService 切主区
        trace('trigger.placeholderModule', { widgetId: this.id });
    }

    protected render(): React.ReactNode {
        return <PlaceholderView title={this.label} description={this.description} />;
    }
}
