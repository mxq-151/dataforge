/** 平台事件双写：Cordis 广播 + .vds/events.jsonl 落盘（00 §5.4/§10）。 */
import fs from "node:fs"
import path from "node:path"
import type { DshContext } from "../sdk/types"
import { assertSafeWorkspaceDirectory } from "../shared/workspace-paths"
import { ToolFailure, ErrCodes } from "../shared/errors"

export interface PlatformEvent {
  type: string
  ts: string
  [key: string]: unknown
}

/** append/publish 的入参类型：用交叉类型而非 Omit（Omit 会丢掉索引签名下的具体属性）。 */
export type PlatformEventInput = { type: string; ts?: string } & Record<string, unknown>

export class EventLog {
  constructor(private readonly filePath: string, private readonly workspaceRoot?: string) {}

  private validate(): void {
    if (!this.workspaceRoot) return
    const relative = path.relative(path.resolve(this.workspaceRoot), path.dirname(this.filePath))
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new ToolFailure(ErrCodes.E_PATH_ESCAPE, "E_PATH_ESCAPE: 事件日志目录越出工作区")
    }
    assertSafeWorkspaceDirectory(this.workspaceRoot, relative)
    let stat: fs.Stats | undefined
    try { stat = fs.lstatSync(this.filePath) } catch { stat = undefined }
    if (stat?.isSymbolicLink() || (stat && !stat.isFile())) {
      throw new ToolFailure(ErrCodes.E_PATH_ESCAPE, "E_PATH_ESCAPE: 事件日志文件不允许符号链接或非普通文件")
    }
  }

  append(event: PlatformEventInput): PlatformEvent {
    this.validate()
    const full: PlatformEvent = { ...event, ts: event.ts ?? new Date().toISOString() }
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true })
    fs.appendFileSync(this.filePath, JSON.stringify(full) + "\n", { encoding: "utf8", mode: 0o600 })
    return full
  }

  read(): PlatformEvent[] {
    this.validate()
    if (!fs.existsSync(this.filePath)) return []
    return fs
      .readFileSync(this.filePath, "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as PlatformEvent)
  }
}

/** 广播 + 落盘一体；插件层统一用这个入口发事件。 */
export function publishEvent(ctx: DshContext | undefined, log: EventLog | undefined, event: PlatformEventInput): void {
  const full = log?.append(event)
  try {
    ctx?.emit(event.type, full ?? event)
  } catch {
    // 事件监听方异常不阻断业务
  }
}
