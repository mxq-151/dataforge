/** df-orchestrator 插件壳：发布→code 任务编排 + 缺口回流（00 §10 接缝 1/2，确定性无 LLM）。 */
import { dequeueCodeTasks, enqueueCodeTasks, impactAnalysis, reflowOpenQuestions, type GapItem } from "../../core/orchestrator/seam"
import { arrayOf, defineTool, num, objSchema, registerTools, str } from "../../sdk/define-tool"
import { publishEvent } from "../../sdk/event-log"
import type { DshContext, DshPlugin } from "../../sdk/types"
import { sessionConfig, sessionEventLog, sessionGateway, sessionStore } from "../../sdk/runtime"
import { canExecuteDocs, isCodeAgent, isDocsAgent } from "../../sdk/mode"

export const name = "df-orchestrator"
export const inject = ["tools", "vds", "ontology"]

export function apply(ctx: DshContext, config?: Record<string, unknown>): void {
  const cfg = sessionConfig(config)
  const store = sessionStore(config)
  const gateway = sessionGateway(config)
  const log = sessionEventLog(config)
  if (!store || !gateway) throw new Error("[df-orchestrator] 需要 df-vds / df-ontology-gateway 先注册服务")
  if (typeof ctx.provide === "function") ctx.provide("orchestrator", {})
  else (ctx as Record<string, unknown>).orchestrator = {}

  // 独立测试/本地 CLI 的全局事件入口；DataForge 多会话不监听全局发布事件，
  // 避免在没有 Agent 上下文时把任务写入错误工作区。
  if (!process.env.DATAFORGE_DSH_BRIDGE_URL && !process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR) {
    ctx.on("ontology.released", (payload: unknown) => {
      const publishVersion = (payload as { publishVersion?: number })?.publishVersion
      if (typeof publishVersion !== "number") return
      const workspaceRoot = cfg.workspaceRoot
      void impactAnalysis(store, gateway.client, { publishVersion, workspaceRoot })
        .then(items => items.length === 0 ? [] : enqueueCodeTasks(workspaceRoot, items))
        .then(files => {
          if (files.length > 0) publishEvent(ctx, log, { type: "orchestrator.codeTasks.queued", count: files.length })
        })
        .catch(error => ctx.logger?.warn?.(`[df-orchestrator] 影响分析失败：${error instanceof Error ? error.message : String(error)}`))
    })
  }

  const tools = [
    defineTool<{ publishVersion: number; previousPublishVersion?: number }>({
      name: "orchestrator.impactAnalysis",
      description: "发布 diff 影响分析：变更实体 × 代码侧 @entity 锚定段 → code 任务包清单（不入队）",
      parameters: objSchema({ publishVersion: num, previousPublishVersion: num }, ["publishVersion"]),
      concurrencySafe: true,
      execute: async (args) => ok(await impactAnalysis(store, gateway.client, { ...args, workspaceRoot: cfg.workspaceRoot })),
    }),
    defineTool<{ publishVersion: number; previousPublishVersion?: number }>({
      name: "orchestrator.enqueueCodeTasks",
      description: "影响分析 → code 任务包入队（.vds/queue/code-tasks/，人工确认后由 code run 消费）",
      parameters: objSchema({ publishVersion: num, previousPublishVersion: num }, ["publishVersion"]),
      execute: async (args) => {
        const items = await impactAnalysis(store, gateway.client, { ...args, workspaceRoot: cfg.workspaceRoot })
        const files = enqueueCodeTasks(cfg.workspaceRoot, items)
        publishEvent(ctx, log, { type: "orchestrator.codeTasks.queued", count: files.length })
        return ok({ queued: files.length, files })
      },
    }),
    defineTool<Record<string, never>>({
      name: "orchestrator.queuedTasks",
      description: "读取待消费的 code 任务包队列",
      parameters: objSchema({}, []),
      concurrencySafe: true,
      execute: () => ok(dequeueCodeTasks(cfg.workspaceRoot)),
    }),
    defineTool<{ gaps: GapItem[] }>({
      name: "orchestrator.reflowOpenQuestions",
      // 仅 docs 会话可触发 OpenQuestion 机器直提；注册层与执行层双重限制。
      description: "code 缺口清单 → OpenQuestion 机器直提回流 docs（接缝 2；免审批，open → answered → closed）",
      parameters: objSchema({ gaps: arrayOf({ type: "object" }) }, ["gaps"]),
      execute: async (args, exec) => {
        if (!canExecuteDocs(exec.agent)) throw new Error("E_TOOL_FORBIDDEN: 只有 docs 会话可回流 OpenQuestion")
        const created = await reflowOpenQuestions(gateway.client, args.gaps)
        publishEvent(ctx, log, { type: "ontology.committed", assetId: created[0]?.entityId ?? "", assetVersion: 0, count: created.length })
        return ok({ created: created.map((e) => e.entityId) })
      },
    }),
  ]
  const sharedReadOnly = ["orchestrator.queuedTasks"]
  registerTools(ctx, tools.filter(tool => sharedReadOnly.includes(tool.name)))
  registerTools(ctx, tools.filter(tool => tool.name === "orchestrator.impactAnalysis"), {
    when: async activation => isDocsAgent(activation) || isCodeAgent(activation),
    requiresMode: "docs-or-code",
  })
  registerTools(ctx, tools.filter(tool => tool.name === "orchestrator.enqueueCodeTasks"), {
    when: isCodeAgent,
    requiresMode: "code",
  })
  registerTools(ctx, tools.filter(tool => tool.name === "orchestrator.reflowOpenQuestions"), { when: isDocsAgent, requiresMode: "docs" })
}

function ok(data: unknown) {
  return { ok: true as const, data }
}

const plugin: DshPlugin = { name, inject, apply }
export default plugin
