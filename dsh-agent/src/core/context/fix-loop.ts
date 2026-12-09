/** W3 校验修正循环纪律（01 §5 W3）：error ≤4 轮，超限终止 + 失败报告。 */
import type { Violation } from "../../shared/model"

export interface FixLoopState {
  round: number
  violations: Violation[]
}

export interface FixLoopDecision {
  action: "fix" | "terminate"
  /** 终止时的失败报告（含最后违规清单与定位）。 */
  failureReport?: {
    reason: string
    rounds: number
    errors: Violation[]
    warns: Violation[]
  }
}

export const MAX_FIX_ROUNDS = 4

export function fixLoopDecision(state: FixLoopState): FixLoopDecision {
  const errors = state.violations.filter((v) => v.level === "error")
  if (errors.length === 0) return { action: "fix" }
  if (state.round >= MAX_FIX_ROUNDS) {
    return {
      action: "terminate",
      failureReport: {
        reason: `修正循环 ${MAX_FIX_ROUNDS} 轮未收敛，终止 run`,
        rounds: state.round,
        errors,
        warns: state.violations.filter((v) => v.level === "warn"),
      },
    }
  }
  return { action: "fix" }
}
