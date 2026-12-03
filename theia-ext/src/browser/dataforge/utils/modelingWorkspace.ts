/**
 * 智能体建模工作空间路径。
 *
 * 目标：`~/.dataforge/{backend_host}/{user}/build_onto/{model_key}`
 *
 * 推导规则：
 * - 根目录：`getPlatformDefaultWorkspace()`（用户主目录 + `/.dataforge`，Theia 由后端路径桥返回 home）；
 * - `backend_host`：`getApiHost()`（登录/探测写入的当前后端地址）经 `hostToDirName` 规范化：
 *   去掉 `http://`/`https://`、路径/查询/锚点，非 `[a-zA-Z0-9._-]` 字符替换为 `_`；
 *   例：`http://localhost:8082` → `localhost_8082`；为空时用 `default`；
 * - `user`：当前登录用户 `AuthUser.username`（AuthContext），未登录/为空时用 `anonymous`；
 * - `build_onto`：本体建模专用固定目录；
 * - `model_key`：只保留安全字符（正常为 `mk_<md5>`）。
 *
 * 旧路径说明：改造前建模 agent 没有独立目录，直接使用 opencode 进程默认 cwd，
 * 会话成功后会立即删除，未形成需要迁移的 `build_onto` 数据；新路径从下一次建模开始生效。
 */
import { getApiHost } from '../api';
import { hostToDirName, joinPath } from './pathUtils';
import { getPlatformDefaultWorkspace } from './workspacePath';

export const MODELING_BUILD_DIR = 'build_onto';

export function modelingWorkspaceSegment(modelKey: string): string {
  const key = (modelKey ?? '').trim().replace(/[^a-zA-Z0-9._-]/g, '_');
  return key || 'unknown-model';
}

export function modelingUserSegment(userName?: string): string {
  const user = (userName ?? '').trim().replace(/[^a-zA-Z0-9._-]/g, '_');
  return user || 'anonymous';
}

export async function buildModelingWorkspace(modelKey: string, userName?: string,
                                              backendHost?: string): Promise<string> {
  const base = await getPlatformDefaultWorkspace();
  const host = hostToDirName(backendHost || getApiHost() || '');
  return joinPath(base, host, modelingUserSegment(userName), MODELING_BUILD_DIR,
      modelingWorkspaceSegment(modelKey));
}
