/**
 * 开发项目领域服务（项目下拉、项目编码筛选等只读场景）。
 */

import { fetchProjectList } from '../api/devProject';
import type { ProjectInfo } from '../api/devProject';
import type { ApiResponse, PageResult } from '../api/types';

export const projectService = {
  list(
    params: { current?: number; size?: number; projectName?: string; projectCode?: string } = {}
  ): Promise<ApiResponse<PageResult<ProjectInfo>>> {
    return fetchProjectList(params);
  }
};

export default projectService;
