import { afterEach, describe, expect, it, vi } from "vitest"
import {
  cachedPublishVersion,
  clearPublishVersionCacheForTest,
  ensurePinnedPublishVersion,
  markRootInitializedForTest,
} from "../../shared/dsh-runtime/runtime-context"
import { BackendContext } from "../../shared/lib/backend"
import { saveDshBinding, getDshBinding } from "../../shared/lib/dsh-run-store"
import { PUBLISH_VERSION_UNAVAILABLE_MESSAGE } from "../../shared/lib/ontology"

const now = new Date().toISOString()
let sequence = 0

afterEach(() => {
  clearPublishVersionCacheForTest()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function rootBinding(publishVersion?: number) {
  sequence += 1
  return {
    dataforgeSessionId: `pin-${Date.now()}-${sequence}`,
    acpSessionId: `acp-${sequence}`,
    dshAgentSessionId: `dsh-root-${sequence}`,
    role: "root" as const,
    agentId: "docs-agent",
    workspace: "/tmp",
    turnId: "t1",
    ...(publishVersion === undefined ? {} : { publishVersion }),
    stepCount: 0,
    steerCount: 0,
    createdAt: now,
    updatedAt: now,
  }
}

function reply(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

describe("publish version pin", () => {
  it("清空进程缓存后优先使用 root binding 的持久版本，不调用 current", async () => {
    const input = rootBinding(77)
    saveDshBinding(input)
    clearPublishVersionCacheForTest()
    let currentCalls = 0
    const backend = new BackendContext({ host: "http://unused", writeProcessEnv: false })
    const original = backend.ensurePublishVersion.bind(backend)
    backend.ensurePublishVersion = async () => {
      currentCalls += 1
      return original()
    }
    const binding = getDshBinding(input.dshAgentSessionId)!
    const version = await ensurePinnedPublishVersion(binding, backend)
    expect(version).toBe(77)
    expect(currentCalls).toBe(0)
    expect(backend.publishVersion).toBe(77)
    expect(binding.publishVersion).toBe(77)
    expect(cachedPublishVersion(input.dataforgeSessionId)).toBe(77)
  })

  it("首次 current 解析成功立即写 root binding；后续工具复用，不重复请求", async () => {
    const input = rootBinding()
    saveDshBinding(input)
    markRootInitializedForTest(input.dshAgentSessionId)
    const fetchMock = vi.fn(async () => reply({
      code: 200,
      data: { publishVersion: 88, assetCount: 1, contentHash: "sha256:x" },
    }))
    vi.stubGlobal("fetch", fetchMock)
    const backend = new BackendContext({ host: "http://unused", writeProcessEnv: false })
    const binding = getDshBinding(input.dshAgentSessionId)!
    await expect(ensurePinnedPublishVersion(binding, backend)).resolves.toBe(88)
    expect(getDshBinding(input.dshAgentSessionId)?.publishVersion).toBe(88)
    await expect(ensurePinnedPublishVersion(binding, backend)).resolves.toBe(88)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("恢复会话缺钉定时不调用 current，返回统一缺失错误", async () => {
    const input = rootBinding()
    saveDshBinding(input)
    clearPublishVersionCacheForTest()
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
    const backend = new BackendContext({ host: "http://unused", writeProcessEnv: false })
    const binding = getDshBinding(input.dshAgentSessionId)!
    await expect(ensurePinnedPublishVersion(binding, backend)).resolves.toBeUndefined()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("current 确认无发布版时持久化 0，后续不再请求 current", async () => {
    const input = rootBinding()
    saveDshBinding(input)
    markRootInitializedForTest(input.dshAgentSessionId)
    const fetchMock = vi.fn(async () => reply({ code: 404, message: "尚无发布版本" }, 404))
    vi.stubGlobal("fetch", fetchMock)
    const backend = new BackendContext({ host: "http://unused", writeProcessEnv: false })
    const binding = getDshBinding(input.dshAgentSessionId)!
    await expect(ensurePinnedPublishVersion(binding, backend)).resolves.toBe(0)
    expect(getDshBinding(input.dshAgentSessionId)?.publishVersion).toBe(0)
    await expect(ensurePinnedPublishVersion(binding, backend)).resolves.toBe(0)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0][0])).toContain("/api/ontology/v2/releases/current")
  })

  it("旧 df_ontology_snapshot 无 pin 时直接失败，不请求 current 或版本资产", async () => {
    vi.doMock("@deepseek-ai/dsh-tools", () => ({
      defineTool: (tool: unknown) => tool,
    }))
    const { registerOntology } = await import("../../shared/tools/ontology")
    const tools = new Map<string, { execute: (args: unknown) => Promise<unknown> }>()
    registerOntology({
      tools: {
        register(tool: { name: string; execute: (args: unknown) => Promise<unknown> }) {
          tools.set(tool.name, tool)
          return tool
        },
      },
    })
    const snapshot = tools.get("df_ontology_snapshot")
    expect(snapshot).toBeTruthy()
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
    await expect(snapshot!.execute({ requirement: "sales" })).rejects.toThrow(
      "E_PUBLISH_VERSION_MISSING",
    )
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("版本不存在错误只含固定提示，不泄漏数字版本", async () => {
    const { getPublishVersion } = await import("../../shared/lib/ontology")
    vi.stubGlobal("fetch", vi.fn(async () => reply({ code: 404, message: "publishVersion=12345 not found" }, 404)))
    const result = await getPublishVersion(12345)
    expect(result).toMatchObject({ code: "E_PUBLISH_VERSION_NOT_FOUND", message: PUBLISH_VERSION_UNAVAILABLE_MESSAGE })
    if (result.status !== "ok") {
      expect(result.message).not.toContain("12345")
      expect(result.message).toContain("最近 10 个")
    }
  })
})
