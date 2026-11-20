/**
 * 活动栏入口过滤（纯逻辑，便于单测）。
 *
 * 产品只保留 DataForge 自己的一级入口，Theia 内置视图和「插件贡献的视图容器」都不该出现在
 * 48px 图标栏里。两类 id 的形态不同：
 * - 内置视图 / 偏好设置：固定 widget id（如 `search-view-container`）；
 * - 插件视图容器：`plugin-view-container:<containerId>`，containerId 来自扩展 package.json 的
 *   `contributes.viewsContainers.activitybar[].id`（见 plugin-ext 的 PluginViewRegistry#toViewContainerId）。
 *
 * 用「容器 id 白名单式排除」而不是前缀一刀切：插件还可能贡献别的容器，将来想留某个入口时
 * 只改 HIDDEN_PLUGIN_VIEW_CONTAINERS 即可，不会误伤。
 */

/** 插件视图容器 widget id 的前缀 */
export const PLUGIN_VIEW_CONTAINER_PREFIX = 'plugin-view-container:';

/**
 * 插件视图容器的命名空间。
 *
 * plugin-ext 注册容器时会把扩展声明的 id 改写成 `workbench.view.extension.<id>`
 * （见 PluginViewRegistry#registerViewContainer），再拼成 widget id：
 * `plugin-view-container:workbench.view.extension.metals-explorer`。
 * 名单里存扩展 package.json 里声明的短 id，判定时先剥掉命名空间。
 */
export const PLUGIN_VIEW_CONTAINER_NAMESPACE = 'workbench.view.extension.';

/**
 * Theia 自带、但本产品不用的一级视图 widget id。
 *
 * 这些 ViewContribution 由各自 Theia 包在 DI 容器里注册，应用侧没有“禁用某个内置视图”的配置项，
 * 也无法在模块加载后从 multi-bind 中安全解绑（会影响 WidgetFactory 与 ViewContribution 的对应关系）。
 * 因此按官方允许的方式：在 shell 层把这些 widget 从左侧活动栏布局中移除（widget 生命周期，
 * 不是 CSS 遮盖），并在 onDidAddWidget 中拦截，防止命令或布局恢复时重新出现。
 */
export const BUILTIN_ACTIVITY_VIEW_IDS: ReadonlySet<string> = new Set([
  'explorer-view-container',
  'search-view-container',
  'scm-view-container',
  'debug',
  'vsx-extensions-view-container',
  'test-view-container',
  // Theia 偏好设置（设置齿轮/命令面板可能拉起）
  'settings_widget',
  'preferences-view-container'
]);

/**
 * 需要从活动栏移除的插件视图容器。
 *
 * `metals-explorer`：Metals 的 PACKAGES / BUILD COMMANDS / HELP AND FEEDBACK 说明面板；
 * `metals-find-in-files`：Metals 自带的“文件内搜索”，与 Theia 的搜索能力重复。
 * 两者都只服务 Scala 语言服务，产品里已有自己的入口组织，不需要占图标栏。
 */
export const HIDDEN_PLUGIN_VIEW_CONTAINERS: ReadonlySet<string> = new Set(['metals-explorer', 'metals-find-in-files']);

/** 该 widget 是否应该从左侧活动栏移除 */
export function shouldHideActivityView(widgetId: string): boolean {
  if (BUILTIN_ACTIVITY_VIEW_IDS.has(widgetId)) {
    return true;
  }
  if (!widgetId.startsWith(PLUGIN_VIEW_CONTAINER_PREFIX)) {
    return false;
  }
  const containerId = widgetId.slice(PLUGIN_VIEW_CONTAINER_PREFIX.length);
  const shortId = containerId.startsWith(PLUGIN_VIEW_CONTAINER_NAMESPACE)
    ? containerId.slice(PLUGIN_VIEW_CONTAINER_NAMESPACE.length)
    : containerId;
  return HIDDEN_PLUGIN_VIEW_CONTAINERS.has(shortId);
}
