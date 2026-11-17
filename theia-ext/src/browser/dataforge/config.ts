/**
 * 应用配置的唯一读写入口。
 *
 * 只管理一把 localStorage 键：`dataforge_opencode_config`——设置页的完整
 * OpenCode / LLM 配置，含数据血缘依赖的 marquezApiUrl。其它模块不得自行
 * `JSON.parse(localStorage…)`。
 *
 * 后端地址不在这里：它的单一真源是 session.ts 的 `dataforge_api_host`。
 *
 * 历史上这两项都各有第二个存放点，现已废弃，由 migrateLegacyStorage() 在应用启动时
 * 一次性搬迁并删除（读一次就删，之后只剩一个真源）：
 * - `dataforge_config.marquezApiUrl` → `dataforge_opencode_config.marquezApiUrl`；
 * - `dataforge_opencode_config.backendHost` → `dataforge_api_host`。
 *
 * 同一处启动清理还包括旧版「记住密码」写入的明文密码键
 * `dataforge-remembered-credentials`（不依赖登录页挂载，已登录用户的存量也能清掉）。
 */
import { getStoredApiHost, setApiHost } from './session';
import { DEFAULT_CONFIG, type OpenCodeConfig } from './types/opencode-backend';

const AGENT_CONFIG_STORAGE_KEY = 'dataforge_opencode_config';
/** 旧版轻量配置键（只有 marquezApiUrl），已废弃 */
const LEGACY_CONFIG_STORAGE_KEY = 'dataforge_config';
/** 旧版「记住密码」写入的明文凭据键，已废弃 */
const LEGACY_CREDENTIALS_STORAGE_KEY = 'dataforge-remembered-credentials';

/** 配置变化事件：设置页保存后广播，已打开的模块据此刷新 */
export const CONFIG_CHANGED_EVENT = 'dataforge:config-changed';

function readRaw(key: string): Record<string, unknown> | undefined {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) {
      return undefined;
    }
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function writeRaw(key: string, value: Record<string, unknown>): void {
  localStorage.setItem(key, JSON.stringify(value));
}

/**
 * 读取 OpenCode 配置：只保留当前配置模型已定义的键（已移除的配置项不继续下发）。
 */
export function readAgentSettings(): OpenCodeConfig {
  const parsed = readRaw(AGENT_CONFIG_STORAGE_KEY);
  const stored = parsed
    ? (Object.fromEntries(
        Object.entries(parsed).filter(([key, value]) => value !== null && key in DEFAULT_CONFIG)
      ) as Partial<OpenCodeConfig>)
    : {};
  return { ...DEFAULT_CONFIG, ...stored };
}

/** 写入 OpenCode 配置，并广播变更（设置页保存后已打开的模块立即刷新） */
export function writeAgentSettings(patch: Partial<OpenCodeConfig>): OpenCodeConfig {
  const next = { ...readAgentSettings(), ...patch };
  writeRaw(AGENT_CONFIG_STORAGE_KEY, next as unknown as Record<string, unknown>);
  window.dispatchEvent(new CustomEvent(CONFIG_CHANGED_EVENT, { detail: next }));
  return next;
}

/** 把旧位置的 backendHost 搬到 session.ts 的键；已显式配置过的新键优先，不被旧值覆盖 */
function migrateLegacyBackendHost(): void {
  const stored = readRaw(AGENT_CONFIG_STORAGE_KEY);
  if (!stored || !('backendHost' in stored)) {
    return;
  }
  const legacyHost = typeof stored.backendHost === 'string' ? stored.backendHost.trim() : '';
  if (legacyHost && !getStoredApiHost()) {
    setApiHost(legacyHost);
  }
  const { backendHost: _dropped, ...rest } = stored;
  writeRaw(AGENT_CONFIG_STORAGE_KEY, rest);
}

/** 把旧版 dataforge_config 里的 marquezApiUrl 并入 OpenCode 配置，随后删除该键 */
function migrateLegacyMarquezApiUrl(): void {
  const legacy = readRaw(LEGACY_CONFIG_STORAGE_KEY);
  if (!legacy) {
    return;
  }
  const legacyUrl = typeof legacy.marquezApiUrl === 'string' ? legacy.marquezApiUrl.trim() : '';
  if (legacyUrl && !readAgentSettings().marquezApiUrl) {
    writeAgentSettings({ marquezApiUrl: legacyUrl });
  }
  localStorage.removeItem(LEGACY_CONFIG_STORAGE_KEY);
}

/**
 * 清除旧版「记住密码」写入的明文凭据键。
 *
 * 旧版 LoginView 把密码明文存进 localStorage；新版只记「主机 + 用户名」。
 * 幂等：键不存在时无操作；存储不可用时静默忽略。
 */
function purgeLegacyStoredCredentials(): void {
  try {
    localStorage.removeItem(LEGACY_CREDENTIALS_STORAGE_KEY);
  } catch {
    // localStorage 不可用时忽略（下次启动会再尝试清理）
  }
}

/**
 * 应用启动时执行一次（不依赖任何页面/页面挂载，已登录用户的存量也能清掉）。
 * 幂等：迁移完成后旧键已不存在，再次调用是空操作。
 *
 * 迁移失败不应拖垮启动（例如 localStorage 配额已满）：只留警告，下次启动会再试一次。
 */
export function migrateLegacyStorage(): void {
  try {
    migrateLegacyBackendHost();
    migrateLegacyMarquezApiUrl();
    purgeLegacyStoredCredentials();
  } catch (error) {
    console.warn('[config] 旧存储键迁移未完成，下次启动会重试:', error);
  }
}
