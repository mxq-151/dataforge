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
import { OntologyModelingWidget } from './ontology-modeling-widget';
import { SystemManagementWidget } from './system-management-widget';
import { DataIntegrationWidget } from './data-integration-widget';
import { DataLineageWidget } from './data-lineage-widget';
import { FileBrowserModuleWidget } from './file-browser-module-widget';
import { AssetCatalogWidget } from './asset-catalog-widget';
import { SettingsModuleWidget } from './settings-module-widget';
import { ScheduleModuleWidget } from './schedule-module-widget';
import { DataExploreWidget } from './data-explore-widget';
import { ModuleLauncherWidget } from './module-launcher-widget';
import { PlaceholderWidget } from './placeholder-widget';
import { SIDE_ENTRIES } from './widget-ids';
import { ScheduleSubmitService } from './dataforge/schedule/schedule-submit-service';
import { EditorActionsService } from './dataforge/editor/editor-actions-service';
import { CompileActionsService } from './dataforge/compile/compile-actions-service';
import { RequirementProposalService } from './dataforge/requirement/requirement-proposal-service';
import { EditorContextMenuContribution } from './dataforge/editor/editor-context-menu-contribution';
import { EditorTabMenuContribution, EditorTabRenameService } from './dataforge/editor/editor-tab-menu-contribution';
import { MarkdownDocumentService } from './dataforge/editor/markdown-document-service';
import { FileRenameService } from './dataforge/explorer/file-rename-service';
import { LanguageSupportContribution } from './dataforge/services/language-support';

import './style/dataforge.css';

export default new ContainerModule(bind => {
  bind(DataforgeService).toSelf().inSingletonScope();
  bind(ScheduleSubmitService).toSelf().inSingletonScope();
  bind(EditorActionsService).toSelf().inSingletonScope();
  bind(CompileActionsService).toSelf().inSingletonScope();
  // 需求提案：文件浏览器右键把 *_数仓设计.md（历史 *_开发需求.md）保存为需求记录，校验上线后提交 proposed 条目
  bind(RequirementProposalService).toSelf().inSingletonScope();
  // 重命名：文件树与编辑器标签共用（脏编辑器拦截 / 标签跟随 / cwd 收敛）
  bind(FileRenameService).toSelf().inSingletonScope();
  bind(EditorTabRenameService).toSelf().inSingletonScope();
  // Markdown 文档视图：文件浏览器打开 .md 时走它（效果预览 / 编辑 同一标签内切换）
  bind(MarkdownDocumentService).toSelf().inSingletonScope();

  // 编辑器右键菜单：自绘中文菜单 + 运行程序 / 编译程序 / 提交调度
  bind(EditorContextMenuContribution).toSelf().inSingletonScope();
  bind(FrontendApplicationContribution).toService(EditorContextMenuContribution);

  // 编辑器标签右键菜单：重命名（原地编辑）/ 关闭（Theia 原生菜单在本运行时不出 DOM）
  bind(EditorTabMenuContribution).toSelf().inSingletonScope();
  bind(FrontendApplicationContribution).toService(EditorTabMenuContribution);

  bind(ProjectListWidget).toSelf();
  bind(WidgetFactory)
    .toDynamicValue(ctx => ({
      id: ProjectListWidget.ID,
      createWidget: () => ctx.container.get(ProjectListWidget)
    }))
    .inSingletonScope();

  bind(ChatWidget).toSelf();
  bind(WidgetFactory)
    .toDynamicValue(ctx => ({
      id: ChatWidget.ID,
      createWidget: () => ctx.container.get(ChatWidget)
    }))
    .inSingletonScope();

  bind(FileBrowserWidget).toSelf();
  bind(WidgetFactory)
    .toDynamicValue(ctx => ({
      id: FileBrowserWidget.ID,
      createWidget: () => ctx.container.get(FileBrowserWidget)
    }))
    .inSingletonScope();

  bind(OutputWidget).toSelf();
  bind(WidgetFactory)
    .toDynamicValue(ctx => ({
      id: OutputWidget.ID,
      createWidget: () => ctx.container.get(OutputWidget)
    }))
    .inSingletonScope();

  // 知识库：真实 dataforge 模块（views/knowledge-base）直接挂到主区
  bind(KnowledgeBaseWidget).toSelf();
  bind(WidgetFactory)
    .toDynamicValue(ctx => ({
      id: KnowledgeBaseWidget.ID,
      createWidget: () => ctx.container.get(KnowledgeBaseWidget)
    }))
    .inSingletonScope();


  // 本体建模：真实 dataforge 模块（views/ontology-modeling）挂到主区
  bind(OntologyModelingWidget).toSelf();
  bind(WidgetFactory)
    .toDynamicValue(ctx => ({
      id: OntologyModelingWidget.ID,
      createWidget: () => ctx.container.get(OntologyModelingWidget)
    }))
    .inSingletonScope();


  // 系统管理：真实 dataforge 模块（views/system-management）挂到主区
  bind(SystemManagementWidget).toSelf();
  bind(WidgetFactory)
    .toDynamicValue(ctx => ({
      id: SystemManagementWidget.ID,
      createWidget: () => ctx.container.get(SystemManagementWidget)
    }))
    .inSingletonScope();

  // 数据集成：真实 dataforge 模块（views/data-integration）挂到主区
  bind(DataIntegrationWidget).toSelf();
  bind(WidgetFactory)
    .toDynamicValue(ctx => ({
      id: DataIntegrationWidget.ID,
      createWidget: () => ctx.container.get(DataIntegrationWidget)
    }))
    .inSingletonScope();

  // 数据血缘：真实 dataforge 模块（views/data-lineage）挂到主区
  bind(DataLineageWidget).toSelf();
  bind(WidgetFactory)
    .toDynamicValue(ctx => ({
      id: DataLineageWidget.ID,
      createWidget: () => ctx.container.get(DataLineageWidget)
    }))
    .inSingletonScope();

  // 文件浏览器：真实 dataforge 模块（views/file-browser）挂到主区
  bind(FileBrowserModuleWidget).toSelf();
  bind(WidgetFactory)
    .toDynamicValue(ctx => ({
      id: FileBrowserModuleWidget.ID,
      createWidget: () => ctx.container.get(FileBrowserModuleWidget)
    }))
    .inSingletonScope();

  // 资产管理：真实 dataforge 模块（views/asset-catalog）挂到主区
  bind(AssetCatalogWidget).toSelf();
  bind(WidgetFactory)
    .toDynamicValue(ctx => ({
      id: AssetCatalogWidget.ID,
      createWidget: () => ctx.container.get(AssetCatalogWidget)
    }))
    .inSingletonScope();

  // 设置：真实 dataforge 模块（views/settings）挂到主区
  bind(SettingsModuleWidget).toSelf();
  bind(WidgetFactory)
    .toDynamicValue(ctx => ({
      id: SettingsModuleWidget.ID,
      createWidget: () => ctx.container.get(SettingsModuleWidget)
    }))
    .inSingletonScope();

  // 调度管理：真实 dataforge 模块（views/schedule-management）挂到主区
  bind(ScheduleModuleWidget).toSelf();
  bind(WidgetFactory)
    .toDynamicValue(ctx => ({
      id: ScheduleModuleWidget.ID,
      createWidget: () => ctx.container.get(ScheduleModuleWidget)
    }))
    .inSingletonScope();

  // 数据探索：真实 dataforge 模块（views/data-explore + 真实 opencode 会话）挂到主区
  bind(DataExploreWidget).toSelf();
  bind(WidgetFactory)
    .toDynamicValue(ctx => ({
      id: DataExploreWidget.ID,
      createWidget: () => ctx.container.get(DataExploreWidget)
    }))
    .inSingletonScope();

  // 其余一级入口：每一个都是一等模块单元。
  // - 左栏只放入口（ModuleLauncherWidget），点击后把对应模块挂到主区；
  // - 真实模块（知识库/指标管理）复用已有 widget；
  // - 其余入口注册一个主区占位 screen（<id>.view），与知识库/指标管理走同一套路由。
  for (const entry of SIDE_ENTRIES.slice(1)) {
    bind(WidgetFactory)
      .toDynamicValue(ctx => ({
        id: entry.id,
        createWidget: () => new ModuleLauncherWidget(ctx.container.get(DataforgeService), entry.id, entry.label, entry.icon)
      }))
      .inSingletonScope();

    if (
      entry.id === 'dataforge.widget.knowledge' ||
      entry.id === 'dataforge.widget.ontology-modeling' ||
      entry.id === 'dataforge.widget.system' ||
      entry.id === 'dataforge.widget.integration' ||
      entry.id === 'dataforge.widget.lineage' ||
      entry.id === 'dataforge.widget.files' ||
      entry.id === 'dataforge.widget.assets' ||
      entry.id === 'dataforge.widget.schedule' ||
      entry.id === 'dataforge.widget.data-explore' ||
      entry.id === 'dataforge.widget.settings'
    ) {
      continue;
    }
    const screenId = `${entry.id}.view`;
    bind(WidgetFactory)
      .toDynamicValue(() => ({
        id: screenId,
        createWidget: () => new PlaceholderWidget(screenId, entry.label, entry.icon, PLACEHOLDER_DESCRIPTIONS[entry.id] ?? '演示占位模块')
      }))
      .inSingletonScope();
  }

  bind(DataforgeContribution).toSelf().inSingletonScope();
  bind(FrontendApplicationContribution).toService(DataforgeContribution);
  bind(CommandContribution).toService(DataforgeContribution);
  bind(MenuContribution).toService(DataforgeContribution);

  // 补齐 Monaco basic-languages（xml/js/html/sql/python/markdown）的语法着色
  bind(BasicLanguagesContribution).toSelf().inSingletonScope();
  bind(FrontendApplicationContribution).toService(BasicLanguagesContribution);

  // 启动/切换项目后触发 JDT.LS 重新导入 spark-app / flink-app 两个独立 Maven 工程
  bind(LanguageSupportContribution).toSelf().inSingletonScope();
  bind(FrontendApplicationContribution).toService(LanguageSupportContribution);

  // JSON 用 VS Code 官方 TextMate 语法着色
  bind(JsonGrammarContribution).toSelf().inSingletonScope();
  bind(LanguageGrammarDefinitionContribution).toService(JsonGrammarContribution);
});
