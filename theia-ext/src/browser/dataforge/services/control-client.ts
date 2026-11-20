/**
 * 本地控制端口的调用封装。
 *
 * 控制 token 每次后端启动随机生成，由同源接口 `/dataforge/control-token`
 * 连同实际控制端口一起下发给前端；这里统一取凭据并附加请求头，调用方不再直接 fetch。
 *
 * 端口不固定：4097 被其它 DataForge 实例占用时，后端会改用系统分配的空闲端口。
 * 前端必须使用同一响应里的端口，否则会把本实例的 token 发到另一个实例的控制端口
 * （token 不匹配 → 401「缺少或无效的控制令牌」）。
 */
export const DEFAULT_CONTROL_PORT = 4097;

const CONTROL_TOKEN_PATH = '/dataforge/control-token';
export const CONTROL_TOKEN_HEADER = 'X-DataForge-Token';

export interface ControlAccess {
  token: string;
  port: number;
}

let accessPromise: Promise<ControlAccess> | undefined;

/**
 * 凭据下发地址：Electron 渲染进程是 file://，后端端口在查询参数 `port` 上。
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

/** 获取控制访问凭据（token + 实际端口）；失败不缓存，下次调用重试。 */
export function getControlAccess(force = false): Promise<ControlAccess> {
  if (force) {
    accessPromise = undefined;
  }
  if (!accessPromise) {
    accessPromise = fetch(controlTokenUrl(), { cache: 'no-store', credentials: 'include' })
      .then(async res => {
        if (!res.ok) {
          throw new Error(`获取控制令牌失败（HTTP ${res.status}）`);
        }
        const data = (await res.json()) as { token?: string; port?: number };
        if (!data?.token) {
          throw new Error('控制令牌响应缺少 token 字段');
        }
        const port = Number.isInteger(data.port) && (data.port as number) > 0 ? (data.port as number) : DEFAULT_CONTROL_PORT;
        return { token: data.token, port };
      })
      .catch(error => {
        // 失败不缓存，下次调用重试
        accessPromise = undefined;
        throw error;
      });
  }
  return accessPromise;
}

/**
 * 把调用目标落到本实例实际控制端口。
 * 相对路径走 token 接口下发的端口；调用方显式给的绝对地址保持原样
 * （测试或特殊调试场景会直接指向自建服务）。
 */
function controlUrl(target: string, port: number): string {
  if (/^https?:\/\//i.test(target)) {
    return target;
  }
  return `http://127.0.0.1:${port}${target.startsWith('/') ? target : `/${target}`}`;
}

/** 带控制令牌的 fetch；401（后端重启后 token 变化）时刷新一次凭据再重试。 */
export async function controlFetch(urlOrPath: string, init: RequestInit = {}): Promise<Response> {
  const send = async (force: boolean): Promise<Response> => {
    const access = await getControlAccess(force);
    const headers = new Headers(init.headers);
    headers.set(CONTROL_TOKEN_HEADER, access.token);
    if (init.body !== undefined && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    return fetch(controlUrl(urlOrPath, access.port), { ...init, headers });
  };
  const res = await send(false);
  if (res.status === 401) {
    return send(true);
  }
  return res;
}
