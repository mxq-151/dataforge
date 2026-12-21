/**
 * ACP (Agent Client Protocol) 客户端：以 NDJSON JSON-RPC 驱动 dsh 子进程。
 *
 * dsh 的 `acp` profile 通过 stdio 说标准 ACP v1（每行一个 JSON-RPC 2.0 帧）。
 * 这里刻意不引入 @agentclientprotocol/sdk：桥接层只用到 initialize /
 * session.new|prompt|cancel|close|list|resume 与 client.session.update /
 * client.session.request_permission 这几个方法，手写传输层可以避免给 Theia
 * 后端打包增加一份体积可观的依赖，也便于用 mock 进程做端到端测试。
 */
import { spawn, type ChildProcess } from 'node:child_process';

export interface RpcMessage {
  jsonrpc?: string;
  id?: string;
  method?: string;
  params?: any;
  result?: any;
  error?: { code?: number; message?: string; data?: unknown };
}

export interface AcpLaunch {
  command: string;
  args: string[];
  env?: Record<string, string | undefined>;
  cwd?: string;
}

/** 既可以直接 spawn，也可以接管 Supervisor 已拉起的子进程。 */
export type AcpTransport = AcpLaunch | { child: ChildProcess };

type Handler = (params: any) => unknown | Promise<unknown>;

interface PendingRequest {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const STDERR_LIMIT = 200;

export class AcpClient {
  private child: ChildProcess | undefined;
  private buffer = '';
  private seq = 0;
  private closed = false;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly notifications = new Map<string, Set<Handler>>();
  private readonly requests = new Map<string, Set<Handler>>();
  private readonly stderrLines: string[] = [];
  private exitListeners = new Set<(code: number | null, signal: string | null) => void>();

  constructor(private readonly transport: AcpTransport) {}

  get process(): ChildProcess | undefined {
    return this.child;
  }

  get lastStderr(): string {
    return this.stderrLines.slice(-20).join('\n');
  }

  onExit(listener: (code: number | null, signal: string | null) => void): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  start(): void {
    if (this.child) {
      return;
    }
    this.closed = false;
    const attached = 'child' in this.transport ? this.transport.child : undefined;
    if (attached) {
      this.attach(attached);
      return;
    }
    const launch = this.transport as AcpLaunch;
    const child = spawn(launch.command, launch.args, {
      cwd: launch.cwd,
      env: { ...(process.env as Record<string, string | undefined>), ...(launch.env ?? {}) },
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    this.attach(child);
  }

  private attach(child: ChildProcess): void {
    this.child = child;
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => this.consume(chunk));
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      for (const line of chunk.split('\n')) {
        if (!line.trim()) {
          continue;
        }
        this.stderrLines.push(line.trim());
        if (this.stderrLines.length > STDERR_LIMIT) {
          this.stderrLines.shift();
        }
        console.log(`[dsh] ${line.trim()}`);
      }
    });
    child.on('error', error => {
      console.error(`[dsh] 进程启动失败: ${error.message}`);
      this.rejectAll(new Error(`dsh 启动失败: ${error.message}`));
    });
    child.on('exit', (code, signal) => {
      this.closed = true;
      this.rejectAll(new Error(`dsh 进程已退出 (code=${code ?? '?'}, signal=${signal ?? '?'})`));
      for (const listener of this.exitListeners) {
        try {
          listener(code, signal);
        } catch (error) {
          console.warn('[dsh] onExit 回调异常', error);
        }
      }
    });
  }

  private consume(chunk: string): void {
    this.buffer += chunk;
    let newline = this.buffer.indexOf('\n');
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line) {
        this.dispatch(line);
      }
      newline = this.buffer.indexOf('\n');
    }
  }

  private dispatch(line: string): void {
    let message: RpcMessage;
    try {
      message = JSON.parse(line) as RpcMessage;
    } catch {
      // Electron/Electron-as-Node 偶尔会往 stdout 写非 JSON 提示，忽略即可。
      console.log(`[dsh-stdout] ${line}`);
      return;
    }
    if (message.id !== undefined && message.method === undefined) {
      const pending = this.pending.get(message.id);
      if (!pending) {
        return;
      }
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) {
        pending.reject(new Error(message.error.message ?? `ACP 请求失败: ${JSON.stringify(message.error)}`));
      } else {
        pending.resolve(message.result);
      }
      return;
    }
    if (message.method && message.id !== undefined) {
      const handlers = this.requests.get(message.method);
      if (!handlers || handlers.size === 0) {
        this.write({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32601, message: `no handler for ${message.method}` }
        });
        return;
      }
      void Promise.all(
        [...handlers].map(handler =>
          Promise.resolve()
            .then(() => handler(message.params))
            .catch(error => ({ __error: error }))
        )
      ).then(results => {
        const failure = results.find(result => result && typeof result === 'object' && '__error' in result) as
          | { __error: unknown }
          | undefined;
        if (failure) {
          const detail = failure.__error instanceof Error ? failure.__error.message : String(failure.__error);
          this.write({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: detail } });
          return;
        }
        // 多个 handler 时取第一个非 undefined 结果；权限只有一个 handler。
        this.write({ jsonrpc: '2.0', id: message.id, result: results[0] ?? {} });
      });
      return;
    }
    if (message.method) {
      for (const handler of this.notifications.get(message.method) ?? []) {
        try {
          void handler(message.params);
        } catch (error) {
          console.warn(`[dsh] 通知 ${message.method} 处理失败`, error);
        }
      }
    }
  }

  private write(message: RpcMessage): void {
    if (!this.child?.stdin || this.child.stdin.destroyed) {
      return;
    }
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private rejectAll(error: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(id);
    }
  }

  request(method: string, params: unknown = {}, timeoutMs = 180_000): Promise<any> {
    if (this.closed || !this.child) {
      return Promise.reject(new Error('dsh 客户端未启动'));
    }
    const id = `req_${++this.seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ACP 请求超时: ${method}`));
      }, timeoutMs);
      // 超时定时器不应阻止进程退出（例如测试/短生命周期进程里未收到响应的请求）。
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: unknown = {}): void {
    this.write({ jsonrpc: '2.0', method, params });
  }

  onNotification(method: string, handler: Handler): () => void {
    let set = this.notifications.get(method);
    if (!set) {
      set = new Set();
      this.notifications.set(method, set);
    }
    set.add(handler);
    return () => set?.delete(handler);
  }

  onRequest(method: string, handler: Handler): () => void {
    let set = this.requests.get(method);
    if (!set) {
      set = new Set();
      this.requests.set(method, set);
    }
    set.add(handler);
    return () => set?.delete(handler);
  }

  async stop(): Promise<void> {
    const child = this.child;
    this.closed = true;
    if (!child) {
      return;
    }
    this.child = undefined;
    try {
      this.write({ jsonrpc: '2.0', method: 'session/cancel', params: {} });
    } catch {
      // 忽略关闭阶段的写入失败
    }
    try {
      child.stdin?.end();
    } catch {
      // 忽略
    }
    if (child.exitCode === null) {
      child.kill('SIGTERM');
    }
    for (let i = 0; i < 30 && child.exitCode === null; i++) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (child.exitCode === null) {
      child.kill('SIGKILL');
    }
    this.rejectAll(new Error('dsh 已停止'));
  }

  /** 只释放客户端状态，不杀进程（进程由 Supervisor 负责）。 */
  dispose(): void {
    this.closed = true;
    this.child = undefined;
    this.rejectAll(new Error('dsh 客户端已释放'));
    this.notifications.clear();
    this.requests.clear();
    this.exitListeners.clear();
  }
}
