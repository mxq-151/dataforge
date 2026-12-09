/** dsh 宿主面的本地最小接口（SDK bridge 薄封装层，00 文档 §3.1）。
 *
 * 仅声明我们插件实际消费的宿主能力；运行时由 dsh 进程提供实现，
 * 测试环境由 test/support/host.ts 提供内存实现。
 */

/** dsh 工具 schema（对齐 dsh-tools ToolSchema）。 */
export interface ToolSchema {
  readonly name: string
  readonly description: string
  /** JSON Schema（draft-07 兼容子集）。 */
  readonly parameters: Record<string, unknown>
}

/** 工具输出契约：canonical 值的 schema + 模型可见内容渲染。 */
export interface ToolOutputDefinition {
  readonly schema: Record<string, unknown>
  render(args: unknown, value: unknown): Array<{ type: string; text?: string }>
}

/** dsh 工具执行上下文（对齐 dsh-tools ToolRunContext 的消费子集）。 */
export interface ToolRunContext {
  readonly callId: string
  readonly name: string
  readonly arguments: unknown
  readonly agent?: {
    id?: string
    name?: string
    session?: { id?: string; header?: { id?: string; cwd?: string } }
    [key: string]: unknown
  }
  readonly signal: AbortSignal
  concludeTurn?(): void
}

/** dsh 工具定义（对齐 dsh-tools ToolDefinition 的消费子集）。 */
export interface DshToolDefinition extends ToolSchema {
  readonly output: ToolOutputDefinition
  execute(args: unknown, exec: ToolRunContext): Promise<unknown>
  isConcurrencySafe?(args: unknown): boolean
  timeoutMs?: number
}

export interface ToolRegistrationOptions {
  /** 步级激活条件：按 agent / 模式决定工具可见性（code 模式物理无文档读工具的实现点）。 */
  readonly when?: (context: { agent?: { name?: string }; signal: AbortSignal }) => boolean | Promise<boolean>
}

/** 工具注册服务（dsh-tools 提供的 ctx.tools）。 */
export interface ToolRegistry {
  register(definition: DshToolDefinition, options?: ToolRegistrationOptions): void
}

/** Cordis 风格宿主上下文（消费子集）。 */
export interface DshContext {
  readonly tools: ToolRegistry
  /** Cordis 事件（cordis/src/events.ts）。 */
  emit(name: string, ...args: unknown[]): void
  on(name: string, listener: (...args: unknown[]) => unknown): () => void
  provide?(name: string, value: unknown): () => void
  get?(name: string): unknown
  readonly logger?: { info?(...args: unknown[]): void; warn?(...args: unknown[]): void; error?(...args: unknown[]): void }
  [key: string]: unknown
}

/** 插件入口约定（cordis-plugin-loader unwrapExports 消费）。 */
export interface DshPlugin {
  name: string
  inject?: string[]
  apply(ctx: DshContext, config?: Record<string, unknown>): void | Promise<void>
}
