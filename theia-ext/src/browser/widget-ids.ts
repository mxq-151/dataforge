/** 各 widget 的稳定 ID（服务层与贡献点共用，避免循环引用） */
export const PROJECT_LIST_WIDGET_ID = 'dataforge.widget.project-list';
export const CHAT_WIDGET_ID = 'dataforge.widget.chat';
export const FILE_BROWSER_WIDGET_ID = 'dataforge.widget.file-browser';
export const OUTPUT_WIDGET_ID = 'dataforge.widget.output';

export interface SideEntry {
  id: string;
  label: string;
  /** codicon 名称，用于左侧 48px 图标活动栏 */
  icon: string;
}

/** 开发助手对话折叠（向左缩进）窄条宽度，与 AIPanel.css 的 .ai-panel-wrapper--collapsed 保持一致 */
export const CHAT_COLLAPSED_STRIP_WIDTH = 28;

/** 开发助手折叠态左栏总宽 = 活动栏(48px) + 对话窄条(28px) */
export const CHAT_COLLAPSED_LEFT_WIDTH = 48 + CHAT_COLLAPSED_STRIP_WIDTH;

/** 开发助手展开态默认左栏宽度（与 ShellChrome.workspaceView.leftWidth 默认值一致） */
export const CHAT_DEFAULT_LEFT_WIDTH = 390;

/** 左侧活动栏的一级入口（除开发助手外的模块仅做占位，用于还原图标栏） */
export const SIDE_ENTRIES: SideEntry[] = [
  { id: CHAT_WIDGET_ID, label: '开发助手', icon: 'comment-discussion' },
  { id: 'dataforge.widget.data-explore', label: '数据探索', icon: 'database' },
  { id: 'dataforge.widget.ask-data', label: '智能问数', icon: 'dashboard' },
  { id: 'dataforge.widget.integration', label: '数据集成', icon: 'plug' },
  { id: 'dataforge.widget.semantic-management', label: '语义管理', icon: 'book' },
  { id: 'dataforge.widget.files', label: '文件浏览器', icon: 'files' },
  { id: 'dataforge.widget.schedule', label: '调度管理', icon: 'calendar' },
  { id: 'dataforge.widget.lineage', label: '数据血缘', icon: 'git-branch' },
  { id: 'dataforge.widget.assets', label: '资产管理', icon: 'library' },
  { id: 'dataforge.widget.system', label: '系统管理', icon: 'shield' },
  { id: 'dataforge.widget.settings', label: '设置', icon: 'settings-gear' }
];
