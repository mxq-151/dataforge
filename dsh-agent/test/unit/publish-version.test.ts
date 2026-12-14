import { describe, expect, it } from "vitest"
import {
  assertPublishVersionUnchanged,
  resolveDiscoveredPublishVersion,
  resolveRequestedPublishVersion,
} from "../../src/sdk/publish-version"

describe("会话发布版本优先级", () => {
  it("显式锁定优先于已有钉版和工具参数", () => {
    expect(resolveRequestedPublishVersion({ lockedVersion: 42, pinnedVersion: 41, argumentVersion: 40 })).toBe(42)
    expect(resolveRequestedPublishVersion({ pinnedVersion: 41, argumentVersion: 40 })).toBe(41)
    expect(resolveRequestedPublishVersion({ argumentVersion: 40 })).toBe(40)
    expect(resolveRequestedPublishVersion({})).toBeUndefined()
  })

  it("显式锁定不被后端发现版本覆盖", () => {
    expect(resolveDiscoveredPublishVersion({ lockedVersion: 42, currentVersion: 42, backendVersion: 99 })).toBe(42)
    expect(resolveDiscoveredPublishVersion({ currentVersion: 41, backendVersion: 43 })).toBe(41)
    expect(resolveDiscoveredPublishVersion({ backendVersion: 43 })).toBe(43)
    expect(resolveDiscoveredPublishVersion({ currentVersion: 41, backendVersion: null })).toBe(41)
  })

  it("不同参数试图切换显式锁定版本时明确拒绝", () => {
    expect(() => assertPublishVersionUnchanged({ lockedVersion: 42, requestedVersion: 42 })).not.toThrow()
    expect(() => assertPublishVersionUnchanged({ lockedVersion: 42, requestedVersion: 43 })).toThrow("E_PUBLISH_VERSION_PINNED")
    expect(() => assertPublishVersionUnchanged({ requestedVersion: 43 })).not.toThrow()
  })
})
