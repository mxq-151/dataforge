/**
 * 智能体共用辅助：后端上下文、发布版、非空校验。
 */
import type { ToolContext } from "../../agents/types"
import { BackendContext } from "./backend"

export function backendOf(ctx: ToolContext): BackendContext {
  const backend = ctx.backend
  if (!(backend instanceof BackendContext)) {
    throw new Error("缺少 BackendContext：智能体未注入公共后端库")
  }
  return backend
}

export function publishVersionOf(ctx: ToolContext): number {
  const version = ctx.publishVersion ?? backendOf(ctx).publishVersion
  if (typeof version !== "number" || !Number.isFinite(version) || version <= 0) {
    throw new Error("当前 run 未钉定发布版：请先发布本体或显式传入 publishVersion")
  }
  return version
}

export function requireNonEmpty(value: string, label: string): string {
  const trimmed = value?.trim()
  if (!trimmed) throw new Error(`${label} 不能为空`)
  return trimmed
}
