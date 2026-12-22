/**
 * AI 组件类型定义
 *
 * 从 agent/view-model 重新导出 AgentChatBackend 接口，
 * 供 DevAssistantView / DataExploreView 等消费方使用。
 */

export type { AgentChatBackend } from '../../agent/view-model';
export type { LLMModelConfig } from '../../types/agent-backend';

export interface AIPanelProps {
  chatBackend: import('../../agent/view-model').AgentChatBackend;
  /** 用户配置的 LLM 模型列表（用于运行时切换） */
  llmModels?: import('../../types/agent-backend').LLMModelConfig[];
  onRollback?: (messageId: string) => Promise<void>;
  /** 打开文件到编辑器（用于 FileReviewPanel 的跳转按钮） */
  onOpenFile?: (filePath: string) => void;
  /** 在编辑器中查看变更 diff */
  onViewDiff?: (filePath: string, patch: string) => void;
  moduleId: string;
  projectId: string;
  /** 文件树（仅开发助手模块传入，用于输入框文件名自动补全） */
  fileTree?: import('../../types').FileNode[];
  /**
   * 固定任务类型（浮层诊断用）：传入后界面按该类型展示并锁定任务类型下拉框，
   * 实际路由仍以 chatBackend.taskType 为准，调用方需保持两者一致。
   */
  pinnedTaskType?: string;
  /** 嵌入模式（浮层内使用）：占满父容器宽度，隐藏折叠与拖拽手柄 */
  embedded?: boolean;
  /**
   * 允许折叠（向左缩进）。默认仅独立模式（非 embedded）可折叠；
   * 嵌入模式下需要折叠时显式传入 true（如开发助手侧栏）——
   * 面板收起为 28px 窄条，外部容器宽度由宿主通过 onCollapsedChange 自行调整。
   */
  allowCollapse?: boolean;
  /** 折叠状态变化（含挂载时的初始状态）：宿主据此收窄/恢复外部容器（如 Theia 侧栏宽度） */
  onCollapsedChange?: (collapsed: boolean) => void;
  /** 引擎仍在连接中：面板先渲染，仅提示连接进度并禁用发送。 */
  connecting?: boolean;
}
