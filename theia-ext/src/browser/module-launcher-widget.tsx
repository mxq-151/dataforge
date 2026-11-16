import * as React from '@theia/core/shared/react';
import { injectable } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { codicon, Message } from '@theia/core/lib/browser/widgets/widget';
import { DataforgeService } from './dataforge-service';
import { trace } from './dataforge-tab-trace';

/**
 * 活动栏里的“模块入口”图标（纯入口，不承载内容）。
 *
 * Theia 的活动栏项本身是 widget，默认显示在左侧面板；但 dataforge 的业务模块要占满主区。
 * 因此这里只放一个空壳 widget：被激活时把真实模块挂到主区，并让左侧回到开发助手。
 *
 * 注意：实例由 WidgetFactory 用 new 创建，不会走属性注入，所以 service 通过构造函数传入。
 */
@injectable()
export class ModuleLauncherWidget extends ReactWidget {

    constructor(
        readonly service: DataforgeService,
        readonly moduleId: string,
        readonly label: string,
        readonly icon: string
    ) {
        super();
        this.id = moduleId;
        this.title.label = label;
        this.title.caption = label;
        this.title.iconClass = codicon(icon);
        this.title.closable = false;
    }

    protected onActivateRequest(msg: Message): void {
        super.onActivateRequest(msg);
        trace('trigger.moduleLauncher', { moduleId: this.moduleId });
        // 左栏展开与主区替换都由 service 统一处理，这里不再单独 focusChat，
        // 否则会和 openModuleInMain 里的面板操作互相覆盖（曾导致左栏被折叠）。
        void this.service.openModuleInMain(this.moduleId + '.view');
    }

    protected render(): React.ReactNode {
        return <div className='df-module-launcher' />;
    }
}
