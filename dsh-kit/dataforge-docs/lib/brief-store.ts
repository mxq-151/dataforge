// @ts-nocheck
/**
 * ResumeBrief 的 DSH 权威存储。
 *
 * - 写入：追加 `plugin:dataforge/brief` 会话记录，同时镜像 procs.db；
 * - 读取：遍历 DSH 会话日志，按完整身份过滤；DSH 不可用或为空时回退 procs.db。
 * - plugin record 不进入模型上下文，resume 后仍可读。
 */
import {
  queryBriefs,
  saveSessionBrief,
} from "../../../agentkit/agents/shared/session-brief"
import { getSessionQuery, loadDshSessionApi, loadedDshSessionApi } from "./session-query"
import { rootBindingFor } from "./runtime-context"
import { buildRunIdentity } from "../../../agentkit/agents/shared/run-identity"

const RECORD_TYPE = "plugin:dataforge/brief"
const MAX_SESSIONS = 200

function sameIdentity(brief, identity) {
  const left = brief?.identity ?? {}
  return left.hostKey === identity.hostKey &&
    left.tenantId === identity.tenantId &&
    (left.userKey ?? null) === (identity.userKey ?? null) &&
    left.projectCode === identity.projectCode &&
    left.projectRoot === identity.projectRoot
}

function validBrief(brief) {
  return Boolean(
    brief &&
    brief.schemaVersion === 1 &&
    typeof brief.briefId === "string" &&
    brief.source &&
    typeof brief.source.sessionId === "string" &&
    brief.source.agentId === "docs-agent" &&
    typeof brief.phase === "string",
  )
}

export function createDshBriefStore(ctx) {
  // 提前加载，保证同步写入时 API 已就绪；失败时写入自然回退 procs.db。
  void loadDshSessionApi()

  async function loadFromDsh(identity) {
    const query = getSessionQuery(ctx)
    const api = await loadDshSessionApi()
    if (!query?.listSessions || !query?.readSession || !api?.pluginRecordOf) return null
    try {
      const records = await query.listSessions()
      const briefs = []
      const seen = new Set()
      for (const record of (records ?? []).slice(0, MAX_SESSIONS)) {
        const sessionId = String(record?.header?.id ?? "")
        if (!sessionId || seen.has(sessionId)) continue
        seen.add(sessionId)
        let snapshot
        try {
          snapshot = await query.readSession(sessionId)
        } catch {
          continue
        }
        for (const event of snapshot?.events ?? []) {
          const pluginRecord = api.pluginRecordOf(event)
          if (pluginRecord?.type !== RECORD_TYPE) continue
          const brief = pluginRecord.data
          if (!validBrief(brief) || !sameIdentity(brief, identity)) continue
          briefs.push(brief)
        }
      }
      // 同一会话一轮会写多份阶段快照；召回只保留最新一份，避免同源多候选。
      const bySession = new Map()
      for (const brief of briefs) {
        const key = String(brief.source.sessionId)
        const previous = bySession.get(key)
        const currentAt = String(brief.source?.updatedAt ?? brief.source?.createdAt ?? "")
        const previousAt = String(previous?.source?.updatedAt ?? previous?.source?.createdAt ?? "")
        if (!previous || currentAt >= previousAt) bySession.set(key, brief)
      }
      return [...bySession.values()].sort((left, right) => {
        const leftAt = String(left.source?.updatedAt ?? left.source?.createdAt ?? "")
        const rightAt = String(right.source?.updatedAt ?? right.source?.createdAt ?? "")
        return rightAt.localeCompare(leftAt)
      })
    } catch {
      return null
    }
  }

  /**
   * 加载可参与召回的 brief。DSH 有记录时以 DSH 为权威；DSH 无记录或不可用时
   * 回退 procs.db，保证灰度期不丢历史。
   */
  async function load(identity) {
    // envelope 只带原始身份；projectCode 必须按同一规则归一化，否则
    // DSH 记录和 procs.db 都会因 project_code 不一致而被过滤掉。
    const normalized = buildRunIdentity({
      hostKey: identity.hostKey,
      tenantId: identity.tenantId,
      userKey: identity.userKey ?? null,
      projectCode: identity.projectCode,
      projectRoot: identity.projectRoot,
      directory: identity.directory,
      agentId: "docs-agent",
      sessionId: identity.sessionId ?? "brief-load",
    })
    const fromDsh = await loadFromDsh(normalized)
    if (fromDsh && fromDsh.length > 0) return fromDsh
    const fallback = queryBriefs({
      identity: normalized,
      agentIds: ["docs-agent"],
    })
    if (fallback !== null) return fallback
    return fromDsh
  }

  /** 同步写入：先镜像 procs.db 生成完整 brief，再追加 DSH 记录。 */
  function save(dataforgeSessionId, input) {
    const brief = saveSessionBrief(input)
    try {
      const api = loadedDshSessionApi()
      const root = rootBindingFor(dataforgeSessionId)
      const session = root ? ctx.get?.("sessions")?.get?.(root.dshAgentSessionId) : null
      if (api?.appendPluginRecord && session) {
        // DSH 只接受无损 JSON；compactBrief 可能带 undefined 字段。
        const payload = JSON.parse(JSON.stringify(brief))
        api.appendPluginRecord(session, RECORD_TYPE, payload)
      }
    } catch (error) {
      ctx.logger?.warn?.(`[dataforge-docs] brief 写入 DSH 失败，已保留 procs.db 镜像：${error instanceof Error ? error.message : String(error)}`)
    }
    return brief
  }

  return { load, save }
}
