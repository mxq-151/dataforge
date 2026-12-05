/**
 * AgentKit 恢复身份（浏览器侧）。
 *
 * userKey 无法确定时必须保持 undefined：agentkit 会因此关闭跨 session 自动检索，
 * 而不是用空字符串或用户名猜测绕过身份边界。
 */
import { readSessionUser, type AuthUser } from '../contexts/AuthContext';
import { getApiHost } from '../session';

export interface AgentIdentity {
  userKey?: string;
  tenantId?: string;
  hostKey?: string;
  projectCode?: string;
  projectRoot?: string;
}

export interface AgentIdentityOptions {
  projectId?: string;
  directory?: string | null;
}

/** 纯映射：user 为空时 userKey 必须缺省（由 agentkit 关闭跨 session 恢复）。 */
export function toAgentIdentity(
  user: Pick<AuthUser, 'id' | 'tenantId'> | null,
  host: string | null | undefined,
  options: AgentIdentityOptions
): AgentIdentity {
  return {
    // 只用稳定的用户 ID；username 可改名，不能作为跨会话归属键。
    userKey: user ? String(user.id) : undefined,
    tenantId: user?.tenantId !== undefined && user?.tenantId !== null ? String(user.tenantId) : undefined,
    hostKey: host || undefined,
    projectCode: options.projectId || undefined,
    projectRoot: options.directory || undefined
  };
}

export async function resolveAgentIdentity(options: AgentIdentityOptions): Promise<AgentIdentity> {
  const user = await readSessionUser().catch(() => null);
  return toAgentIdentity(user, getApiHost(), options);
}
