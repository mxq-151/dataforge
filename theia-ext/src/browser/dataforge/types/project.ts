/**
 * 项目（工作台域模型）。
 *
 * 只保留后端 `/api/development/project/list` 真实返回或可推导的字段；
 * 原 mock 时代的 branch / accent / fileCount 等展示用造假字段已删除。
 * 后端 DTO → 本模型的转换在 `api/devProject.ts` 的 projectFromApi 里完成。
 */
export interface ProjectInfo {
  id: string;
  name: string;
  code: string;
  description: string;
  /** 负责人（后端未返回时为空） */
  owner?: string;
  /** 最后更新时间（后端未返回时为空） */
  updatedAt?: string;
  /** 后端 status=1 视为开发中，其余视为已暂停；后端未返回时不展示状态 */
  status?: 'active' | 'paused';
  /** 脚本数（后端返回 scriptCount 时才展示） */
  scriptCount?: number;
}
