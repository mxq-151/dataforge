// @ts-nocheck
/** 可信任务信封与 agent/session 身份解析。模型不能写这些文件。 */
import fs from "node:fs"
import path from "node:path"

export type CodedRootAgentId = "docs-agent" | "data-agent" | "onto-agent" | "code-agent" | "task-agent"

export interface DocsTaskEnvelope {
  schemaVersion: 2
  taskProfile: "req-doc" | "qa" | "ontology" | "dw-dev" | "diag"
  agentId: CodedRootAgentId
  dataforgeSessionId: string
  turnId: string
  workspace: string
  requestText: string
  runInput: Record<string, unknown>
  identity: {
    hostKey: string
    tenantId: string
    userKey?: string
    projectCode?: string
    projectRoot?: string
    directory: string
  }
  bridgeUrl: string
  noResume?: boolean
  /** 宿主运行锁 owner；仅用于心跳/活动记账，不是凭据。 */
  lockOwnerId?: string
}

export function taskDir(): string {
  return path.join(process.env.DSH_HOME || process.cwd(), "dataforge-tasks")
}

const ROOT_AGENT_IDS = new Set(["docs-agent", "data-agent", "onto-agent", "code-agent", "task-agent"])

export function readTaskEnvelope(acpSessionId: string): DocsTaskEnvelope | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(taskDir(), `${acpSessionId}.json`), "utf8"))
    if (
      raw?.schemaVersion !== 2 ||
      !ROOT_AGENT_IDS.has(raw?.agentId) ||
      typeof raw.dataforgeSessionId !== "string" ||
      typeof raw.turnId !== "string" ||
      typeof raw.workspace !== "string" ||
      typeof raw.bridgeUrl !== "string"
    ) return null
    return raw as DocsTaskEnvelope
  } catch {
    return null
  }
}

export function dshSessionIdOf(agent: unknown): string {
  const value = agent as { session?: { id?: string; header?: { id?: string } }; id?: string } | undefined
  return String(value?.session?.header?.id ?? value?.session?.id ?? value?.id ?? "")
}

export function acpSessionIdOf(agent: unknown): string {
  // ACP root 与 DSH root session 同 ID；child 只通过持久 binding 关联。
  return dshSessionIdOf(agent)
}
