/**
 * 数据血缘领域服务。
 *
 * Marquez 客户端由地址构造（不在服务层持有全局单例），
 * 视图用 useMemo(createClient) 保持「地址不变则客户端不变」的既有行为。
 */

import { createMarquezApi } from '../api/marquez';
import type { MarquezApi } from '../types/marquez';

export const lineageService = {
  createClient(apiUrl: string): MarquezApi {
    return createMarquezApi(apiUrl);
  }
};

export default lineageService;
