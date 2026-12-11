import { describe, expect, it } from "vitest"
import { splitIssuesByBaseline } from "../../src/core/design-doc-model/issue-diff"

describe("问题归属分类（本次引入 vs 存量遗留）", () => {
  it("按 码+条目+字段+描述 分桶", () => {
    const persisted = { code: "E_GRAIN_INVALID", itemRef: "olist_m01_gmv", field: "grain:atom-invalid", message: "粒度不合规" }
    const fresh = { code: "E_VERSION_NOT_BUMPED", itemRef: "olist_m01_gmv", field: "fields.caliberVersion", message: "未递增" }
    const split = splitIssuesByBaseline([persisted, fresh], [persisted])
    expect(split.preExisting).toEqual([persisted])
    expect(split.introduced).toEqual([fresh])
    expect(split.summary).toBe("本次改动引入 1 条 / 存量遗留 1 条")
  })

  it("无基线时全部算本次引入", () => {
    const split = splitIssuesByBaseline([{ code: "X", message: "m" }], [])
    expect(split.introduced).toHaveLength(1)
    expect(split.preExisting).toEqual([])
  })

  it("描述变化视为不同问题（避免把改了一半的旧问题算成存量）", () => {
    const before = { code: "X", itemRef: "a", message: "缺 2 个参数" }
    const after = { code: "X", itemRef: "a", message: "缺 1 个参数" }
    const split = splitIssuesByBaseline([after], [before])
    expect(split.introduced).toEqual([after])
    expect(split.preExisting).toEqual([])
  })

  it("同码同条目不同字段分开计数", () => {
    const a = { code: "E_GRAIN_INVALID", itemRef: "m", field: "grain:separator", message: "分隔符" }
    const b = { code: "E_GRAIN_INVALID", itemRef: "m", field: "grain:atom-empty", message: "空维度" }
    const split = splitIssuesByBaseline([a, b], [a])
    expect(split.preExisting).toEqual([a])
    expect(split.introduced).toEqual([b])
  })
})
