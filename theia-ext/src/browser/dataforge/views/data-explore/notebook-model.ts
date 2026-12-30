/** 右侧编辑器标签页与左侧 Notebook 列表共用的 Notebook 模型 */
export interface NotebookTab {
  /** 标签唯一 ID（已保存 Notebook 可用文件路径；未保存草稿为 draft-xxx） */
  id: string;
  /** Notebook 显示名称（草稿为「未命名」） */
  name: string;
  /** 已保存 Notebook 的磁盘文件路径；未保存草稿为 null */
  filePath: string | null;
}

export type NotebookSaveResult = { ok: true } | { ok: false; error: string };
