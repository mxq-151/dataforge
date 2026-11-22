/**
 * 字段补丁单测：只改已存在的标量字段，不允许新增键 / 越界 / 改结构。
 * 这条约束是 patch-chapter 能替代一次 writer spawn 的前提。
 */
import { describe, expect, it } from "vitest"
import { applyPatchOps, parsePatchPath } from "./patch"

const payload = {
  outputs: [
    { type: "看板", consumer: "销售运营团队", access: "每日 08:30 后" },
    { type: "报表", consumer: "财务团队", access: "次日 07:00 后" },
  ],
  latestAvailableTime: "次日 09:30 前",
}

describe("parsePatchPath", () => {
  it("支持 key / a.b / list[0].key", () => {
    expect(parsePatchPath("latestAvailableTime")).toEqual(["latestAvailableTime"])
    expect(parsePatchPath("outputs[1].access")).toEqual(["outputs", 1, "access"])
    expect(parsePatchPath("a.b.c")).toEqual(["a", "b", "c"])
  })

  it("拒绝空段、非法字符与原型键", () => {
    for (const bad of ["", "a..b", "a[0", "a[0]b", "a-b", "__proto__.x", "constructor"]) {
      expect(parsePatchPath(bad)).toBeNull()
    }
  })
})

describe("applyPatchOps", () => {
  it("改标量字段并返回变更清单", () => {
    const result = applyPatchOps(payload, [{ path: "outputs[0].access", value: "次日 09:30 后" }])
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.payload.outputs[0].access).toBe("次日 09:30 后")
    expect(result.changed).toEqual(["outputs[0].access"])
    expect(payload.outputs[0].access).toBe("每日 08:30 后")
  })

  it("值相同视为无变更", () => {
    const result = applyPatchOps(payload, [{ path: "latestAvailableTime", value: "次日 09:30 前" }])
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.changed).toEqual([])
  })

  it("不允许新增字段与数组越界", () => {
    const missing = applyPatchOps(payload, [{ path: "outputs[0].unknown", value: "x" }])
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.code).toBe("E_PATCH_PATH_MISSING")

    const overflow = applyPatchOps(payload, [{ path: "outputs[9].access", value: "x" }])
    expect(overflow.ok).toBe(false)
  })

  it("不允许把对象/数组当标量改", () => {
    const result = applyPatchOps(payload, [{ path: "outputs", value: null }])
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe("E_PATCH_OBJECT")
  })
})
