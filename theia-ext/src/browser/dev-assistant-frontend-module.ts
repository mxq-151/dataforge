import { ContainerModule } from '@theia/core/shared/inversify';
import { WidgetFactory } from '@theia/core/lib/browser/widget-manager';
import { CommandContribution } from '@theia/core/lib/common/command';
import { MenuContribution } from '@theia/core/lib/common/menu';
import { FrontendApplicationContribution } from '@theia/core/lib/browser/frontend-application-contribution';

import { DataforgeService } from './dataforge-service';
import { DataforgeContribution, PLACEHOLDER_DESCRIPTIONS } from './dataforge-contribution';
import { BasicLanguagesContribution } from './basic-languages-contribution';
import { JsonGrammarContribution } from './json-grammar-contribution';
import { LanguageGrammarDefinitionContribution } from '@theia/monaco/lib/browser/textmate';
import { ProjectListWidget } from './project-list-widget';
import { ChatWidget } from './chat-widget';
import { FileBrowserWidget } from './file-browser-widget';
import { OutputWidget } from './output-widget';
import { KnowledgeBaseWidget } from './knowledge-base-widget';
import { IndicatorManagementWidget } from './indicator-management-widget';
import { ModuleLauncherWidget } from './module-launcher-widget';
import { PlaceholderWidget } from './placeholder-widget';
import { SIDE_ENTRIES } from './widget-ids';

import './style/dataforge.css';

export default new ContainerModule(bind => {
    bind(DataforgeService).toSelf().inSingletonScope();

    bind(ProjectListWidget).toSelf();
    bind(WidgetFactory).toDynamicValue(ctx => ({
        id: ProjectListWidget.ID,
        createWidget: () => ctx.container.get(ProjectListWidget)
    })).inSingletonScope();

    bind(ChatWidget).toSelf();
    bind(WidgetFactory).toDynamicValue(ctx => ({
        id: ChatWidget.ID,
        createWidget: () => ctx.container.get(ChatWidget)
    })).inSingletonScope();

    bind(FileBrowserWidget).toSelf();
    bind(WidgetFactory).toDynamicValue(ctx => ({
        id: FileBrowserWidget.ID,
        createWidget: () => ctx.container.get(FileBrowserWidget)
    })).inSingletonScope();

    bind(OutputWidget).toSelf();
    bind(WidgetFactory).toDynamicValue(ctx => ({
        id: OutputWidget.ID,
        createWidget: () => ctx.container.get(OutputWidget)
    })).inSingletonScope();

    // 知识库：真实 dataforge 模块（views/knowledge-base）直接挂到主区
    bind(KnowledgeBaseWidget).toSelf();
    bind(WidgetFactory).toDynamicValue(ctx => ({
        id: KnowledgeBaseWidget.ID,
        createWidget: () => ctx.container.get(KnowledgeBaseWidget)
    })).inSingletonScope();

    // 指标管理：真实 dataforge 模块（views/indicator-management）挂到主区
    bind(IndicatorManagementWidget).toSelf();
    bind(WidgetFactory).toDynamicValue(ctx => ({
        id: IndicatorManagementWidget.ID,
        createWidget: () => ctx.container.get(IndicatorManagementWidget)
    })).inSingletonScope();

    // 其余一级入口：每一个都是一等模块单元。
    // - 左栏只放入口（ModuleLauncherWidget），点击后把对应模块挂到主区；
    // - 真实模块（知识库/指标管理）复用已有 widget；
    // - 其余入口注册一个主区占位 screen（<id>.view），与知识库/指标管理走同一套路由。
    for (const entry of SIDE_ENTRIES.slice(1)) {
        bind(WidgetFactory).toDynamicValue(ctx => ({
            id: entry.id,
            createWidget: () => new ModuleLauncherWidget(ctx.container.get(DataforgeService), entry.id, entry.label, entry.icon)
        })).inSingletonScope();

        if (entry.id === 'dataforge.widget.knowledge' || entry.id === 'dataforge.widget.indicators') {
            continue;
        }
        const screenId = `${entry.id}.view`;
        bind(WidgetFactory).toDynamicValue(() => ({
            id: screenId,
            createWidget: () => new PlaceholderWidget(
                screenId,
                entry.label,
                entry.icon,
                PLACEHOLDER_DESCRIPTIONS[entry.id] ?? '演示占位模块'
            )
        })).inSingletonScope();
    }

    bind(DataforgeContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(DataforgeContribution);
    bind(CommandContribution).toService(DataforgeContribution);
    bind(MenuContribution).toService(DataforgeContribution);

    // 补齐 Monaco basic-languages（xml/js/html/sql/python）的语法着色
    bind(BasicLanguagesContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(BasicLanguagesContribution);

    // JSON 用 VS Code 官方 TextMate 语法着色
    bind(JsonGrammarContribution).toSelf().inSingletonScope();
    bind(LanguageGrammarDefinitionContribution).toService(JsonGrammarContribution);
});
