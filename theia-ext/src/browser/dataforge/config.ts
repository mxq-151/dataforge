/**
 * 应用配置的唯一读写入口。
 *
 * 两把 localStorage 键在这里统一管理，其它模块不得自行 `JSON.parse(localStorage…)`：
 * - `dataforge_config`：数据血缘等模块依赖的轻量配置（marquezApiUrl）；
 * - `dataforge_opencode_config`：设置页的完整 OpenCode / LLM 配置。
 *
 * `marquezApiUrl` 两处都有历史来源，读取时以 OpenCode 配置为准、缺失才回退到
 * `dataforge_config`；写入 OpenCode 配置时同步 `dataforge_config`，避免两份地址不一致。
 */
import { DEFAULT_CONFIG, type OpenCodeConfig } from './types/opencode-backend';

export interface DataforgeConfig {
  /** Marquez API 地址，例如 http://localhost:5000 */
  marquezApiUrl: string;
}

export const DEFAULT_DATAFORGE_CONFIG: DataforgeConfig = {
  marquezApiUrl: ''
};

const DATAFORGE_STORAGE_KEY = 'dataforge_config';
export const AGENT_CONFIG_STORAGE_KEY = 'dataforge_opencode_config';

/** 配置变化事件：设置页保存后广播，已打开的模块据此刷新 */
export const CONFIG_CHANGED_EVENT = 'dataforge:config-changed';

function readJson(key: string): unknown {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : undefined;
  } catch {
    return undefined;
  }
}

export function readConfig(): DataforgeConfig {
  const parsed = readJson(DATAFORGE_STORAGE_KEY);
  if (!parsed || typeof parsed !== 'object') {
    return { ...DEFAULT_DATAFORGE_CONFIG };
  }
  return { ...DEFAULT_DATAFORGE_CONFIG, ...(parsed as Partial<DataforgeConfig>) };
}

export function writeConfig(patch: Partial<DataforgeConfig>): DataforgeConfig {
  const next = { ...readConfig(), ...patch };
  localStorage.setItem(DATAFORGE_STORAGE_KEY, JSON.stringify(next));
  window.dispatchEvent(new CustomEvent(CONFIG_CHANGED_EVENT, { detail: next }));
  return next;
}

/**
 * 读取 OpenCode 配置：只保留当前配置模型已定义的键（已移除的配置项不继续下发），
 * 并用 `dataforge_config` 的 marquezApiUrl 兜底历史数据。
 */
export function readAgentSettings(): OpenCodeConfig {
  const parsed = readJson(AGENT_CONFIG_STORAGE_KEY);
  const stored =
    parsed && typeof parsed === 'object'
      ? (Object.fromEntries(
          Object.entries(parsed as Record<string, unknown>).filter(([key, value]) => value !== null && key in DEFAULT_CONFIG)
        ) as Partial<OpenCodeConfig>)
      : {};
  const config = { ...DEFAULT_CONFIG, ...stored };
  if (!config.marquezApiUrl) {
    config.marquezApiUrl = readConfig().marquezApiUrl;
  }
  return config;
}

/** 写入 OpenCode 配置，并同步数据血缘依赖的 marquezApiUrl */
export function writeAgentSettings(patch: Partial<OpenCodeConfig>): OpenCodeConfig {
  const next = { ...readAgentSettings(), ...patch };
  localStorage.setItem(AGENT_CONFIG_STORAGE_KEY, JSON.stringify(next));
  writeConfig({ marquezApiUrl: next.marquezApiUrl ?? '' });
  return next;
}

/** 登录/切项目时记录的后端地址（读 OpenCode 配置里的 backendHost） */
export function readStoredBackendHost(): string | undefined {
  const host = readAgentSettings().backendHost;
  return host ? host : undefined;
}

/** 只更新 backendHost，不动其它配置（登录后同步工作区用） */
export function writeStoredBackendHost(backendHost: string): OpenCodeConfig {
  return writeAgentSettings({ backendHost });
}
