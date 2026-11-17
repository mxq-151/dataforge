/**
 * opencode 生命周期（Theia 版，真实实现）。
 *
 * 桌面版由 Electron 主进程直接 spawn sidecar；Theia 渲染进程没有 Node 能力，
 * 因此这里改为调用 Theia 后端扩展提供的本地控制接口（127.0.0.1:4097），
 * 由后端完成 OPENCODE_CONFIG_CONTENT 注入与进程管理。
 *
 * 配置来源：设置页写入的 localStorage `dataforge_opencode_config`（应用内已有 LLM 配置），
 * 再补齐登录态（authToken / backendHost / username）。缺少必要字段或启动失败时，
 * 如实抛出后端返回的错误，不静默回退到任何模拟实现。
 */
import { getApiHost, getAuthToken } from '../api';
import { DEFAULT_CONFIG, type OpenCodeConfig } from '../types/opencode-backend';

export const OPENCODE_CONFIG_STORE = 'opencode-config.json';

/** 设置页持久化配置的 localStorage 键（与 views/settings/settings-view-host.tsx 一致） */
export const AGENT_CONFIG_STORAGE_KEY = 'dataforge_opencode_config';

/** 后端控制接口（Theia 后端扩展监听在 127.0.0.1:4097） */
const AGENT_CONTROL_URL = 'http://127.0.0.1:4097';

/** 前端可订阅的 agent 状态变化事件 */
export const AGENT_STATUS_EVENT = 'dataforge:agent-status-changed';

export interface AgentStatusPayload {
    running: boolean;
    url: string;
    pid?: number;
    model?: string;
    cwd?: string;
    error?: string;
}

let lastStatus: AgentStatusPayload | undefined;
let lastError: string | undefined;

export function getLastAgentStatus(): AgentStatusPayload | undefined {
    return lastStatus;
}

export function getLastAgentError(): string | undefined {
    return lastError;
}

function notify(status: AgentStatusPayload | undefined, error?: string): void {
    lastStatus = status;
    lastError = error;
    try {
        window.dispatchEvent(new CustomEvent(AGENT_STATUS_EVENT, { detail: { status, error } }));
    } catch {
        // 非浏览器环境（不应出现）忽略事件派发
    }
}

/** 读取应用内 LLM 配置（设置页保存的同一份），并补齐登录态 */
export function readAgentConfig(): OpenCodeConfig {
    let stored: Partial<OpenCodeConfig> = {};
    try {
        const raw = window.localStorage.getItem(AGENT_CONFIG_STORAGE_KEY);
        if (raw) {
            const parsed = JSON.parse(raw) as Partial<OpenCodeConfig>;
            // 仅保留当前配置模型已定义的键，已移除的配置项不会继续下发给 agent
            stored = Object.fromEntries(
                Object.entries(parsed).filter(([key, value]) => value !== null && key in DEFAULT_CONFIG)
            ) as Partial<OpenCodeConfig>;
        }
    } catch (error) {
        console.warn('[agent] 读取应用内 LLM 配置失败，使用默认值:', error);
    }
    const config: OpenCodeConfig = { ...DEFAULT_CONFIG, ...stored };
    // 项目工作目录由文件浏览器当前目录决定（每请求 x-opencode-directory），
    // sidecar 进程级 cwd 固定为 ~/.dataforge（后端兜底），这里不再保留任何写死路径
    config.cwd = '';
    if (!config.opencodeServerUrl) {
        config.opencodeServerUrl = 'http://127.0.0.1:4096';
    }
    return config;
}

interface StartPayload extends Partial<OpenCodeConfig> {
    authToken?: string;
    username?: string;
    backendHost?: string;
}

async function buildStartPayload(username?: string): Promise<StartPayload> {
    const config = readAgentConfig();
    const token = await getAuthToken();
    let backendHost = '';
    try {
        backendHost = getApiHost();
    } catch {
        backendHost = config.backendHost;
    }
    return {
        ...config,
        backendHost: backendHost || config.backendHost,
        authToken: token ?? undefined,
        username,
    };
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${AGENT_CONTROL_URL}${path}`, {
        ...init,
        headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    });
    const text = await res.text();
    let payload: unknown = undefined;
    if (text) {
        try {
            payload = JSON.parse(text);
        } catch {
            payload = { error: text };
        }
    }
    if (!res.ok) {
        const detail = (payload as { error?: string } | undefined)?.error ?? `HTTP ${res.status}`;
        throw new Error(detail);
    }
    return payload as T;
}

/**
 * 确保 opencode 已启动并健康。
 *
 * - 已运行：直接复用（不再重启，避免打断正在进行的会话）。
 * - 未运行：把应用内配置 POST 给后端启动；失败抛出后端返回的真实原因。
 */
export async function ensureOpencodeStarted(force = false, username?: string): Promise<AgentStatusPayload> {
    if (!force) {
        try {
            const status = await request<AgentStatusPayload>('/agent/status');
            if (status.running) {
                notify(status);
                return status;
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            console.warn('[agent] 控制接口不可用:', message);
            throw new Error(`无法连接本地 agent 控制接口（${AGENT_CONTROL_URL}）：${message}`);
        }
    }
    const payload = await buildStartPayload(username);
    try {
        const status = await request<AgentStatusPayload & { ok: boolean }>('/agent/start', {
            method: 'POST',
            body: JSON.stringify({ config: payload }),
        });
        notify(status);
        return status;
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        notify(undefined, message);
        throw new Error(message);
    }
}

/** 登录后启动（原实现语义：先停后启，确保新配置生效；失败不阻断登录，但错误对外可见） */
export async function syncWorkspaceConfig(backendHost: string, username?: string): Promise<void> {
    if (!backendHost && !username) {
        return;
    }
    try {
        const config = readAgentConfig();
        const next: OpenCodeConfig = {
            ...config,
            backendHost: backendHost || config.backendHost,
        };
        window.localStorage.setItem(AGENT_CONFIG_STORAGE_KEY, JSON.stringify(next));
    } catch (error) {
        console.warn('[agent] 同步工作区配置失败:', error);
    }
}

export async function startOpencodeAfterLogin(backendHost: string, username?: string): Promise<void> {
    await syncWorkspaceConfig(backendHost, username);
    try {
        await ensureOpencodeStarted(true, username);
    } catch (error) {
        // 登录流程不能被 sidecar 启动失败阻断；错误已通过 notify 与 console 暴露给界面/排查
        console.error('[agent] 登录后启动 opencode 失败:', error instanceof Error ? error.message : error);
    }
}

/** 退出登录时停止（幂等、fire-and-forget） */
export function stopOpencode(): void {
    void request('/agent/stop', { method: 'POST', body: '{}' }).catch(error => {
        console.warn('[agent] 停止 opencode 失败:', error instanceof Error ? error.message : error);
    });
    notify(undefined);
}
