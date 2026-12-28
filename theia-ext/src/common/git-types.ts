/**
 * Git 代码管理共享契约（前端 ↔ 本地控制端口后端；纯类型 + 纯函数，不依赖 Theia / Node / React）。
 *
 * 对应规划：docs/git-code-management-plan.md
 * - 单仓库 + 每个项目一个分支：`project/{projectCode}`
 * - 每个项目根 = 一个独立 git 仓库根（检出自己分支；分支树根即项目根）
 * - 本地控制端口路由前缀：/git/*
 */

/** 项目分支前缀（默认 project/） */
export const DEFAULT_GIT_BRANCH_PREFIX = 'project/';

/** 提交前检查：大文件阈值（字节） */
export const DEFAULT_GIT_MAX_FILE_BYTES = 5 * 1024 * 1024;

/** 本地控制端口 Git 路由前缀 */
export const GIT_ROUTE_PREFIX = '/git/';

/**
 * 允许的远端地址：https://、http://、ssh://、scp 形式（user@host:path）。
 * 本地路径 / file:// 等仅由服务端内部选项（测试）放行，设置页输入不接受。
 */
export const GIT_REMOTE_URL_PATTERN = /^(?:https?:\/\/\S+|ssh:\/\/\S+|[A-Za-z0-9._-]+@[^:\s]+\S*:\S+)$/;

/** 规范化分支前缀：空 → 默认 project/；不以 / 结尾时补 / */
export function normalizeGitBranchPrefix(prefix?: string): string {
  const raw = (prefix ?? '').trim();
  if (!raw) {
    return DEFAULT_GIT_BRANCH_PREFIX;
  }
  return raw.endsWith('/') ? raw : `${raw}/`;
}

/** 项目分支名：project/{projectCode} */
export function projectBranchName(projectCode: string, prefix?: string): string {
  return `${normalizeGitBranchPrefix(prefix)}${(projectCode ?? '').trim()}`;
}

/** 仓库主状态（多个条件同时成立时，按此优先级取主状态，并在 messages 里列全） */
export type GitRepoState =
  | 'ready'
  | 'no-remote'
  | 'unborn'
  | 'branch-mismatch'
  | 'detached'
  | 'remote-mismatch'
  | 'not-initialized'
  | 'error';

/** 文件级变更（porcelain 解析结果） */
export interface GitChange {
  /** 相对项目根，`/` 分隔 */
  path: string;
  /** 重命名/复制时的旧路径 */
  origPath?: string;
  /** 展示用单字符状态：M / A / D / R / C / U / ? */
  status: string;
  /** porcelain XY 原始两字符（X = index，Y = worktree） */
  xy?: string;
  /** 暂存区是否有该路径的变更（X 非空格且非 ?） */
  staged: boolean;
  /** 是否未跟踪文件（??） */
  untracked?: boolean;
  /** 文件大小（字节，可读取时） */
  size?: number;
}

/** 仓库 + 工作区状态（一次 /git/status 的结果） */
export interface GitStatus {
  state: GitRepoState;
  branch?: string;
  upstream?: string;
  ahead: number;
  behind: number;
  changes: GitChange[];
  conflicts: string[];
  /** 进行中的操作：merge / rebase / cherry-pick 等；无则 null */
  operation: string | null;
  lastCheckedAt: string;
  /** 非致命提示（如 branch-mismatch / remote-mismatch / 存量目录初始化提示） */
  messages: string[];
  /** 主状态为 error 时的错误说明 */
  error?: string;
}

export interface GitAuthor {
  name: string;
  email: string;
}

/** 所有 /git/* 请求共用的上下文 */
export interface GitContextRequest {
  /** 项目根绝对路径（= 项目 git 仓库根）；服务端必须校验在 ~/.dataforge 之下 */
  projectRoot: string;
  projectCode: string;
  /** 共享远端仓库地址（可为空） */
  repoUrl?: string;
  /** SSH 私钥文件路径（可为空） */
  sshKeyPath?: string;
  /** 分支前缀，默认 project/ */
  branchPrefix?: string;
  /** 提交/初始提交作者（未传时由服务端回退数据默认值） */
  author?: GitAuthor;
}

// ============================== /git/ensure ==============================

export interface GitEnsureRequest extends GitContextRequest {}

export type GitEnsureAction = 'cloned' | 'initialized' | 'existing' | 'existing-non-git' | 'failed';

export interface GitEnsureResponse {
  ok: boolean;
  action?: GitEnsureAction;
  status: GitStatus;
  message?: string;
  error?: string;
}

// ============================== /git/status ==============================

export interface GitStatusRequest {
  projectRoot: string;
  projectCode: string;
  /** 用于判断 remote-mismatch；不传则跳过远端一致性判断 */
  repoUrl?: string;
  branchPrefix?: string;
}

export interface GitStatusResponse {
  ok: boolean;
  status: GitStatus;
  error?: string;
}

// ============================== /git/check ==============================

export interface GitBlockedFile {
  path: string;
  kind: 'secret' | 'large';
  reason: string;
}

export interface GitCheckRequest {
  projectRoot: string;
  projectCode: string;
  /** 待检查文件（相对项目根）；缺省 = 全部变更 */
  files?: string[];
  branchPrefix?: string;
}

export interface GitCheckResponse {
  ok: boolean;
  blocked: GitBlockedFile[];
  warnings: string[];
  error?: string;
}

// ============================== /git/commit ==============================

export interface GitCommitRequest {
  projectRoot: string;
  projectCode: string;
  repoUrl?: string;
  sshKeyPath?: string;
  branchPrefix?: string;
  message: string;
  /** 要提交的相对路径列表；缺省 = 全部变更；空数组 = 无选择（报错） */
  files?: string[];
  /** 提交成功后是否继续推送 */
  push?: boolean;
  author?: GitAuthor;
}

export interface GitCommitResponse {
  ok: boolean;
  hash?: string;
  pushed?: boolean;
  blocked?: GitBlockedFile[];
  warnings?: string[];
  error?: string;
}

// ============================== /git/push | /git/pull ==============================

export interface GitPushRequest extends GitContextRequest {}

export interface GitPushResponse {
  ok: boolean;
  rejected?: boolean;
  message?: string;
  error?: string;
}

export interface GitPullRequest extends GitContextRequest {}

export interface GitPullResponse {
  ok: boolean;
  updated?: boolean;
  conflicts?: string[];
  message?: string;
  error?: string;
}

// ============================== /git/log | /git/commit-detail ==============================

export interface GitLogRequest {
  projectRoot: string;
  /** 默认 30，上限 200 */
  limit?: number;
}

export interface GitCommitSummary {
  hash: string;
  shortHash: string;
  author: string;
  email?: string;
  /** ISO 8601 作者时间 */
  date: string;
  subject: string;
  parents: string[];
}

export interface GitLogResponse {
  ok: boolean;
  commits: GitCommitSummary[];
  error?: string;
}

export interface GitCommitDetail extends GitCommitSummary {
  body?: string;
}

export interface GitCommitFileChange {
  path: string;
  origPath?: string;
  status: 'A' | 'M' | 'D' | 'R' | 'C' | 'T' | '?';
  additions: number;
  deletions: number;
  binary?: boolean;
}

export interface GitCommitDetailRequest {
  projectRoot: string;
  /** 提交 hash（7~40 位 hex） */
  hash: string;
  /** 对比基准；缺省 = 父提交（根提交对比空树）；可传另一提交 hash */
  base?: string;
}

export interface GitDiffStats {
  additions: number;
  deletions: number;
  files: number;
}

export interface GitCommitDetailResponse {
  ok: boolean;
  commit?: GitCommitDetail;
  files: GitCommitFileChange[];
  stats?: GitDiffStats;
  error?: string;
}

// ============================== /git/diff ==============================

export interface GitDiffRequest {
  projectRoot: string;
  /** 起始端：提交 hash / HEAD；缺省 HEAD */
  from?: string;
  /** 目标端：提交 hash / HEAD / WORKTREE（缺省，工作区） */
  to?: string;
  /** 限定相对项目根的单文件路径 */
  path?: string;
}

export interface GitDiffResponse {
  ok: boolean;
  diff: string;
  /** 输出超过上限被截断 */
  truncated?: boolean;
  /** 二进制文件（无文本 diff） */
  binary?: boolean;
  error?: string;
}

// ============================== /git/test-connection ==============================

export interface GitTestConnectionRequest {
  repoUrl: string;
  sshKeyPath?: string;
  /** 指定分支时返回 branchExists（检查 refs/heads/<branch>） */
  branch?: string;
}

export interface GitTestConnectionResponse {
  ok: boolean;
  branches?: string[];
  branchExists?: boolean;
  message?: string;
  error?: string;
}

/** 服务端错误响应统一形态 */
export interface GitErrorResponse {
  ok: false;
  error: string;
}
