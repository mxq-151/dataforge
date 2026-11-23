/**
 * req-doc 中间产物保留：引用可达性 + 窗口双条件。
 *
 * 保留：run/context/goal-selection/review/章节最新版/被引用 revision。
 * 摘要：data-inventory 的 stats/tables/indicators/quality/evidence/gaps。
 * 清理：未引用且超出窗口的 revision、预算逐次流水、preview 原始行。
 */
import fs from "node:fs"
import path from "node:path"
import {
  appendRunEvent,
  activeRunId,
  nowIso,
  readJson,
  revisionPath,
  runDir,
  secPath,
  workPath,
  writeJsonAtomic,
  type ChapterId,
} from "./constants"
import { planProbeCleanup, probesRoot } from "./probes"

const DEFAULT_WINDOW_DAYS = 30
const KEEP_REVISIONS_PER_CHAPTER = 3

export type RetentionPlan = {
  runId: string
  windowDays: number
  refs: string[]
  deletes: string[]
  kept: string[]
  summaries: string[]
  /** 临时探索目录的待删清单；即使没有 active run 也会计算。 */
  probeDeletes: string[]
  probeKept: string[]
}

function canonical(file: string): string {
  return path.resolve(file)
}

function walk(dir: string): string[] {
  if (!fs.existsSync(dir)) return []
  const out: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walk(full))
    else out.push(full)
  }
  return out
}

function collectRefs(root: string): string[] {
  const runId = activeRunId(root)
  if (!runId) return []
  const refs = new Set<string>()
  const review = readJson<any>(workPath(root, "review.json"))
  for (const finding of review?.findings ?? []) {
    for (const ref of finding?.refs ?? []) {
      if (typeof ref === "string" && ref.trim()) refs.add(ref.trim())
    }
  }
  const eventsFile = path.join(runDir(root, runId), "events.ndjson")
  if (fs.existsSync(eventsFile)) {
    for (const line of fs.readFileSync(eventsFile, "utf8").split("\n")) {
      if (!line.trim()) continue
      try {
        const event = JSON.parse(line)
        for (const ref of event?.refs ?? []) {
          if (typeof ref === "string" && ref.trim()) refs.add(ref.trim())
        }
      } catch {
        // 单行损坏不影响清理；保留文件本身，不在这里删事件。
      }
    }
  }
  refs.add(path.resolve(runDir(root, runId), "..", "run.json"))
  refs.add(workPath(root, "context.json"))
  refs.add(workPath(root, "data-inventory.json"))
  refs.add(workPath(root, "goal-selection.json"))
  refs.add(workPath(root, "review.json"))
  refs.add(workPath(root, "budget.json"))
  return [...refs]
}

function isReferenced(file: string, refs: string[]): boolean {
  const absolute = canonical(file)
  const base = path.basename(file)
  return refs.some((ref) => {
    const normalized = ref.replace(/^\.\//, "")
    return normalized === absolute || normalized === base || absolute.endsWith(`/${normalized}`)
  })
}

function oldEnough(file: string, days: number): boolean {
  const stat = fs.statSync(file)
  return Date.now() - stat.mtimeMs > days * 24 * 60 * 60 * 1000
}

function summarizeInventory(root: string, plan: RetentionPlan): void {
  const source = workPath(root, "data-inventory.json")
  if (!fs.existsSync(source)) return
  const inventory = readJson<any>(source)
  if (!inventory) return
  const summary = {
    schemaVersion: 1,
    businessName: inventory.businessName ?? null,
    queriedAt: inventory.queriedAt ?? null,
    source: inventory.source ?? null,
    status: inventory.status ?? null,
    stats: inventory.stats ?? null,
    tables: (inventory.tables ?? []).map((table: any) => ({
      id: table.id,
      ref: table.ref,
      name: table.name,
      topic: table.topic ?? null,
      owner: table.owner ?? null,
      detailStatus: table.detailStatus ?? null,
    })),
    indicators: (inventory.indicators ?? []).map((indicator: any) => ({
      id: indicator.id ?? null,
      name: indicator.name,
      code: indicator.code ?? null,
      tableRef: indicator.tableRef ?? null,
      source: indicator.source ?? null,
    })),
    quality: (inventory.quality ?? []).map((item: any) => ({
      tableRef: item.tableRef,
      status: item.status,
      ruleCount: item.ruleCount ?? 0,
      problemRuleCount: item.problemRuleCount ?? 0,
    })),
    evidence: (inventory.evidence ?? []).map((item: any) => ({
      kind: item.kind,
      ref: item.ref,
      name: item.name,
      reason: item.reason ?? null,
    })),
    gaps: inventory.gaps ?? [],
    summarizedAt: nowIso(),
  }
  const target = path.join(runDir(root, plan.runId), "evidence", "data-inventory.summary.json")
  writeJsonAtomic(target, summary)
  plan.summaries.push(target)
}

export function planRetention(
  root: string,
  options: { windowDays?: number } = {},
): RetentionPlan {
  const runId = activeRunId(root)
  const windowDays = options.windowDays ?? DEFAULT_WINDOW_DAYS
  const probePlan = planProbeCleanup(root)

  // 没有业务 run 时仍允许清理探针目录，避免 TTL/孤儿只能靠下一次创建 probe 触发。
  if (!runId) {
    return {
      runId: "",
      windowDays,
      refs: [],
      deletes: [],
      kept: [],
      summaries: [],
      probeDeletes: probePlan.deletes,
      probeKept: probePlan.kept,
    }
  }

  const refs = collectRefs(root)
  const plan: RetentionPlan = {
    runId,
    windowDays,
    refs,
    deletes: [],
    kept: [],
    summaries: [],
    probeDeletes: probePlan.deletes,
    probeKept: probePlan.kept,
  }
  const dir = runDir(root, runId)

  const revisions = walk(path.join(dir, "revisions"))
  const byChapter = new Map<string, string[]>()
  for (const file of revisions) {
    const chapter = path.basename(path.dirname(file))
    byChapter.set(chapter, [...(byChapter.get(chapter) ?? []), file])
  }
  for (const [chapter, files] of byChapter) {
    files.sort((a, b) => path.basename(b).localeCompare(path.basename(a)))
    files.forEach((file, index) => {
      const keep = index < KEEP_REVISIONS_PER_CHAPTER || isReferenced(file, refs) || !oldEnough(file, windowDays)
      if (keep) plan.kept.push(file)
      else plan.deletes.push(file)
    })
  }

  for (const file of walk(path.join(dir, "budget"))) {
    if (path.basename(file) === "budget.json") plan.kept.push(file)
  }
  for (const file of walk(path.join(dir, "child-results"))) {
    plan.kept.push(file)
  }
  for (const id of [1, 2, 3, 4, 5, 6, 7, 8, 9] as ChapterId[]) {
    const current = secPath(root, id)
    if (fs.existsSync(current)) plan.kept.push(current)
  }
  return plan
}

function trimBudgetTrail(root: string, windowDays: number): void {
  const file = workPath(root, "budget.json")
  const state = readJson<any>(file)
  if (!state || !Array.isArray(state.trail)) return
  const cutoff = Date.now() - windowDays * 24 * 60 * 60 * 1000
  const trail = state.trail.filter((entry: any) => {
    const at = Date.parse(String(entry?.at ?? ""))
    return Number.isNaN(at) ? true : at >= cutoff
  })
  if (trail.length !== state.trail.length) writeJsonAtomic(file, { ...state, trail, updatedAt: nowIso() })
}

export function applyRetention(root: string, plan: RetentionPlan): RetentionPlan {
  if (plan.runId) {
    const scope = path.resolve(runDir(root, plan.runId))
    for (const file of plan.deletes) {
      const absolute = canonical(file)
      if (!absolute.startsWith(`${scope}${path.sep}`)) continue
      fs.rmSync(absolute, { force: true })
    }
  }

  // 探针目录不在 run 下，单独按 probes/ 作用域删除。
  const probeScope = path.resolve(probesRoot(root))
  for (const target of plan.probeDeletes) {
    const absolute = canonical(target)
    if (!absolute.startsWith(`${probeScope}${path.sep}`)) continue
    fs.rmSync(absolute, { recursive: true, force: true })
  }

  if (plan.runId) {
    summarizeInventory(root, plan)
    trimBudgetTrail(root, plan.windowDays)
    appendRunEvent(root, {
      type: "retention.cleanup",
      refs: [...plan.refs, ...plan.deletes, ...plan.probeDeletes],
      detail: {
        dryRun: false,
        windowDays: plan.windowDays,
        deleted: plan.deletes,
        probeDeleted: plan.probeDeletes,
        summaries: plan.summaries,
      },
    })
  }
  return plan
}

export function latestRevision(root: string, chapter: number): string | null {
  const dir = path.dirname(revisionPath(root, chapter, 1))
  if (!fs.existsSync(dir)) return null
  const files = fs.readdirSync(dir).filter((name) => name.endsWith(".json")).sort()
  return files.length ? path.join(dir, files[files.length - 1]) : null
}
