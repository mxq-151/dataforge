/**
 * 章节字段契约单测：工具拒绝时必须回传字段清单与枚举，
 * 否则模型会为了确认契约去翻压缩后的工具源码（实测一次 13KB / 23 轮）。
 */
import { describe, expect, it } from "vitest"
import { OUTPUT_TYPES, PRIORITIES, REFRESH_CODES } from "./constants"
import { CHAPTER_FIELD_SPEC, chapterFieldSpec } from "./schema"

describe("chapterFieldSpec", () => {
  it("覆盖 submit-chapter 负责的 1/2/4~9 章，第 3 章走指标工具", () => {
    expect(Object.keys(CHAPTER_FIELD_SPEC).map(Number).sort()).toEqual([1, 2, 4, 5, 6, 7, 8, 9])
    expect(chapterFieldSpec(3 as any)).toBeNull()
  })

  it("每章都有字段清单，且第 6 章标题对应的是 outputs 而不是粒度", () => {
    for (const [chapter, spec] of Object.entries(CHAPTER_FIELD_SPEC)) {
      expect(spec.fields.length, `第 ${chapter} 章缺字段清单`).toBeGreaterThan(0)
    }
    expect(chapterFieldSpec(6)?.fields).toEqual(["outputs[].type", "outputs[].consumer", "outputs[].access"])
  })

  it("枚举与 constants 的单一真源一致", () => {
    expect(chapterFieldSpec(5)?.enums?.frequency).toBe(REFRESH_CODES)
    expect(chapterFieldSpec(6)?.enums?.type).toBe(OUTPUT_TYPES)
    expect(chapterFieldSpec(8)?.enums?.priority).toBe(PRIORITIES)
  })
})
