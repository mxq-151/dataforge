/**
 * Git 请求上下文与提交作者解析。
 *
 * 配置（gitRepoUrl / gitSshKeyPath / gitAuthorName / gitAuthorEmail）存在 renderer 的
 * localStorage（键 dataforge_opencode_config），后端进程读不到，因此每次调用都随请求携带。
 *
 * 作者规则（规划 D8）：
 * - name：显式 override → 设置页 gitAuthorName → 登录用户 realName || username → 'DataForge'
 * - email：显式 override → 设置页 gitAuthorEmail → 有 username 时 `<username>@dataforge.local` → 'dataforge@local'
 */
import type { GitAuthor, GitContextRequest } from '../../../common/git-types';
import { readAgentSettings } from '../config';

export interface GitAuthorOverride {
  name?: string;
  email?: string;
}

/** 登录用户的最少信息（AuthContext 的 AuthUser 满足该结构） */
export interface GitAuthorUser {
  username?: string;
  realName?: string;
}

export const DEFAULT_GIT_AUTHOR_NAME = 'DataForge';
export const DEFAULT_GIT_AUTHOR_EMAIL = 'dataforge@local';

function clean(value: string | undefined | null): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** 解析提交作者；不传 user 时回退到设置页配置或 DataForge 默认值（不发起任何请求） */
export function resolveGitAuthor(override?: GitAuthorOverride, user?: GitAuthorUser): GitAuthor {
  const settings = readAgentSettings();
  const username = clean(user?.username);
  const realName = clean(user?.realName);

  const name =
    clean(override?.name) ||
    clean(settings.gitAuthorName) ||
    realName ||
    username ||
    DEFAULT_GIT_AUTHOR_NAME;

  const email =
    clean(override?.email) ||
    clean(settings.gitAuthorEmail) ||
    (username ? `${username}@dataforge.local` : DEFAULT_GIT_AUTHOR_EMAIL);

  return { name, email };
}

/** 组装 /git/* 请求共用上下文（空字符串的仓库地址/私钥路径归一为 undefined） */
export function buildGitContext(
  projectRoot: string,
  projectCode: string,
  extra?: Partial<GitContextRequest>
): GitContextRequest {
  const settings = readAgentSettings();
  const repoUrl = clean(settings.gitRepoUrl) || undefined;
  const sshKeyPath = clean(settings.gitSshKeyPath) || undefined;
  const author = extra?.author ?? resolveGitAuthor();
  return {
    projectRoot,
    projectCode,
    repoUrl,
    sshKeyPath,
    author,
    ...extra
  };
}
