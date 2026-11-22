/**
 * 候选业务目标的产出与选定。
 *
 * 设计约束：
 * - `submit` 的每条 evidence 必须能在 `run 目录下的 data-inventory.json` 里找到真实条目，
 *   找不到整批拒绝——不允许「先写目标、再补依据」；
 * - 置信度由本工具按证据类型计分，**不接受模型传入的 confidence/score**；
 * - `select` 只负责落定目标，来源固定为 user / derived / derived-confirmed；
 * - 任何失败都不写 `goals.json` / `goal-selection.json`，避免半成品污染 S1。
 */
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import { nowIso, readJson, workPath, writeJsonAtomic } from "../lib/constants"
import { refreshRunState } from "../lib/run-state"

type InventoryTable = {
  id: number
  ref: string
  name: string
  comment?: string
  topic?: string
  detailStatus?: string
}

type InventoryIndicator = {
  id?: number
  code?: string
  name: string
  tableRef?: string
}

type InventoryQuality = {
  tableId: number
  tableRef: string
  status: string
  ruleCount?: number
  errorCount?: number
  problemRuleCount?: number
}

type InventoryPreview = {
  tableId: number
  tableRef: string
  status: string
  rowCount?: number
}

type InventoryFile = {
  status?: string
  businessName?: string
  tables?: InventoryTable[]
  indicators?: InventoryIndicator[]
  quality?: InventoryQuality[]
  previews?: InventoryPreview[]
}

type Candidate = {
  id: string
  goal: string
  audiences: string[]
  decisionScenes: string[]
  evidence: Array<{ kind: "table" | "indicator" | "quality" | "preview"; id?: number; ref?: string; note?: string }>
  missing?: string[]
}

type GoalFile = {
  businessName: string
  createdAt: string
  candidates: Array<
    Candidate & {
      score: number
      confidence: "high" | "medium" | "low"
      dataReadiness: "high" | "medium" | "low"
    }
  >
}

type SelectionFile = {
  businessName: string
  selectedAt: string
  candidateId: string | null
  goal: string
  audiences: string[]
  decisionScenes: string[]
  confidence: "high" | "medium" | "low"
  source: "user" | "derived" | "derived-confirmed"
  evidence: Array<{ kind: string; ref: string; note?: string }>
  confirmedByUser: boolean
  score?: number
}

const CELL_MAX = 300
const cellText = (max = CELL_MAX) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((value) => !value.includes("|"), { message: "禁止出现竖线 \"|\"" })
    .refine((value) => !/[\r\n]/.test(value), { message: "禁止换行" })

const EvidenceSchema = z
  .object({
    kind: z.enum(["table", "indicator", "quality", "preview"]),
    id: z.number().int().positive().optional(),
    ref: z.string().min(1).max(300).optional(),
    note: z.string().max(200).optional(),
  })
  .strict()
  .refine((value) => value.id !== undefined || value.ref !== undefined, {
    message: "evidence 必须提供 id 或 ref",
  })

const CandidateSchema = z
  .object({
    id: z.string().regex(/^G[1-9][0-9]?$/, "候选 id 形如 G1/G2/G3"),
    goal: cellText(),
    audiences: z.array(cellText(120)).min(1).max(8),
    decisionScenes: z.array(cellText(160)).min(1).max(8),
    evidence: z.array(EvidenceSchema).min(1).max(12),
    missing: z.array(z.string().max(200)).max(8).optional(),
  })
  .strict()

function normalize(value: string | undefined): string {
  return (value ?? "").trim().toLowerCase()
}

function uniqueBy<T>(items: T[], key: (item: T) => string): T[] {
  const seen = new Set<string>()
  return items.filter((item) => {
    const id = key(item)
    if (seen.has(id)) return false
    seen.add(id)
    return true
  })
}

type Resolved = {
  kind: "table" | "indicator" | "quality" | "preview"
  entry: InventoryTable | InventoryIndicator | InventoryQuality | InventoryPreview
}

function resolveEvidence(
  evidence: Candidate["evidence"][number],
  inventory: InventoryFile,
): { ok: true; resolved: Resolved } | { ok: false; reason: string } {
  if (evidence.kind === "table") {
    const entry = (inventory.tables ?? []).find(
      (table) =>
        (typeof evidence.id === "number" && table.id === evidence.id) ||
        (evidence.ref !== undefined &&
          [table.ref, table.name].some((value) => normalize(value) === normalize(evidence.ref))),
    )
    return entry ? { ok: true, resolved: { kind: "table", entry } } : { ok: false, reason: "table 不在 data-inventory.json 中" }
  }

  if (evidence.kind === "indicator") {
    const entry = (inventory.indicators ?? []).find(
      (indicator) =>
        (typeof evidence.id === "number" && indicator.id === evidence.id) ||
        (evidence.ref !== undefined &&
          [indicator.code, indicator.name].some((value) => normalize(value) === normalize(evidence.ref))),
    )
    return entry
      ? { ok: true, resolved: { kind: "indicator", entry } }
      : { ok: false, reason: "indicator 不在 data-inventory.json 中" }
  }

  if (evidence.kind === "quality") {
    const entry = (inventory.quality ?? []).find(
      (item) =>
        item.status === "ok" &&
        ((typeof evidence.id === "number" && item.tableId === evidence.id) ||
          (evidence.ref !== undefined && normalize(item.tableRef) === normalize(evidence.ref))),
    )
    return entry
      ? { ok: true, resolved: { kind: "quality", entry } }
      : { ok: false, reason: "quality 证据不存在或不是可用状态" }
  }

  const entry = (inventory.previews ?? []).find(
    (item) =>
      item.status === "ok" &&
      ((typeof evidence.id === "number" && item.tableId === evidence.id) ||
        (evidence.ref !== undefined && normalize(item.tableRef) === normalize(evidence.ref))),
  )
  return entry
    ? { ok: true, resolved: { kind: "preview", entry } }
    : { ok: false, reason: "preview 证据不存在或不是可用状态" }
}

/** 置信度只由证据类型决定，模型不能传入自己的评分。 */
function scoreCandidate(resolved: Resolved[]) {
  const unique = uniqueBy(resolved, (item) => {
    if (item.kind === "table") return `table:${(item.entry as InventoryTable).id}`
    if (item.kind === "indicator") {
      const indicator = item.entry as InventoryIndicator
      return `indicator:${indicator.id ?? indicator.code ?? indicator.name}`
    }
    const qualityOrPreview = item.entry as InventoryQuality | InventoryPreview
    return `${item.kind}:${qualityOrPreview.tableId}:${qualityOrPreview.tableRef}`
  })
  const tables = unique.filter((item) => item.kind === "table").map((item) => item.entry as InventoryTable)
  const indicators = unique.filter((item) => item.kind === "indicator").map((item) => item.entry as InventoryIndicator)
  const qualities = unique.filter((item) => item.kind === "quality").map((item) => item.entry as InventoryQuality)
  const previews = unique.filter((item) => item.kind === "preview").map((item) => item.entry as InventoryPreview)

  let score = 0
  if (indicators.length > 0) score += 3
  if (tables.length > 0) {
    score += 2
    if (tables.some((table) => Boolean(table.comment) || Boolean(table.topic))) score += 1
    score += Math.min(Math.max(tables.length - 1, 0), 2)
  }
  if (indicators.length === 0 && tables.length === 0) score -= 2
  if (qualities.some((item) => (item.errorCount ?? 0) === 0 && (item.problemRuleCount ?? 0) === 0)) score += 1
  if (previews.some((item) => (item.rowCount ?? 0) > 0)) score += 1

  score = Math.max(0, Math.min(10, score))
  const confidence = score >= 5 ? "high" : score >= 3 ? "medium" : "low"
  const qualityClean = qualities.some((item) => (item.errorCount ?? 0) === 0 && (item.problemRuleCount ?? 0) === 0)
  const dataReadiness = tables.some((table) => table.detailStatus === "ok")
    ? qualityClean
      ? "high"
      : "medium"
    : "low"
  return { score, confidence, dataReadiness } as const
}

function canonicalRef(resolved: Resolved): string {
  if (resolved.kind === "table") return (resolved.entry as InventoryTable).ref
  if (resolved.kind === "indicator") {
    const indicator = resolved.entry as InventoryIndicator
    return indicator.code ?? indicator.name
  }
  return (resolved.entry as InventoryQuality).tableRef
}

function contextOf(root: string): { businessName: string; requestText: string } {
  const context = readJson<{ businessName?: string; requestText?: string }>(workPath(root, "context.json")) ?? {}
  return { businessName: context.businessName ?? "", requestText: context.requestText ?? "" }
}

function fail(code: string, message: string, extra: Record<string, unknown> = {}) {
  return JSON.stringify({ ok: false, code, message, ...extra })
}

export default tool({
  description:
    "候选业务目标工具。action=submit：提交 2~5 个候选，evidence 必须命中 run 目录下的 data-inventory.json 的真实条目，"
    + "置信度由工具按证据类型计算（不接受模型自评）；action=select：按候选 id 或用户自定义目标落定到 run 目录下的 goal-selection.json，"
    + "记录 source=user/derived/derived-confirmed。",
  args: {
    action: z.enum(["submit", "select"]),
    candidates: z.array(CandidateSchema).min(2).max(5).optional(),
    id: z.string().regex(/^G[1-9][0-9]?$/).optional().describe("select 时选择已有候选"),
    customGoal: cellText().optional().describe("select 时使用用户自定义目标"),
    audiences: z.array(cellText(120)).max(8).optional().describe("自定义目标时一并给出使用对象"),
    decisionScenes: z.array(cellText(160)).max(8).optional().describe("自定义目标时一并给出决策场景"),
    confirmedByUser: z.boolean().optional().describe("用户明确说「你定」或确认候选时传 true；不抬高置信度"),
  },
  async execute(args, context) {
    const root = context.directory
    const { businessName } = contextOf(root)
    if (!businessName) return fail("E_GOAL_NO_CONTEXT", "缺少 run 目录下的 context.json 中的 businessName，请先跑 S0。")

    const inventory = readJson<InventoryFile>(workPath(root, "data-inventory.json"))
    if (!inventory) {
      return fail("E_INVENTORY_MISSING", "缺少 run 目录下的 data-inventory.json，请先跑 S0.5 数据摸底。")
    }

    if (args.action === "submit") {
      if (!args.candidates) return fail("E_GOAL_ARG", "submit 必须提供 2~5 个 candidates。")
      if (!["ok", "partial"].includes(inventory.status ?? "")) {
        return fail(
          "E_INVENTORY_UNAVAILABLE",
          `数据摸底状态为 ${inventory.status ?? "unknown"}，不能据此生成候选目标；请让用户直接给目标，或修复目录后重跑 S0.5。`,
        )
      }

      const duplicate = args.candidates.map((item) => item.id).find((id, index, all) => all.indexOf(id) !== index)
      if (duplicate) return fail("E_GOAL_DUPLICATE_ID", `候选 id 重复：${duplicate}`)

      const issues: Array<{ candidateId: string; evidence: unknown; reason: string }> = []
      const resolvedByCandidate: Array<Array<Resolved | null>> = []
      for (const candidate of args.candidates) {
        const resolved: Array<Resolved | null> = []
        for (const evidence of candidate.evidence) {
          const result = resolveEvidence(evidence, inventory)
          if (!result.ok) {
            issues.push({ candidateId: candidate.id, evidence, reason: result.reason })
            resolved.push(null)
          } else {
            resolved.push(result.resolved)
          }
        }
        resolvedByCandidate.push(resolved)
      }

      if (issues.length > 0) {
        return fail(
          "E_GOAL_EVIDENCE_UNKNOWN",
          "候选目标的 evidence 有未在 run 目录下的 data-inventory.json 中命中的条目，整批拒绝；请只引用真实存在的表/指标/质量/预览。",
          {
            issues,
            available: {
              tables: (inventory.tables ?? []).map((table) => ({ id: table.id, ref: table.ref })),
              indicators: (inventory.indicators ?? []).map((indicator) => ({ id: indicator.id, name: indicator.name })),
              quality: (inventory.quality ?? []).filter((item) => item.status === "ok").map((item) => item.tableRef),
              previews: (inventory.previews ?? []).filter((item) => item.status === "ok").map((item) => item.tableRef),
            },
          },
        )
      }

      const computed: GoalFile["candidates"] = args.candidates.map((candidate, index) => {
        const resolved = resolvedByCandidate[index].filter((item): item is Resolved => item !== null)
        // evidence 落盘时统一成 inventory 里的规范 ref，后续审查不再依赖模型写法。
        const evidence = candidate.evidence.map((item, evidenceIndex) => ({
          ...item,
          ref: canonicalRef(resolvedByCandidate[index][evidenceIndex] as Resolved),
        }))
        return { ...candidate, evidence, ...scoreCandidate(resolved) }
      })

      const file: GoalFile = { businessName, createdAt: nowIso(), candidates: computed }
      writeJsonAtomic(workPath(root, "goals.json"), file)

      return JSON.stringify({
        ok: true,
        action: "submit",
        file: workPath(root, "goals.json"),
        candidates: computed.map((candidate) => ({
          id: candidate.id,
          goal: candidate.goal,
          audiences: candidate.audiences,
          decisionScenes: candidate.decisionScenes,
          confidence: candidate.confidence,
          dataReadiness: candidate.dataReadiness,
          evidence: candidate.evidence.map((item) => `${item.kind}:${item.ref ?? item.id ?? ""}`),
          missing: candidate.missing ?? [],
        })),
        note: "把候选以紧凑表格展示给用户：id、目标、使用对象、置信度、依据、缺口。让用户选 id、改写，或说「你定」。不要自行替用户拍板。",
      })
    }

    if (args.id && args.customGoal) return fail("E_GOAL_ARG", "select 只能在 id 与 customGoal 中二选一。")
    if (!args.id && !args.customGoal) return fail("E_GOAL_ARG", "select 必须提供 id 或 customGoal。")

    if (args.customGoal) {
      const file: SelectionFile = {
        businessName,
        selectedAt: nowIso(),
        candidateId: null,
        goal: args.customGoal,
        audiences: args.audiences ?? [],
        decisionScenes: args.decisionScenes ?? [],
        confidence: "high",
        source: "user",
        evidence: [{ kind: "requestText", ref: "用户自定义目标", note: args.customGoal.slice(0, 200) }],
        confirmedByUser: true,
      }
      writeJsonAtomic(workPath(root, "goal-selection.json"), file)
      refreshRunState(root, {
        decision: {
          by: "orchestrator",
          type: "goal.select",
          summary: "业务目标已落定（source=user，自定义目标）",
          refs: [workPath(root, "goal-selection.json")],
        },
      })
      return JSON.stringify({
        ok: true,
        action: "select",
        file: workPath(root, "goal-selection.json"),
        source: file.source,
        confidence: file.confidence,
        goal: file.goal,
        note: "用户目标作为第 1 章业务目标；不要再用推断目标覆盖。",
      })
    }

    const goals = readJson<GoalFile>(workPath(root, "goals.json"))
    const candidate = goals?.candidates.find((item) => item.id === args.id)
    if (!candidate) return fail("E_GOAL_CANDIDATE_NOT_FOUND", `找不到候选 ${args.id}，请先 submit 或让用户重新选择。`)

    const source: SelectionFile["source"] = args.confirmedByUser ? "derived-confirmed" : "derived"
    const file: SelectionFile = {
      businessName,
      selectedAt: nowIso(),
      candidateId: candidate.id,
      goal: candidate.goal,
      audiences: candidate.audiences,
      decisionScenes: candidate.decisionScenes,
      confidence: candidate.confidence,
      source,
      evidence: candidate.evidence.map((item) => ({
        kind: item.kind,
        ref: item.ref ?? String(item.id ?? ""),
        note: item.note,
      })),
      confirmedByUser: args.confirmedByUser === true,
      score: candidate.score,
    }
    writeJsonAtomic(workPath(root, "goal-selection.json"), file)
    refreshRunState(root, {
      decision: {
        by: "orchestrator",
        type: "goal.select",
        summary: `业务目标已落定（source=${source}，candidate=${candidate.id}）`,
        refs: [workPath(root, "goal-selection.json")],
      },
    })

    return JSON.stringify({
      ok: true,
      action: "select",
      file: workPath(root, "goal-selection.json"),
      candidateId: candidate.id,
      source,
      confidence: candidate.confidence,
      goal: candidate.goal,
      note:
        source === "derived"
          ? "目标仍是推断，第 9 章需要追加一条非阻断确认问题；不要写成阻断。"
          : "目标已由用户确认或给出，第 9 章不再为它追加问题。",
    })
  },
})
