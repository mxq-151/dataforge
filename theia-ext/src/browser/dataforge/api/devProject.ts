import { request } from './index';
import type { ApiResponse, PageResult } from './types';
import type { ProjectInfo as ProjectSummary } from '../types/project';

export interface ProjectInfo {
  id: number;
  projectName: string;
  projectCode: string;
  description?: string;
  createTime?: string;
  updateTime?: string;
  [key: string]: unknown;
}

/**
 * 后端项目记录 → 工作台域模型。
 * 只映射后端真实返回的字段；缺失即留空，不补默认值（原 toWorkbenchProject 的 branch/accent/fileCount 已删除）。
 */
export function projectFromApi(project: ProjectInfo): ProjectSummary {
  const extra = project as Record<string, unknown>;
  return {
    id: String(project.id),
    name: project.projectName,
    code: project.projectCode,
    description: project.description ?? '',
    owner: typeof extra.ownerName === 'string' ? extra.ownerName : undefined,
    updatedAt: project.updateTime || project.createTime || undefined,
    status: typeof extra.status === 'number' ? (extra.status === 1 ? 'active' : 'paused') : undefined,
    scriptCount: typeof extra.scriptCount === 'number' ? extra.scriptCount : undefined
  };
}

interface FetchProjectListParams {
  current?: number;
  size?: number;
  projectName?: string;
  projectCode?: string;
}

export interface CreateProjectDTO {
  projectName: string;
  projectCode: string;
  description?: string;
  ownerId?: number;
  ownerName?: string;
  status?: number;
}

export const createProject = (data: CreateProjectDTO) =>
  request<ApiResponse<null>>('/api/development/project', {
    method: 'POST',
    body: JSON.stringify(data)
  });

export const deleteProject = (id: number) =>
  request<ApiResponse<null>>(`/api/development/project/${id}`, {
    method: 'DELETE'
  });

export const fetchProjectList = (params: FetchProjectListParams = {}) =>
  request<ApiResponse<PageResult<ProjectInfo>>>('/api/development/project/list', {
    params: {
      current: String(params.current ?? 1),
      size: String(params.size ?? 100),
      projectName: params.projectName ?? '',
      projectCode: params.projectCode ?? ''
    }
  });
