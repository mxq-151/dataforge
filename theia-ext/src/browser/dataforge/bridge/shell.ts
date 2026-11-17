/**
 * 命令执行桥（Theia 版）。
 *
 * 原实现通过 Electron 主进程 child_process 执行命令。
 * Theia 渲染进程没有该桥，Command.execute() 在无桥时抛错，调用方据此降级。
 */
export interface CommandOptions {
  cwd?: string;
  env?: Record<string, string>;
}

export interface CommandOutput {
  code: number;
  stdout: string;
  stderr: string;
}

interface ShellExecuteOptions {
  program: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  /** 超时毫秒（默认 120s） */
  timeoutMs?: number;
}

interface DataforgeShellBridge {
  shell: (opts: unknown) => Promise<unknown>;
}

export class Command {
  static create(program: string, args: string[] = [], options: CommandOptions = {}): Command {
    return new Command(program, args, options);
  }

  private constructor(
    private readonly program: string,
    private readonly args: string[],
    private readonly options: CommandOptions,
  ) {}

  async execute(): Promise<CommandOutput> {
    const bridge = (window as unknown as { dataforge?: DataforgeShellBridge }).dataforge;
    if (typeof bridge?.shell !== 'function') {
      throw new Error('当前环境不支持执行本地命令（Theia 渲染进程无 Electron 命令桥）');
    }
    const opts: ShellExecuteOptions = {
      program: this.program,
      args: this.args,
      cwd: this.options.cwd,
      env: this.options.env,
    };
    return bridge.shell(opts) as Promise<CommandOutput>;
  }

  async spawn(): Promise<never> {
    throw new Error('[Theia] Command.spawn 尚未移植');
  }
}
