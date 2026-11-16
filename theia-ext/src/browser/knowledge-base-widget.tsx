import * as React from '@theia/core/shared/react';
import { injectable, postConstruct } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { codicon, Message } from '@theia/core/lib/browser/widgets/widget';
import { trace } from './dataforge-tab-trace';

// 原样使用 dataforge 的模块入口组件，目录层级保持 src/views/knowledge-base 一致
import KnowledgeBasePanel from './dataforge/views/knowledge-base/KnowledgeBasePanel';

/**
 * 知识库模块在 Theia 中的宿主：
 * 只负责「外壳」（标题、图标、占满主区），内部渲染完全交给 dataforge 原来的 KnowledgeBasePanel。
 */
@injectable()
export class KnowledgeBaseWidget extends ReactWidget {

    static readonly ID = 'dataforge.widget.knowledge.view';

    constructor() {
        super();
        this.id = KnowledgeBaseWidget.ID;
        this.title.label = '知识库';
        this.title.caption = '知识库';
        this.title.iconClass = codicon('book');
        this.title.closable = false;
        this.addClass('df-widget');
        this.addClass('df-widget--knowledge');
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
        return <KnowledgeBasePanel />;
    }
}
