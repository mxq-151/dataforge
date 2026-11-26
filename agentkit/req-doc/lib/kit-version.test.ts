/**
 * 版本漂移守卫：KIT_VERSION（文档头「生成方式」引用）必须与 kit.json kitVersion 一致。
 * 背景：文档头曾硬编码「req-doc 3.1」，kit 升到 3.3.0 后成稿仍印旧版本号——改版本时
 * 只动 kit.json 不动模板（或反之）都会漂移，此测试把两处锁死。
 */
import { describe, expect, it } from "vitest"
import fs from "node:fs"
import { fileURLToPath } from "node:url"
import { KIT_VERSION } from "./constants"

describe("KIT_VERSION 与 kit.json 一致", () => {
  it("kit.json kitVersion === KIT_VERSION", () => {
    const kit = JSON.parse(fs.readFileSync(fileURLToPath(new URL("../kit.json", import.meta.url)), "utf-8")) as {
      kitVersion: string
    }
    expect(kit.kitVersion).toBe(KIT_VERSION)
  })
})
