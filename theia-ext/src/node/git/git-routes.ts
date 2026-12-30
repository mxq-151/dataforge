/**
 * `/git/*` 本地控制端口路由（POST + JSON）。
 *
 * 约定（与 common/git-types.ts 契约一致）：
 * - 缺必填参数 → 400 `{ ok: false, error: '缺少 xxx 字段' }`；
 * - 业务失败（校验不通过 / git 报错 / 操作被拒）→ 200 + `{ ok: false, error, ... }`（由 GitService 返回）；
 * - 未知 `/git/*` 路径 → 404；
 * - 路由层未捕获异常 → 500 + `{ ok: false, error }`。
 *
 * 访问控制（token / Origin / Content-Type）由 dataforge-backend-module 的 `handle()` 统一负责。
 */
import { GIT_ROUTE_PREFIX } from '../../common/git-types.js';
import type {
  GitBaselineAdvanceRequest,
  GitBaselineChangesRequest,
  GitBaselineRequest,
  GitCheckRequest,
  GitCommitDetailRequest,
  GitCommitRequest,
  GitDiffRequest,
  GitEnsureRequest,
  GitLogRequest,
  GitPullRequest,
  GitPushRequest,
  GitStatusRequest,
  GitTestConnectionRequest
} from '../../common/git-types.js';
import { GitService, createGitService, getDefaultGitService, type GitServiceOptions } from './git-service.js';

export interface GitRouterResult {
  status: number;
  body: unknown;
}

export type GitRouter = (pathname: string, body: unknown) => Promise<GitRouterResult>;

function asRecord(body: unknown): Record<string, unknown> {
  return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function badRequest(error: string): GitRouterResult {
  return { status: 400, body: { ok: false, error } };
}

function notFound(pathname: string): GitRouterResult {
  return { status: 404, body: { ok: false, error: `未知接口: POST ${pathname}` } };
}

/** 必填字段校验表 */
function requiredFieldsFor(route: string): string[] {
  switch (route) {
    case '/git/ensure':
    case '/git/status':
    case '/git/check':
    case '/git/commit':
    case '/git/push':
    case '/git/pull':
      return ['projectRoot', 'projectCode'];
    case '/git/log':
    case '/git/diff':
    case '/git/baseline':
    case '/git/baseline/advance':
    case '/git/baseline/changes':
      return ['projectRoot'];
    case '/git/commit-detail':
      return ['projectRoot', 'hash'];
    case '/git/test-connection':
      return ['repoUrl'];
    default:
      return [];
  }
}

const KNOWN_ROUTES = new Set([
  '/git/ensure',
  '/git/status',
  '/git/check',
  '/git/commit',
  '/git/push',
  '/git/pull',
  '/git/log',
  '/git/commit-detail',
  '/git/diff',
  '/git/baseline',
  '/git/baseline/advance',
  '/git/baseline/changes',
  '/git/test-connection'
]);

/**
 * 创建 `/git/*` 路由器。
 * @param options GitServiceOptions（allowedRoot / allowLocalRepo / gitBin / maxFileBytes / timeouts）
 *                或直接传入 `{ service }` 复用已有实例。
 */
export function createGitRouter(options: GitServiceOptions | { service: GitService } = {}): GitRouter {
  const service = options instanceof GitService ? options : 'service' in options ? options.service : createGitService(options);
  return async (pathname: string, body: unknown): Promise<GitRouterResult> => {
    try {
      const route = String(pathname ?? '').split('?')[0];
      if (!KNOWN_ROUTES.has(route)) {
        return notFound(route || pathname);
      }
      const payload = asRecord(body);
      for (const field of requiredFieldsFor(route)) {
        if (!isNonEmptyString(payload[field])) {
          return badRequest(`缺少 ${field} 字段`);
        }
      }
      switch (route) {
        case '/git/ensure':
          return { status: 200, body: await service.ensureProjectRepo(payload as unknown as GitEnsureRequest) };
        case '/git/status':
          return { status: 200, body: await service.getStatus(payload as unknown as GitStatusRequest) };
        case '/git/check':
          return { status: 200, body: await service.checkFiles(payload as unknown as GitCheckRequest) };
        case '/git/commit':
          return { status: 200, body: await service.commit(payload as unknown as GitCommitRequest) };
        case '/git/push':
          return { status: 200, body: await service.push(payload as unknown as GitPushRequest) };
        case '/git/pull':
          return { status: 200, body: await service.pull(payload as unknown as GitPullRequest) };
        case '/git/log':
          return { status: 200, body: await service.log(payload as unknown as GitLogRequest) };
        case '/git/commit-detail':
          return { status: 200, body: await service.commitDetail(payload as unknown as GitCommitDetailRequest) };
        case '/git/diff':
          return { status: 200, body: await service.diff(payload as unknown as GitDiffRequest) };
        case '/git/baseline':
          return { status: 200, body: await service.getBaseline(payload as unknown as GitBaselineRequest) };
        case '/git/baseline/advance':
          return { status: 200, body: await service.advanceBaseline(payload as unknown as GitBaselineAdvanceRequest) };
        case '/git/baseline/changes':
          return { status: 200, body: await service.baselineChanges(payload as unknown as GitBaselineChangesRequest) };
        case '/git/test-connection':
          return { status: 200, body: await service.testConnection(payload as unknown as GitTestConnectionRequest) };
        default:
          return notFound(route);
      }
    } catch (error) {
      return { status: 500, body: { ok: false, error: error instanceof Error ? error.message : String(error) } };
    }
  };
}

let defaultRouter: GitRouter | undefined;

/** 创建使用默认 GitService（allowedRoot = ~/.dataforge）的独立路由器 */
export function createDefaultGitRouter(): GitRouter {
  return createGitRouter({ service: getDefaultGitService() });
}

/** 进程内共享的默认路由器（供 dataforge-backend-module 的 /git/* 使用；懒加载默认 service） */
export function defaultGitRouter(pathname: string, body: unknown): Promise<GitRouterResult> {
  if (!defaultRouter) {
    defaultRouter = createDefaultGitRouter();
  }
  return defaultRouter(pathname, body);
}

/** 供后端模块判断的 Git 路由前缀（避免重复常量） */
export const GIT_PATH_PREFIX = GIT_ROUTE_PREFIX;
