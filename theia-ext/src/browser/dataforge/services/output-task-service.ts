/**
 * 底部「执行结果」里正在运行 / 最近一次运行的任务（编译等长耗时动作）。
 */
import type { ApplicationShell } from '@theia/core/lib/browser/shell/application-shell';
import type { WidgetManager } from '@theia/core/lib/browser/widget-manager';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { OUTPUT_WIDGET_ID } from '../../widget-ids';

export interface OutputTaskState {
  id: string;
  /** 展示用标题，例如「编译 Job.scala」 */
  title: string;
  status: 'running' | 'success' | 'error';
  /** 实时输出（Maven 的 stdout / stderr 原样） */
  output: string;
  startedAt: number;
  finishedAt?: number;
  /** 结束后的一行结论（主类、产物 jar、失败原因） */
  detail?: string;
}

/** 单个任务的输出上限：超出后保留尾部，避免长时间构建把内存撑爆 */
const MAX_OUTPUT_TASK_CHARS = 400_000;

export class OutputTaskService {
  protected readonly outputTaskEmitter = new Emitter<OutputTaskState | undefined>();
  /** 底部「执行结果」的当前任务变化（编译开始 / 输出追加 / 结束） */
  readonly onDidChangeOutputTask: Event<OutputTaskState | undefined> = this.outputTaskEmitter.event;

  protected outputTaskValue: OutputTaskState | undefined;
  protected outputTaskBuffer = '';
  protected outputTaskTimer: number | undefined;

  constructor(
    protected readonly shell: ApplicationShell,
    protected readonly widgetManager: WidgetManager
  ) {}

  get outputTask(): OutputTaskState | undefined {
    return this.outputTaskValue;
  }

  /** 开始一个新任务：清空上一轮输出，底部「执行结果」立即进入运行中状态 */
  startOutputTask(title: string): void {
    if (this.outputTaskTimer !== undefined) {
      window.clearTimeout(this.outputTaskTimer);
      this.outputTaskTimer = undefined;
    }
    this.outputTaskBuffer = '';
    this.outputTaskValue = {
      id: `task-${Date.now()}`,
      title,
      status: 'running',
      output: '',
      startedAt: Date.now()
    };
    this.outputTaskEmitter.fire(this.outputTaskValue);
  }

  /** 追加实时输出：按帧合并，避免每个 chunk 都触发一次整块重绘 */
  appendOutputTask(chunk: string): void {
    if (!this.outputTaskValue || this.outputTaskValue.status !== 'running' || !chunk) {
      return;
    }
    this.outputTaskBuffer += chunk;
    if (this.outputTaskTimer !== undefined) {
      return;
    }
    this.outputTaskTimer = window.setTimeout(() => {
      this.outputTaskTimer = undefined;
      this.flushOutputTask();
    }, 80);
  }

  /** 结束任务：状态、耗时与结论一并落到界面 */
  finishOutputTask(status: 'success' | 'error', detail?: string): void {
    if (this.outputTaskTimer !== undefined) {
      window.clearTimeout(this.outputTaskTimer);
      this.outputTaskTimer = undefined;
      this.flushOutputTask();
    }
    if (!this.outputTaskValue) {
      return;
    }
    this.outputTaskValue = { ...this.outputTaskValue, status, detail, finishedAt: Date.now() };
    this.outputTaskEmitter.fire(this.outputTaskValue);
  }

  /** 清空任务；默认保留运行中的任务（避免丢掉正在滚动的日志），force 用于切项目等场景 */
  clearOutputTask(force = false): void {
    if (!this.outputTaskValue || (!force && this.outputTaskValue.status === 'running')) {
      return;
    }
    if (this.outputTaskTimer !== undefined) {
      window.clearTimeout(this.outputTaskTimer);
      this.outputTaskTimer = undefined;
    }
    this.outputTaskValue = undefined;
    this.outputTaskBuffer = '';
    this.outputTaskEmitter.fire(undefined);
  }

  protected flushOutputTask(): void {
    if (!this.outputTaskValue || !this.outputTaskBuffer) {
      return;
    }
    const merged = this.outputTaskValue.output + this.outputTaskBuffer;
    this.outputTaskBuffer = '';
    this.outputTaskValue = {
      ...this.outputTaskValue,
      output: merged.length > MAX_OUTPUT_TASK_CHARS ? merged.slice(merged.length - MAX_OUTPUT_TASK_CHARS) : merged
    };
    this.outputTaskEmitter.fire(this.outputTaskValue);
  }

  /** 展开底部「执行结果」并切到该页签，让编译过程直接可见 */
  async revealOutput(): Promise<void> {
    const output = await this.widgetManager.getOrCreateWidget(OUTPUT_WIDGET_ID);
    if (!output.isAttached) {
      await this.shell.addWidget(output, { area: 'bottom' });
    }
    await this.shell.expandPanel('bottom');
    await this.shell.activateWidget(output.id);
  }
}
