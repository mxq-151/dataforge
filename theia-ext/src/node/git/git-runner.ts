/**
 * git 子进程执行封装（仅本地后端使用，不对智能体开放）。
 *
 * 设计要点：
 * - 通过 `child_process.execFile` + 参数数组执行，绝不拼 shell 字符串（无命令注入面）；
 * - 固定 `GIT_TERMINAL_PROMPT=0`，标准输入不提供交互；`windowsHide: true`、`shell: false`；
 * - 公共默认参数前缀 `-c protocol.ext.allow=never`（禁止 ext:: 危险协议）；
 * - SSH 私钥经 `GIT_SSH_COMMAND` 注入（`IdentitiesOnly=yes` + `StrictHostKeyChecking=accept-new` + `BatchMode=yes`）；
 * - 支持临时 index（`GIT_INDEX_FILE`）与字面量 pathspec（`GIT_LITERAL_PATHSPECS=1`）；
 * - 超时 SIGKILL、输出上限 maxBuffer、失败抛 `GitCommandError`（message 取错误首行、≤ 500 字符、URL 凭据脱敏）；
 * - `detectGit()` / `requireGit()`：`git --version` ≥ 2.30（支持 `DATAFORGE_GIT_BIN` 指定可执行文件）。
 */
import { execFile, type ExecFileException } from 'node:child_process';

/** 最低要求的 git 版本 */
export const GIT_MIN_VERSION = '2.30';
export const GIT_MIN_MAJOR = 2;
export const GIT_MIN_MINOR = 30;

/** 默认超时（毫秒）：本地 15s / 网络 60s / clone 5min / ls-remote 15s */
export const GIT_TIMEOUTS = {
  local: 15_000,
  network: 60_000,
  clone: 300_000,
  lsRemote: 15_000
} as const;
export type GitTimeoutKind = keyof typeof GIT_TIMEOUTS;

/** 默认输出上限（字节） */
export const GIT_DEFAULT_MAX_BUFFER = 10 * 1024 * 1024;
/** diff 输出上限（字节） */
export const GIT_DIFF_MAX_BUFFER = 20 * 1024 * 1024;

/** 公共默认参数前缀：禁止 ext:: 协议（防命令注入） */
export const GIT_BASE_ARGS: readonly string[] = ['-c', 'protocol.ext.allow=never'];

/** 提交作者缺省值（与规划一致） */
export const GIT_FALLBACK_AUTHOR = { name: 'DataForge', email: 'dataforge@local' } as const;

/** 错误消息最大长度（字符） */
const MAX_ERROR_MESSAGE_LENGTH = 500;

// ============================== 错误类型 ==============================

export interface GitCommandErrorInit {
  message: string;
  args: string[];
  stdout?: string;
  stderr?: string;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  timedOut?: boolean;
  causedBy?: unknown;
}

/** git 子进程失败（非零退出 / 超时 / 启动失败 / 输出超限） */
export class GitCommandError extends Error {
  readonly args: string[];
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;

  constructor(init: GitCommandErrorInit) {
    super(init.message);
    this.name = 'GitCommandError';
    this.args = init.args;
    this.stdout = init.stdout ?? '';
    this.stderr = init.stderr ?? '';
    this.exitCode = init.exitCode ?? null;
    this.signal = init.signal ?? null;
    this.timedOut = init.timedOut === true;
    if (init.causedBy !== undefined) {
      (this as { cause?: unknown }).cause = init.causedBy;
    }
  }
}

// ============================== 文本处理 ==============================

/**
 * 把 URL 里的 `user:pass@` 脱敏为 `***@`（如 https://user:token@host/x.git → https://***@host/x.git）。
 * 仅处理带协议头的 URL；普通文本不受影响。
 */
export function redactSecrets(text: string): string {
  if (typeof text !== 'string' || !text) {
    return text ?? '';
  }
  return text.replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/g, '$1***@');
}

/** 截断到指定长度（保留首行语义，超长以省略号结尾） */
function truncateMessage(text: string, maxLength = MAX_ERROR_MESSAGE_LENGTH): string {
  if (text.length <= maxLength) {
    return text;
  }
  return `${text.slice(0, Math.max(1, maxLength - 1))}…`;
}

/**
 * 从 git stderr / 错误文本里提炼一行可读消息：
 * 优先取 fatal:/error:/`! [rejected]` 这类关键行，否则取首个非空行；结果脱敏并截断 ≤ 500 字符。
 */
export function summarizeGitErrorText(text: string): string {
  const cleaned = redactSecrets(String(text ?? '').replace(/\r\n?/g, '\n')).trim();
  if (!cleaned) {
    return '';
  }
  const lines = cleaned
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0);
  const preferred =
    lines.find(line => /^(fatal|error):/i.test(line)) ??
    lines.find(line => /^!\s*\[/.test(line)) ??
    lines.find(line => /rejected|non-fast-forward|fetch first|failed to push|permission denied/i.test(line));
  return truncateMessage(preferred ?? lines[0] ?? cleaned);
}

/** 错误信息规整：优先使用 git stderr，stderr 为空时退回错误消息 */
export function normalizeGitErrorMessage(stderr: string | undefined | null, fallbackMessage: string | undefined | null): string {
  const fromStderr = summarizeGitErrorText(stderr ?? '');
  if (fromStderr) {
    return fromStderr;
  }
  return summarizeGitErrorText(fallbackMessage ?? '');
}

// ============================== 环境与参数构造 ==============================

/**
 * POSIX shell 单引号转义（Git for Windows 也通过 sh 执行 GIT_SSH_COMMAND，同样适用）。
 * 单引号内除单引号外的所有字符（含空格、反斜杠、$、`）均为字面量；单引号写成 `'"'"'`。
 */
export function quoteShellArg(value: string): string {
  const text = String(value ?? '');
  if (text.length === 0) {
    return "''";
  }
  return `'${text.replace(/'/g, `'"'"'`)}'`;
}

/** 构造 GIT_SSH_COMMAND（含空格/单引号路径安全；Windows 路径统一为正斜杠） */
export function buildGitSshCommand(sshKeyPath: string): string {
  let key = String(sshKeyPath ?? '').trim();
  if (process.platform === 'win32') {
    key = key.replace(/\\/g, '/');
  }
  return `ssh -i ${quoteShellArg(key)} -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o BatchMode=yes`;
}

/** 解析 git 可执行文件：显式参数 > 环境变量 DATAFORGE_GIT_BIN > 'git' */
export function resolveGitBin(explicit?: string): string {
  const fromOption = explicit?.trim();
  if (fromOption) {
    return fromOption;
  }
  const fromEnv = process.env.DATAFORGE_GIT_BIN?.trim();
  return fromEnv || 'git';
}

export interface GitEnvOptions {
  env?: Record<string, string | undefined>;
  sshKeyPath?: string;
  /** 临时 index 文件（GIT_INDEX_FILE）；不传时会清除继承的 GIT_INDEX_FILE，避免污染真实暂存区 */
  indexFile?: string;
  /** 字面量 pathspec（GIT_LITERAL_PATHSPECS=1） */
  literalPathspecs?: boolean;
}

/** 构造 git 子进程环境变量（继承 process.env；固定 GIT_TERMINAL_PROMPT=0） */
export function buildGitEnv(options: GitEnvOptions = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...(options.env ?? {}) };
  env.GIT_TERMINAL_PROMPT = '0';
  if (options.sshKeyPath && options.sshKeyPath.trim()) {
    env.GIT_SSH_COMMAND = buildGitSshCommand(options.sshKeyPath);
  }
  if (options.indexFile) {
    env.GIT_INDEX_FILE = options.indexFile;
  } else {
    delete env.GIT_INDEX_FILE;
  }
  if (options.literalPathspecs) {
    env.GIT_LITERAL_PATHSPECS = '1';
  } else {
    delete env.GIT_LITERAL_PATHSPECS;
  }
  return env;
}

export interface GitExecOptions extends GitEnvOptions {
  cwd?: string;
  /** 超时毫秒；缺省 GIT_TIMEOUTS.local（15s） */
  timeoutMs?: number;
  /** 输出上限（字节）；缺省 10MB，diff 可传 20MB */
  maxBuffer?: number;
  /** 指定 git 可执行文件；缺省按 resolveGitBin() */
  gitBin?: string;
  /** 追加的 -c 配置（位于默认前缀之后、子命令之前） */
  config?: string[];
  /** 不追加默认参数前缀（仅用于 git --version 检测） */
  skipBaseArgs?: boolean;
}

export interface GitExecResult {
  stdout: string;
  stderr: string;
}

function toGitCommandError(
  error: ExecFileException,
  args: string[],
  stdout: string,
  stderr: string,
  bin: string,
  timeoutMs: number
): GitCommandError {
  const errno = error as ExecFileException & NodeJS.ErrnoException;
  const exitCode = typeof errno.code === 'number' ? errno.code : null;
  const signal = errno.signal ?? null;
  const killed = errno.killed === true && signal === 'SIGKILL';

  if (errno.code === 'ENOENT') {
    return new GitCommandError({
      message: truncateMessage(`未找到 git 可执行文件：${bin}`),
      args,
      stdout,
      stderr,
      exitCode: null,
      signal,
      causedBy: error
    });
  }
  if (killed) {
    return new GitCommandError({
      message: truncateMessage(`git 命令执行超时（${timeoutMs}ms）：git ${args[0] ?? ''}`),
      args,
      stdout,
      stderr,
      exitCode: null,
      signal,
      timedOut: true,
      causedBy: error
    });
  }
  if (errno.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    return new GitCommandError({
      message: truncateMessage(`git 输出超过上限（${args[0] ?? ''}）`),
      args,
      stdout,
      stderr,
      exitCode: null,
      signal,
      causedBy: error
    });
  }
  const message = normalizeGitErrorMessage(stderr, error.message) || 'git 命令执行失败';
  return new GitCommandError({
    message,
    args,
    stdout,
    stderr,
    exitCode,
    signal,
    causedBy: error
  });
}

/**
 * 执行 git 子进程。
 * @param args git 子命令及参数（不含 git 可执行文件与默认 `-c` 前缀）
 */
export function execGit(args: string[], options: GitExecOptions = {}): Promise<GitExecResult> {
  const bin = resolveGitBin(options.gitBin);
  const fullArgs = [...(options.skipBaseArgs ? [] : GIT_BASE_ARGS), ...(options.config ?? []), ...args];
  const env = buildGitEnv(options);
  const timeoutMs = options.timeoutMs ?? GIT_TIMEOUTS.local;
  const maxBuffer = options.maxBuffer ?? GIT_DEFAULT_MAX_BUFFER;

  return new Promise<GitExecResult>((resolve, reject) => {
    let settled = false;
    const callback = (error: ExecFileException | null, stdout: string, stderr: string): void => {
      if (settled) {
        return;
      }
      settled = true;
      const out = typeof stdout === 'string' ? stdout : (stdout as Buffer | undefined)?.toString('utf8') ?? '';
      const err = typeof stderr === 'string' ? stderr : (stderr as Buffer | undefined)?.toString('utf8') ?? '';
      if (!error) {
        resolve({ stdout: out, stderr: err });
        return;
      }
      reject(toGitCommandError(error, fullArgs, out, err, bin, timeoutMs));
    };
    try {
      execFile(
        bin,
        fullArgs,
        {
          cwd: options.cwd,
          env,
          encoding: 'utf8',
          timeout: timeoutMs,
          killSignal: 'SIGKILL',
          maxBuffer,
          windowsHide: true,
          shell: false
        },
        callback
      );
    } catch (error) {
      reject(toGitCommandError(error as ExecFileException, fullArgs, '', '', bin, timeoutMs));
    }
  });
}

// ============================== 版本检测 ==============================

export interface GitVersionInfo {
  version: string;
  major: number;
  minor: number;
  patch?: number;
}

export interface GitDetection {
  available: boolean;
  bin: string;
  version?: string;
  major?: number;
  minor?: number;
  /** 不可用原因（未安装 / 版本过低 / 输出不可解析） */
  reason?: string;
}

/** 解析 `git version 2.50.1 (Apple Git-155)` 形式的版本输出 */
export function parseGitVersion(text: string): GitVersionInfo | undefined {
  const match = /git version (\d+)\.(\d+)(?:\.(\d+))?/i.exec(String(text ?? ''));
  if (!match) {
    return undefined;
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = match[3] !== undefined ? Number(match[3]) : undefined;
  return {
    version: `${major}.${minor}${patch !== undefined ? `.${patch}` : ''}`,
    major,
    minor,
    ...(patch !== undefined ? { patch } : {})
  };
}

/** 版本是否满足 ≥ 2.30 */
export function isGitVersionSupported(info: { major: number; minor: number }): boolean {
  return info.major > GIT_MIN_MAJOR || (info.major === GIT_MIN_MAJOR && info.minor >= GIT_MIN_MINOR);
}

/** 按可执行文件缓存成功检测结果（失败不缓存，安装/修复后可立即恢复） */
const detectionCache = new Map<string, Promise<GitDetection>>();

/** 清空检测缓存（测试用） */
export function resetGitDetectionCache(): void {
  detectionCache.clear();
}

/** 检测 git 是否可用且版本 ≥ 2.30；可用结果缓存 */
export function detectGit(options: { gitBin?: string } = {}): Promise<GitDetection> {
  const bin = resolveGitBin(options.gitBin);
  const cached = detectionCache.get(bin);
  if (cached) {
    return cached;
  }
  const pending = (async (): Promise<GitDetection> => {
    try {
      const { stdout, stderr } = await execGit(['--version'], {
        gitBin: bin,
        skipBaseArgs: true,
        timeoutMs: 5_000,
        maxBuffer: 64 * 1024
      });
      const parsed = parseGitVersion(`${stdout}\n${stderr}`);
      if (!parsed) {
        return { available: false, bin, reason: `无法解析 git 版本输出：${summarizeGitErrorText(stdout || stderr) || '(空)'}` };
      }
      if (!isGitVersionSupported(parsed)) {
        return {
          available: false,
          bin,
          version: parsed.version,
          major: parsed.major,
          minor: parsed.minor,
          reason: `git 版本过低（当前 ${parsed.version}，要求 ${GIT_MIN_VERSION} 及以上）`
        };
      }
      return { available: true, bin, version: parsed.version, major: parsed.major, minor: parsed.minor };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return { available: false, bin, reason };
    }
  })();
  void pending.then(result => {
    if (!result.available) {
      detectionCache.delete(bin);
    }
  });
  detectionCache.set(bin, pending);
  return pending;
}

/** 返回 git 版本号（如 `2.50.1`）；不可用或版本过低返回 undefined */
export async function gitVersion(options: { gitBin?: string } = {}): Promise<string | undefined> {
  const detection = await detectGit(options);
  return detection.available ? detection.version : undefined;
}

/** 要求 git 可用且版本 ≥ 2.30，否则抛出明确中文错误 */
export async function requireGit(options: { gitBin?: string } = {}): Promise<{ bin: string; version: string }> {
  const detection = await detectGit(options);
  if (!detection.available || !detection.version) {
    throw new Error(`未检测到 git 命令（要求 ${GIT_MIN_VERSION} 及以上）`);
  }
  return { bin: detection.bin, version: detection.version };
}
