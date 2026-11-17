import React, { createContext, useContext, useState, useCallback, useEffect, useRef } from 'react';
import { systemUserApi, CurrentUserInfo, SysRoleVO, ProjectPermissionInfo } from '../api/systemUser';
import { getAuthToken, setAuthToken, setApiHost } from '../api/index';
import { FIRST_LEVEL_MENU_CODES } from '../types';
import {
  startOpencodeAfterLogin,
  stopOpencode,
} from '../services/opencodeLifecycle';

const AUTH_CHECK_TIMEOUT = 10000;
const CONFIG_STORAGE_KEY = 'dataforge_opencode_config';

/**
 * 登录态变更事件。
 *
 * Theia 里每个 widget 是独立的 React root，各自挂一份 AuthProvider，
 * Context 无法跨 widget 共享。登录页在应用级覆盖层里完成登录后，
 * 用这个窗口事件通知所有已挂载的 AuthProvider 重新读取会话。
 */
export const AUTH_CHANGED_EVENT = 'dataforge:auth-changed';

export function notifyAuthChanged(): void {
  window.dispatchEvent(new CustomEvent(AUTH_CHANGED_EVENT));
}

// M2 修复：JWT 过期检查间隔（每 5 分钟检查一次）
const TOKEN_EXPIRY_CHECK_INTERVAL = 5 * 60 * 1000;
// M2 修复：token 即将过期提前量（提前 5 分钟视为过期，触发重新登录）
const TOKEN_EXPIRY_MARGIN = 5 * 60 * 1000;

/** M2 修复：解码 JWT 获取 exp 过期时间戳（秒），失败返回 null */
function getTokenExpiry(token: string): number | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    // JWT payload 是 base64url 编码
    const payload = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const decoded = atob(payload);
    const claims = JSON.parse(decoded);
    if (typeof claims.exp === 'number') return claims.exp;
    return null;
  } catch {
    return null;
  }
}

/** M2 修复：检查 token 是否已过期（含提前量） */
function isTokenExpired(token: string): boolean {
  const exp = getTokenExpiry(token);
  if (!exp) return false; // 无法解析 exp，不做客户端过期判断（依赖服务端校验）
  const nowMs = Date.now();
  const expMs = exp * 1000;
  return nowMs >= expMs - TOKEN_EXPIRY_MARGIN;
}

/** 从 localStorage 读取 backendHost（Theia 版：原实现的 Electron bridge Store 分支已移除） */
async function restoreBackendHost(): Promise<string | null> {
  // 原实现先读 Electron secure-store 里的 backendHost；Theia 渲染进程没有 bridge，
  // 后端地址改由 session.ts 的端口探测 + localStorage 管理，这里只保留 localStorage 兜底。
  try {
    const raw = localStorage.getItem(CONFIG_STORAGE_KEY);
    if (raw) {
      const savedConfig = JSON.parse(raw);
      if (savedConfig.backendHost) return savedConfig.backendHost;
    }
  } catch { /* ignore */ }
  return null;
}

const SUPER_ADMIN_ROLE_NAMES = ['ROLE_ADMIN', 'ADMIN', 'SUPER_ADMIN', '超级管理员'];

// 安全说明：超级管理员身份仅由后端返回的角色信息决定，不以用户名作为判定依据。
// 后端必须对每个 API 端点做独立的角色/权限校验，前端检查仅作 UX 优化，不能作为安全边界。
function isSuperAdmin(info: CurrentUserInfo | null): boolean {
  if (!info) return false;
  if (!info.roles || info.roles.length === 0) return false;
  return info.roles.some(role =>
    SUPER_ADMIN_ROLE_NAMES.some(adminRole =>
      role.roleCode === adminRole || role.roleCode?.toUpperCase() === adminRole.toUpperCase()
    )
  );
}

function getMenuTagsWithDefault(info: CurrentUserInfo | null): string[] {
  if (isSuperAdmin(info)) return FIRST_LEVEL_MENU_CODES;
  return info?.menuTags ?? [];
}

function getProjectCodesWithDefault(info: CurrentUserInfo | null): ProjectPermissionInfo[] {
  return info?.projectCodes ?? [];
}

export interface AuthUser {
  id: number;
  username: string;
  realName: string;
  email?: string;
  phone?: string;
  avatar?: string;
  roles: SysRoleVO[];
  roleIds: number[];
  menuTags: string[];
  /** 当前用户有权限的项目（含权限类型），超管也可能为空（后端不返回，由各模块对超管放行） */
  projectCodes: ProjectPermissionInfo[];
  tenantId?: number;
  tenantName?: string;
  isSuperAdmin: boolean;
  currentRoleId: number | null;
}

function toAuthUser(info: CurrentUserInfo): AuthUser {
  const superAdmin = isSuperAdmin(info);
  const menuTags = getMenuTagsWithDefault(info);
  return {
    id: info.id,
    username: info.username,
    realName: info.realName,
    email: info.email,
    phone: info.phone,
    avatar: info.avatar,
    roles: info.roles,
    roleIds: info.roles.map(r => r.id),
    menuTags,
    projectCodes: getProjectCodesWithDefault(info),
    tenantId: info.tenantId,
    tenantName: info.tenantName,
    isSuperAdmin: superAdmin,
    currentRoleId: info.roles.length > 0 ? info.roles[0].id : null,
  };
}

interface AuthState {
  user: AuthUser | null;
  authenticated: boolean;
  loading: boolean;
  login: (username: string, password: string, hostOverride?: string) => Promise<void>;
  logout: () => void;
  switchRole: (roleId: number) => Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);

/**
 * 执行登录（不依赖 React Context）。
 *
 * 供 AuthContext.login 与应用级登录覆盖层共用，避免登录逻辑写两份。
 * 返回登录后的用户信息；调用方负责写入各自的 React 状态。
 */
export async function loginWithCredentials(
  username: string,
  password: string,
  hostOverride?: string,
): Promise<AuthUser> {
  // 登录前同步最新的后端服务地址。
  // 优先使用登录页当前输入/已保存的 host（hostOverride），
  // 否则回退到 Store 或 localStorage 中持久化的 backendHost。
  const backendHost = hostOverride || (await restoreBackendHost());
  if (backendHost) {
    setApiHost(backendHost);
  }

  let loginRes;
  try {
    loginRes = await systemUserApi.login({ username, password });
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (msg.includes('Failed to fetch') || msg.includes('NetworkError') || msg.includes('abort') || msg.includes('timeout')) {
      throw new Error('无法连接到后端服务，请检查服务是否已启动');
    }
    if (msg.includes('HTTP 502') || msg.includes('HTTP 503') || msg.includes('HTTP 504')) {
      throw new Error('后端服务暂时不可用，请稍后重试');
    }
    throw err;
  }
  if (loginRes.code !== 200 || !loginRes.data) {
    throw new Error(loginRes.message || '用户名或密码错误');
  }
  await setAuthToken(loginRes.data.token);

  // 登录成功后启动 opencode sidecar（Theia 版为空实现，保留调用语义）。
  // 传入 username，供主进程注入沙箱将读写边界收紧到本用户实际工作目录。
  await startOpencodeAfterLogin(backendHost || '', username);

  let infoRes;
  try {
    infoRes = await systemUserApi.getCurrentUser();
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (msg.includes('Failed to fetch') || msg.includes('NetworkError')) {
      throw new Error('登录成功但无法获取用户信息，请检查网络连接');
    }
    throw err;
  }
  if (infoRes.code === 200 && infoRes.data) {
    return toAuthUser(infoRes.data);
  }
  throw new Error(infoRes.message || '获取用户信息失败');
}

/**
 * 读取当前会话用户（不依赖 React Context）。
 *
 * Theia 的 shell 层（活动栏菜单权限、用户菜单标题）不是 React 组件，
 * 但需要和业务模块共享同一份登录态；这里复用 AuthProvider 相同的校验逻辑，
 * 保证「会话是否有效」只有一份判定标准。
 */
export async function readSessionUser(): Promise<AuthUser | null> {
  const token = await getAuthToken();
  if (!token) {
    return null;
  }
  if (isTokenExpired(token)) {
    await setAuthToken(null);
    return null;
  }
  try {
    const res = await Promise.race([
      systemUserApi.getCurrentUser(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Auth check timeout')), AUTH_CHECK_TIMEOUT)
      ),
    ]);
    if (res.code === 200 && res.data) {
      return toAuthUser(res.data);
    }
    await setAuthToken(null);
    return null;
  } catch {
    // 与原 loadSession 一致：网络异常时保留 token，但当前视为未登录
    return null;
  }
}

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [loading, setLoading] = useState(true);

  /** 读取当前会话。silent=true 用于登录/登出事件触发的刷新，不显示全局 loading */
  const loadSession = useCallback(async (silent: boolean) => {
    // 恢复后端服务地址（Store 优先，localStorage 兜底）
    const backendHost = await restoreBackendHost();
    if (backendHost) {
      setApiHost(backendHost);
    }

    const token = await getAuthToken();
    if (!token) {
      setUser(null);
      if (!silent) setLoading(false);
      return;
    }
    // M2 修复：客户端 JWT 过期检查，过期则自动清除 token
    if (isTokenExpired(token)) {
      await setAuthToken(null);
      setUser(null);
      if (!silent) setLoading(false);
      return;
    }
    try {
      const res = await Promise.race([
        systemUserApi.getCurrentUser(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Auth check timeout')), AUTH_CHECK_TIMEOUT)
        ),
      ]);
      if (res.code === 200 && res.data) {
        setUser(toAuthUser(res.data));
      } else {
        await setAuthToken(null);
        setUser(null);
      }
    } catch {
      // 网络异常时保留 token，但当前视图无用户；后续请求仍会再次校验
      setUser(null);
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadSession(false);
  }, [loadSession]);

  // 登录覆盖层 / 退出登录广播后，各 widget 的 Provider 重新读取会话
  useEffect(() => {
    const handler = (): void => { void loadSession(true); };
    window.addEventListener(AUTH_CHANGED_EVENT, handler);
    return () => window.removeEventListener(AUTH_CHANGED_EVENT, handler);
  }, [loadSession]);

  const login = useCallback(async (username: string, password: string, hostOverride?: string) => {
    const nextUser = await loginWithCredentials(username, password, hostOverride);
    setUser(nextUser);
  }, []);

  const logout = useCallback(() => {
    // M2 修复：登出时停止 opencode sidecar 进程（清理子进程环境中的凭据）
    stopOpencode();
    setAuthToken(null);
    setUser(null);
    notifyAuthChanged();
  }, []);

  // M2 修复：定期检查 token 过期，过期自动登出
  const logoutRef = useRef(logout);
  logoutRef.current = logout;
  useEffect(() => {
    if (!user) return;
    const checkExpiry = async () => {
      const token = await getAuthToken();
      if (token && isTokenExpired(token)) {
        logoutRef.current();
      }
    };
    const interval = setInterval(checkExpiry, TOKEN_EXPIRY_CHECK_INTERVAL);
    return () => clearInterval(interval);
  }, [user]);

  const switchRole = useCallback(async (roleId: number) => {
    if (!user) return;
    setUser({ ...user, currentRoleId: roleId });
  }, [user]);

  const value: AuthState = {
    user,
    authenticated: !!user,
    loading,
    login,
    logout,
    switchRole,
  };

  return (
    <AuthContext.Provider value={value}>
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = (): AuthState => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};

export default AuthContext;
