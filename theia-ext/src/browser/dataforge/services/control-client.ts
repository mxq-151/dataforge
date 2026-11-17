/**
 * 本地控制端口（127.0.0.1:4097）的调用封装。
 *
 * 控制端口每次启动生成一次性 token，由 Theia 后端经同源接口
 * `/dataforge/control-token` 下发给前端；这里统一取 token 并附加请求头，
 * 调用方不再直接 fetch，避免漏带鉴权头。
 */
export const CONTROL_BASE_URL = 'http://127.0.0.1:4097';

const CONTROL_TOKEN_PATH = '/dataforge/control-token';
export const CONTROL_TOKEN_HEADER = 'X-DataForge-Token';

let tokenPromise: Promise<string> | undefined;

/**
 * token 下发地址：Electron 渲染进程是 file://，后端端口在查询参数 `port` 上。
 * 必须用 `localhost` 而不是 `127.0.0.1`：Theia 主进程把连接令牌 cookie 种在
 * `http://localhost:<port>` 上，带上该 cookie 才能通过后端请求校验。
 * 浏览器模式前端与后端同源。
 */
function controlTokenUrl(): string {
  const port = new URLSearchParams(window.location.search).get('port');
  if (window.location.protocol === 'file:') {
    if (!port) {
      throw new Error('无法定位 Theia 后端端口，获取控制令牌失败');
    }
    return `http://localhost:${port}${CONTROL_TOKEN_PATH}`;
  }
  return `${window.location.origin}${CONTROL_TOKEN_PATH}`;
}

export function getControlToken(force = false): Promise<string> {
  if (force) {
    tokenPromise = undefined;
  }
  if (!tokenPromise) {
    tokenPromise = fetch(controlTokenUrl(), { cache: 'no-store', credentials: 'include' })
      .then(async res => {
        if (!res.ok) {
          throw new Error(`获取控制令牌失败（HTTP ${res.status}）`);
        }
        const data = (await res.json()) as { token?: string };
        if (!data?.token) {
          throw new Error('控制令牌响应缺少 token 字段');
        }
        return data.token;
      })
      .catch(error => {
        // 失败不缓存，下次调用重试
        tokenPromise = undefined;
        throw error;
      });
  }
  return tokenPromise;
}

/** 带控制令牌的 fetch；401 时刷新一次 token 再重试 */
export async function controlFetch(urlOrPath: string, init: RequestInit = {}): Promise<Response> {
  const url = /^https?:\/\//i.test(urlOrPath) ? urlOrPath : `${CONTROL_BASE_URL}${urlOrPath}`;
  const send = async (force: boolean): Promise<Response> => {
    const token = await getControlToken(force);
    const headers = new Headers(init.headers);
    headers.set(CONTROL_TOKEN_HEADER, token);
    if (init.body !== undefined && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    return fetch(url, { ...init, headers });
  };
  const res = await send(false);
  if (res.status === 401) {
    return send(true);
  }
  return res;
}
