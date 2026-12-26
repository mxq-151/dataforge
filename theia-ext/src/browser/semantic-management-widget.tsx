import * as React from '@theia/core/shared/react';
import { injectable, postConstruct } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { codicon, Message } from '@theia/core/lib/browser/widgets/widget';
import { trace } from './dataforge-tab-trace';

// 原样使用 dataforge 的模块入口组件，目录层级保持 src/views/semantic-management 一致
import SemanticManagementPanel from './dataforge/views/semantic-management/SemanticManagementPanel';

/**
 * 语义管理模块在 Theia 中的宿主：
 * 只负责「外壳」（标题、图标、占满主区），内部渲染完全交给 dataforge 原来的 SemanticManagementPanel。
 */
@injectable()
export class SemanticManagementWidget extends ReactWidget {
  static readonly ID = 'dataforge.widget.semantic-management.view';

  constructor() {
    super();
    this.id = SemanticManagementWidget.ID;
    this.title.label = '语义管理';
    this.title.caption = '语义管理';
    this.title.iconClass = codicon('book');
    this.title.closable = false;
    this.addClass('df-widget');
    this.addClass('df-widget--semantic-management');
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
    return <SemanticManagementPanel />;
  }
}
