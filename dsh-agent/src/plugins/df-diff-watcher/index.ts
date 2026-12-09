/** df-diff-watcher 插件壳：WatcherService + watcher_* 工具 + 冻结协调（00 §8、§10）。 */
import { defineTool, objSchema, registerTools, str } from "../../sdk/define-tool"
import type { DshContext, DshPlugin } from "../../sdk/types"
import { sessionStore, sessionWatcher } from "../../sdk/runtime"
import { isCodeAgent, isDocsAgent } from "../../sdk/mode"

export const name = "df-diff-watcher"
export const inject = ["tools", "vds"]

export function apply(ctx: DshContext, config?: Record<string, unknown>): void {
  const store = sessionStore(config)
  if (!store) throw new Error("[df-diff-watcher] 需要 df-vds 先注册 vds 服务")
  const watcher = sessionWatcher(config)
  if (typeof ctx.provide === "function") ctx.provide("watcher", watcher)
  else (ctx as Record<string, unknown>).watcher = watcher

  registerTools(ctx, [
    defineTool<Record<string, never>>({
      name: "watcher_status",
      description: "watcher 运行状态：受管文件数、当前冻结的 artifact",
      parameters: objSchema({}, []),
      concurrencySafe: true,
      execute: () => ok(watcher.status()),
    }),
  ])
  registerTools(ctx, [
    defineTool<{ artifact?: string }>({
      name: "watcher_refresh",
      description: "手动刷新：全工作区哈希比对兜底（run 启动防漏报），或指定 artifact 单文件处理",
      parameters: objSchema({ artifact: str }, []),
      execute: (args) => {
        if (args.artifact) {
          const handled = watcher.refresh(args.artifact)
          return ok({ artifact: args.artifact, handled })
        }
        return ok({ changed: watcher.refreshAll() })
      },
    }),
  ], {
    when: async activation => isDocsAgent(activation) || isCodeAgent(activation),
    requiresMode: "docs-or-code",
  })
}

function ok(data: unknown) {
  return { ok: true as const, data }
}

const plugin: DshPlugin = { name, inject, apply }
export default plugin
