/**
 * 通用 sidecar 进程管理器：只管进程生命周期，不懂任何引擎协议。
 *
 * - start 单飞：同一 spec.id 并发调用共享同一次启动。
 * - 就绪策略：http 轮询 / handshake 由适配器 markReady / immediate。
 * - 异常退出按 spec.restart 退避重启；主动 stop 不重启。
 * - 日志环形缓冲，默认脱敏 sk-* / Bearer / token。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import type { EngineRuntimeConfig } from '../../common/agent/engine.js';

export interface SidecarLaunch {
  command: string;
  args: string[];
  env: Record<string, string | undefined>;
  cwd: string;
}

export type ReadinessStrategy =
  | {
      kind: 'http';
      url: string;
      expectStatus?: number;
      timeoutMs: number;
      intervalMs?: number;
      headers?: Record<string, string> | (() => Record<string, string>);
      /** 在状态码匹配后校验响应内容；返回 false 时继续轮询。 */
      validate?: (response: Response) => Promise<boolean> | boolean;
    }
  | { kind: 'handshake'; timeoutMs: number }
  | { kind: 'immediate' };

export interface SidecarSpec {
  id: string;
  resolveLaunch(config: EngineRuntimeConfig): SidecarLaunch | null;
  readiness: ReadinessStrategy;
  shutdown?: { signal?: NodeJS.Signals; graceMs?: number };
  restart?: { maxAttempts: number; backoffMs: number; backoffFactor?: number };
  redact?: (line: string) => string;
}

export interface SidecarStatus {
  id: string;
  state: 'stopped' | 'starting' | 'ready' | 'degraded' | 'failed';
  pid?: number;
  startedAt?: number;
  restarts: number;
  lastError?: string;
}

export interface SidecarHandle {
  id: string;
  child: ChildProcess;
  status: SidecarStatus;
}

interface SidecarRecord {
  spec: SidecarSpec;
  config: EngineRuntimeConfig;
  child?: ChildProcess;
  status: SidecarStatus;
  logs: string[];
  startup?: Promise<SidecarStatus>;
  stopping?: boolean;
  readinessTimer?: ReturnType<typeof setTimeout>;
  restartTimer?: ReturnType<typeof setTimeout>;
  restartAttempts: number;
}

const LOG_LIMIT = 500;

const DEFAULT_REDACT = (line: string): string =>
  line
    .replace(/\bsk-[A-Za-z0-9_-]{6,}\b/g, 'sk-***')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]{6,}/gi, '$1***')
    .replace(/(Basic\s+)[A-Za-z0-9+/=_-]{6,}/gi, '$1***')
    .replace(/(OPENCODE_SERVER_PASSWORD["']?\s*[:=]\s*["']?)[^\s,"']+/gi, '$1***')
    .replace(/(x-dataforge-token["']?\s*[:=]\s*)[^\s,"']+/gi, '$1***');

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

const WINDOWS_BATCH_RE = /\.(cmd|bat)$/i;

/**
 * Windows 批处理（.cmd/.bat）的启动参数构造。
 *
 * Node ≥ 20.12/18.20（CVE-2024-27980 修复）在 shell:false 下 spawn 批处理会同步抛 EINVAL；
 * 必须经 cmd.exe 启动。这里复刻 Node shell:true 的 `cmd.exe /d /s /c "<整行>"` 机制
 * （windowsVerbatimArguments + 首尾整体引号），但对每个参数按 cmd.exe 规则补引号——
 * Node 原生 shell:true 不给参数加引号，含空格的路径会被拆散。
 * 局限：cmd.exe 会展开 %VAR%，参数中的裸 % 无法完全转义（与官方 dsh.cmd 的 %* 行为一致）。
 * 纯函数便于测试；返回 null 表示非批处理，走普通 spawn。
 */
export function buildWindowsBatchSpawn(
  command: string,
  args: string[],
  platform: NodeJS.Platform = process.platform
): { file: string; args: string[] } | null {
  if (platform !== 'win32' || !WINDOWS_BATCH_RE.test(command)) {
    return null;
  }
  const quote = (value: string): string =>
    value === '' || /[\s"]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value;
  const cmdline = [command, ...args].map(quote).join(' ');
  return {
    file: process.env.comspec || 'cmd.exe',
    args: ['/d', '/s', '/c', `"${cmdline}"`]
  };
}

export class SidecarSupervisor {
  private readonly records = new Map<string, SidecarRecord>();
  private readonly exitListeners = new Map<string, Set<(code: number | null, signal: string | null) => void>>();

  async start(spec: SidecarSpec, config: EngineRuntimeConfig): Promise<SidecarStatus> {
    const existing = this.records.get(spec.id);
    if (existing) {
      if (existing.status.state === 'ready') {
        return { ...existing.status };
      }
      if (existing.startup) {
        return existing.startup;
      }
      if (existing.child && existing.child.exitCode === null) {
        // 进程在但未就绪（handshake 阶段）：交给调用方继续 handshake。
        return { ...existing.status };
      }
      await this.stop(spec.id);
    }

    const record: SidecarRecord = {
      spec,
      config,
      status: { id: spec.id, state: 'starting', restarts: existing?.status.restarts ?? 0 },
      logs: [],
      restartAttempts: 0
    };
    this.records.set(spec.id, record);
    record.startup = this.launch(record).finally(() => {
      record.startup = undefined;
    });
    return record.startup;
  }

  private async launch(record: SidecarRecord): Promise<SidecarStatus> {
    const { spec, config } = record;
    const launch = spec.resolveLaunch(config);
    if (!launch) {
      record.status = { ...record.status, state: 'failed', lastError: '未找到可执行文件' };
      throw new Error(`${spec.id}: 未找到可执行文件`);
    }

    const batch = buildWindowsBatchSpawn(launch.command, launch.args);
    const child = batch
      ? spawn(batch.file, batch.args, {
          cwd: launch.cwd,
          env: { ...(process.env as Record<string, string | undefined>), ...launch.env },
          windowsHide: true,
          windowsVerbatimArguments: true,
          stdio: ['pipe', 'pipe', 'pipe']
        })
      : spawn(launch.command, launch.args, {
          cwd: launch.cwd,
          env: { ...(process.env as Record<string, string | undefined>), ...launch.env },
          shell: false,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe']
        });
    record.child = child;
    record.status = {
      id: spec.id,
      state: 'starting',
      pid: child.pid,
      startedAt: Date.now(),
      restarts: record.status.restarts
    };
    this.capture(record, child);

    child.on('error', error => {
      record.status = { ...record.status, state: 'failed', lastError: error.message };
      this.log(record, `[spawn-error] ${error.message}`);
    });
    child.on('exit', (code, signal) => {
      this.log(record, `[exit] code=${code ?? '?'} signal=${signal ?? '?'}`);
      for (const listener of this.exitListeners.get(spec.id) ?? []) {
        try {
          listener(code, signal);
        } catch (error) {
          console.warn(`[sidecar:${spec.id}] onExit 回调异常`, error);
        }
      }
      if (record.child !== child) {
        return;
      }
      record.child = undefined;
      record.status = { ...record.status, pid: undefined };
      if (record.stopping) {
        record.status = { ...record.status, state: 'stopped' };
        return;
      }
      record.status = { ...record.status, state: 'degraded', lastError: `进程退出 (code=${code ?? '?'})` };
      this.scheduleRestart(record);
    });

    if (spec.readiness.kind === 'immediate') {
      record.status = { ...record.status, state: 'ready' };
      return { ...record.status };
    }
    if (spec.readiness.kind === 'handshake') {
      const timer = setTimeout(() => {
        if (record.status.state === 'starting') {
          record.status = { ...record.status, state: 'failed', lastError: 'handshake 超时' };
        }
      }, spec.readiness.timeoutMs);
      timer.unref?.();
      record.readinessTimer = timer;
      return { ...record.status };
    }

    const deadline = Date.now() + spec.readiness.timeoutMs;
    const interval = spec.readiness.intervalMs ?? 250;
    while (Date.now() < deadline) {
      if (record.status.state === 'ready') {
        return { ...record.status };
      }
      if (record.status.state === 'failed' || !record.child) {
        break;
      }
      try {
        const readiness = spec.readiness;
        const headers = typeof readiness.headers === 'function' ? readiness.headers() : readiness.headers;
        const response = await fetch(readiness.url, {
          headers,
          signal: AbortSignal.timeout(Math.min(2000, interval * 4))
        });
        if (response.status === (readiness.expectStatus ?? 200) && (!readiness.validate || (await readiness.validate(response)))) {
          record.status = { ...record.status, state: 'ready' };
          this.clearReadinessTimer(record);
          return { ...record.status };
        }
      } catch {
        // 还没起来，或响应尚不是预期协议
      }
      await sleep(interval);
    }
    record.status = {
      ...record.status,
      state: 'failed',
      lastError: `就绪超时（${spec.readiness.timeoutMs}ms）`
    };
    return { ...record.status };
  }

  private capture(record: SidecarRecord, child: ChildProcess): void {
    const redact = record.spec.redact ?? DEFAULT_REDACT;
    const pump = (chunk: Buffer, channel: 'out' | 'err'): void => {
      for (const line of chunk.toString('utf8').split('\n')) {
        if (line.trim()) {
          this.log(record, `[${channel}] ${redact(line.trim())}`);
        }
      }
    };
    child.stdout?.on('data', (chunk: Buffer) => pump(chunk, 'out'));
    child.stderr?.on('data', (chunk: Buffer) => pump(chunk, 'err'));
  }

  private log(record: SidecarRecord, line: string): void {
    record.logs.push(line);
    if (record.logs.length > LOG_LIMIT) {
      record.logs.shift();
    }
    if (process.env.DATAFORGE_SIDECAR_VERBOSE === '1') {
      console.log(`[sidecar:${record.spec.id}] ${line}`);
    }
  }

  private clearReadinessTimer(record: SidecarRecord): void {
    if (record.readinessTimer) {
      clearTimeout(record.readinessTimer);
      record.readinessTimer = undefined;
    }
  }

  private scheduleRestart(record: SidecarRecord): void {
    const policy = record.spec.restart;
    if (!policy || record.stopping || record.restartTimer) {
      return;
    }
    if (record.restartAttempts >= policy.maxAttempts) {
      record.status = { ...record.status, state: 'failed', lastError: '重启次数已达上限' };
      return;
    }
    const attempt = record.restartAttempts++;
    const delay = policy.backoffMs * Math.pow(policy.backoffFactor ?? 2, attempt);
    record.restartTimer = setTimeout(() => {
      record.restartTimer = undefined;
      void this.start(record.spec, record.config).catch(error => {
        record.status = {
          ...record.status,
          state: 'failed',
          lastError: error instanceof Error ? error.message : String(error)
        };
      });
    }, delay);
    record.restartTimer.unref?.();
  }

  markReady(id: string): void {
    const record = this.records.get(id);
    if (!record) {
      return;
    }
    this.clearReadinessTimer(record);
    record.restartAttempts = 0;
    record.status = { ...record.status, state: 'ready', lastError: undefined };
  }

  markFailed(id: string, error: string): void {
    const record = this.records.get(id);
    if (!record) {
      return;
    }
    this.clearReadinessTimer(record);
    record.status = { ...record.status, state: 'failed', lastError: error };
  }

  status(id: string): SidecarStatus {
    const record = this.records.get(id);
    return record ? { ...record.status } : { id, state: 'stopped', restarts: 0 };
  }

  handle(id: string): SidecarHandle | undefined {
    const record = this.records.get(id);
    if (!record?.child) {
      return undefined;
    }
    return { id, child: record.child, status: { ...record.status } };
  }

  logs(id: string, limit = 200): string[] {
    return (this.records.get(id)?.logs ?? []).slice(-limit);
  }

  onExit(id: string, listener: (code: number | null, signal: string | null) => void): () => void {
    let set = this.exitListeners.get(id);
    if (!set) {
      set = new Set();
      this.exitListeners.set(id, set);
    }
    set.add(listener);
    return () => set?.delete(listener);
  }

  async stop(id: string): Promise<void> {
    const record = this.records.get(id);
    if (!record) {
      return;
    }
    record.stopping = true;
    this.clearReadinessTimer(record);
    if (record.restartTimer) {
      clearTimeout(record.restartTimer);
      record.restartTimer = undefined;
    }
    const child = record.child;
    if (!child) {
      this.records.delete(id);
      return;
    }
    const grace = record.spec.shutdown?.graceMs ?? 3000;
    const signal = record.spec.shutdown?.signal ?? 'SIGTERM';
    try {
      child.kill(signal);
    } catch {
      // 已退出
    }
    const deadline = Date.now() + grace;
    while (child.exitCode === null && Date.now() < deadline) {
      await sleep(100);
    }
    if (child.exitCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        // 已退出
      }
    }
    record.child = undefined;
    record.status = { ...record.status, state: 'stopped', pid: undefined };
    this.records.delete(id);
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.records.keys()].map(id => this.stop(id)));
  }
}
