/**
 * revisions/：契约与 G1/G2 规格写前快照，按内容去重，索引可定位具体版本。
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { initRun } from "./state"
import { revisionIndexPath, revisionsDir, snapshotBeforeWrite } from "./revisions"

const temps: string[] = []

function tempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dw-revisions-"))
  temps.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe("dw-dev revisions", () => {
  it("首次写入不留档；变更前快照并按 sha 去重", () => {
    const root = tempRoot()
    const run = initRun(root, { runId: "r-rev", reqPath: "docs/x.md" })
    const contract = path.join(root, "contracts", "schema_contract.r-rev.json")

    expect(snapshotBeforeWrite(root, run.runId, "contract", contract)).toBeNull()

    fs.mkdirSync(path.dirname(contract), { recursive: true })
    fs.writeFileSync(contract, '{"v":1}\n')
    const first = snapshotBeforeWrite(root, run.runId, "contract", contract)!
    expect(first.sha256).toHaveLength(64)
    expect(first.file.startsWith(revisionsDir(root, run.runId))).toBe(true)
    expect(fs.readFileSync(first.file, "utf8")).toBe('{"v":1}\n')

    expect(snapshotBeforeWrite(root, run.runId, "contract", contract)).toBeNull()

    fs.writeFileSync(contract, '{"v":2}\n')
    const second = snapshotBeforeWrite(root, run.runId, "contract", contract)!
    expect(second.version).not.toBe(first.version)
    expect(second.sha256).not.toBe(first.sha256)

    const index = JSON.parse(fs.readFileSync(revisionIndexPath(root, run.runId), "utf8"))
    expect(index.entries).toHaveLength(2)
    expect(index.entries.map((entry: any) => entry.kind)).toEqual(["contract", "contract"])
  })
})
