import * as React from '@theia/core/shared/react';
import { injectable, postConstruct } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { codicon, Message } from '@theia/core/lib/browser/widgets/widget';
import { trace } from './dataforge-tab-trace';

// 原样使用 dataforge 的模块入口组件
import FileBrowserPanel from './dataforge/views/file-browser/FileBrowserPanel';
import { DataforgeModuleHost } from './dataforge-module-host';

/** 文件浏览器模块在 Theia 中的宿主（独立模块页，与工作台内的文件树不是同一个 widget）。 */
@injectable()
export class FileBrowserModuleWidget extends ReactWidget {

    static readonly ID = 'dataforge.widget.files.view';

    constructor() {
        super();
        this.id = FileBrowserModuleWidget.ID;
        this.title.label = '文件浏览器';
        this.title.caption = '文件浏览器';
        this.title.iconClass = codicon('files');
        this.title.closable = false;
        this.addClass('df-widget');
        this.addClass('df-widget--files');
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
                <FileBrowserPanel />
            </DataforgeModuleHost>
        );
    }
}
