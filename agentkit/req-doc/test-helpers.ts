/**
 * 测试专用：为每个临时工作区搭一个 active run 目录，并把旧扁平路径做成软链，
 * 让既有测试继续按 `.work/<name>` 读写，而产品代码只走 `.work/runs/<runId>/...`。
 * 这不是运行时兼容层，只在测试里使用。
 */
import fs from "node:fs"
import path from "node:path"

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

export function testRunDir(root: string): string {
  return path.join(root, ".work", "runs", TEST_RUN_ID)
}

export function testWorkPath(root: string, name: string): string {
  const mapped = /^sec[1-9]\.json$/.test(name)
    ? path.join("chapters", name)
    : TEST_RUN_FILES[name] ?? name
  return path.join(testRunDir(root), mapped)
}

export function seedRun(root: string): void {
  const work = path.join(root, ".work")
  const runDir = testRunDir(root)
  fs.mkdirSync(runDir, { recursive: true })
  fs.mkdirSync(path.join(work, "runs"), { recursive: true })
  fs.writeFileSync(
    path.join(work, "runs.index.json"),
    JSON.stringify(
      {
        version: 1,
        activeRunId: TEST_RUN_ID,
        runs: [
          {
            runId: TEST_RUN_ID,
            businessName: "订单域",
            status: "active",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      },
      null,
      2,
    ),
  )
  for (const [flat, target] of Object.entries(TEST_RUN_FILES)) {
    const link = path.join(work, flat)
    const full = path.join(runDir, target)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    if (flat === "run.json" && !fs.existsSync(full)) {
      fs.writeFileSync(
        full,
        JSON.stringify(
          {
            runId: TEST_RUN_ID,
            businessName: "订单域",
            parentSessionId: null,
            parentSessionIdSource: "unavailable",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
          null,
          2,
        ),
      )
    }
    if (fs.existsSync(link) || fs.lstatSync(link, { throwIfNoEntry: false })) continue
    fs.symlinkSync(path.relative(work, full), link)
  }
  for (let chapter = 1; chapter <= 9; chapter++) {
    const name = `sec${chapter}.json`
    const link = path.join(work, name)
    const full = path.join(runDir, "chapters", name)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    if (fs.existsSync(link) || fs.lstatSync(link, { throwIfNoEntry: false })) continue
    fs.symlinkSync(path.relative(work, full), link)
  }
}
