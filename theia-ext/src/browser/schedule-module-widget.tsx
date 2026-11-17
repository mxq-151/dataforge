import * as React from '@theia/core/shared/react';
import { injectable, postConstruct } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { codicon, Message } from '@theia/core/lib/browser/widgets/widget';
import { trace } from './dataforge-tab-trace';

import ScheduleManagementPanel from './dataforge/views/schedule-management/ScheduleManagementPanel';
import { DataforgeModuleHost } from './dataforge-module-host';
import { DolphinSchedulerProvider } from './dataforge/contexts/DolphinSchedulerContext';
import { type OpenCodeConfig } from './dataforge/types/opencode-backend';
import { CONFIG_CHANGED_EVENT, readAgentSettings } from './dataforge/config';
import { readSessionUser } from './dataforge/contexts/AuthContext';

/** 读取设置页保存的配置（统一走 dataforge/config 的配置 store）。 */
function loadSettingsConfig(): OpenCodeConfig {
  return readAgentSettings();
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
    // 设置页保存配置后立即重渲染：调度模块的 API 地址 / Token 来自配置，
    // 不订阅的话要关掉页签重开才生效（DolphinSchedulerProvider 与面板都只读 render 时那一份）。
    window.addEventListener(CONFIG_CHANGED_EVENT, this.onConfigChanged);
    void readSessionUser().then(user => {
      this.username = user?.username;
      this.update();
    });
  }

  protected onConfigChanged = (): void => {
    this.update();
  };

  protected onAfterAttach(msg: Message): void {
    super.onAfterAttach(msg);
    trace('widget.attach', { widgetId: this.id });
  }

  protected onBeforeDetach(msg: Message): void {
    trace('widget.detach', { widgetId: this.id });
    super.onBeforeDetach(msg);
  }

  override dispose(): void {
    window.removeEventListener(CONFIG_CHANGED_EVENT, this.onConfigChanged);
    super.dispose();
  }

  protected render(): React.ReactNode {
    const config = loadSettingsConfig();
    return (
      <DataforgeModuleHost>
        <DolphinSchedulerProvider apiUrl={config.dolphinSchedulerApiUrl} token={config.dolphinSchedulerToken}>
          <ScheduleManagementPanel config={config} username={this.username} />
        </DolphinSchedulerProvider>
      </DataforgeModuleHost>
    );
  }
}
