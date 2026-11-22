/**
 * 测试专用：为每个临时工作区在 DATAFORGE_HOME 下建一个 active run，
 * 并把旧扁平路径做成软链，让既有测试继续按 `.work/<name>` 读写。
 * 这不是运行时兼容层，只在测试里使用。
 */
import fs from "node:fs"
import path from "node:path"
import { activeRunId, workPath, writeRunState } from "./lib/constants"
import { runRoot } from "../shared/lib/procs"

export const TEST_RUN_ID = "test-run-0001"

export const TEST_RUN_FILES: Record<string, string> = {
  "context.json": "inputs/context.json",
  "data-inventory.json": "evidence/data-inventory.json",
  "goals.json": "decisions/goals.json",
  "goal-selection.json": "decisions/goal-selection.json",
  "review.json": "reviews/review.json",
  "goal-grounding.json": "reviews/goal-grounding.json",
  "logic-errors.json": "reviews/logic-errors.json",
  "errors.json": "reviews/errors.json",
  "budget.json": "budget/budget.json",
  "run.json": "run.json",
}

export function testWorkPath(root: string, name: string): string {
  if (name === "run.json") {
    const runId = activeRunId(root)
    if (!runId) throw new Error("没有 active runId；请先执行 seedRun")
    return path.join(runRoot(root, runId), "run.json")
  }
  return workPath(root, name)
}

export function seedRun(root: string): void {
  writeRunState(root, {
    runId: TEST_RUN_ID,
    businessName: "订单域",
    parentSessionId: null,
    parentSessionIdSource: "unavailable",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  })
  const work = path.join(root, ".work")
  fs.mkdirSync(work, { recursive: true })
  for (const flat of Object.keys(TEST_RUN_FILES)) {
    const link = path.join(work, flat)
    const full = testWorkPath(root, flat)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    if (fs.existsSync(link) || fs.lstatSync(link, { throwIfNoEntry: false })) continue
    fs.symlinkSync(full, link)
  }
  for (let chapter = 1; chapter <= 9; chapter++) {
    const name = `sec${chapter}.json`
    const link = path.join(work, name)
    const full = workPath(root, name)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    if (fs.existsSync(link) || fs.lstatSync(link, { throwIfNoEntry: false })) continue
    fs.symlinkSync(full, link)
  }
}
