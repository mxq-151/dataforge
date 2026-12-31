/**
 * Git 代码管理共享契约（前端 ↔ 本地控制端口后端；纯类型 + 纯函数，不依赖 Theia / Node / React）。
 *
 * 模型：单共享仓库 + 所有项目共用同一分支 `main`：
 * - 代码仓库根 = 项目目录的父目录（例如 `~/.dataforge/<host>/warehouse`）；
 * - 项目编码 = 代码仓库中的二级目录（例如 `warehouse/test_project`）；
 * - 项目操作仅列举 / 提交项目目录内的变更，不列举、不提交其他项目目录的变更；
 * - 本地控制端口路由前缀：/git/*
 */

/** 所有项目共享的仓库分支名 */
export const GIT_SHARED_BRANCH = 'main';

/** 提交前检查：大文件阈值（字节） */
export const DEFAULT_GIT_MAX_FILE_BYTES = 5 * 1024 * 1024;

/** 本地控制端口 Git 路由前缀 */
export const GIT_ROUTE_PREFIX = '/git/';

/**
 * 允许的远端地址：https://、http://、ssh://、scp 形式（user@host:path）。
 * 本地路径 / file:// 等仅由服务端内部选项（测试）放行，设置页输入不接受。
 */
export const GIT_REMOTE_URL_PATTERN = /^(?:https?:\/\/\S+|ssh:\/\/\S+|[A-Za-z0-9._-]+@[^:\s]+\S*:\S+)$/;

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
  /** 项目根绝对路径（共享仓库根下的项目目录，如 ~/.dataforge/<host>/warehouse/test_project）；服务端校验在 ~/.dataforge 之下 */
  projectRoot: string;
  projectCode: string;
  /** 共享远端仓库地址（可为空） */
  repoUrl?: string;
  /** SSH 私钥文件路径（可为空） */
  sshKeyPath?: string;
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

// ============================== /git/baseline* ==============================

/** 一致性审查基线引用前缀（快照提交，不进入共享分支历史） */
export const GIT_BASELINE_REF = 'refs/dataforge/baseline';

/** 项目级基线引用名：refs/dataforge/baseline/<projectCode>（多项目共享仓库时互不影响） */
export function projectBaselineRef(projectCode: string): string {
  return `${GIT_BASELINE_REF}/${(projectCode ?? '').trim()}`;
}

/** 读取基线状态请求 */
export interface GitBaselineRequest {
  projectRoot: string;
}

export interface GitBaselineResponse {
  ok: boolean;
  ref: string;
  exists: boolean;
  commit?: string;
  tree?: string;
  error?: string;
}

/** 推进基线请求：把当前项目工作区（含未跟踪文件）快照为 refs/dataforge/baseline/<projectCode> */
export interface GitBaselineAdvanceRequest {
  projectRoot: string;
  author?: GitAuthor;
  message?: string;
  /** 期望的当前变更指纹；提供时必须与当前工作区相对基线的指纹一致才推进 */
  expectedFingerprint?: string;
}

export interface GitBaselineAdvanceResponse {
  ok: boolean;
  ref: string;
  commit?: string;
  tree?: string;
  error?: string;
}

export interface GitBaselineChangesRequest {
  projectRoot: string;
  /** 是否返回每个文件的 diff 文本（缺省 true） */
  includeDiffs?: boolean;
  /** 单文件 diff 最大字符数（缺省 200000） */
  maxDiffChars?: number;
  /** diff 上下文行数（缺省 3） */
  contextLines?: number;
}

export type GitBaselineChangeStatus = 'A' | 'M' | 'D' | 'R' | 'C' | 'T' | '?';

export interface GitBaselineChangeFile {
  path: string;
  status: GitBaselineChangeStatus;
  origPath?: string;
  binary?: boolean;
  truncated?: boolean;
  diff?: string;
}

/** 基线来源：baseline=已记录的基线；head=尚未记录基线时回退 HEAD；none=仓库还没有任何提交 */
export type GitBaselineSource = 'baseline' | 'head' | 'none';

export interface GitBaselineChangesResponse {
  ok: boolean;
  ref: string;
  baselineSource: GitBaselineSource;
  baselineCommit?: string;
  /** 当前工作区快照树（含未跟踪文件） */
  tree?: string;
  files: GitBaselineChangeFile[];
  /** 变更指纹：sha256(排序后的 path/status/origPath/diff 文本)，仅用于缓存与验收校验 */
  diffFingerprint?: string;
  error?: string;
}

/** 服务端错误响应统一形态 */
export interface GitErrorResponse {
  ok: false;
  error: string;
}
