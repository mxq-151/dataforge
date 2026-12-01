/**
 * 推理调用层回归：缓存按发布版隔离、结果分级、无依据条目丢弃、种子收敛。
 */
import { beforeEach, describe, expect, it, vi } from "vitest"

const ontologyMocks = vi.hoisted(() => ({
  inferOntology: vi.fn(),
}))

vi.mock("../../shared/lib/ontology", () => ontologyMocks)

import {
  clearReasoningCache,
  gradeInference,
  inferForRun,
  normalizeResult,
  seedsFromModel,
} from "./reasoning"
import { salesModel } from "./testdata"
import type { ReasoningInferenceVO, ReasoningResultVO } from "../../shared/lib/ontology"

function inference(overrides: Partial<ReasoningInferenceVO> = {}): ReasoningInferenceVO {
  return {
    subject: "metric:dw/gmv",
    predicate: "fromField",
    object: "table:c1/dw/orders/amount",
    subjectType: "Metric",
    objectType: "SourceField",
    confidence: 1,
    origin: "rule",
    rule: "RELATION_PATH",
    basis: ["metric:dw/gmv", "table:c1/dw/orders/amount"],
    explanation: "指标经 fromField 关联到金额字段",
    ...overrides,
  }
}

function result(inferences: ReasoningInferenceVO[]): ReasoningResultVO {
  return { inferences, truncated: false, unsupported: [], unknownSeeds: [], scannedTriples: 10 }
}

beforeEach(() => {
  vi.clearAllMocks()
  clearReasoningCache()
})

describe("推理结果分级", () => {
  it("rule+高置信=high，rule+中置信=medium，低置信=low", () => {
    expect(gradeInference(inference({ confidence: 1 }))).toBe("high")
    expect(gradeInference(inference({ confidence: 0.7 }))).toBe("medium")
    expect(gradeInference(inference({ confidence: 0.4 }))).toBe("low")
  })

  it("llm 结果即使高置信也只到 medium（不得当事实）", () => {
    expect(gradeInference(inference({ origin: "llm", confidence: 0.99 }))).toBe("medium")
  })
})

describe("normalizeResult", () => {
  it("丢弃无规则/无依据/空字段的条目", () => {
    const normalized = normalizeResult(
      result([
        inference(),
        inference({ rule: "" }),
        inference({ basis: [] }),
        inference({ object: "" }),
      ]),
    )
    expect(normalized.inferences).toHaveLength(1)
    expect(normalized.inferences[0].rule).toBe("RELATION_PATH")
  })
})

describe("inferForRun", () => {
  it("按发布版调用并缓存；版本号只进请求、不进结果", async () => {
    ontologyMocks.inferOntology.mockResolvedValue({ status: "ok", data: result([inference()]) })

    const first = await inferForRun({
      publishVersion: 7,
      intent: "metric-lineage",
      seeds: ["metric:dw/gmv"],
      limit: 20,
    })
    expect(first.ok).toBe(true)
    if (!first.ok) return
    expect(first.cached).toBe(false)
    expect(first.result.inferences).toHaveLength(1)
    expect(ontologyMocks.inferOntology).toHaveBeenCalledWith(
      expect.objectContaining({ publishVersion: 7, intent: "metric-lineage" }),
    )

    const second = await inferForRun({
      publishVersion: 7,
      intent: "metric-lineage",
      seeds: ["metric:dw/gmv"],
      limit: 20,
    })
    expect(second.ok && second.cached).toBe(true)
    expect(ontologyMocks.inferOntology).toHaveBeenCalledTimes(1)
  })

  it("外层 E_BUSINESS_501 按消息还原为 E_REASONING_UNSUPPORTED", async () => {
    ontologyMocks.inferOntology.mockResolvedValue({
      status: "internal",
      code: "E_BUSINESS_501",
      message: "E_REASONING_UNSUPPORTED：当前存储未提供推理引擎",
      retryable: false,
    })
    const failed = await inferForRun({ publishVersion: 7, intent: "relation-path", seeds: ["metric:x"] })
    expect(failed.ok).toBe(false)
    if (!failed.ok) expect(failed.code).toBe("E_REASONING_UNSUPPORTED")
  })

  it("失败不缓存；空种子直接返回可操作错误", async () => {
    ontologyMocks.inferOntology.mockResolvedValue({
      status: "unavailable",
      code: "E_REASONING_UNSUPPORTED",
      message: "未配置",
      retryable: false,
    })
    const failed = await inferForRun({ publishVersion: 7, intent: "relation-path", seeds: ["metric:x"] })
    expect(failed.ok).toBe(false)
    if (!failed.ok) expect(failed.code).toBe("E_REASONING_UNSUPPORTED")

    const empty = await inferForRun({ publishVersion: 7, intent: "relation-path", seeds: [] })
    expect(empty.ok).toBe(false)
    if (!empty.ok) expect(empty.code).toBe("E_REASONING_NO_SEEDS")
  })
})

describe("seedsFromModel", () => {
  it("优先表/指标/清洗，去重并限制 50 个", () => {
    const model = salesModel()
    const { seeds, total } = seedsFromModel(model)
    expect(seeds[0]).toBe("table:c1/dw/customers")
    expect(seeds).toContain("metric:dw/gmv")
    expect(seeds.length).toBeLessThanOrEqual(50)
    expect(total).toBeGreaterThanOrEqual(seeds.length)
    expect(new Set(seeds).size).toBe(seeds.length)
  })
})
