/**
 * run 状态回归测试（2026-11-29 单写化）。
 *
 * 事故背景：e679143 删除 runStatePath（run.json 文件记账）时漏改 run.ts 的三处调用，
 * 部署包运行时抛 ReferenceError「runStatePath is not defined」——检索命中走 createRun
 * 必崩，表现为 onto-retrieve 返回 API_UNAVAILABLE（esbuild 不做类型检查，测试也未覆盖
 * createRun 路径，两道防线同时漏过）。本文件锁住 DB 单写链路：create → read → update
 * 全程经 runstore run_states 表，kit 目录只留 evidence/outputs/reviews 脚手架。
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { getRunRow, getRunState } from "../../shared/lib/runstore"
import { absPaths, createRun, readRun, updateRun } from "./run"

let home: string
let root: string
const saved: Record<string, string | undefined> = {}

beforeEach(() => {
  saved.HOME = process.env.DATAFORGE_HOME
  saved.KITS = process.env.DATAFORGE_RUNSTORE_KITS
  home = fs.mkdtempSync(path.join(os.tmpdir(), "agentkit-run-home-"))
  root = fs.mkdtempSync(path.join(os.tmpdir(), "agentkit-run-root-"))
  process.env.DATAFORGE_HOME = home
  delete process.env.DATAFORGE_RUNSTORE_KITS // 默认启用 req-doc
})

afterEach(() => {
  if (saved.HOME === undefined) delete process.env.DATAFORGE_HOME
  else process.env.DATAFORGE_HOME = saved.HOME
  if (saved.KITS === undefined) delete process.env.DATAFORGE_RUNSTORE_KITS
  else process.env.DATAFORGE_RUNSTORE_KITS = saved.KITS
})

function modelInput() {
  return {
    publishVersion: 3,
    filters: {
      query: "现在有哪些数据可以用于客户行为分析",
      keywords: ["客户", "客户行为", "行为分析"],
      assetIds: ["table:kyuubi-local/_unset/tpch_ods_test/customer"],
    },
    summary: { tableCount: 1, fieldCount: 8 },
  }
}

describe("req-doc run 状态（runstore DB 单写）", () => {
  it("createRun 落库可读回；kit 目录只留脚手架，无状态文件；runs 表同步登记", () => {
    const state = createRun(root, { businessName: "客户行为分析", model: modelInput() })
    expect(state.runId).toMatch(/^req-/)

    const loaded = readRun(root, state.runId)
    expect(loaded?.businessName).toBe("客户行为分析")
    expect(loaded?.model.publishVersion).toBe(3)
    expect(loaded?.model.filters.assetIds).toEqual(["table:kyuubi-local/_unset/tpch_ods_test/customer"])
    expect(loaded?.model.summary).toEqual({ tableCount: 1, fieldCount: 8 })

    // 脚手架目录保留，但不再产生 run.json / state 之类文件
    const paths = absPaths(root, state.runId)
    expect(fs.existsSync(paths.evidence)).toBe(true)
    expect(fs.existsSync(paths.outputs)).toBe(true)
    expect(fs.existsSync(paths.reviews)).toBe(true)
    expect(fs.readdirSync(paths.runRoot).sort()).toEqual(["evidence", "outputs", "reviews"])

    // runs 表登记行（原 run.json 元数据的替代面）
    const row = getRunRow(root, state.runId)
    expect(row?.kit).toBe("req-doc")
    expect(row?.businessName).toBe("客户行为分析")
    expect(row?.status).toBe("running")
  })

  it("updateRun 变更持久化：doc 指针回读，run_states.doc_path 同步", () => {
    const state = createRun(root, { businessName: "客户行为分析", model: modelInput() })
    const next = updateRun(root, state.runId, (draft) => {
      draft.doc = {
        name: "客户行为分析",
        dir: "客户行为分析",
        docPath: "/tmp/客户行为分析_开发需求.md",
        deliveryPath: "/tmp/delivery-map.json",
        renderedAt: "2026-11-29T00:00:00.000Z",
        revision: 1,
        warnings: [],
      }
    })
    expect(next.doc?.docPath).toBe("/tmp/客户行为分析_开发需求.md")
    expect(next.updatedAt >= next.createdAt).toBe(true)

    const loaded = readRun(root, state.runId)
    expect(loaded?.doc?.docPath).toBe("/tmp/客户行为分析_开发需求.md")
    expect(loaded?.doc?.revision).toBe(1)

    const rowState = getRunState(root, state.runId, "req-doc")
    expect(rowState?.docPath).toBe("/tmp/客户行为分析_开发需求.md")
  })

  it("readRun 对未知 run 返回 null，updateRun 报 run 不存在", () => {
    expect(readRun(root, "req-nonexistent")).toBeNull()
    expect(() => updateRun(root, "req-nonexistent", () => undefined)).toThrow("run 不存在")
  })

  it("损坏/异版状态按 run 不存在处理（不抛异常）", async () => {
    const state = createRun(root, { businessName: "客户行为分析", model: modelInput() })
    // 直接改库：把 version 改成 3，模拟历史/外来源状态
    const store = getRunState(root, state.runId, "req-doc")
    expect(store).not.toBeNull()
    const broken = JSON.parse(JSON.stringify(store!.state)) as Record<string, unknown>
    broken.version = 3
    // 用底层通道写回坏状态（upsertRunState 接受 unknown，绕过类型守卫模拟脏数据）
    const { upsertRunState } = await import("../../shared/lib/runstore")
    upsertRunState(root, { runId: state.runId, kit: "req-doc", state: broken, businessName: "客户行为分析" })
    expect(readRun(root, state.runId)).toBeNull()
  })
})
