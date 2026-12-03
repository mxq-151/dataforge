import { describe, expect, it } from "vitest"
import { lintDocOutline } from "./doc-outline"
import { renderSpecDoc } from "./spec-render"
import { emptySpec, type ReqSpec } from "./spec"

function specFixture(): ReqSpec {
  return emptySpec({
    specId: "REQ-sales-20261202-a1b2",
    requirement: {
      title: "销售渠道经营分析需求",
      businessName: "销售",
      domainCodes: ["sales"],
      userRequirement: "按渠道分析成交总额",
      requestedBy: "user",
      createdAt: "2026-12-02T10:00:00+08:00",
    },
    binding: {
      publishVersionRef: "run",
      contentHash: "sha256:abc",
      schemaRelease: "v1.22",
      assetCount: 1,
      retrieval: { status: "HIT", terms: ["销售"], counts: { table: 1 }, relaxed: false },
    },
  })
}

function render(): string {
  return renderSpecDoc(specFixture(), { specHash: "sha256:spec", generatedAt: "2026-12-02T10:10:00+08:00" })
}

describe("固定小节大纲 lint", () => {
  it("req-render 产物通过大纲校验", () => {
    expect(lintDocOutline(render())).toEqual([])
  })

  it("小节改名 → E_DOC_OUTLINE_DRIFT", () => {
    const doc = render().replace("### 4.2 数据清洗规则", "### 数据清洗规则")
    const finding = lintDocOutline(doc).find((item) => item.code === "E_DOC_OUTLINE_DRIFT")
    expect(finding?.message).toContain("4.2")
  })

  it("缺少固定小节 → E_DOC_OUTLINE_DRIFT", () => {
    const doc = render()
      .split("\n")
      .filter((line) => line !== "### 3.4 空值与除零语义")
      .join("\n")
    expect(lintDocOutline(doc).some((item) => item.code === "E_DOC_OUTLINE_DRIFT")).toBe(true)
  })

  it("新增大纲外小节 → E_DOC_OUTLINE_DRIFT", () => {
    const doc = render().replace("### 1.5 本次检索范围说明", "### 1.6 额外小节\n\n内容\n\n### 1.5 本次检索范围说明")
    expect(lintDocOutline(doc).some((item) => item.code === "E_DOC_OUTLINE_DRIFT")).toBe(true)
  })

  it("深层标题与列表符号 → 分别报 E_DOC_OUTLINE_DRIFT / E_DOC_LIST_MARKER", () => {
    const doc = render().replace("### 6.2 使用方与交付方式", "#### 6.2.1 深层标题\n\n* 星号列表\n\n### 6.2 使用方与交付方式")
    expect(lintDocOutline(doc).some((item) => item.code === "E_DOC_OUTLINE_DRIFT")).toBe(true)
    expect(lintDocOutline(doc).some((item) => item.code === "E_DOC_LIST_MARKER")).toBe(true)
  })
})
