/**
 * 设置页领域服务：外部系统连通性测试（DolphinScheduler / Marquez）。
 *
 * 这两个方法自身以 { success, message } 返回结果、不抛错，
 * 视图直接据此渲染成功/失败提示，服务层不改写文案。
 */

import { testDolphinSchedulerConnection } from '../api/dolphinscheduler';
import { testMarquezConnection } from '../api/marquez';

export const settingsService = {
  testDolphinSchedulerConnection(apiUrl: string, token: string): Promise<{ success: boolean; message: string }> {
    return testDolphinSchedulerConnection(apiUrl, token);
  },

  testMarquezConnection(apiUrl: string): Promise<{ success: boolean; message: string }> {
    return testMarquezConnection(apiUrl);
  }
};

export default settingsService;
