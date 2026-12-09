/**
 * DdlContext 懒加载：工具只接收 ddlDigest，必要时才向后端取整份上下文。
 *
 * 这样建模提示词里不会出现全部表和字段；各阶段工具按需切片后再返回给 Agent。
 * 同一 opencode 进程内按 digest 缓存，避免每个 unit 重复请求。
 */
import { requestJson } from "../../../shared/lib/http"
import { getModelingDraft } from "../../../shared/lib/ontology"
import type { DdlContext } from "./model-spec"

const cache = new Map<string, DdlContext>()

export interface DdlContextSource {
  /** 直接传入完整上下文（单测/离线排障用）。 */
  context?: unknown
  /** 建模会话的 DDL 指纹；工具会按需从后端加载。 */
  ddlDigest?: string
  /** 当前模型记录；digest 缓存失效时用其 tableJson 恢复。 */
  modelKey?: string
}

export const isDdlContext = (value: unknown): value is DdlContext => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  return Array.isArray((value as { tables?: unknown }).tables)
}

/** 优先使用显式 context；否则按 ddlDigest 读取（内存缓存 → 后端接口）。 */
export async function resolveDdlContext(source: DdlContextSource): Promise<DdlContext> {
  if (isDdlContext(source.context)) return source.context
  const digest = (source.ddlDigest ?? "").trim()
  if (!digest) {
    throw new Error("缺少 ddlDigest（或显式 context）：建模会话必须先提供 DDL 指纹")
  }
  const cached = cache.get(digest)
  if (cached) return cached
  let context: DdlContext | null = null
  try {
    const loaded = await requestJson<DdlContext>(
      `/api/ontology/v2/modeling/table-contexts/${encodeURIComponent(digest)}`,
      { timeoutMs: 30_000 },
    )
    if (isDdlContext(loaded)) context = loaded
  } catch (error) {
    // table-contexts 是后端内存缓存，重启/过期后 digest 会 404。
    // 当前模型记录持久化了 tableJson，可用同一 digest 校验后恢复，避免整个建模失败。
    if (!source.modelKey) throw error
  }
  if (!context && source.modelKey) {
    const record = await getModelingDraft(source.modelKey)
    if (record.status === "ok") {
      const tableJson = (record.data as { tableJson?: unknown } | null)?.tableJson
      if (isDdlContext(tableJson)) context = tableJson
    }
  }
  if (!context) {
    throw new Error(`服务端返回的 DdlContext 无效或已过期，且无法从模型记录恢复：${digest}`)
  }
  cache.set(digest, context)
  return context
}

/** 测试用：清空进程内缓存。 */
export function resetDdlContextCache(): void {
  cache.clear()
}
