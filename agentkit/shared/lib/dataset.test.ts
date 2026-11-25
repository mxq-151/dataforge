import { afterEach, describe, expect, it, vi } from "vitest"
import { datasetGate, datasetSummary, loadDataset, type DatasetManifest } from "./dataset"

function reply(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as unknown as Response
}

function ontologyOk<T>(data: T, meta: Record<string, unknown> = { instanceVersion: 5 }) {
  return { code: 200, message: "ok", data: { outcome: "ok", retryable: false, data, meta } }
}

const entity = (overrides: Record<string, unknown>) => ({
  scope: "project",
  status: "confirmed",
  revision: 1,
  instanceVersion: 5,
  ...overrides,
})

function snapshot(entities: unknown[], entityCount = entities.length, instanceVersion = 5) {
  return {
    snapshotId: "snap-1",
    projectKey: "proj",
    purpose: "render",
    instanceVersion,
    entityCount,
    createdAt: "2026-11-25T00:00:00Z",
    entities,
  }
}

function manifest(overrides: Partial<DatasetManifest> = {}) {
  return {
    generationId: "gen-1",
    projectKey: "proj",
    releaseVersion: "v1.1",
    instanceVersion: 5,
    snapshotId: "snap-1",
    counts: { entities: 3 },
    gate: { blocking: 0, warnings: 0, unverified: 0, quarantined: 0, committed: 3, skipped: 0, shapesUnknown: false },
    quarantined: [],
    warnings: [],
    notCovered: [],
    checked: [],
    unverifiedScope: [],
    ...overrides,
  }
}

function stubRoutes(routes: Record<string, unknown>) {
  const fetchMock = vi.fn(async (url: string) => {
    const key = Object.keys(routes).find((path) => String(url).includes(path))
    if (!key) return reply({ code: 404, message: `no route ${url}` }, 404)
    return reply(routes[key])
  })
  vi.stubGlobal("fetch", fetchMock)
  return fetchMock
}

const baseEntities = [
  entity({
    entityId: "dom:sales",
    entityType: "SubjectDomain",
    domainCode: "sales",
    name: "销售",
    payload: { db: "dw", domainCode: "sales", name: "销售", weak: false, weakReasons: [], basis: "approval" },
    relations: { contains: ["table:orders", "table:customers"] },
  }),
  entity({
    entityId: "table:orders",
    entityType: "SourceEntity",
    domainCode: "sales",
    name: "orders",
    payload: { db: "dw", table: "orders", tableKind: "fact", columnCount: 2, comment: "订单事实" },
    relations: { hasField: ["field:order_id", "field:amount"] },
  }),
  entity({
    entityId: "table:customers",
    entityType: "SourceEntity",
    domainCode: "sales",
    name: "customers",
    payload: { db: "dw", table: "customers", tableKind: "dim", columnCount: 1 },
    relations: { hasField: ["field:customer_id"] },
  }),
]

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("数据集完整性断言", () => {
  it("显式快照 + manifest：完整数据集可读，域表关系以 contains 为准", async () => {
    stubRoutes({
      "/snapshots/snap-1": ontologyOk(snapshot(baseEntities)),
      "/ingest/generations/gen-1": { code: 200, data: { generationId: "gen-1", status: "succeeded", snapshotId: "snap-1", manifest: manifest() } },
    })
    const result = await loadDataset("proj", { snapshotId: "snap-1", generationId: "gen-1" })
    expect(result.status).toBe("ok")
    if (result.status !== "ok") return
    expect(result.data.status).toBe("ok")
    expect(result.data.usable).toBe(true)
    expect(result.data.resolvedBy).toBe("explicit")
    expect(result.data.domains).toHaveLength(1)
    expect(result.data.domains[0]).toMatchObject({ code: "sales", name: "销售", tableIds: ["table:orders", "table:customers"] })
  })

  it("实体数与声明不一致：整份读面 unknown 且不可用", async () => {
    stubRoutes({ "/snapshots/snap-1": ontologyOk(snapshot(baseEntities, 9)) })
    const result = await loadDataset("proj", { snapshotId: "snap-1" })
    expect(result.status).toBe("ok")
    if (result.status !== "ok") return
    expect(result.data.integrity).toBe("unknown")
    expect(result.data.usable).toBe(false)
    expect(result.data.issues.map((issue) => issue.code)).toContain("E_SNAPSHOT_INCOMPLETE")
    expect(datasetGate(result.data).ok).toBe(false)
  })

  it("meta.instanceVersion 与快照不一致按 unknown，不降级为部分可用", async () => {
    stubRoutes({ "/snapshots/snap-1": ontologyOk(snapshot(baseEntities), { instanceVersion: 6 }) })
    const result = await loadDataset("proj", { snapshotId: "snap-1" })
    if (result.status !== "ok") throw new Error("unexpected")
    expect(result.data.status).toBe("unknown")
    expect(result.data.issues.map((issue) => issue.code)).toContain("E_SNAPSHOT_VERSION_MISMATCH")
  })

  it("manifest 的 unverifiedScope 不吞掉：partial 并带实体清单", async () => {
    stubRoutes({
      "/snapshots/snap-1": ontologyOk(snapshot(baseEntities)),
      "/ingest/generations/gen-1": {
        code: 200,
        data: { generationId: "gen-1", status: "succeeded", snapshotId: "snap-1", manifest: manifest({ unverifiedScope: ["table:orders（失效暂缓）"], gate: { blocking: 0, warnings: 1, unverified: 1, quarantined: 0, committed: 3, skipped: 0, shapesUnknown: false } }) },
      },
    })
    const result = await loadDataset("proj", { snapshotId: "snap-1", generationId: "gen-1" })
    if (result.status !== "ok") throw new Error("unexpected")
    expect(result.data.gating).toBe("partial")
    expect(result.data.status).toBe("partial")
    const issue = result.data.issues.find((item) => item.code === "E_UNVERIFIED_SCOPE")
    expect(issue?.entityIds).toEqual(["table:orders"])
  })

  it("缺少 manifest：门禁未知但快照完整，产出必须自带提示", async () => {
    stubRoutes({ "/snapshots/snap-1": ontologyOk(snapshot(baseEntities)) })
    const result = await loadDataset("proj", { snapshotId: "snap-1" })
    if (result.status !== "ok") throw new Error("unexpected")
    expect(result.data.gating).toBe("unknown")
    expect(result.data.status).toBe("unknown")
    expect(result.data.usable).toBe(true)
    expect(result.data.issues.map((issue) => issue.code)).toContain("E_MANIFEST_MISSING")
    expect(datasetSummary(result.data).manifestGate).toBeNull()
  })

  it("未显式指定时取最新 succeeded generation 并标注来源", async () => {
    stubRoutes({
      "/ingest/generations?projectKey=proj": {
        code: 200,
        data: [
          { generationId: "gen-old", projectKey: "proj", status: "succeeded", snapshotId: "snap-old", finishedAt: "2026-11-20T00:00:00Z" },
          { generationId: "gen-1", projectKey: "proj", status: "succeeded", snapshotId: "snap-1", finishedAt: "2026-11-25T00:00:00Z" },
          { generationId: "gen-run", projectKey: "proj", status: "running" },
        ],
      },
      "/ingest/generations/gen-1": { code: 200, data: { generationId: "gen-1", status: "succeeded", snapshotId: "snap-1", manifest: manifest() } },
      "/snapshots/snap-1": ontologyOk(snapshot(baseEntities)),
    })
    const result = await loadDataset("proj")
    if (result.status !== "ok") throw new Error("unexpected")
    expect(result.data.resolvedBy).toBe("generation")
    expect(result.data.snapshotId).toBe("snap-1")
    expect(result.data.generationId).toBe("gen-1")
  })

  it("没有成功数据集时明确报 E_DATASET_NOT_FOUND，不返回空集", async () => {
    stubRoutes({
      "/ingest/generations?projectKey=proj": {
        code: 200,
        data: [{ generationId: "gen-1", projectKey: "proj", status: "failed", errorMessage: "boom" }],
      },
    })
    const result = await loadDataset("proj")
    expect(result).toMatchObject({ status: "not_found", code: "E_DATASET_NOT_FOUND" })
    if (result.status !== "not_found") return
    // 未 stub /snapshots → 目录请求 404：错误信息应保留两路检查结果与可行动建议
    expect(result.message).toContain("快照目录不可用")
    expect(result.message).toContain("发布快照")
  })

  it("没有 generation 记录但面板发布过快照：兜底取最新快照，来源标 manual", async () => {
    stubRoutes({
      "/ingest/generations?projectKey=proj": { code: 200, data: [] },
      "/snapshots?projectKey=proj": {
        code: 200,
        data: {
          outcome: "ok",
          retryable: false,
          data: [
            { snapshotId: "snap-1", projectKey: "proj", purpose: "manual", entityCount: 3, createdAt: "2026-11-25T11:15:00Z" },
            { snapshotId: "snap-0", projectKey: "proj", purpose: "manual", entityCount: 1, createdAt: "2026-11-24T09:00:00Z" },
          ],
          meta: { instanceVersion: 5 },
        },
      },
      "/snapshots/snap-1": ontologyOk(snapshot(baseEntities)),
    })
    const result = await loadDataset("proj")
    expect(result.status).toBe("ok")
    if (result.status !== "ok") return
    expect(result.data.resolvedBy).toBe("manual")
    expect(result.data.snapshotId).toBe("snap-1")
    expect(result.data.generationId).toBeUndefined()
    expect(result.data.usable).toBe(true)
    expect(result.data.issues.map((issue) => issue.code)).toContain("E_MANIFEST_MISSING")
    expect(datasetSummary(result.data).manifestGate).toBeNull()
  })

  it("兜底时快照目录不可用：错误信息保留两路检查结果", async () => {
    stubRoutes({
      "/ingest/generations?projectKey=proj": { code: 200, data: [] },
    })
    const result = await loadDataset("proj")
    expect(result).toMatchObject({ status: "not_found", code: "E_DATASET_NOT_FOUND" })
    if (result.status !== "not_found") return
    expect(result.message).toContain("快照目录不可用")
  })

  it("快照 projectKey 与请求不一致直接拒绝", async () => {
    stubRoutes({ "/snapshots/snap-1": ontologyOk({ ...snapshot(baseEntities), projectKey: "other" }) })
    const result = await loadDataset("proj", { snapshotId: "snap-1" })
    expect(result).toMatchObject({ status: "bad_request", code: "E_PROJECT_MISMATCH" })
  })

  it("非 confirmed 实体使读面不可信", async () => {
    const withDraft = [...baseEntities, entity({ entityId: "table:draft", entityType: "SourceEntity", status: "draft", domainCode: "sales" })]
    stubRoutes({ "/snapshots/snap-1": ontologyOk(snapshot(withDraft)) })
    const result = await loadDataset("proj", { snapshotId: "snap-1" })
    if (result.status !== "ok") throw new Error("unexpected")
    expect(result.data.usable).toBe(false)
    expect(result.data.issues.find((issue) => issue.code === "E_SNAPSHOT_UNCONFIRMED")?.entityIds).toEqual(["table:draft"])
  })

  it("表有域归属但缺 SubjectDomain：保留表并把缺口记成 warning", async () => {
    const orphan = [entity({ entityId: "table:orphan", entityType: "SourceEntity", domainCode: "ops", payload: { db: "dw", table: "orphan" } })]
    stubRoutes({
      "/snapshots/snap-1": ontologyOk(snapshot(orphan)),
      "/ingest/generations/gen-1": { code: 200, data: { generationId: "gen-1", status: "succeeded", snapshotId: "snap-1", manifest: manifest() } },
    })
    const result = await loadDataset("proj", { snapshotId: "snap-1", generationId: "gen-1" })
    if (result.status !== "ok") throw new Error("unexpected")
    expect(result.data.domains[0]).toMatchObject({ code: "ops", hasDomainEntity: false })
    expect(result.data.issues.find((issue) => issue.code === "E_DOMAIN_ENTITY_MISSING")?.severity).toBe("warning")
  })
})
