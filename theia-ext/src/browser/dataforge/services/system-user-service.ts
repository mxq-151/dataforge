/**
 * 系统管理 · 用户领域服务。
 *
 * 登录 / 当前用户等会话能力仍由 api/systemUser（及 contexts/AuthContext）承担，不在此收口。
 */

import { systemUserApi } from '../api/systemUser';
import type { ChangePasswordDTO, UserInfo } from '../api/systemUser';
import type { ApiResponse, PageResult } from '../api/types';

export const systemUserService = {
  list(params: { current?: number; size?: number; username?: string; status?: number }): Promise<ApiResponse<PageResult<UserInfo>>> {
    return systemUserApi.getUserList(params);
  },

  create(data: Partial<UserInfo>): Promise<ApiResponse<void>> {
    return systemUserApi.createUser(data);
  },

  update(data: Partial<UserInfo>): Promise<ApiResponse<void>> {
    return systemUserApi.updateUser(data);
  },

  remove(id: number): Promise<ApiResponse<void>> {
    return systemUserApi.deleteUser(id);
  },

  changePassword(data: ChangePasswordDTO): Promise<ApiResponse<void>> {
    return systemUserApi.changePassword(data);
  }
};

export default systemUserService;
