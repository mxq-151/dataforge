/**
 * R20 目标有数据依据（确定性检查，0 token）。
 *
 * 边界：
 * - 只判「目标本身有没有依据/有没有确认」，不判字段能否落数（C3 的职责）；
 * - `data-inventory` 不可用时整条规则 skip，绝不因为目录故障把正常文档判死；
 * - 旧文档没有 goalSource 时 skip，保持向后兼容；
 * - 只有 `goalSource=derived` 且 goalEvidence 为空才是 error，其余为 warning/info。
 */
import { tool } from "@opencode-ai/plugin"
import { loadSections, nowIso, readJson, ruleOf, workPath, writeJsonAtomic } from "../lib/constants"
import { refreshRunState } from "../lib/run-state"

type InventoryTable = { id?: number; ref?: string; name?: string }
type InventoryIndicator = { id?: number; code?: string; name?: string }
type InventoryQuality = { tableId?: number; tableRef?: string; status?: string }
type InventoryPreview = { tableId?: number; tableRef?: string; status?: string }

type Inventory = {
  status?: string
  tables?: InventoryTable[]
  indicators?: InventoryIndicator[]
  quality?: InventoryQuality[]
  previews?: InventoryPreview[]
}

type GoalEvidence = { kind?: string; ref?: string; note?: string }

type GoalIssue = {
  code: string
  rule: string
  severity: "error" | "warning" | "info"
  chapter: number
  message: string
}

function normalize(value: string | undefined): string {
  return (value ?? "").trim().toLowerCase()
}

function knownEvidence(evidence: GoalEvidence, inventory: Inventory): boolean {
  const ref = evidence.ref ?? ""
  if (evidence.kind === "requestText") return true
  if (evidence.kind === "table") {
    return (inventory.tables ?? []).some(
      (table) =>
        (typeof ref === "string" && ref !== "" &&
          [table.ref, table.name].some((value) => normalize(value) === normalize(ref))) ||
        false,
    )
  }
  if (evidence.kind === "indicator") {
    return (inventory.indicators ?? []).some(
      (indicator) =>
        (typeof ref === "string" && ref !== "" &&
          [indicator.code, indicator.name].some((value) => normalize(value) === normalize(ref))) ||
        false,
    )
  }
  if (evidence.kind === "quality") {
    return (inventory.quality ?? []).some(
      (item) => item.status === "ok" && typeof ref === "string" && ref !== "" && normalize(item.tableRef) === normalize(ref),
    )
  }
  if (evidence.kind === "preview") {
    return (inventory.previews ?? []).some(
      (item) => item.status === "ok" && typeof ref === "string" && ref !== "" && normalize(item.tableRef) === normalize(ref),
    )
  }
  return false
}

function bigrams(text: string): Set<string> {
  const clean = text.replace(/\s+/g, "")
  const out = new Set<string>()
  for (let index = 0; index < clean.length - 1; index += 1) out.add(clean.slice(index, index + 2))
  return out
}

function sceneMatchesGoal(sceneName: string, goalCorpus: string): boolean {
  const goalSet = bigrams(goalCorpus)
  const sceneSet = bigrams(sceneName)
  for (const token of sceneSet) {
    if (goalSet.has(token)) return true
  }
  return false
}

function hasGoalConfirmQuestion(questions: any[], goalText: string): boolean {
  const key = goalText.replace(/\s+/g, "").slice(0, 20)
  return questions.some((item) => {
    const text = `${String(item?.question ?? "")}${String(item?.impact ?? "")}`.replace(/\s+/g, "")
    const explicit = text.includes("推断") && text.includes("确认")
    return explicit || (key.length >= 4 && text.includes(key))
  })
}

export default tool({
  description:
    "R20 目标有数据依据：goalSource=derived 且 goalEvidence 为空报 E20_GOAL_UNGROUNDED；derived 未确认且第 9 章无对应确认问题时告警；"
    + "data-inventory 不可用或旧文档没有 goalSource 时整条 skip 并返回原因；goalSource=user 只给第 2 章场景与目标的一致性强提示。结果写 run 目录下的 goal-grounding.json。",
  args: {},
  async execute(_args, context) {
    const root = context.directory
    const rule = ruleOf("R20")
    const sections = loadSections(root)
    const sec1 = (sections[1] ?? {}) as any
    const sec2 = (sections[2] ?? {}) as any
    const sec9 = (sections[9] ?? {}) as any

    const goalSource = sec1.goalSource as string | undefined
    const goalText = String(sec1.businessGoal ?? "").trim()
    const evidence: GoalEvidence[] = Array.isArray(sec1.goalEvidence) ? sec1.goalEvidence : []
    const questions: any[] = Array.isArray(sec9.questions) ? sec9.questions : []

    const inventory = readJson<Inventory>(workPath(root, "data-inventory.json"))
    const inventoryStatus = inventory?.status ?? "missing"

    const issues: GoalIssue[] = []
    const add = (code: string, severity: GoalIssue["severity"], chapter: number, message: string) =>
      issues.push({ code, rule: rule.id, severity, chapter, message })

    let skipped = false
    let skippedReason: string | undefined

    if (!goalSource) {
      skipped = true
      skippedReason = "goalSource_missing：旧文档或未经过 S0.6，跳过目标依据检查"
    } else if (!["user", "derived", "derived-confirmed"].includes(goalSource)) {
      skipped = true
      skippedReason = `goalSource_unrecognized：${goalSource}`
    } else if (!inventory) {
      skipped = true
      skippedReason = "inventory_missing：缺少 run 目录下的 data-inventory.json，跳过目标依据检查"
    } else if (!["ok", "partial"].includes(inventoryStatus)) {
      skipped = true
      skippedReason = `inventory_${inventoryStatus}：资产目录不可用，跳过目标依据检查，不据此判定文档不合格`
    }

    if (!skipped) {
      if (goalSource === "derived" || goalSource === "derived-confirmed") {
        if (goalSource === "derived" && evidence.length === 0) {
          add(
            "E20_GOAL_UNGROUNDED",
            "error",
            1,
            "业务目标标记为 derived，但 goalEvidence 为空：必须回到 S0.6 让用户确认，或补上 data-inventory 中真实存在的依据",
          )
        }

        const unknown = evidence.filter((item) => !knownEvidence(item, inventory))
        if (unknown.length > 0) {
          add(
            "E20_GOAL_EVIDENCE_UNKNOWN",
            "warning",
            1,
            `目标依据有 ${unknown.length} 条未在 data-inventory 中命中：${unknown.map((item) => `${item.kind}:${item.ref ?? "?"}`).join(",")}`,
          )
        }

        if (goalSource === "derived" && !hasGoalConfirmQuestion(questions, goalText)) {
          add(
            "E20_GOAL_UNCONFIRMED",
            "warning",
            1,
            "目标仍是推断且未确认，但第 9 章没有对应的确认问题：请补一条非阻断问题",
          )
        }
      }

      if (goalSource === "user") {
        const scenes: any[] = Array.isArray(sec2.scenes) ? sec2.scenes : []
        const corpus = [
          goalText,
          ...(Array.isArray(sec1.decisionScenes) ? sec1.decisionScenes.map((item: unknown) => String(item)) : []),
          ...(Array.isArray(sec1.audiences) ? sec1.audiences.map((item: unknown) => String(item)) : []),
        ].join(" ")
        const names = scenes.map((scene) => String(scene?.name ?? "").trim()).filter(Boolean)
        if (names.length > 0 && names.every((name) => !sceneMatchesGoal(name, corpus))) {
          add(
            "E20_SCENE_GOAL_MISMATCH",
            "info",
            2,
            `第 2 章场景（${names.slice(0, 3).join("、")}）与第 1 章目标/决策场景没有明显关联，请确认是否同一目标（仅提示）`,
          )
        }
      }
    }

    const blocking = issues.filter((item) => item.severity === "error").length
    const report = {
      generatedAt: nowIso(),
      rule: rule.id,
      inventoryStatus,
      skipped,
      skippedReason: skippedReason ?? null,
      blocking,
      issues,
    }
    writeJsonAtomic(workPath(root, "goal-grounding.json"), report)
    refreshRunState(root)

    return JSON.stringify({
      ok: blocking === 0,
      rule: rule.id,
      blocking,
      total: issues.length,
      issues,
      skipped,
      skippedReason: skippedReason ?? null,
      inventoryStatus,
      file: workPath(root, "goal-grounding.json"),
      message: skipped
        ? `R20 已跳过：${skippedReason}`
        : blocking > 0
          ? "存在目标依据 error：回 S0.6 让用户确认或补真实 evidence；不要直接改正文。"
          : "R20 通过或仅有提示。",
    })
  },
})
