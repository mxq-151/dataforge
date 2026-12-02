import * as React from '@theia/core/shared/react';
import { injectable, postConstruct } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { codicon } from '@theia/core/lib/browser/widgets/widget';
import { DataforgeModuleHost } from './dataforge-module-host';
import ModelingWorkspace from './dataforge/views/ontology-modeling/ModelingWorkspace';

/**
 * 「本体建模」一级模块（Theia 主区 widget）。
 *
 * 页面内部左侧是智能体对话框，右侧是业务建模结果（画布 + 检查器）。
 * Agent 调用与批次编排都在 views/ontology-modeling 与 services/ontologyModelingAgent 里完成。
 */
@injectable()
export class OntologyModelingWidget extends ReactWidget {
  static readonly ID = 'dataforge.widget.ontology-modeling.view';

  constructor() {
    super();
    this.id = OntologyModelingWidget.ID;
    this.title.label = '本体建模';
    this.title.caption = '本体建模 · 智能体驱动业务模型';
    this.title.iconClass = codicon('type-hierarchy');
    this.title.closable = false;
    this.addClass('df-widget');
    this.addClass('df-widget--ontology-modeling');
  }

  @postConstruct()
  protected init(): void {
    this.update();
  }

  protected render(): React.ReactNode {
    return (
      <DataforgeModuleHost>
        <ModelingWorkspace />
      </DataforgeModuleHost>
    );
  }
}
