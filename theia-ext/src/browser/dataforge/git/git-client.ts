/**
 * Git 本地控制端口 REST client（/git/*）。
 *
 * 统一经 controlFetch 携带 X-DataForge-Token 与动态端口；本文件只做传输与类型映射，
 * 业务失败（HTTP 200 且 ok:false）由调用方（git-store / UI）判断。
 */
import type {
  GitBaselineAdvanceRequest,
  GitBaselineAdvanceResponse,
  GitBaselineChangesRequest,
  GitBaselineChangesResponse,
  GitBaselineRequest,
  GitBaselineResponse,
  GitCheckRequest,
  GitCheckResponse,
  GitCommitDetailRequest,
  GitCommitDetailResponse,
  GitCommitRequest,
  GitCommitResponse,
  GitDiffRequest,
  GitDiffResponse,
  GitEnsureRequest,
  GitEnsureResponse,
  GitLogRequest,
  GitLogResponse,
  GitPullRequest,
  GitPullResponse,
  GitPushRequest,
  GitPushResponse,
  GitStatusRequest,
  GitStatusResponse,
  GitTestConnectionRequest,
  GitTestConnectionResponse
} from '../../../common/git-types';
import { GIT_ROUTE_PREFIX } from '../../../common/git-types';
import { controlFetch } from '../services/control-client';

/**
 * 调用本地控制端口 Git 接口。
 * HTTP 非 2xx 时尝试读取 JSON error 字段并抛出 `Git 接口请求失败（<status>）：<message>`。
 */
export async function gitRequest<T>(action: string, body: unknown): Promise<T> {
  const normalized = action.startsWith('/') ? action : `${GIT_ROUTE_PREFIX}${action}`;
  const res = await controlFetch(normalized, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {})
  });
  if (!res.ok) {
    let message = res.statusText || '请求失败';
    try {
      const data = (await res.json()) as { error?: string; message?: string };
      const detail = data?.error || data?.message;
      if (detail) {
        message = detail;
      }
    } catch {
      // 非 JSON 错误响应：保留 statusText
    }
    throw new Error(`Git 接口请求失败（${res.status}）：${message}`);
  }
  return (await res.json()) as T;
}

export function ensureProjectRepo(req: GitEnsureRequest): Promise<GitEnsureResponse> {
  return gitRequest<GitEnsureResponse>('ensure', req);
}

export function getGitStatus(req: GitStatusRequest): Promise<GitStatusResponse> {
  return gitRequest<GitStatusResponse>('status', req);
}

export function checkGitFiles(req: GitCheckRequest): Promise<GitCheckResponse> {
  return gitRequest<GitCheckResponse>('check', req);
}

export function commitGitFiles(req: GitCommitRequest): Promise<GitCommitResponse> {
  return gitRequest<GitCommitResponse>('commit', req);
}

export function pushGit(req: GitPushRequest): Promise<GitPushResponse> {
  return gitRequest<GitPushResponse>('push', req);
}

export function pullGit(req: GitPullRequest): Promise<GitPullResponse> {
  return gitRequest<GitPullResponse>('pull', req);
}

export function getGitLog(req: GitLogRequest): Promise<GitLogResponse> {
  return gitRequest<GitLogResponse>('log', req);
}

export function getGitCommitDetail(req: GitCommitDetailRequest): Promise<GitCommitDetailResponse> {
  return gitRequest<GitCommitDetailResponse>('commit-detail', req);
}

export function getGitDiff(req: GitDiffRequest): Promise<GitDiffResponse> {
  return gitRequest<GitDiffResponse>('diff', req);
}

export function testGitConnection(req: GitTestConnectionRequest): Promise<GitTestConnectionResponse> {
  return gitRequest<GitTestConnectionResponse>('test-connection', req);
}

export function getGitBaseline(req: GitBaselineRequest): Promise<GitBaselineResponse> {
  return gitRequest<GitBaselineResponse>('baseline', req);
}

export function advanceGitBaseline(req: GitBaselineAdvanceRequest): Promise<GitBaselineAdvanceResponse> {
  return gitRequest<GitBaselineAdvanceResponse>('baseline/advance', req);
}

export function getGitBaselineChanges(req: GitBaselineChangesRequest): Promise<GitBaselineChangesResponse> {
  return gitRequest<GitBaselineChangesResponse>('baseline/changes', req);
}
