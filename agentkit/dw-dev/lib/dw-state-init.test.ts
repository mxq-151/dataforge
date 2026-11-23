/**
 * dw_state init 的入口守卫：reqPath 必须真实存在，不能建出到 G1 才报文档缺失的空 run。
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import dwState from "../tool/dw_state"

const dirs: string[] = []

function tempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dw-state-init-"))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe("dw_state init：reqPath 必须先真实存在", () => {
  it("路径不存在时直接失败，且不创建 run", async () => {
    const root = tempRoot()
    const output = JSON.parse(
      String(await dwState.execute({ action: "init", reqPath: "requirement-docs/销售渠道" }, { directory: root })),
    )
    expect(output.ok).toBe(false)
    expect(String(output.message)).toContain("需求输入不存在")

    const status = JSON.parse(String(await dwState.execute({ action: "status" }, { directory: root })))
    expect(status.ok).toBe(false)
  })

  it("目录存在时正常创建 run，并保留 reqPath", async () => {
    const root = tempRoot()
    fs.mkdirSync(path.join(root, "requirement-docs/销售渠道"), { recursive: true })
    const output = JSON.parse(
      String(await dwState.execute({ action: "init", reqPath: "requirement-docs/销售渠道" }, { directory: root })),
    )
    expect(output.ok).toBe(true)
    expect(output.run.reqPath).toBe("requirement-docs/销售渠道")
  })
})
