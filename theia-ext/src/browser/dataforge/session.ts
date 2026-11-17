/**
 * 会话配置（Theia 版）：后端地址与鉴权凭据。
 *
 * 与 dataforge 的 src/session.ts 保持同样的导出签名（getApiHost / setApiHost / getAuthToken / setAuthToken）。
 * 两处差异：
 * 1. 原实现把 token 存进 Electron bridge 的 secure-store 文件，Theia 渲染进程里没有该 bridge，
 *    这里改用 localStorage（Electron 与浏览器都可用且可持久化）。
 * 2. 后端地址不再写死 8082：启动时探测 8082 / 8083（两者都是 dataforge-server 可能监听的端口），
 *    取第一个可用的写入 localStorage；都不可用时保留默认值，并记录探测证据供界面提示。
 *
 * `dataforge_api_host` 是后端地址的唯一真源：任何模块要读/写后端地址都必须走本模块，
 * 不要另存一份（历史上的 `dataforge_opencode_config.backendHost` 已由 config.ts 的启动迁移删除）。
 */

const API_HOST_DEFAULT = 'http://localhost:8082';

/** dataforge-server 可能监听的端口：本地 mvn 启动默认 8083，容器内由启动参数覆盖为 8082 */
const API_HOST_CANDIDATES = ['http://localhost:8082', 'http://localhost:8083'];

const API_HOST_STORAGE_KEY = 'dataforge_api_host';

/**
 * 探测路径：走一个「需要登录」的接口。
 * 未带 token 时 dataforge-server 会返回 401/403——这恰好证明「服务在且是本项目后端」；
 * 200 也接受（后端若放开鉴权）。404/HTML 之类的响应判定为「端口上不是这个后端」。
 */
const PROBE_PATH = '/api/system/auth/info';
const PROBE_TIMEOUT_MS = 2500;

export interface ApiHostProbe {
  host: string;
  reachable: boolean;
  status?: number;
  error?: string;
}

export interface ApiHostDetection {
  /** 探测成功时的后端地址；全部失败为 null */
  host: string | null;
  probes: ApiHostProbe[];
  at: number;
}

function readStoredHost(): string | null {
  try {
    return window.localStorage.getItem(API_HOST_STORAGE_KEY);
  } catch {
    return null;
  }
}

function persistHost(host: string): void {
  try {
    window.localStorage.setItem(API_HOST_STORAGE_KEY, host);
  } catch {
    // 存储不可用时忽略（只影响下次启动的探测顺序）
  }
}

let apiHost = readStoredHost() || API_HOST_DEFAULT;

/**
 * 已持久化的后端地址（没存过则返回 null）。
 *
 * 与 getApiHost() 的区别：后者总会给一个默认值，无法区分「用户配过」和「用默认」。
 * 一次性迁移据此判断旧值该不该被采纳（已显式配置过的地址优先，不被旧配置覆盖）。
 */
export const getStoredApiHost = (): string | null => readStoredHost();

/** 设置后端地址。非 localhost 地址必须是 HTTPS，否则凭证明文传输 */
export const setApiHost = (host: string): void => {
  const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/.test(host);
  if (!isLocal && !host.startsWith('https://')) {
    console.warn('[security] 非 localhost 后端地址应使用 HTTPS，当前为 HTTP，凭据可能明文传输:', host);
  }
  apiHost = host;
  persistHost(host);
};

export const getApiHost = (): string => apiHost;

const AUTH_TOKEN_KEY = 'auth_token';

export const getAuthToken = async (): Promise<string | null> => {
  try {
    return window.localStorage.getItem(AUTH_TOKEN_KEY);
  } catch {
    return null;
  }
};

export const setAuthToken = async (token: string | null): Promise<void> => {
  try {
    if (token) {
      window.localStorage.setItem(AUTH_TOKEN_KEY, token);
    } else {
      window.localStorage.removeItem(AUTH_TOKEN_KEY);
    }
  } catch {
    // 存储不可用时忽略（只影响登录态持久化）
  }
};

let detection: ApiHostDetection | null = null;
let probing: Promise<ApiHostDetection> | null = null;

async function probeHost(host: string): Promise<ApiHostProbe> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(`${host}${PROBE_PATH}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal
    });
    const reachable = res.status === 200 || res.status === 401 || res.status === 403;
    return {
      host,
      reachable,
      status: res.status,
      error: reachable ? undefined : `HTTP ${res.status}（端口有响应，但不是 dataforge-server）`
    };
  } catch (e) {
    return { host, reachable: false, error: e instanceof Error ? e.message : String(e) };
  } finally {
    window.clearTimeout(timer);
  }
}

async function runDetection(): Promise<ApiHostDetection> {
  const candidates: string[] = [];
  for (const host of [readStoredHost(), ...API_HOST_CANDIDATES]) {
    if (host && candidates.indexOf(host) === -1) {
      candidates.push(host);
    }
  }

  const probes: ApiHostProbe[] = [];
  for (const host of candidates) {
    const probe = await probeHost(host);
    probes.push(probe);
    if (probe.reachable) {
      setApiHost(probe.host);
      detection = { host: probe.host, probes, at: Date.now() };
      console.info(`[api] 后端探测成功：${probe.host}（HTTP ${probe.status}），已写入 localStorage.${API_HOST_STORAGE_KEY}`);
      return detection;
    }
  }

  detection = { host: null, probes, at: Date.now() };
  console.error(
    '[api] 后端探测失败，所有候选地址均不可用：\n' +
      probes.map(p => `  - ${p.host} → ${p.error ?? 'unknown'}`).join('\n') +
      `\n  当前仍使用 ${apiHost}，接口调用会失败。请确认 dataforge-server 已启动（8082 或 8083）。`
  );
  return detection;
}

/** 探测后端地址（同一进程内只探测一次；force=true 可强制重试） */
export function detectApiHost(force = false): Promise<ApiHostDetection> {
  if (!probing || force) {
    probing = runDetection();
  }
  return probing;
}

/** 最近一次探测结果，供界面提示使用 */
export function getApiHostDetection(): ApiHostDetection | null {
  return detection;
}

/** 等探测完成后再发请求，避免首个请求打到错误的端口 */
export async function ensureApiHostDetected(): Promise<string> {
  await detectApiHost();
  return apiHost;
}
