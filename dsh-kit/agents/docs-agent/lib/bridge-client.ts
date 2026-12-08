// @ts-nocheck
/** 到 Theia Context Bridge 的最小 HTTP 客户端；token 只从进程环境读取。 */
import { sanitizeForLlm } from "../../../shared/lib/backend"

function token(): string {
  return process.env.DATAFORGE_DSH_BRIDGE_TOKEN ?? ""
}

async function requestJson(baseUrl: string, path: string, init = {}) {
  if (!baseUrl || !token()) throw new Error("E_CONTEXT_BRIDGE_UNAVAILABLE")
  const response = await fetch(`${baseUrl.replace(/\/$/, "")}${path}`, {
    ...init,
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      authorization: `Bearer ${token()}`,
      ...(init.headers ?? {}),
    },
  })
  if (!response.ok) {
    const text = await response.text().catch(() => "")
    throw new Error(`E_CONTEXT_BRIDGE_HTTP_${response.status}: ${String(sanitizeForLlm(text)).slice(0, 300)}`)
  }
  if (response.status === 204) return null
  return response.json()
}

export async function fetchRunContext(baseUrl, dataforgeSessionId, turnId) {
  const query = new URLSearchParams({ dataforgeSessionId, turnId })
  return requestJson(baseUrl, `/v1/run-context?${query}`)
}

export async function postDshEvent(baseUrl, event) {
  try {
    await requestJson(baseUrl, "/v1/events", { method: "POST", body: JSON.stringify(sanitizeForLlm(event)) })
  } catch (error) {
    // 审计事件失败不能阻断工具执行；outcome 例外，由调用方显式等待。
    console.warn("[dataforge-docs] event bridge failed:", error instanceof Error ? error.message : String(error))
  }
}

export async function putRunOutcome(baseUrl, outcome) {
  await requestJson(baseUrl, "/v1/outcome", { method: "PUT", body: JSON.stringify(sanitizeForLlm(outcome)) })
}
