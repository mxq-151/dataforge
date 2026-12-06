// @ts-nocheck
/** child finalize 成功后的权威参数捕获；以 callId 去重。 */
import {
  getDshDispatchAttemptByChild,
  updateDshDispatchAttempt,
} from "../../../agentkit/agents/shared/dsh-run-store"

const capturedCalls = new Set()
const canonicalArgs = new Map()

export function rememberFinalizeArgs(callId, args) {
  canonicalArgs.set(String(callId), args)
}

export function captureFinalize(agentSessionId, toolName, args, callId) {
  const attempt = getDshDispatchAttemptByChild(agentSessionId)
  if (!attempt) return null
  const key = `${attempt.dispatchId}:${callId}`
  if (capturedCalls.has(key)) return attempt
  capturedCalls.add(key)
  const canonical = canonicalArgs.get(String(callId)) ?? args
  canonicalArgs.delete(String(callId))
  const result = canonical && typeof canonical === "object" ? canonical : { value: canonical }
  return updateDshDispatchAttempt(attempt.dispatchId, { status: "result_captured", result })
}

export function releaseCapturedCall(callId) {
  for (const key of [...capturedCalls]) {
    if (key.endsWith(`:${callId}`)) capturedCalls.delete(key)
  }
}
