/**
 * child-results/<agent>.json：每个 agent 只保留最新一轮，覆盖写。
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { initRun } from "./state"
import { childResultPath, recordChildResult } from "./child-results"

const temps: string[] = []

function tempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dw-child-"))
  temps.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe("dw-dev child-results", () => {
  it("同 agent 覆盖，不同 agent 分文件", () => {
    const root = tempRoot()
    const run = initRun(root, { runId: "r-child", reqPath: "docs/x.md" })

    recordChildResult(root, run.runId, "dw-modeler", {
      stage: "G3",
      status: "partial",
      summary: "第一轮",
      evidenceRefs: [],
      artifacts: [],
      gaps: ["缺分区"],
    })
    recordChildResult(root, run.runId, "dw-modeler", {
      stage: "G3",
      status: "ok",
      summary: "第二轮",
      evidenceRefs: [],
      artifacts: [],
      gaps: [],
    })
    recordChildResult(root, run.runId, "dw-code-reviewer", {
      stage: "G5",
      status: "ok",
      summary: "审查通过",
      evidenceRefs: [],
      artifacts: [],
      gaps: [],
    })

    const modeler = JSON.parse(fs.readFileSync(childResultPath(root, run.runId, "dw-modeler"), "utf8"))
    expect(modeler.summary).toBe("第二轮")
    expect(modeler.gaps).toEqual([])
    expect(fs.readdirSync(path.dirname(childResultPath(root, run.runId, "dw-modeler"))).sort()).toEqual([
      "dw-code-reviewer.json",
      "dw-modeler.json",
    ])
  })
})
