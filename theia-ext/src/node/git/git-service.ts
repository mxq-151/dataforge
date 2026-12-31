/**
 * 项目级 Git 领域服务（本地控制端口后端使用；对应规划 docs/git-code-management-plan.md）。
 *
 * 模型：单共享远端仓库 + 所有项目共用同一分支 `main`；代码仓库根 = 项目目录的父目录
 * （例如 `~/.dataforge/<host>/warehouse`），项目编码 = 仓库根下的项目目录（例如 `warehouse/test_project`）。
 * 所有 Git 命令在仓库根执行，并通过 pathspec 限定在当前项目目录内：只列举 / 提交当前项目的变更。
 *
 * 约定：
 * - 所有公开方法都不抛未捕获异常：校验/业务失败返回 `{ ok: false, error }`（含响应契约其余字段的默认值）；
 * - 按仓库根（repoRoot）的异步互斥队列串行化同一共享仓库的操作，避免多项目并发写同一 .git；
 * - 不执行 clean / reset --hard / 强制 checkout / force push 等破坏性操作；
 * - 提交使用临时 index（GIT_INDEX_FILE）按所选路径构建，不夹带未选中的变更、其他项目变更与原有暂存内容。
 */
import { existsSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import {
  DEFAULT_GIT_MAX_FILE_BYTES,
  GIT_BASELINE_REF,
  GIT_REMOTE_URL_PATTERN,
  GIT_SHARED_BRANCH,
  projectBaselineRef,
  type GitAuthor,
  type GitBaselineAdvanceRequest,
  type GitBaselineAdvanceResponse,
  type GitBaselineChangeFile,
  type GitBaselineChangesRequest,
  type GitBaselineChangesResponse,
  type GitBaselineRequest,
  type GitBaselineResponse,
  type GitBaselineSource,
  type GitBlockedFile,
  type GitChange,
  type GitCheckRequest,
  type GitCheckResponse,
  type GitCommitDetail,
  type GitCommitDetailRequest,
  type GitCommitDetailResponse,
  type GitCommitFileChange,
  type GitCommitRequest,
  type GitCommitResponse,
  type GitCommitSummary,
  type GitDiffRequest,
  type GitDiffResponse,
  type GitDiffStats,
  type GitEnsureRequest,
  type GitEnsureResponse,
  type GitLogRequest,
  type GitLogResponse,
  type GitPullRequest,
  type GitPullResponse,
  type GitPushRequest,
  type GitPushResponse,
  type GitRepoState,
  type GitStatus,
  type GitStatusRequest,
  type GitStatusResponse,
  type GitTestConnectionRequest,
  type GitTestConnectionResponse
} from '../../common/git-types.js';
import {
  GIT_DEFAULT_MAX_BUFFER,
  GIT_DIFF_MAX_BUFFER,
  GIT_FALLBACK_AUTHOR,
  GIT_TIMEOUTS,
  GitCommandError,
  detectGit,
  execGit,
  redactSecrets,
  type GitExecOptions
} from './git-runner.js';

// ============================== 常量 ==============================

/** 项目编码合法格式（与工作区目录名一致的安全段） */
const PROJECT_CODE_PATTERN = /^[A-Za-z][A-Za-z0-9_-]*$/;
/** 提交 hash（7~40 位十六进制） */
const HASH_PATTERN = /^[0-9a-fA-F]{7,40}$/;
/** 冲突 porcelain XY 组合 */
const CONFLICT_XY = new Set(['UU', 'AA', 'DD', 'AU', 'UA', 'DU', 'UD']);
/** 密钥文件放行白名单（不区分大小写） */
const SECRET_ALLOWLIST = new Set(['.env.example', '.env.sample', '.env.template']);
/** diff 输出截断上限（字符） */
const MAX_DIFF_CHARS = 200_000;
/** 基线快照提交信息（缺省） */
const BASELINE_COMMIT_MESSAGE = 'dataforge review baseline';
/** 一致性审查单文件 diff 上限（字符） */
const MAX_BASELINE_DIFF_CHARS = 200_000;
/** 未跟踪手工 diff 的文件大小上限（字节），超过按二进制处理 */
const UNTRACKED_DIFF_MAX_BYTES = 2 * 1024 * 1024;

/** 基础 .gitignore 条目（规划 §3.3） */
export const GITIGNORE_BASE_ENTRIES: readonly string[] = [
  '.vds/',
  'sandbox/',
  'target/',
  '*.class',
  'node_modules/',
  '__pycache__/',
  '*.pyc',
  '.venv/',
  'venv/',
  '.idea/',
  '*.iml',
  '.DS_Store',
  'Thumbs.db',
  '*.log',
  '*.tmp'
];

/** 初始化提交信息 */
export const INIT_COMMIT_MESSAGE = 'chore(dataforge): init project';

/** 分支不合法 / 业务校验错误 */
export class GitServiceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GitServiceError';
  }
}

export interface GitServiceOptions {
  /** 允许的项目根上级目录（默认 ~/.dataforge） */
  allowedRoot?: string;
  /** 允许本地路径 / file:// 远端（仅测试用；设置页输入仍走 GIT_REMOTE_URL_PATTERN） */
  allowLocalRepo?: boolean;
  /** 指定 git 可执行文件（缺省看 DATAFORGE_GIT_BIN / PATH） */
  gitBin?: string;
  /** 提交前大文件阈值（字节，默认 5MB） */
  maxFileBytes?: number;
  /** 覆盖默认超时（毫秒） */
  timeouts?: Partial<Record<keyof typeof GIT_TIMEOUTS, number>>;
}

// ============================== 纯函数工具 ==============================

/** 合并基础 .gitignore：已有内容保留，按行补齐缺失条目；文件不存在时直接生成基础内容 */
export function mergeGitignoreContent(existing?: string | null): string {
  const base = [...GITIGNORE_BASE_ENTRIES];
  if (existing === undefined || existing === null) {
    return `${base.join('\n')}\n`;
  }
  const present = new Set(
    existing
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => line.length > 0)
  );
  const missing = base.filter(entry => !present.has(entry));
  if (missing.length === 0) {
    return existing;
  }
  let prefix = existing;
  if (prefix.length > 0 && !prefix.endsWith('\n')) {
    prefix += '\n';
  }
  return `${prefix}${missing.join('\n')}\n`;
}

/** 疑似密钥文件名判定（不区分大小写；返回中文原因，未命中返回 undefined） */
export function secretFileReason(fileName: string): string | undefined {
  const base = path.posix.basename(String(fileName ?? '').replace(/\\/g, '/')).toLowerCase();
  if (!base) {
    return undefined;
  }
  if (base.startsWith('id_rsa') || base.startsWith('id_ed25519') || base.startsWith('id_ecdsa')) {
    return `疑似 SSH 私钥文件：${base}`;
  }
  if (base.endsWith('.pem') || base.endsWith('.key') || base.endsWith('.p12') || base.endsWith('.pfx')) {
    return `疑似证书/密钥文件：${base}`;
  }
  if (base === '.env' || base.startsWith('.env.')) {
    if (SECRET_ALLOWLIST.has(base)) {
      return undefined;
    }
    return `疑似环境变量密钥文件：${base}`;
  }
  return undefined;
}

/** 规范化提交作者（缺省 DataForge <dataforge@local>；去除换行等控制字符） */
export function normalizeAuthor(author?: GitAuthor | null): GitAuthor {
  const clean = (value: unknown, maxLength: number): string => {
    if (typeof value !== 'string') {
      return '';
    }
    return value.replace(/[\r\n\0]/g, ' ').trim().slice(0, maxLength);
  };
  return {
    name: clean(author?.name, 120) || GIT_FALLBACK_AUTHOR.name,
    email: clean(author?.email, 200) || GIT_FALLBACK_AUTHOR.email
  };
}

/** 规范化远端地址用于一致性比较：trim、去尾部 /、去 .git 后缀、忽略大小写 */
export function normalizeRepoUrlForCompare(url: string | undefined | null): string {
  let value = String(url ?? '').trim();
  while (value.endsWith('/')) {
    value = value.slice(0, -1);
  }
  if (value.toLowerCase().endsWith('.git')) {
    value = value.slice(0, -4);
  }
  while (value.endsWith('/')) {
    value = value.slice(0, -1);
  }
  return value.toLowerCase();
}

/** 校验并规范化仓库内相对路径（反斜杠统一为 `/`；拒绝绝对路径、盘符、`..`、NUL） */
export function sanitizeRelPath(raw: unknown, field = 'path'): string {
  if (typeof raw !== 'string') {
    throw new GitServiceError(`${field} 必须是相对路径字符串`);
  }
  const unified = raw.replace(/\\/g, '/');
  if (!unified.trim()) {
    throw new GitServiceError(`${field} 不能为空`);
  }
  if (unified.includes('\0')) {
    throw new GitServiceError(`${field} 含非法字符`);
  }
  if (unified.startsWith('/') || /^[A-Za-z]:/.test(unified)) {
    throw new GitServiceError(`${field} 必须是仓库内相对路径：${raw}`);
  }
  const segments = unified.split('/').filter(segment => segment !== '' && segment !== '.');
  if (segments.length === 0 || segments.some(segment => segment === '..')) {
    throw new GitServiceError(`${field} 不允许越出仓库目录：${raw}`);
  }
  return segments.join('/');
}

/** 解析并校验 `.git/` 里的状态标记，返回进行中的操作 */
export function detectOperation(gitDir: string): string | null {
  if (existsSync(path.join(gitDir, 'MERGE_HEAD'))) {
    return 'merge';
  }
  if (existsSync(path.join(gitDir, 'rebase-merge')) || existsSync(path.join(gitDir, 'rebase-apply'))) {
    return 'rebase';
  }
  if (existsSync(path.join(gitDir, 'CHERRY_PICK_HEAD'))) {
    return 'cherry-pick';
  }
  return null;
}

/**
 * 解析 `git status --porcelain=v1 -z --untracked-files=all` 输出。
 * -z 下 rename/copy 记录形如 `XY <新路径>\0<旧路径>\0`（路径不做引号转义，中文/空格原样）。
 */
export function parsePorcelainStatusZ(stdout: string): { changes: GitChange[]; conflicts: string[] } {
  const tokens = stdout.split('\0');
  const changes: GitChange[] = [];
  const conflicts: string[] = [];
  let index = 0;
  while (index < tokens.length) {
    const entry = tokens[index];
    index += 1;
    if (!entry || entry.length < 4) {
      continue;
    }
    const xy = entry.slice(0, 2);
    const x = xy[0];
    const y = xy[1];
    const filePath = entry.slice(3);
    let origPath: string | undefined;
    if (x === 'R' || y === 'R' || x === 'C' || y === 'C') {
      const orig = tokens[index] ?? '';
      index += 1;
      if (orig) {
        origPath = orig;
      }
    }
    if (xy === '!!' || !filePath) {
      continue;
    }
    const untracked = xy === '??';
    const conflict = CONFLICT_XY.has(xy);
    let status: string;
    if (untracked) {
      status = '?';
    } else if (conflict || x === 'U' || y === 'U') {
      status = 'U';
    } else if (x === 'R' || y === 'R') {
      status = 'R';
    } else if (x === 'C' || y === 'C') {
      status = 'C';
    } else if (x !== ' ' && x !== '?') {
      status = x;
    } else {
      status = y === ' ' ? 'M' : y;
    }
    const staged = !untracked && x !== ' ' && x !== '?' && x !== '!';
    if (conflict) {
      conflicts.push(filePath);
    }
    changes.push({
      path: filePath,
      ...(origPath !== undefined ? { origPath } : {}),
      status,
      xy,
      staged,
      ...(untracked ? { untracked: true } : {})
    });
  }
  return { changes, conflicts };
}

/** 解析 `git log --format=...` 记录（字段 \x1f，记录 \x1e） */
export function parseLogOutput(stdout: string): GitCommitSummary[] {
  const commits: GitCommitSummary[] = [];
  for (const raw of stdout.split('\x1e')) {
    const record = raw.replace(/^\r?\n+/, '');
    if (!record.trim()) {
      continue;
    }
    const fields = record.split('\x1f');
    if (fields.length < 7) {
      continue;
    }
    const [hash, shortHash, author, email, date, parents, subject] = fields;
    if (!hash.trim()) {
      continue;
    }
    commits.push({
      hash: hash.trim(),
      shortHash: shortHash.trim(),
      author,
      ...(email ? { email } : {}),
      date: date.trim(),
      subject,
      parents: parents.trim() ? parents.trim().split(/\s+/) : []
    });
  }
  return commits;
}

export interface NameStatusEntry {
  status: GitCommitFileChange['status'];
  path: string;
  origPath?: string;
}

/** 解析 `git diff --name-status -z` / `git diff-tree --name-status -z`（R/C 为 `R100\0旧\0新\0`） */
export function parseNameStatusZ(stdout: string): NameStatusEntry[] {
  const tokens = stdout.split('\0');
  const result: NameStatusEntry[] = [];
  let index = 0;
  while (index < tokens.length) {
    const code = tokens[index];
    index += 1;
    if (!code) {
      continue;
    }
    const letter = code[0].toUpperCase();
    if (letter === 'R' || letter === 'C') {
      const from = tokens[index] ?? '';
      const to = tokens[index + 1] ?? '';
      index += 2;
      if (!to) {
        continue;
      }
      result.push({ status: letter, path: to, ...(from ? { origPath: from } : {}) });
    } else {
      const filePath = tokens[index] ?? '';
      index += 1;
      if (!filePath) {
        continue;
      }
      const status = (['A', 'M', 'D', 'T'].includes(letter) ? letter : '?') as GitCommitFileChange['status'];
      result.push({ status, path: filePath });
    }
  }
  return result;
}

export interface NumstatEntry {
  path: string;
  origPath?: string;
  additions: number;
  deletions: number;
  binary: boolean;
}

/**
 * 解析 `--numstat -z`：
 * - 普通：`add\tdel\t路径\0`
 * - 重命名/复制：`add\tdel\t\0旧路径\0新路径\0`
 * - 二进制：add/del 为 `-`
 */
export function parseNumstatZ(stdout: string): NumstatEntry[] {
  const tokens = stdout.split('\0');
  const result: NumstatEntry[] = [];
  let index = 0;
  while (index < tokens.length) {
    const head = tokens[index];
    index += 1;
    if (!head) {
      continue;
    }
    const tab1 = head.indexOf('\t');
    const tab2 = tab1 >= 0 ? head.indexOf('\t', tab1 + 1) : -1;
    if (tab1 < 0 || tab2 < 0) {
      continue;
    }
    const addText = head.slice(0, tab1);
    const delText = head.slice(tab1 + 1, tab2);
    const firstPath = head.slice(tab2 + 1);
    const binary = addText === '-' || delText === '-';
    const additions = binary ? 0 : Number.parseInt(addText, 10) || 0;
    const deletions = binary ? 0 : Number.parseInt(delText, 10) || 0;
    let filePath = firstPath;
    let origPath: string | undefined;
    if (!firstPath) {
      origPath = tokens[index] ?? '';
      filePath = tokens[index + 1] ?? '';
      index += 2;
      if (!filePath) {
        continue;
      }
    }
    result.push({ path: filePath, ...(origPath ? { origPath } : {}), additions, deletions, binary });
  }
  return result;
}

/** 合并 name-status 与 numstat 为提交详情文件列表 */
export function mergeCommitFiles(statusEntries: NameStatusEntry[], numstatEntries: NumstatEntry[]): GitCommitFileChange[] {
  const byPath = new Map<string, NumstatEntry>();
  for (const entry of numstatEntries) {
    byPath.set(entry.path, entry);
  }
  const used = new Set<string>();
  const files: GitCommitFileChange[] = [];
  for (const entry of statusEntries) {
    const stat = byPath.get(entry.path) ?? (entry.origPath ? byPath.get(entry.origPath) : undefined);
    if (stat) {
      used.add(stat.path);
    }
    files.push({
      path: entry.path,
      ...(entry.origPath ? { origPath: entry.origPath } : {}),
      status: entry.status,
      additions: stat?.additions ?? 0,
      deletions: stat?.deletions ?? 0,
      ...(stat?.binary ? { binary: true } : {})
    });
  }
  for (const stat of numstatEntries) {
    if (used.has(stat.path)) {
      continue;
    }
    files.push({
      path: stat.path,
      ...(stat.origPath ? { origPath: stat.origPath } : {}),
      status: 'M',
      additions: stat.additions,
      deletions: stat.deletions,
      ...(stat.binary ? { binary: true } : {})
    });
  }
  return files;
}

// ============================== 内部辅助 ==============================

function isSshRepoUrl(raw: string): boolean {
  return /^ssh:\/\//i.test(raw) || /^[A-Za-z0-9._-]+@[^:\s]+:/.test(raw);
}

function isLocalRepoUrl(raw: string): boolean {
  if (raw.startsWith('file://')) {
    return true;
  }
  return path.isAbsolute(raw) || raw.startsWith('./') || raw.startsWith('../');
}

/** 校验分支名（防选项注入与非法 ref） */
function assertValidBranchName(name: string): string {
  if (
    !name ||
    name.startsWith('-') ||
    name.startsWith('/') ||
    name.endsWith('/') ||
    name.endsWith('.') ||
    name.endsWith('.lock') ||
    /[\s~^:?*[\\\x00-\x1f\x7f]/.test(name) ||
    name.includes('..') ||
    name.includes('//') ||
    name.includes('@{') ||
    name === '@'
  ) {
    throw new GitServiceError(`分支名不合法: ${name}`);
  }
  return name;
}

/** 把仓库根相对路径裁剪为项目内相对路径（不在项目目录内返回 undefined） */
function stripProjectPrefix(projectDir: string, repoRelPath: string): string | undefined {
  const prefix = `${projectDir}/`;
  return repoRelPath.startsWith(prefix) ? repoRelPath.slice(prefix.length) : undefined;
}

/** 把 name-status 条目裁剪到项目目录内（跨项目重命名按新增处理） */
function scopeNameStatusEntries(entries: NameStatusEntry[], projectDir: string): NameStatusEntry[] {
  const scoped: NameStatusEntry[] = [];
  for (const entry of entries) {
    const rel = stripProjectPrefix(projectDir, entry.path);
    if (rel === undefined) {
      continue;
    }
    const origRel = entry.origPath !== undefined ? stripProjectPrefix(projectDir, entry.origPath) : undefined;
    if (entry.status === 'R' || entry.status === 'C') {
      if (origRel !== undefined) {
        scoped.push({ status: entry.status, path: rel, origPath: origRel });
      } else {
        scoped.push({ status: 'A', path: rel });
      }
    } else {
      scoped.push({ status: entry.status, path: rel });
    }
  }
  return scoped;
}

/** 把 numstat 条目裁剪到项目目录内 */
function scopeNumstatEntries(entries: NumstatEntry[], projectDir: string): NumstatEntry[] {
  const scoped: NumstatEntry[] = [];
  for (const entry of entries) {
    const rel = stripProjectPrefix(projectDir, entry.path);
    if (rel === undefined) {
      continue;
    }
    const origRel = entry.origPath !== undefined ? stripProjectPrefix(projectDir, entry.origPath) : undefined;
    scoped.push({
      path: rel,
      ...(origRel !== undefined ? { origPath: origRel } : {}),
      additions: entry.additions,
      deletions: entry.deletions,
      binary: entry.binary
    });
  }
  return scoped;
}

function uniqueStrings(values: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value);
      result.push(value);
    }
  }
  return result;
}

/** 展开选中变更的 pathspec（含重命名的旧路径，确保临时 index 能完整记录重命名） */
function expandPathspecs(changes: GitChange[]): string[] {
  const paths: string[] = [];
  for (const change of changes) {
    paths.push(change.path);
    if (change.origPath) {
      paths.push(change.origPath);
    }
  }
  return uniqueStrings(paths);
}

/** 按用户选择匹配当前变更（精确路径 / 目录前缀 / 重命名旧路径） */
function matchChangesByPaths(changes: GitChange[], requested: string[]): { changes: GitChange[]; unmatched: string[] } {
  const selected: GitChange[] = [];
  const selectedSet = new Set<GitChange>();
  const unmatched: string[] = [];
  for (const wanted of requested) {
    let found = false;
    for (const change of changes) {
      const hit = change.path === wanted || change.path.startsWith(`${wanted}/`) || change.origPath === wanted;
      if (hit) {
        found = true;
        if (!selectedSet.has(change)) {
          selectedSet.add(change);
          selected.push(change);
        }
      }
    }
    if (!found) {
      unmatched.push(wanted);
    }
  }
  return { changes: selected, unmatched };
}

function isBinaryDiffText(text: string): boolean {
  return /(^|\n)Binary files .* differ/.test(text) || text.includes('GIT binary patch');
}

function finalizeDiff(diff: string, binary: boolean): GitDiffResponse {
  if (binary) {
    return { ok: true, diff: '', truncated: false, binary: true };
  }
  if (diff.length > MAX_DIFF_CHARS) {
    return { ok: true, diff: diff.slice(0, MAX_DIFF_CHARS), truncated: true, binary: false };
  }
  return { ok: true, diff, truncated: false, binary: false };
}

function isUnknownHeadError(error: unknown): boolean {
  const text = error instanceof GitCommandError ? `${error.message}\n${error.stderr}` : error instanceof Error ? error.message : String(error);
  return /unknown revision|bad revision|ambiguous argument|not a valid object name|does not have any commits yet|bad default revision/i.test(text);
}

// ============================== GitService ==============================

export class GitService {
  readonly allowedRoot: string;
  readonly allowLocalRepo: boolean;
  readonly gitBin: string | undefined;
  readonly maxFileBytes: number;
  readonly timeouts: Record<keyof typeof GIT_TIMEOUTS, number>;

  /** 按项目根串行化的互斥队列 */
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(options: GitServiceOptions = {}) {
    this.allowedRoot = path.resolve(options.allowedRoot ?? path.join(os.homedir(), '.dataforge'));
    this.allowLocalRepo = options.allowLocalRepo === true;
    this.gitBin = options.gitBin?.trim() || undefined;
    this.maxFileBytes =
      typeof options.maxFileBytes === 'number' && Number.isFinite(options.maxFileBytes) && options.maxFileBytes > 0
        ? Math.floor(options.maxFileBytes)
        : DEFAULT_GIT_MAX_FILE_BYTES;
    this.timeouts = { ...GIT_TIMEOUTS, ...(options.timeouts ?? {}) };
  }

  // ---------- 基础工具 ----------

  private execOptions(extra: GitExecOptions & { cwd?: string } = {}): GitExecOptions {
    return { gitBin: this.gitBin, ...extra };
  }

  private errorMessage(error: unknown): string {
    if (error instanceof GitCommandError) {
      return error.message;
    }
    if (error instanceof Error) {
      return redactSecrets(error.message);
    }
    return redactSecrets(String(error));
  }

  /** 要求 git 可用（≥ 2.30），否则抛中文错误 */
  private async requireGit(): Promise<{ bin: string; version: string }> {
    const detection = await detectGit(this.gitBin ? { gitBin: this.gitBin } : {});
    if (!detection.available || !detection.version) {
      const base = '未检测到 git 命令（要求 2.30 及以上）';
      throw new GitServiceError(detection.reason ? `${base}：${detection.reason}` : base);
    }
    return { bin: detection.bin, version: detection.version };
  }

  /** 校验 projectRoot 位于 allowedRoot 内（不允许与 allowedRoot 相等或前缀穿越） */
  private resolveRootOnly(projectRoot: unknown): string {
    if (typeof projectRoot !== 'string' || !projectRoot.trim()) {
      throw new GitServiceError('缺少 projectRoot 字段');
    }
    const resolved = path.resolve(projectRoot.trim());
    const relative = path.relative(this.allowedRoot, resolved);
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new GitServiceError(`项目目录必须位于 ${this.allowedRoot} 之下：${projectRoot}`);
    }
    return resolved;
  }

  /** 校验 projectRoot 在 allowedRoot 内，且目录名（basename）与 projectCode 一致 */
  private resolveProjectRoot(projectRoot: unknown, projectCode: unknown): string {
    const resolved = this.resolveRootOnly(projectRoot);
    if (typeof projectCode !== 'string' || !projectCode.trim()) {
      throw new GitServiceError('缺少 projectCode 字段');
    }
    const code = projectCode.trim();
    if (!PROJECT_CODE_PATTERN.test(code)) {
      throw new GitServiceError(`projectCode 不合法：${projectCode}（需以字母开头，仅含字母、数字、下划线、连字符）`);
    }
    const base = path.basename(resolved);
    if (base !== code) {
      throw new GitServiceError(`项目目录名必须与项目编码一致：${base} ≠ ${code}`);
    }
    return resolved;
  }

  /**
   * 解析项目与共享仓库上下文：仓库根 = 项目目录的父目录（需位于 allowedRoot 之下），
   * 项目目录名（projectDir）作为仓库内 pathspec 前缀。
   */
  private resolveRepoContext(
    projectRoot: unknown,
    projectCode?: unknown
  ): { projectRoot: string; repoRoot: string; projectDir: string } {
    const resolved =
      projectCode === undefined
        ? this.resolveRootOnly(projectRoot)
        : this.resolveProjectRoot(projectRoot, projectCode);
    const repoRoot = path.dirname(resolved);
    const relative = path.relative(this.allowedRoot, repoRoot);
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new GitServiceError(`项目目录必须位于仓库子目录中（仓库根需在 ${this.allowedRoot} 之下）：${resolved}`);
    }
    return { projectRoot: resolved, repoRoot, projectDir: path.basename(resolved) };
  }

  private validateRepoUrl(repoUrl: unknown, required: boolean): string | undefined {
    const raw = typeof repoUrl === 'string' ? repoUrl.trim() : '';
    if (!raw) {
      if (required) {
        throw new GitServiceError('缺少 repoUrl 字段');
      }
      return undefined;
    }
    if (/[\r\n\0]/.test(raw)) {
      throw new GitServiceError('远端仓库地址不合法');
    }
    if (GIT_REMOTE_URL_PATTERN.test(raw)) {
      return raw;
    }
    if (this.allowLocalRepo && isLocalRepoUrl(raw)) {
      return raw;
    }
    throw new GitServiceError('远端仓库地址不合法：仅支持 https://、http://、ssh:// 或 user@host:path');
  }

  private normalizeFileSelection(files: unknown): string[] | undefined {
    if (files === undefined || files === null) {
      return undefined;
    }
    if (!Array.isArray(files)) {
      throw new GitServiceError('files 必须是相对路径数组');
    }
    const paths = files.map(item => sanitizeRelPath(item, 'files'));
    return uniqueStrings(paths);
  }

  /** 同一共享仓库根（repoRoot）的异步互斥队列（多项目共用仓库时串行化写操作） */
  private async withLock<T>(repoRoot: string, task: () => Promise<T>): Promise<T> {
    const key = path.resolve(repoRoot);
    const previous = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const chained = previous.then(() => gate, () => gate);
    this.locks.set(key, chained);
    try {
      await previous.catch(() => undefined);
      return await task();
    } finally {
      release();
      if (this.locks.get(key) === chained) {
        this.locks.delete(key);
      }
    }
  }

  /** 读取项目基线引用指向的提交（不存在返回 undefined） */
  private async readBaselineCommit(root: string, ref: string): Promise<string | undefined> {
    try {
      const { stdout } = await execGit(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], this.execOptions({ cwd: root }));
      const hash = stdout.trim();
      return hash || undefined;
    } catch {
      return undefined;
    }
  }

  private newTempIndexFile(): string {
    return path.join(
      os.tmpdir(),
      `df-git-index-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`
    );
  }

  /**
   * 用临时 index 生成当前工作区在项目目录内的快照树（含未跟踪文件）；不触碰用户真实 index / worktree。
   * baseTreeish 提供时以其为起点（保证删除能被正确记录），否则从空树开始。
   */
  private async snapshotWorktreeTree(root: string, projectDir: string, baseTreeish?: string): Promise<string> {
    const indexFile = this.newTempIndexFile();
    try {
      const envBase = { cwd: root, indexFile, gitBin: this.gitBin };
      if (baseTreeish) {
        await execGit(['read-tree', baseTreeish], this.execOptions(envBase));
      } else {
        await execGit(['read-tree', '--empty'], this.execOptions(envBase));
      }
      await execGit(['add', '-A', '--', projectDir], this.execOptions({ ...envBase, literalPathspecs: true }));
      const { stdout } = await execGit(['write-tree'], this.execOptions(envBase));
      const tree = stdout.trim();
      if (!tree) {
        throw new GitServiceError('生成工作区快照树失败');
      }
      return tree;
    } finally {
      await fsp.rm(indexFile, { force: true }).catch(() => undefined);
      await fsp.rm(`${indexFile}.lock`, { force: true }).catch(() => undefined);
    }
  }

  /** 生成空树对象（用于仓库尚无任何提交时的全量变更比较） */
  private async emptyTree(root: string): Promise<string> {
    const indexFile = this.newTempIndexFile();
    try {
      const envBase = { cwd: root, indexFile, gitBin: this.gitBin };
      await execGit(['read-tree', '--empty'], this.execOptions(envBase));
      const { stdout } = await execGit(['write-tree'], this.execOptions(envBase));
      return stdout.trim();
    } finally {
      await fsp.rm(indexFile, { force: true }).catch(() => undefined);
      await fsp.rm(`${indexFile}.lock`, { force: true }).catch(() => undefined);
    }
  }

  /** 采集项目相对基线的变更：基线快照树 vs 当前工作区快照树（含未跟踪文件，限定项目目录）。调用方需持有仓库锁。 */
  private async collectBaselineChangesUnlocked(
    root: string,
    projectDir: string,
    options: { includeDiffs?: boolean; maxDiffChars?: number; contextLines?: number } = {}
  ): Promise<GitBaselineChangesResponse> {
    const ref = projectBaselineRef(projectDir);
    const baselineCommit = await this.readBaselineCommit(root, ref);
    const head = baselineCommit ? undefined : await this.readHead(root);
    const baseCommit = baselineCommit ?? head;
    const baselineSource: GitBaselineSource = baselineCommit ? 'baseline' : head ? 'head' : 'none';
    const tree = await this.snapshotWorktreeTree(root, projectDir, baseCommit);
    const baseTreeish = baseCommit ?? (await this.emptyTree(root));
    const { stdout: nameStatus } = await execGit(
      ['-c', 'core.quotepath=false', 'diff', '--name-status', '-M', '-z', baseTreeish, tree, '--', projectDir],
      this.execOptions({ cwd: root, maxBuffer: GIT_DIFF_MAX_BUFFER })
    );
    const entries = scopeNameStatusEntries(parseNameStatusZ(nameStatus), projectDir);
    const contextLines = Math.max(0, Math.min(20, Math.trunc(options.contextLines ?? 3)));
    const maxDiffChars =
      typeof options.maxDiffChars === 'number' && Number.isFinite(options.maxDiffChars) && options.maxDiffChars > 0
        ? Math.min(Math.floor(options.maxDiffChars), MAX_BASELINE_DIFF_CHARS)
        : MAX_BASELINE_DIFF_CHARS;
    const includeDiffs = options.includeDiffs !== false;
    const files: GitBaselineChangeFile[] = [];
    const fingerprintParts: string[] = [];
    for (const entry of entries) {
      const paths = entry.origPath
        ? [`${projectDir}/${entry.origPath}`, `${projectDir}/${entry.path}`]
        : [`${projectDir}/${entry.path}`];
      let diff = '';
      let binary = false;
      let truncated = false;
      try {
        const { stdout } = await execGit(
          [
            '-c', 'core.quotepath=false', 'diff', '--no-color', '--no-ext-diff', '--find-renames',
            `--relative=${projectDir}`, `--unified=${contextLines}`, baseTreeish, tree, '--', ...paths
          ],
          this.execOptions({ cwd: root, maxBuffer: GIT_DIFF_MAX_BUFFER, literalPathspecs: true })
        );
        if (isBinaryDiffText(stdout)) {
          binary = true;
        } else {
          diff = stdout;
          if (diff.length > maxDiffChars) {
            diff = diff.slice(0, maxDiffChars);
            truncated = true;
          }
        }
      } catch {
        // 单文件 diff 失败不阻断整体采集，标记截断交由上层复核
        truncated = true;
      }
      files.push({
        path: entry.path,
        status: entry.status,
        ...(entry.origPath ? { origPath: entry.origPath } : {}),
        ...(binary ? { binary: true } : {}),
        ...(truncated ? { truncated: true } : {}),
        ...(includeDiffs && !binary ? { diff } : {})
      });
      fingerprintParts.push([entry.path, entry.status, entry.origPath ?? '', binary ? 'binary' : diff].join('\0'));
    }
    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const diffFingerprint = createHash('sha256')
      .update(fingerprintParts.sort().join('\u001e'))
      .digest('hex');
    const response: GitBaselineChangesResponse = {
      ok: true,
      ref,
      baselineSource,
      tree,
      files,
      diffFingerprint
    };
    if (baseCommit) {
      response.baselineCommit = baseCommit;
    }
    return response;
  }

  private errorStatus(message: string): GitStatus {
    return {
      state: 'error',
      ahead: 0,
      behind: 0,
      changes: [],
      conflicts: [],
      operation: null,
      lastCheckedAt: new Date().toISOString(),
      messages: [message],
      error: message
    };
  }

  private async readHead(root: string): Promise<string | undefined> {
    try {
      const { stdout } = await execGit(['rev-parse', '--verify', '--quiet', 'HEAD'], this.execOptions({ cwd: root }));
      const hash = stdout.trim();
      return hash || undefined;
    } catch {
      return undefined;
    }
  }

  private async readCurrentBranch(root: string): Promise<string | undefined> {
    try {
      const { stdout } = await execGit(['symbolic-ref', '--short', 'HEAD'], this.execOptions({ cwd: root }));
      const branch = stdout.trim();
      if (branch) {
        return branch;
      }
    } catch {
      // detached HEAD：symbolic-ref 失败，继续用 rev-parse 兜底
    }
    try {
      const { stdout } = await execGit(['rev-parse', '--abbrev-ref', 'HEAD'], this.execOptions({ cwd: root }));
      const branch = stdout.trim();
      if (branch && branch !== 'HEAD') {
        return branch;
      }
    } catch {
      // 忽略，按游离 HEAD 处理
    }
    return undefined;
  }

  private async readOriginUrl(root: string): Promise<string | undefined> {
    try {
      const { stdout } = await execGit(['remote', 'get-url', 'origin'], this.execOptions({ cwd: root }));
      return stdout.trim() || undefined;
    } catch {
      return undefined;
    }
  }

  private async hasStagedChanges(root: string, indexFile?: string): Promise<boolean> {
    try {
      await execGit(['diff', '--cached', '--quiet'], this.execOptions({ cwd: root, indexFile }));
      return false;
    } catch (error) {
      if (error instanceof GitCommandError && error.exitCode === 1) {
        return true;
      }
      throw error;
    }
  }

  // ---------- 状态读取 ----------

  /** 读取项目目录内的变更（路径裁剪为相对项目根；其他项目的变更不列举） */
  private async readPorcelainStatus(root: string, projectDir: string): Promise<{ changes: GitChange[]; conflicts: string[] }> {
    const { stdout } = await execGit(
      ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', projectDir],
      this.execOptions({ cwd: root, maxBuffer: GIT_DEFAULT_MAX_BUFFER })
    );
    const parsed = parsePorcelainStatusZ(stdout);
    const projectRoot = path.join(root, projectDir);
    const changes: GitChange[] = [];
    for (const change of parsed.changes) {
      const rel = stripProjectPrefix(projectDir, change.path);
      if (rel === undefined) {
        continue;
      }
      const origRel = change.origPath !== undefined ? stripProjectPrefix(projectDir, change.origPath) : undefined;
      const scoped: GitChange = { ...change, path: rel };
      if (origRel !== undefined) {
        scoped.origPath = origRel;
      } else if (change.origPath !== undefined) {
        delete scoped.origPath;
        if (scoped.status === 'R' || scoped.status === 'C') {
          scoped.status = 'A';
        }
      }
      changes.push(scoped);
    }
    const conflicts = parsed.conflicts
      .map(item => stripProjectPrefix(projectDir, item))
      .filter((item): item is string => item !== undefined);
    await Promise.all(
      changes.map(async change => {
        try {
          const st = await fsp.stat(path.join(projectRoot, ...change.path.split('/')));
          if (st.isFile()) {
            change.size = st.size;
          }
        } catch {
          // 已删除 / 不存在的文件不填大小
        }
      })
    );
    return { changes, conflicts };
  }

  private async computeStatus(
    root: string,
    projectDir: string,
    opts: { repoUrl?: string; extraMessages?: string[]; error?: string } = {}
  ): Promise<GitStatus> {
    const lastCheckedAt = new Date().toISOString();
    const gitDir = path.join(root, '.git');
    if (!existsSync(gitDir)) {
      return {
        state: 'not-initialized',
        ahead: 0,
        behind: 0,
        changes: [],
        conflicts: [],
        operation: null,
        lastCheckedAt,
        messages: [...(opts.extraMessages ?? [])]
      };
    }
    const execBase = this.execOptions({ cwd: root });
    const expectedBranch = GIT_SHARED_BRANCH;
    const messages: string[] = [];

    // 分支（symbolic-ref 失败 = detached；同时用 rev-parse --abbrev-ref 兜底）
    const resolvedBranch = await this.readCurrentBranch(root);
    const detached = !resolvedBranch;
    const branch = resolvedBranch ?? 'HEAD';

    // unborn（尚无提交）
    const head = await this.readHead(root);
    const unborn = !head;

    // upstream（未设置则无）
    let upstream: string | undefined;
    try {
      const { stdout } = await execGit(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], execBase);
      upstream = stdout.trim() || undefined;
    } catch {
      upstream = undefined;
    }

    // 领先 / 落后（左 = 本地领先 ahead，右 = 远端领先 behind）
    let ahead = 0;
    let behind = 0;
    if (upstream && !unborn) {
      try {
        const { stdout } = await execGit(['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'], execBase);
        const [left, right] = stdout.trim().split(/\s+/);
        ahead = Number.parseInt(left, 10) || 0;
        behind = Number.parseInt(right, 10) || 0;
      } catch {
        ahead = 0;
        behind = 0;
      }
    }

    const operation = detectOperation(gitDir);
    const { changes, conflicts } = await this.readPorcelainStatus(root, projectDir);
    const originUrl = await this.readOriginUrl(root);

    const stateError = opts.error;
    if (stateError) {
      messages.push(stateError);
    }
    if (unborn) {
      messages.push('仓库尚无提交（unborn 分支）');
    }
    if (detached) {
      messages.push('当前处于游离 HEAD 状态（detached），未在任何分支上');
    }
    const branchMismatch = !detached && branch !== expectedBranch;
    if (branchMismatch) {
      messages.push(`当前分支 ${branch} 与共享分支 ${expectedBranch} 不一致，请人工确认后切换`);
    }
    let remoteMismatch = false;
    if (opts.repoUrl && originUrl && normalizeRepoUrlForCompare(originUrl) !== normalizeRepoUrlForCompare(opts.repoUrl)) {
      remoteMismatch = true;
      messages.push(
        `远端 origin（${redactSecrets(originUrl)}）与配置的仓库地址（${redactSecrets(opts.repoUrl)}）不一致，请人工确认`
      );
    }
    const noRemote = !originUrl;
    if (noRemote) {
      messages.push('未配置远端 origin');
      if (opts.repoUrl) {
        messages.push(`已配置仓库地址 ${redactSecrets(opts.repoUrl)}，但本地尚未设置远端 origin`);
      }
    }
    if (operation) {
      messages.push(`检测到进行中的 ${operation} 操作，请先处理后再继续`);
    }
    for (const extra of opts.extraMessages ?? []) {
      if (extra && !messages.includes(extra)) {
        messages.push(extra);
      }
    }

    // 状态优先级：error > not-initialized > unborn > detached > branch-mismatch > remote-mismatch > no-remote > ready
    let state: GitRepoState = 'ready';
    if (stateError) {
      state = 'error';
    } else if (unborn) {
      state = 'unborn';
    } else if (detached) {
      state = 'detached';
    } else if (branchMismatch) {
      state = 'branch-mismatch';
    } else if (remoteMismatch) {
      state = 'remote-mismatch';
    } else if (noRemote) {
      state = 'no-remote';
    }

    return {
      state,
      branch,
      ...(upstream ? { upstream } : {}),
      ahead,
      behind,
      changes,
      conflicts,
      operation,
      lastCheckedAt,
      messages,
      ...(state === 'error' && stateError ? { error: stateError } : {})
    };
  }

  // ---------- 提交前检查 ----------

  private async inspectBlocked(root: string, changes: GitChange[]): Promise<GitBlockedFile[]> {
    const blocked: GitBlockedFile[] = [];
    for (const change of changes) {
      const base = path.posix.basename(change.path);
      const secretReason = secretFileReason(base);
      if (secretReason) {
        blocked.push({ path: change.path, kind: 'secret', reason: secretReason });
        continue;
      }
      try {
        const st = await fsp.stat(path.join(root, ...change.path.split('/')));
        if (st.isFile() && st.size > this.maxFileBytes) {
          blocked.push({
            path: change.path,
            kind: 'large',
            reason: `文件大小 ${st.size} 字节，超过上限 ${this.maxFileBytes} 字节`
          });
        }
      } catch {
        // 已删除 / 不存在的文件跳过
      }
    }
    return blocked;
  }

  // ---------- 初始化 / 克隆 ----------

  /**
   * 确保 .gitignore 存在并补齐基础条目（不覆盖已有内容）；返回是否新建/是否改动。
   * @param onlyIfMissing true 时仅在缺失时写入基础内容，已有文件原样保留（克隆路径用）
   */
  private async ensureGitignoreFile(root: string, onlyIfMissing = false): Promise<{ created: boolean; changed: boolean }> {
    const file = path.join(root, '.gitignore');
    let existing: string | undefined;
    try {
      existing = await fsp.readFile(file, 'utf8');
    } catch {
      existing = undefined;
    }
    if (existing === undefined) {
      await fsp.writeFile(file, mergeGitignoreContent(undefined), 'utf8');
      return { created: true, changed: true };
    }
    if (onlyIfMissing) {
      return { created: false, changed: false };
    }
    const merged = mergeGitignoreContent(existing);
    if (merged !== existing) {
      await fsp.writeFile(file, merged, 'utf8');
      return { created: false, changed: true };
    }
    return { created: false, changed: false };
  }

  /** 远端是否已有 `refs/heads/<branch>` */
  private async remoteBranchExists(repoUrl: string, branch: string, sshKeyPath?: string): Promise<boolean> {
    const { stdout } = await execGit(['ls-remote', '--heads', repoUrl, `refs/heads/${branch}`], this.execOptions({
      timeoutMs: this.timeouts.lsRemote,
      sshKeyPath,
      maxBuffer: GIT_DEFAULT_MAX_BUFFER
    }));
    const target = `refs/heads/${branch}`;
    for (const line of stdout.split(/\r?\n/)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length >= 2 && parts[1] === target) {
        return true;
      }
    }
    return false;
  }

  /**
   * init 流程：git init -b <共享分支>（无 .git 时）→ 有远端则 remote add origin（已存在跳过）
   * → 补齐项目目录内 .gitignore → 仅 add <projectDir>/.gitignore → 初始提交（仅该文件）。
   */
  private async initProjectRepo(
    repoRoot: string,
    projectRoot: string,
    projectDir: string,
    branch: string,
    repoUrl: string | undefined,
    authorInput?: GitAuthor
  ): Promise<void> {
    await fsp.mkdir(projectRoot, { recursive: true });
    const gitDir = path.join(repoRoot, '.git');
    const execBase = this.execOptions({ cwd: repoRoot });
    if (!existsSync(gitDir)) {
      await execGit(['init', '-b', branch], execBase);
    }
    if (repoUrl) {
      const origin = await this.readOriginUrl(repoRoot);
      if (!origin) {
        await execGit(['remote', 'add', 'origin', repoUrl], execBase);
      }
    }
    await this.ensureGitignoreFile(projectRoot);
    const gitignorePath = `${projectDir}/.gitignore`;
    await execGit(['add', '--', gitignorePath], this.execOptions({ cwd: repoRoot, literalPathspecs: true }));
    if (await this.hasStagedChanges(repoRoot)) {
      const author = normalizeAuthor(authorInput);
      await execGit(
        ['-c', `user.name=${author.name}`, '-c', `user.email=${author.email}`, 'commit', '-m', INIT_COMMIT_MESSAGE],
        execBase
      );
    }
  }

  private async ensureUnlocked(
    repoRoot: string,
    projectRoot: string,
    projectDir: string,
    branch: string,
    repoUrl: string | undefined,
    req: GitEnsureRequest
  ): Promise<GitEnsureResponse> {
    const statusOpts = { repoUrl };
    const gitDir = path.join(repoRoot, '.git');
    if (existsSync(gitDir)) {
      await fsp.mkdir(projectRoot, { recursive: true });
      await this.ensureGitignoreFile(projectRoot, true);
      const status = await this.computeStatus(repoRoot, projectDir, statusOpts);
      return { ok: true, action: 'existing', status };
    }

    // 仓库根目录状态：不存在 / 仅有空的项目目录（可安全克隆）/ 存在存量内容
    let repoEntries: string[] = [];
    try {
      const stat = await fsp.stat(repoRoot);
      if (!stat.isDirectory()) {
        throw new GitServiceError(`项目仓库路径不是目录：${repoRoot}`);
      }
      repoEntries = await fsp.readdir(repoRoot);
    } catch (error) {
      if (error instanceof GitServiceError) {
        throw error;
      }
    }
    let projectDirEmpty = false;
    try {
      const stat = await fsp.stat(projectRoot);
      if (!stat.isDirectory()) {
        throw new GitServiceError(`项目路径不是目录：${projectRoot}`);
      }
      projectDirEmpty = (await fsp.readdir(projectRoot)).length === 0;
    } catch (error) {
      if (error instanceof GitServiceError) {
        throw error;
      }
      projectDirEmpty = false;
    }
    const onlyEmptyProjectDir = repoEntries.length === 1 && repoEntries[0] === projectDir && projectDirEmpty;
    const effectivelyEmpty = repoEntries.length === 0 || onlyEmptyProjectDir;
    const nonEmpty = !effectivelyEmpty;

    const sshKey = req.sshKeyPath?.trim() || undefined;
    let statusError: string | undefined;
    let remoteChecked = false;
    let remoteHasBranch = false;
    if (sshKey && repoUrl && isSshRepoUrl(repoUrl) && !existsSync(sshKey)) {
      statusError = `SSH 私钥文件不存在：${sshKey}`;
    } else if (repoUrl) {
      try {
        remoteHasBranch = await this.remoteBranchExists(repoUrl, branch, sshKey);
        remoteChecked = true;
      } catch (error) {
        statusError = this.errorMessage(error);
      }
    }

    // 空仓库目录/不存在 + 远端已有共享分支 → 克隆整个共享仓库（--single-branch）
    if (effectivelyEmpty && repoUrl && remoteChecked && remoteHasBranch) {
      try {
        // 克隆目标必须是空目录；项目目录若已存在且为空则先移除（克隆后按远端内容恢复/重建）
        if (onlyEmptyProjectDir) {
          await fsp.rmdir(projectRoot);
        }
        await fsp.mkdir(path.dirname(repoRoot), { recursive: true });
        await execGit(['clone', '--single-branch', '--branch', branch, '--', repoUrl, repoRoot], this.execOptions({
          timeoutMs: this.timeouts.clone,
          sshKeyPath: sshKey,
          maxBuffer: GIT_DEFAULT_MAX_BUFFER
        }));
      } catch (error) {
        const cloneError = this.errorMessage(error);
        if (existsSync(path.join(repoRoot, '.git'))) {
          // 克隆已落地但收尾失败（罕见）：按已有仓库返回错误状态
          const status = await this.computeStatus(repoRoot, projectDir, { ...statusOpts, error: cloneError });
          return { ok: false, action: 'failed', status, error: cloneError };
        }
        // 克隆失败（网络/鉴权/超时）→ 回退本地 init 流程，保留本地可用
        statusError = cloneError;
      }
      if (!statusError) {
        await fsp.mkdir(projectRoot, { recursive: true });
        // 克隆后确保项目目录内 .gitignore 存在（缺失才补，不覆盖已有内容、不提交）
        await this.ensureGitignoreFile(projectRoot, true);
        const status = await this.computeStatus(repoRoot, projectDir, statusOpts);
        return { ok: true, action: 'cloned', status, message: `已克隆远端分支 ${branch}` };
      }
    }

    // init 流程（空目录新项目 / 无远端 / 远端无分支 / ls-remote 失败回退 / 存量非 git 目录）
    const extraMessages: string[] = [];
    await this.initProjectRepo(repoRoot, projectRoot, projectDir, branch, repoUrl, req.author);
    if (nonEmpty) {
      if (repoUrl && remoteChecked && remoteHasBranch) {
        extraMessages.push(`远端已有共享分支 ${branch}，本地为独立初始化，请人工同步`);
      } else if (repoUrl && statusError) {
        extraMessages.push('无法确认远端是否已有共享分支，本地为独立初始化，请人工同步');
      }
    }
    const status = await this.computeStatus(repoRoot, projectDir, {
      ...statusOpts,
      extraMessages,
      ...(statusError ? { error: statusError } : {})
    });
    const action = nonEmpty ? 'existing-non-git' : 'initialized';
    let message: string;
    if (statusError) {
      message = `远端检查失败，已回退本地初始化：${statusError}`;
    } else if (repoUrl) {
      message = remoteHasBranch
        ? `远端已有共享分支 ${branch}，本地为独立初始化，请人工同步`
        : `已初始化共享分支 ${branch}`;
    } else {
      message = `已初始化共享分支 ${branch}（未配置远端）`;
    }
    return { ok: true, action, status, message };
  }

  // ---------- 公开操作 ----------

  /** 进入项目时调用：初始化 / 克隆 / 返回既有仓库状态 */
  async ensureProjectRepo(req: GitEnsureRequest): Promise<GitEnsureResponse> {
    try {
      const { repoRoot, projectRoot, projectDir } = this.resolveRepoContext(req?.projectRoot, req?.projectCode);
      const branch = assertValidBranchName(GIT_SHARED_BRANCH);
      const repoUrl = this.validateRepoUrl(req.repoUrl, false);
      await this.requireGit();
      return await this.withLock(repoRoot, () =>
        this.ensureUnlocked(repoRoot, projectRoot, projectDir, branch, repoUrl, req)
      );
    } catch (error) {
      const message = this.errorMessage(error);
      return { ok: false, action: 'failed', status: this.errorStatus(message), error: message };
    }
  }

  /** 读取仓库状态（只读本地，不联网；仅列举当前项目目录内的变更） */
  async getStatus(req: GitStatusRequest): Promise<GitStatusResponse> {
    try {
      const { repoRoot, projectDir } = this.resolveRepoContext(req?.projectRoot, req?.projectCode);
      const repoUrl = this.validateRepoUrl(req.repoUrl, false);
      await this.requireGit();
      return await this.withLock(repoRoot, async () => {
        const status = await this.computeStatus(repoRoot, projectDir, { repoUrl });
        return { ok: true, status };
      });
    } catch (error) {
      const message = this.errorMessage(error);
      return { ok: false, status: this.errorStatus(message), error: message };
    }
  }

  /** 提交前检查：疑似密钥文件 + 大文件拦截（仅针对当前项目目录内的变更） */
  async checkFiles(req: GitCheckRequest): Promise<GitCheckResponse> {
    try {
      const { projectRoot, repoRoot, projectDir } = this.resolveRepoContext(req?.projectRoot, req?.projectCode);
      const explicitFiles = this.normalizeFileSelection(req.files);
      await this.requireGit();
      return await this.withLock(repoRoot, async () => {
        if (!existsSync(path.join(repoRoot, '.git'))) {
          throw new GitServiceError('项目尚未初始化 git 仓库');
        }
        const status = await this.computeStatus(repoRoot, projectDir, {});
        let selected: GitChange[];
        if (explicitFiles === undefined) {
          selected = status.changes;
        } else {
          const matched = matchChangesByPaths(status.changes, explicitFiles);
          if (matched.unmatched.length > 0) {
            throw new GitServiceError(`文件没有可提交的变更: ${matched.unmatched.join(', ')}`);
          }
          selected = matched.changes;
        }
        const blocked = await this.inspectBlocked(projectRoot, selected);
        return { ok: true, blocked, warnings: [] };
      });
    } catch (error) {
      return { ok: false, blocked: [], warnings: [], error: this.errorMessage(error) };
    }
  }

  /** 按所选文件提交（临时 index 构建；仅提交当前项目目录内变更；可选继续推送） */
  async commit(req: GitCommitRequest): Promise<GitCommitResponse> {
    try {
      const { projectRoot, repoRoot, projectDir } = this.resolveRepoContext(req?.projectRoot, req?.projectCode);
      const branch = assertValidBranchName(GIT_SHARED_BRANCH);
      const message = typeof req.message === 'string' ? req.message.trim() : '';
      if (!message) {
        return { ok: false, error: '提交信息不能为空' };
      }
      const repoUrl = this.validateRepoUrl(req.repoUrl, false);
      const sshKey = req.sshKeyPath?.trim() || undefined;
      const explicitFiles = this.normalizeFileSelection(req.files);
      if (explicitFiles !== undefined && explicitFiles.length === 0) {
        return { ok: false, error: '未选择任何文件' };
      }
      const author = normalizeAuthor(req.author);
      await this.requireGit();
      return await this.withLock(repoRoot, async () => {
        if (!existsSync(path.join(repoRoot, '.git'))) {
          throw new GitServiceError('项目尚未初始化 git 仓库');
        }
        const status = await this.computeStatus(repoRoot, projectDir, { repoUrl });
        if (status.operation) {
          throw new GitServiceError(`检测到进行中的 ${status.operation} 操作，请先处理后再提交`);
        }
        let selected: GitChange[];
        if (explicitFiles === undefined) {
          selected = status.changes;
        } else {
          const matched = matchChangesByPaths(status.changes, explicitFiles);
          if (matched.unmatched.length > 0) {
            throw new GitServiceError(`文件没有可提交的变更: ${matched.unmatched.join(', ')}`);
          }
          selected = matched.changes;
        }
        if (selected.length === 0) {
          return { ok: false, error: '所选文件没有可提交的变更' };
        }
        const blocked = await this.inspectBlocked(projectRoot, selected);
        if (blocked.length > 0) {
          return { ok: false, blocked, error: '存在不允许提交的文件' };
        }
        // 仓库根相对 pathspec：严格限定在当前项目目录内，其他项目变更不进入本次提交
        const pathspecs = expandPathspecs(selected).map(item => `${projectDir}/${item}`);
        const warnings: string[] = [];
        const indexFile = path.join(
          os.tmpdir(),
          `df-git-index-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`
        );
        let hash: string;
        try {
          const envBase = { cwd: repoRoot, indexFile, gitBin: this.gitBin };
          if (status.state === 'unborn') {
            await execGit(['read-tree', '--empty'], this.execOptions(envBase));
          } else {
            await execGit(['read-tree', 'HEAD'], this.execOptions(envBase));
          }
          await execGit(['add', '-A', '--', ...pathspecs], this.execOptions({ ...envBase, literalPathspecs: true }));
          if (!(await this.hasStagedChanges(repoRoot, indexFile))) {
            return { ok: false, error: '所选文件没有可提交的变更' };
          }
          await execGit(
            ['-c', `user.name=${author.name}`, '-c', `user.email=${author.email}`, 'commit', '-m', message],
            this.execOptions(envBase)
          );
        } finally {
          await fsp.rm(indexFile, { force: true }).catch(() => undefined);
          await fsp.rm(`${indexFile}.lock`, { force: true }).catch(() => undefined);
        }
        // 提交已写入 HEAD；把真实 index 中已提交路径同步到新 HEAD，避免这些文件再次显示为"已暂存改动"。
        // 只 touch 本次提交的 pathspec，其他路径（含用户原有暂存内容）保持不变。
        try {
          await execGit(['reset', '-q', 'HEAD', '--', ...pathspecs], this.execOptions({ cwd: repoRoot, literalPathspecs: true }));
        } catch (error) {
          warnings.push(`提交后同步暂存区失败：${this.errorMessage(error)}`);
        }
        try {
          const { stdout } = await execGit(['rev-parse', 'HEAD'], this.execOptions({ cwd: repoRoot }));
          hash = stdout.trim();
        } catch (error) {
          return { ok: false, error: `提交后读取 HEAD 失败：${this.errorMessage(error)}` };
        }
        if (req.push === true) {
          const pushed = await this.pushUnlocked(repoRoot, branch, { sshKeyPath: sshKey });
          if (!pushed.ok) {
            return {
              ok: false,
              hash,
              pushed: false,
              warnings,
              error: `提交成功但推送失败：${pushed.error ?? pushed.message ?? '未知错误'}`
            };
          }
          return { ok: true, hash, pushed: true, warnings };
        }
        return { ok: true, hash, pushed: false, warnings };
      });
    } catch (error) {
      return { ok: false, error: this.errorMessage(error) };
    }
  }

  /** 推送共享分支到 origin（push -u origin HEAD:refs/heads/<branch>） */
  private async pushUnlocked(root: string, branch: string, opts: { sshKeyPath?: string }): Promise<GitPushResponse> {
    try {
      if (!existsSync(path.join(root, '.git'))) {
        return { ok: false, error: '项目尚未初始化 git 仓库' };
      }
      const sshKey = opts.sshKeyPath?.trim() || undefined;
      const origin = await this.readOriginUrl(root);
      if (!origin) {
        return { ok: false, error: '未配置远端 origin' };
      }
      if (sshKey && isSshRepoUrl(origin) && !existsSync(sshKey)) {
        return { ok: false, error: `SSH 私钥文件不存在：${sshKey}` };
      }
      const current = await this.readCurrentBranch(root);
      if (!current) {
        return { ok: false, error: '当前处于游离 HEAD 状态，无法推送' };
      }
      if (current !== branch) {
        return { ok: false, error: `当前分支 ${current} 与共享分支 ${branch} 不一致，请先切换到共享分支后再推送` };
      }
      if (!(await this.readHead(root))) {
        return { ok: false, error: '当前分支尚无提交，无法推送' };
      }
      try {
        await execGit(['push', '-u', 'origin', `HEAD:refs/heads/${branch}`], this.execOptions({
          cwd: root,
          timeoutMs: this.timeouts.network,
          sshKeyPath: sshKey,
          maxBuffer: GIT_DEFAULT_MAX_BUFFER
        }));
        return { ok: true, message: `已推送到 origin/${branch}` };
      } catch (error) {
        const detail = this.errorMessage(error);
        const stderr = error instanceof GitCommandError ? error.stderr : '';
        if (/\[rejected\]|non-fast-forward|fetch first|failed to push/i.test(`${stderr}\n${detail}`)) {
          return { ok: false, rejected: true, message: '远端已有新提交，请先拉取后再推送', error: detail };
        }
        return { ok: false, error: detail };
      }
    } catch (error) {
      return { ok: false, error: this.errorMessage(error) };
    }
  }

  async push(req: GitPushRequest): Promise<GitPushResponse> {
    try {
      const { repoRoot } = this.resolveRepoContext(req?.projectRoot, req?.projectCode);
      const branch = assertValidBranchName(GIT_SHARED_BRANCH);
      this.validateRepoUrl(req.repoUrl, false);
      await this.requireGit();
      return await this.withLock(repoRoot, () => this.pushUnlocked(repoRoot, branch, { sshKeyPath: req.sshKeyPath?.trim() || undefined }));
    } catch (error) {
      return { ok: false, error: this.errorMessage(error) };
    }
  }

  /** 本地分支是否仅含独立初始化提交（单提交且仅跟踪 .gitignore），对齐远端不会丢失本地内容 */
  private async isInitOnlyBranch(root: string): Promise<boolean> {
    try {
      const { stdout: countOut } = await execGit(['rev-list', '--count', 'HEAD'], this.execOptions({ cwd: root }));
      if (Number.parseInt(countOut.trim(), 10) !== 1) {
        return false;
      }
      const { stdout: filesOut } = await execGit(['ls-tree', '-r', '--name-only', 'HEAD'], this.execOptions({ cwd: root }));
      const files = filesOut.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
      return files.length > 0 && files.every(file => path.posix.basename(file) === '.gitignore');
    } catch {
      return false;
    }
  }

  /** 快进拉取共享分支（工作区须干净；分叉/冲突只报告不破坏工作区；本地仅含独立初始化提交时对齐远端） */
  async pull(req: GitPullRequest): Promise<GitPullResponse> {
    try {
      const { repoRoot, projectDir } = this.resolveRepoContext(req?.projectRoot, req?.projectCode);
      const branch = assertValidBranchName(GIT_SHARED_BRANCH);
      this.validateRepoUrl(req.repoUrl, false);
      const sshKey = req.sshKeyPath?.trim() || undefined;
      await this.requireGit();
      return await this.withLock(repoRoot, async () => {
        if (!existsSync(path.join(repoRoot, '.git'))) {
          throw new GitServiceError('项目尚未初始化 git 仓库');
        }
        const status = await this.computeStatus(repoRoot, projectDir, {});
        if (status.changes.length > 0 || status.conflicts.length > 0) {
          return { ok: false, updated: false, error: '工作区有未提交的改动，请先提交后再拉取' };
        }
        if (status.operation) {
          return { ok: false, updated: false, error: `检测到进行中的 ${status.operation} 操作，请先处理后再拉取` };
        }
        const origin = await this.readOriginUrl(repoRoot);
        if (!origin) {
          return { ok: false, updated: false, error: '未配置远端 origin' };
        }
        if (status.state === 'detached') {
          return { ok: false, updated: false, error: '当前处于游离 HEAD 状态，无法拉取' };
        }
        if (status.branch !== branch) {
          return { ok: false, updated: false, error: `当前分支 ${status.branch} 与共享分支 ${branch} 不一致，请先切换到共享分支后再拉取` };
        }
        if (sshKey && isSshRepoUrl(origin) && !existsSync(sshKey)) {
          return { ok: false, updated: false, error: `SSH 私钥文件不存在：${sshKey}` };
        }
        const before = await this.readHead(repoRoot);
        try {
          await execGit(['pull', '--ff-only', 'origin', branch], this.execOptions({
            cwd: repoRoot,
            timeoutMs: this.timeouts.network,
            sshKeyPath: sshKey,
            maxBuffer: GIT_DEFAULT_MAX_BUFFER
          }));
        } catch (error) {
          const detail = this.errorMessage(error);
          const diverged = /not possible to fast-forward|diverg|refusing to merge|unrelated histories|fatal: Not possible/i.test(
            `${detail}\n${error instanceof GitCommandError ? error.stderr : ''}`
          );
          // 独立初始化与远端共享分支历史无关（如另一工作区后推送了共享分支）：本地无额外内容时直接对齐远端
          if (diverged && (await this.isInitOnlyBranch(repoRoot))) {
            try {
              const remoteRef = `refs/remotes/origin/${branch}`;
              await execGit(['fetch', 'origin', `+refs/heads/${branch}:${remoteRef}`], this.execOptions({
                cwd: repoRoot,
                timeoutMs: this.timeouts.network,
                sshKeyPath: sshKey,
                maxBuffer: GIT_DEFAULT_MAX_BUFFER
              }));
              await execGit(['branch', `--set-upstream-to=origin/${branch}`, branch], this.execOptions({ cwd: repoRoot }));
              await execGit(['reset', '--hard', remoteRef], this.execOptions({ cwd: repoRoot }));
              const after = await this.readHead(repoRoot);
              const updated = !!after && before !== after;
              return {
                ok: true,
                updated,
                message: updated ? `本地为独立初始化，已对齐远端 origin/${branch}` : '已是最新，无需更新'
              };
            } catch {
              // 对齐失败按原分叉错误返回，不改动本地
            }
          }
          let conflicts: string[] = [];
          try {
            const after = await this.computeStatus(repoRoot, projectDir, {});
            conflicts = after.conflicts;
          } catch {
            conflicts = [];
          }
          return {
            ok: false,
            updated: false,
            conflicts,
            error: detail,
            ...(diverged ? { message: '本地与远端已分叉，无法快进合并，请人工处理' } : {})
          };
        }
        const after = await this.readHead(repoRoot);
        const updated = !!after && before !== after;
        return { ok: true, updated, message: updated ? `已从 origin/${branch} 拉取更新` : '已是最新，无需更新' };
      });
    } catch (error) {
      return { ok: false, updated: false, error: this.errorMessage(error) };
    }
  }

  /** 提交历史（最近 limit 条，默认 30，上限 200；仅列出涉及当前项目目录的提交） */
  async log(req: GitLogRequest): Promise<GitLogResponse> {
    try {
      const { repoRoot, projectDir } = this.resolveRepoContext(req?.projectRoot);
      await this.requireGit();
      if (!existsSync(path.join(repoRoot, '.git'))) {
        return { ok: false, commits: [], error: '项目尚未初始化 git 仓库' };
      }
      const rawLimit = typeof req.limit === 'number' && Number.isFinite(req.limit) ? Math.floor(req.limit) : 30;
      const limit = Math.min(200, Math.max(1, rawLimit));
      if (!(await this.readHead(repoRoot))) {
        return { ok: true, commits: [] };
      }
      const { stdout } = await execGit(
        ['log', `--max-count=${limit}`, '--format=%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%P%x1f%s%x1f%b%x1e', '--', projectDir],
        this.execOptions({ cwd: repoRoot, maxBuffer: GIT_DEFAULT_MAX_BUFFER })
      );
      return { ok: true, commits: parseLogOutput(stdout) };
    } catch (error) {
      return { ok: false, commits: [], error: this.errorMessage(error) };
    }
  }

  private async resolveCommit(root: string, ref: string): Promise<string> {
    try {
      const { stdout } = await execGit(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], this.execOptions({ cwd: root }));
      const hash = stdout.trim();
      if (!hash) {
        throw new GitServiceError(`未找到提交: ${ref}`);
      }
      return hash;
    } catch (error) {
      if (error instanceof GitServiceError) {
        throw error;
      }
      throw new GitServiceError(`未找到提交: ${ref}`);
    }
  }

  /** 提交详情：元信息 + 当前项目目录内的文件列表（状态/增删行数/二进制/重命名）+ 统计；base 缺省对比父提交（根提交对比空树） */
  async commitDetail(req: GitCommitDetailRequest): Promise<GitCommitDetailResponse> {
    try {
      const { repoRoot, projectDir } = this.resolveRepoContext(req?.projectRoot);
      const hashInput = typeof req?.hash === 'string' ? req.hash.trim() : '';
      if (!hashInput) {
        throw new GitServiceError('缺少 hash 字段');
      }
      if (!HASH_PATTERN.test(hashInput)) {
        throw new GitServiceError(`非法的提交 hash: ${hashInput}`);
      }
      const baseInput = typeof req.base === 'string' ? req.base.trim() : '';
      if (baseInput && !HASH_PATTERN.test(baseInput)) {
        throw new GitServiceError(`非法的基准提交 hash: ${baseInput}`);
      }
      await this.requireGit();
      if (!existsSync(path.join(repoRoot, '.git'))) {
        throw new GitServiceError('项目尚未初始化 git 仓库');
      }
      const fullHash = await this.resolveCommit(repoRoot, hashInput);
      const baseFull = baseInput ? await this.resolveCommit(repoRoot, baseInput) : undefined;

      const metaFormat = '%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%P%x1f%s%x1f%b';
      const { stdout: metaOut } = await execGit(['show', '-s', `--format=${metaFormat}`, fullHash], this.execOptions({ cwd: repoRoot }));
      const record = metaOut.replace(/^\r?\n+/, '');
      const fields = record.split('\x1f');
      const parents = (fields[5] ?? '').trim() ? (fields[5] ?? '').trim().split(/\s+/) : [];
      const rawBody = fields.slice(7).join('\x1f').replace(/\s+$/, '');
      const commit: GitCommitDetail = {
        hash: (fields[0] ?? fullHash).trim(),
        shortHash: (fields[1] ?? '').trim(),
        author: fields[2] ?? '',
        ...(fields[3] ? { email: fields[3] } : {}),
        date: (fields[4] ?? '').trim(),
        subject: fields[6] ?? '',
        parents,
        ...(rawBody.trim() ? { body: rawBody } : {})
      };

      // 对比基准：显式 base；否则父提交（根提交/无父 → diff-tree --root 对比空树；合并提交对比第一父）
      const diffBase = baseFull ?? (parents.length > 1 ? parents[0] : undefined);
      let nameStatusOut: string;
      let numstatOut: string;
      const execDiff = this.execOptions({ cwd: repoRoot, maxBuffer: GIT_DIFF_MAX_BUFFER, config: ['-c', 'core.quotepath=false'] });
      if (diffBase) {
        nameStatusOut = (await execGit(['diff', '--name-status', '-M', '-z', diffBase, fullHash, '--', projectDir], execDiff)).stdout;
        numstatOut = (await execGit(['diff', '--numstat', '-z', '-M', diffBase, fullHash, '--', projectDir], execDiff)).stdout;
      } else {
        nameStatusOut = (
          await execGit(['diff-tree', '--no-commit-id', '--name-status', '-r', '-M', '--root', '-z', fullHash, '--', projectDir], execDiff)
        ).stdout;
        numstatOut = (
          await execGit(['diff-tree', '--no-commit-id', '--numstat', '-r', '-M', '--root', '-z', fullHash, '--', projectDir], execDiff)
        ).stdout;
      }
      const files = mergeCommitFiles(
        scopeNameStatusEntries(parseNameStatusZ(nameStatusOut), projectDir),
        scopeNumstatEntries(parseNumstatZ(numstatOut), projectDir)
      );
      const additions = files.reduce((sum, file) => sum + (file.binary ? 0 : file.additions), 0);
      const deletions = files.reduce((sum, file) => sum + (file.binary ? 0 : file.deletions), 0);
      const stats: GitDiffStats = { additions, deletions, files: files.length };
      return { ok: true, commit, files, stats };
    } catch (error) {
      return { ok: false, files: [], error: this.errorMessage(error) };
    }
  }

  // ---------- diff ----------

  private normalizeDiffRef(raw: unknown, field: string, allowWorktree: boolean): string | undefined {
    if (raw === undefined || raw === null) {
      return undefined;
    }
    if (typeof raw !== 'string') {
      throw new GitServiceError(`${field} 不合法`);
    }
    const value = raw.trim();
    if (!value) {
      return undefined;
    }
    if (value === 'HEAD') {
      return 'HEAD';
    }
    if (value === 'WORKTREE') {
      if (!allowWorktree) {
        throw new GitServiceError('from 不支持 WORKTREE');
      }
      return 'WORKTREE';
    }
    if (HASH_PATTERN.test(value)) {
      return value.toLowerCase();
    }
    throw new GitServiceError(`${field} 不合法：仅支持 HEAD、提交 hash 或 WORKTREE`);
  }

  /** 为未跟踪文件手工生成 unified diff（>2MB 或含 NUL → binary） */
  private async buildUntrackedDiff(root: string, relPath: string): Promise<GitDiffResponse | undefined> {
    const abs = path.join(root, ...relPath.split('/'));
    let stat;
    try {
      stat = await fsp.stat(abs);
    } catch {
      return undefined;
    }
    if (!stat.isFile()) {
      return undefined;
    }
    if (stat.size > UNTRACKED_DIFF_MAX_BYTES) {
      return { ok: true, diff: '', truncated: false, binary: true };
    }
    let buffer: Buffer;
    try {
      buffer = await fsp.readFile(abs);
    } catch {
      return undefined;
    }
    if (buffer.includes(0)) {
      return { ok: true, diff: '', truncated: false, binary: true };
    }
    const content = buffer.toString('utf8');
    const contentLines = content.split('\n');
    let noNewlineAtEnd = false;
    if (contentLines.length > 0 && contentLines[contentLines.length - 1] === '') {
      contentLines.pop();
    } else if (content.length > 0) {
      noNewlineAtEnd = true;
    }
    const lines: string[] = [
      `diff --git a/${relPath} b/${relPath}`,
      'new file mode 100644',
      'index 0000000..0000000',
      '--- /dev/null',
      `+++ b/${relPath}`
    ];
    if (contentLines.length > 0) {
      lines.push(`@@ -0,0 +1,${contentLines.length} @@`);
      for (const line of contentLines) {
        lines.push(`+${line}`);
      }
      if (noNewlineAtEnd) {
        lines.push('\\ No newline at end of file');
      }
    }
    return finalizeDiff(`${lines.join('\n')}\n`, false);
  }

  private async isTrackedFile(root: string, relPath: string): Promise<boolean> {
    try {
      await execGit(['ls-files', '--error-unmatch', '--', relPath], this.execOptions({ cwd: root, literalPathspecs: true }));
      return true;
    } catch {
      return false;
    }
  }

  /** 工作区 diff（默认 HEAD vs 工作区；仅限当前项目目录；可限定单文件；未跟踪文件手工生成） */
  async diff(req: GitDiffRequest): Promise<GitDiffResponse> {
    try {
      const { projectRoot, repoRoot, projectDir } = this.resolveRepoContext(req?.projectRoot);
      const from = this.normalizeDiffRef(req.from, 'from', false) ?? 'HEAD';
      const to = this.normalizeDiffRef(req.to, 'to', true) ?? 'WORKTREE';
      const relPath = typeof req.path === 'string' && req.path.trim() !== '' ? sanitizeRelPath(req.path, 'path') : undefined;
      const repoRelPath = relPath ? `${projectDir}/${relPath}` : undefined;
      await this.requireGit();
      if (!existsSync(path.join(repoRoot, '.git'))) {
        throw new GitServiceError('项目尚未初始化 git 仓库');
      }
      const diffExec = this.execOptions({
        cwd: repoRoot,
        maxBuffer: GIT_DIFF_MAX_BUFFER,
        config: ['-c', 'core.quotepath=false'],
        literalPathspecs: true
      });

      if (to === 'WORKTREE') {
        const args = ['diff', '--no-color', '--no-ext-diff', `--relative=${projectDir}`, from, '--'];
        if (repoRelPath) {
          args.push(repoRelPath);
        }
        let diffText: string;
        try {
          diffText = (await execGit(args, diffExec)).stdout;
        } catch (error) {
          // unborn HEAD（diff HEAD 失败）时，单文件未跟踪仍可手工生成 diff
          if (relPath && repoRelPath && isUnknownHeadError(error) && !(await this.isTrackedFile(repoRoot, repoRelPath))) {
            const untracked = await this.buildUntrackedDiff(projectRoot, relPath);
            if (untracked) {
              return untracked;
            }
          }
          throw error;
        }
        if (relPath && repoRelPath && !(await this.isTrackedFile(repoRoot, repoRelPath))) {
          const untracked = await this.buildUntrackedDiff(projectRoot, relPath);
          if (untracked) {
            return untracked;
          }
        }
        return finalizeDiff(diffText, isBinaryDiffText(diffText));
      }

      const args = ['diff', '--no-color', '--no-ext-diff', `--relative=${projectDir}`, from, to, '--'];
      if (repoRelPath) {
        args.push(repoRelPath);
      }
      const { stdout } = await execGit(args, diffExec);
      return finalizeDiff(stdout, isBinaryDiffText(stdout));
    } catch (error) {
      return { ok: false, diff: '', truncated: false, binary: false, error: this.errorMessage(error) };
    }
  }

  /** 读取项目一致性审查基线（refs/dataforge/baseline/<projectCode>）状态 */
  async getBaseline(req: GitBaselineRequest): Promise<GitBaselineResponse> {
    try {
      const { repoRoot, projectDir } = this.resolveRepoContext(req?.projectRoot);
      const ref = projectBaselineRef(projectDir);
      await this.requireGit();
      return await this.withLock(repoRoot, async () => {
        if (!existsSync(path.join(repoRoot, '.git'))) {
          throw new GitServiceError('项目尚未初始化 git 仓库');
        }
        const commit = await this.readBaselineCommit(repoRoot, ref);
        const response: GitBaselineResponse = {
          ok: true,
          ref,
          exists: !!commit
        };
        if (commit) {
          const { stdout } = await execGit(['rev-parse', `${commit}^{tree}`], this.execOptions({ cwd: repoRoot }));
          response.commit = commit;
          response.tree = stdout.trim();
        }
        return response;
      });
    } catch (error) {
      return { ok: false, ref: GIT_BASELINE_REF, exists: false, error: this.errorMessage(error) };
    }
  }

  /**
   * 推进项目一致性审查基线：把当前项目目录工作区（含未跟踪文件）快照为 refs/dataforge/baseline/<projectCode>。
   * 生成快照提交（commit-tree）但不切换/修改用户分支与真实 index；其他项目基线不受影响。
   */
  async advanceBaseline(req: GitBaselineAdvanceRequest): Promise<GitBaselineAdvanceResponse> {
    try {
      const { repoRoot, projectDir } = this.resolveRepoContext(req?.projectRoot);
      const ref = projectBaselineRef(projectDir);
      await this.requireGit();
      const author = normalizeAuthor(req?.author);
      const message =
        typeof req?.message === 'string' && req.message.trim() ? req.message.trim() : BASELINE_COMMIT_MESSAGE;
      const expected =
        typeof req?.expectedFingerprint === 'string' && req.expectedFingerprint.trim()
          ? req.expectedFingerprint.trim()
          : undefined;
      return await this.withLock(repoRoot, async () => {
        if (!existsSync(path.join(repoRoot, '.git'))) {
          throw new GitServiceError('项目尚未初始化 git 仓库');
        }
        const operation = detectOperation(path.join(repoRoot, '.git'));
        if (operation) {
          throw new GitServiceError(`检测到进行中的 ${operation} 操作，请先处理后再推进基线`);
        }
        if (expected) {
          const current = await this.collectBaselineChangesUnlocked(repoRoot, projectDir, { includeDiffs: true });
          if (current.diffFingerprint !== expected) {
            return {
              ok: false,
              ref,
              error: '当前工作区变更已变化（指纹不一致），请重新审查后再推进基线'
            };
          }
        }
        const baselineCommit = await this.readBaselineCommit(repoRoot, ref);
        const tree = await this.snapshotWorktreeTree(repoRoot, projectDir, baselineCommit);
        const { stdout } = await execGit(
          ['-c', `user.name=${author.name}`, '-c', `user.email=${author.email}`, 'commit-tree', tree, '-m', message],
          this.execOptions({
            cwd: repoRoot,
            env: {
              GIT_AUTHOR_NAME: author.name,
              GIT_AUTHOR_EMAIL: author.email,
              GIT_COMMITTER_NAME: author.name,
              GIT_COMMITTER_EMAIL: author.email
            }
          })
        );
        const commit = stdout.trim();
        if (!commit) {
          throw new GitServiceError('生成基线快照提交失败');
        }
        await execGit(['update-ref', ref, commit], this.execOptions({ cwd: repoRoot }));
        return { ok: true, ref, commit, tree };
      });
    } catch (error) {
      return { ok: false, ref: GIT_BASELINE_REF, error: this.errorMessage(error) };
    }
  }

  /**
   * 采集当前项目相对一致性基线的变更（基线快照树 vs 当前工作区快照树，含未跟踪文件，限定项目目录）。
   * 无基线时回退 HEAD；无 HEAD 时相对空树全量列出（baselineSource=none）。
   */
  async baselineChanges(req: GitBaselineChangesRequest): Promise<GitBaselineChangesResponse> {
    try {
      const { repoRoot, projectDir } = this.resolveRepoContext(req?.projectRoot);
      await this.requireGit();
      return await this.withLock(repoRoot, async () => {
        if (!existsSync(path.join(repoRoot, '.git'))) {
          throw new GitServiceError('项目尚未初始化 git 仓库');
        }
        const operation = detectOperation(path.join(repoRoot, '.git'));
        if (operation) {
          throw new GitServiceError(`检测到进行中的 ${operation} 操作，请先处理后再审查变更`);
        }
        return await this.collectBaselineChangesUnlocked(repoRoot, projectDir, req);
      });
    } catch (error) {
      return { ok: false, ref: GIT_BASELINE_REF, baselineSource: 'none', files: [], error: this.errorMessage(error) };
    }
  }

  /** 测试连接：ls-remote 列出远端分支（上限 200），可检查指定分支是否存在 */
  async testConnection(req: GitTestConnectionRequest): Promise<GitTestConnectionResponse> {
    try {
      const repoUrl = this.validateRepoUrl(req?.repoUrl, true) as string;
      const sshKey = req.sshKeyPath?.trim() || undefined;
      const branch = typeof req.branch === 'string' && req.branch.trim() ? req.branch.trim() : undefined;
      if (branch) {
        assertValidBranchName(branch);
      }
      await this.requireGit();
      if (sshKey && isSshRepoUrl(repoUrl) && !existsSync(sshKey)) {
        return { ok: false, error: `SSH 私钥文件不存在：${sshKey}` };
      }
      const { stdout } = await execGit(['ls-remote', '--heads', repoUrl], this.execOptions({
        timeoutMs: this.timeouts.lsRemote,
        sshKeyPath: sshKey,
        maxBuffer: GIT_DEFAULT_MAX_BUFFER
      }));
      const refs: string[] = [];
      const seen = new Set<string>();
      for (const line of stdout.split(/\r?\n/)) {
        const parts = line.trim().split(/\s+/);
        if (parts.length < 2) {
          continue;
        }
        const ref = parts[1];
        if (!ref.startsWith('refs/heads/')) {
          continue;
        }
        const name = ref.slice('refs/heads/'.length);
        if (name && !seen.has(name)) {
          seen.add(name);
          refs.push(name);
        }
      }
      const branches = refs.slice(0, 200);
      const response: GitTestConnectionResponse = {
        ok: true,
        branches,
        ...(branch !== undefined ? { branchExists: seen.has(branch) } : {}),
        message: `连接成功，远端共有 ${refs.length} 个分支`
      };
      return response;
    } catch (error) {
      return { ok: false, error: this.errorMessage(error) };
    }
  }
}

// ============================== 工厂 / 默认实例 ==============================

/** 创建 GitService（路由与测试均可注入 options） */
export function createGitService(options: GitServiceOptions = {}): GitService {
  return new GitService(options);
}

let sharedService: GitService | undefined;

/** 默认 GitService 单例（allowedRoot = ~/.dataforge；懒加载） */
export function getDefaultGitService(): GitService {
  if (!sharedService) {
    sharedService = createGitService();
  }
  return sharedService;
}
