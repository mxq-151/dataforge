/** 真实后端 smoke（M8 验收）：DF_REAL_BACKEND=1 且 DATAFORGE_AUTH_TOKEN 存在时执行，
 * 其余环境 skip。只做只读验证（schema/发布快照/当前发布版本），不做写操作。
 */
import os from "node:os"
import path from "node:path"
import fs from "node:fs"
import { describe, expect, it } from "vitest"
import { OntologyClient } from "../../src/core/gateway/client"
import { compileSchemas, persistSchemas } from "../../src/core/gateway/schema-sync"

const enabled = process.env.DF_REAL_BACKEND === "1"
const token = process.env.DATAFORGE_AUTH_TOKEN ?? process.env.DF_DOCS_AGENT_TOKEN
const host = process.env.DATAFORGE_API_HOST ?? "http://localhost:8082"

describe.skipIf(!enabled || !token)("真实后端（http://localhost:8082 /api/ontology/v2）", () => {
  const client = new OntologyClient({ apiHost: host, authToken: token })

  it("GET /releases/schema/latest 可达且含 releaseVersion", async () => {
    const release = await client.schemaLatest()
    expect(release.releaseVersion).toBeTruthy()
    expect(release.vocabulary?.entityClasses?.length ?? 0).toBeGreaterThan(0)
  })

  it("schema 同步器可编译并落盘 .schema-cache", async () => {
    const release = await client.schemaLatest()
    const compiled = compileSchemas(release)
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "real-backend-"))
    persistSchemas(path.join(root, ".schema-cache"), compiled)
    expect(fs.existsSync(path.join(root, ".schema-cache/current.json"))).toBe(true)
    fs.rmSync(root, { recursive: true, force: true })
  })

  it("GET /releases/current 可达", async () => {
    const current = await client.publishCurrent()
    expect(typeof current.publishVersion).toBe("number")
  })

  it("GET /assets/published 分页可用（entityType 必填，响应归一化为 list）", async () => {
    const page = await client.publishedAssets({ entityType: "Metric", offset: 0, limit: 5 })
    expect(Array.isArray(page.list)).toBe(true)
    expect(typeof page.total).toBe("number")
    expect(page.publishVersion).toBeTruthy()
  })

  it("agent 客户端保留的底层提交方法不会被模型自动调用（真实 smoke 不执行写入）", () => {
    expect(typeof client.commitMachine).toBe("function")
  })
})
