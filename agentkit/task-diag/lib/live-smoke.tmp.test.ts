import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it, expect } from "vitest"
import capabilitiesTool from "../tool/diag-capabilities"
import resolveTarget from "../tool/diag-resolve-target"
import listInstances from "../tool/diag-list-instances"
import { telemetryQuery, failureOf } from "../lib/telemetry"

/**
 * task-diag ↔ dataforge-server 实时对接冒烟（默认跳过）。
 *
 * 前置：
 *   - dataforge-server 已启动（容器默认 http://127.0.0.1:8082）；
 *   - /tmp/df_token 有有效 token（或显式传 DATAFORGE_AUTH_TOKEN）；
 *   - 容器内 telemetry.backends.* 已配置（spark-shs / yarn / ds-api / local-disk / vm）。
 *
 * 用法：
 *   DIAG_SMOKE=1 npx vitest run agentkit/task-diag/lib/live-smoke.tmp.test.ts
 *
 * 血缘断言分两个阶段（用于验证「注册表动态装配」对诊断链路的作用）：
 *   DIAG_EXPECT_LINEAGE_OK=1  → 注册 marquez 集群后，lineage/query 应 ok；
 *   缺省                      → 未注册时应返回 typed 缺口（含 requirements），而不是 500。
 */
const runLive = process.env.DIAG_SMOKE === "1" ? it : it.skip

if (process.env.DIAG_SMOKE === "1") {
  if (!process.env.DATAFORGE_API_HOST) process.env.DATAFORGE_API_HOST = "http://127.0.0.1:8082"
  if (!process.env.DATAFORGE_AUTH_TOKEN) {
    try {
      process.env.DATAFORGE_AUTH_TOKEN = readFileSync("/tmp/df_token", "utf8").trim()
    } catch {
      // 未准备 token 时让具体断言失败并给出说明
    }
  }
}

const TIMEOUT = 20_000

function parse(result: unknown): Record<string, unknown> {
  return JSON.parse(String(result)) as Record<string, unknown>
}

runLive("metrics catalog：能力目录可读", async () => {
  const response = await telemetryQuery<Record<string, unknown>>(
    "/api/telemetry/v1/metrics/query",
    { mode: "catalog" },
    TIMEOUT,
  )
  expect(response.outcome).toBe("ok")
  expect(response.data).toBeTruthy()
})

runLive("metadata targets：未命中任务名返回 typed 结果（不 500）", async () => {
  const response = await telemetryQuery<Record<string, unknown>>(
    "/api/telemetry/v1/metadata/query",
    { scope: "targets", taskName: "__diag_smoke_no_such_task__", matchMode: "auto", limit: 20 },
    TIMEOUT,
  )
  if (response.outcome === "ok") {
    // 环境里没有该任务：ok 分支必须是空/少量候选，而不是把别的任务混进来
    const data = response.data as { targets?: unknown[]; candidates?: unknown[] } | undefined
    const count = (data?.targets ?? data?.candidates ?? []).length
    expect(count).toBeLessThanOrEqual(1)
  } else {
    const failure = failureOf(response)
    expect(failure?.requirements.length).toBeGreaterThan(0)
  }
})

runLive("schedule instances：DS 通道可达（空结果或 typed 缺口）", async () => {
  const response = await telemetryQuery<Record<string, unknown>>(
    "/api/telemetry/v1/schedule/instances/query",
    { mode: "task", taskName: "__diag_smoke_no_such_task__", limit: 10 },
    TIMEOUT,
  )
  if (response.outcome === "ok") {
    const data = response.data as { items?: unknown[]; itemCount?: number } | undefined
    expect(data?.items?.length ?? 0).toBe(0)
  } else {
    const failure = failureOf(response)
    expect(failure?.requirements.length).toBeGreaterThan(0)
  }
})

runLive("lineage：注册表决定血缘后端是否可用", async () => {
  const response = await telemetryQuery<Record<string, unknown>>(
    "/api/telemetry/v1/lineage/query",
    { dataset: { type: "kafka_topic", name: "diag-smoke-topic" }, maxHops: 1 },
    TIMEOUT,
  )
  const backend = response.backend as
    | { selected?: string | null; attempts?: { backendId?: string; code?: string }[] }
    | null
  const error = response.error as { code?: string; message?: string } | null

  if (process.env.DIAG_EXPECT_LINEAGE_OK === "1") {
    // 注册 marquez-local 后：后端被选中并真正代理到 Marquez。
    // 数据集在 Marquez 里不存在时 outcome 是 typed unavailable + NOT_FOUND（不是 backend_missing）。
    expect(backend?.attempts?.[0]?.backendId).toBe("marquez")
    expect(error?.code).toBe("NOT_FOUND")
  } else {
    // 未注册时必须是 typed 缺口（带 requirements），且没有任何后端被选中
    const failure = failureOf(response)
    expect(failure).not.toBeNull()
    expect(failure?.requirements.length).toBeGreaterThan(0)
    expect(backend?.selected ?? null).toBeNull()
  }
})

runLive("diag-resolve-target：未命中任务名给出 typed 失败", async () => {
  const root = mkdtempSync(join(tmpdir(), "diag-smoke-"))
  const result = parse(await resolveTarget.execute({ taskName: "__diag_smoke_no_such_task__" } as never, { directory: root } as never))
  // 无显式强引用且后端无该任务：必须 ok:false + 明确缺口，不能猜一条候选
  expect(result.ok).toBe(false)
  const code = String(result.code ?? "")
  const message = String(result.message ?? "")
  expect(code !== "" || message !== "").toBe(true)
})

runLive("diag-capabilities：spark 能力画像 + 作用域票据落盘", async () => {
  const root = mkdtempSync(join(tmpdir(), "diag-smoke-"))
  const result = parse(await capabilitiesTool.execute({ engine: "spark", mode: "FAILED" } as never, { directory: root } as never))
  expect(result.ok).toBe(true)
  expect(String(result.runId ?? "")).not.toBe("")
})

runLive("diag-list-instances：走 scope 的实例检索不崩", async () => {
  const root = mkdtempSync(join(tmpdir(), "diag-smoke-"))
  const cap = parse(await capabilitiesTool.execute({ engine: "spark", mode: "FAILED" } as never, { directory: root } as never))
  expect(cap.ok).toBe(true)
  const result = parse(await listInstances.execute(
    { runId: String(cap.runId), taskName: "__diag_smoke_no_such_task__", limit: 10 } as never,
    { directory: root } as never,
  ))
  // DS 里没有这个任务：ok:false（带缺口）或 ok:true 空列表都算契约成立
  if (result.ok) {
    const items = (result.items ?? []) as unknown[]
    expect(items.length).toBe(0)
  } else {
    expect(String(result.code ?? "")).not.toBe("")
  }
})
