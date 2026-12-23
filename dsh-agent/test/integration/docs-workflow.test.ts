/** docs-agent 修正循环门禁驱动器（01 §5 W3）：error 违规 4 轮未收敛终止 + 失败报告。
 * 用内存宿主按 agent 视角调用工具，断言闭环。
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createHost, type TestHost } from "../support/host"
import { apply as applyVds } from "../../src/plugins/df-vds"
import { apply as applyGateway } from "../../src/plugins/df-ontology-gateway"
import { apply as applyCompiler } from "../../src/plugins/df-protocol-compiler"
import { apply as applyDocsMode } from "../../src/plugins/df-docs-mode"

let root: string
let host: TestHost

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "docs-wf-"))
  host = createHost()
  const config = { workspaceRoot: root, apiHost: "http://127.0.0.1:9", docsAuthToken: "test-token" }
  applyVds(host, config)
  applyGateway(host, config)
  applyCompiler(host, config)
  applyDocsMode(host, config)
})

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe("W3 修正循环", () => {
  it("error 违规 → fixLoopGate 4 轮未收敛终止 + 失败报告", async () => {
    const violations = [{ entityId: "m_bad", rule: "R-M14", level: "error", message: "additivity 必填" }]
    let round = 0
    let report: unknown
    for (;;) {
      const gate = (await host.call("docs_fixLoopGate", { round, violations })) as {
        data?: { action: string; failureReport?: unknown }
      }
      if (gate.data!.action === "terminate") {
        report = gate.data!.failureReport
        break
      }
      round += 1
    }
    expect(round).toBe(4)
    expect(report).toMatchObject({ reason: expect.stringContaining("4 轮") })
  })
})
