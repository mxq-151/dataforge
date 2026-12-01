/**
 * 发布版钉定回归测试（2026-11-30）。
 *
 * 关键约束：
 * 1. 固定版本被服务端回收（404 E_PUBLISH_VERSION_NOT_FOUND）时必须返回 E_PINNED_VERSION_EXPIRED，
 *    提示用户新建 run，而不是静默切到最新版本；
 * 2. 任何给 LLM 的错误文本都不得包含版本号。
 */
import { beforeEach, describe, expect, it, vi } from "vitest"

const ontologyMocks = vi.hoisted(() => ({
  getPublishCurrent: vi.fn(),
  getPublishVersion: vi.fn(),
}))

vi.mock("../../shared/lib/ontology", () => ontologyMocks)

import { isVersionGone, sanitizeVersionText, verifyPinnedVersion } from "./version"

beforeEach(() => {
  vi.clearAllMocks()
})

describe("verifyPinnedVersion", () => {
  it("版本仍可读时返回内部元信息", async () => {
    ontologyMocks.getPublishVersion.mockResolvedValue({
      status: "ok",
      data: {
        publishVersion: 12,
        status: "SUCCESS",
        assetCount: 30,
        contentHash: "sha256:abc",
        publishedAt: "2026-11-30T10:00:00",
      },
    })
    const result = await verifyPinnedVersion(12)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.info.publishVersion).toBe(12)
    expect(result.info.contentHash).toBe("sha256:abc")
  })

  it("版本被回收（404）时返回 E_PINNED_VERSION_EXPIRED，且提示里没有版本号", async () => {
    ontologyMocks.getPublishVersion.mockResolvedValue({
      status: "not_found",
      code: "E_PUBLISH_VERSION_NOT_FOUND",
      message: "发布版本不存在：12",
      retryable: false,
    })
    const result = await verifyPinnedVersion(12)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("E_PINNED_VERSION_EXPIRED")
    expect(result.message).toContain("最近 10 个发布版本")
    expect(result.message).toContain("新建一次运行")
    expect(result.message).not.toMatch(/12/)
  })

  it("非 SUCCESS 版本按不可用处理（不继续读半成品快照）", async () => {
    ontologyMocks.getPublishVersion.mockResolvedValue({
      status: "ok",
      data: { publishVersion: 12, status: "FAILED", assetCount: 0 },
    })
    const result = await verifyPinnedVersion(12)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("E_PINNED_VERSION_EXPIRED")
  })
})

describe("版本号脱敏与错误码识别", () => {
  it("isVersionGone 覆盖发布版被回收/资源不在版本/图投影淘汰", () => {
    expect(isVersionGone("E_PUBLISH_VERSION_NOT_FOUND")).toBe(true)
    expect(isVersionGone("E_ASSET_NOT_IN_VERSION")).toBe(true)
    expect(isVersionGone("E_PUBLISH_VERSION_GRAPH_EVICTED")).toBe(true)
    expect(isVersionGone("E_UNAVAILABLE")).toBe(false)
  })

  it("sanitizeVersionText 去掉消息里的版本号", () => {
    expect(sanitizeVersionText("E_ASSET_NOT_IN_VERSION：资产 table:x 不在发布版 12")).not.toMatch(/12/)
    expect(sanitizeVersionText("publishVersion=12 读取失败")).not.toMatch(/12/)
    expect(sanitizeVersionText("E_PUBLISH_VERSION_NOT_FOUND：12")).not.toMatch(/12/)
  })
})
