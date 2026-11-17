import * as React from '@theia/core/shared/react';
import { injectable, postConstruct } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { codicon, Message } from '@theia/core/lib/browser/widgets/widget';
import { trace } from './dataforge-tab-trace';

import ScheduleManagementPanel from './dataforge/views/schedule-management/ScheduleManagementPanel';
import { DataforgeModuleHost } from './dataforge-module-host';
import { DolphinSchedulerProvider } from './dataforge/contexts/DolphinSchedulerContext';
import { DEFAULT_CONFIG, type OpenCodeConfig } from './dataforge/types/opencode-backend';
import { readConfig } from './dataforge/config';
import { readSessionUser } from './dataforge/contexts/AuthContext';

/** 读取设置页保存的配置（与 SettingsViewHost 使用同一个存储键）。 */
function loadSettingsConfig(): OpenCodeConfig {
    try {
        const raw = localStorage.getItem('dataforge_opencode_config');
        const stored: Partial<OpenCodeConfig> = raw ? JSON.parse(raw) : {};
        const cleaned = Object.fromEntries(Object.entries(stored).filter(([, v]) => v !== null));
        const config = { ...DEFAULT_CONFIG, ...cleaned };
        if (!config.marquezApiUrl) {
            config.marquezApiUrl = readConfig().marquezApiUrl;
        }
        return config;
    } catch {
        return { ...DEFAULT_CONFIG };
    }
}

/** 调度管理模块在 Theia 中的宿主。 */
@injectable()
export class ScheduleModuleWidget extends ReactWidget {

    static readonly ID = 'dataforge.widget.schedule.view';

    /** 诊断会话历史按用户隔离，这里需要真实登录名 */
    protected username: string | undefined;

    constructor() {
        super();
        this.id = ScheduleModuleWidget.ID;
        this.title.label = '调度管理';
        this.title.caption = '调度管理';
        this.title.iconClass = codicon('calendar');
        this.title.closable = false;
        this.addClass('df-widget');
        this.addClass('df-widget--schedule');
    }

    @postConstruct()
    protected init(): void {
        this.update();
        void readSessionUser().then(user => {
            this.username = user?.username;
            this.update();
        });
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
        const config = loadSettingsConfig();
        return (
            <DataforgeModuleHost>
                <DolphinSchedulerProvider
                    apiUrl={config.dolphinSchedulerApiUrl}
                    token={config.dolphinSchedulerToken}
                >
                    <ScheduleManagementPanel
                        config={config}
                        username={this.username}
                    />
                </DolphinSchedulerProvider>
            </DataforgeModuleHost>
        );
    }
}
