/**
 * onto-agent 的状态机（阶段表唯一事实源）。
 *
 * 阶段推进按 stage 入参分支：entities/attributes/relations 各自路由到对应 units 阶段。
 */
import type { GuardConfig } from "../shared/state-guard"

export const ontoGuard: GuardConfig = {
  agentId: "onto-agent",
  initial: "entities.plan",
  finalStage: "check",
  finalizeTool: "onto-finalize",
  labels: {
    "entities.plan": "实体类阶段规划",
    "entities.units": "实体类阶段生成",
    "attributes.plan": "属性阶段规划",
    "attributes.units": "属性阶段生成",
    "relations.plan": "关系阶段规划",
    "relations.units": "关系阶段生成",
    check: "模型自检",
    done: "完成",
  },
  notes: {
    "entities.units": "unit 循环：onto-stage-context → 生成片段 → onto-merge-model，逐个 unit 推进；units=[] 时直接进下一阶段。",
    "relations.units": "本阶段全部 unit 合并完后必须 onto-check-model；ok=false 时按 issues 修正片段并重新 onto-merge-model，最多重试 2 次。",
    check: "自检 ok=false 时状态不推进：按 issues 修正后重新 onto-merge-model + onto-check-model；ok=true 才允许 onto-finalize。",
  },
  allowed: {
    "entities.plan": ["onto-stage-plan"],
    "entities.units": ["onto-stage-plan", "onto-stage-context", "onto-merge-model"],
    "attributes.plan": ["onto-stage-plan"],
    "attributes.units": ["onto-stage-plan", "onto-stage-context", "onto-merge-model"],
    "relations.plan": ["onto-stage-plan"],
    "relations.units": ["onto-stage-plan", "onto-stage-context", "onto-merge-model", "onto-check-model"],
    check: ["onto-check-model"],
  },
  advance: {
    "onto-stage-plan": (input) => {
      const stage = (input as { stage?: string })?.stage
      if (stage === "attributes") return "attributes.units"
      if (stage === "relations") return "relations.units"
      return "entities.units"
    },
    "onto-check-model": "check",
  },
  finalizeStages: ["check"],
}
