import { describe, expect, it } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileHash } from "../docs-agent/lib/evidence"
import { verifySubmitArtifact } from "../docs-agent/lib/submit-guard"
import { normalizeRequirementModel, sha256Text, writeRequirementModel } from "../../shared/requirement-model/store"
import { REQUIREMENT_MODEL_SCHEMA_VERSION, createDocumentFromRequirementModel } from "../../../theia-ext/src/common/requirement-model"

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "docs-submit-"))
const docPath = "docs/sales/sales_开发需求.md"
fs.mkdirSync(path.dirname(path.join(workspace, docPath)), { recursive: true })
fs.writeFileSync(path.join(workspace, docPath), "尚未形成固定 9 章的旧稿")
const hash = fileHash(workspace, docPath)!

const finalized = {
  artifactPath: docPath,
  docHash: hash,
  finalizedAt: new Date().toISOString(),
  reviewEvidence: { req: {}, design: {} },
  designEvidence: {},
}

describe("verifySubmitArtifact", () => {
  it("拒绝未 finalize、错误路径、定稿后修改和非法文档", () => {
    expect(verifySubmitArtifact({ workspace, requestedPath: docPath, finalized: undefined }))
      .toMatchObject({ ok: false, code: "E_SUBMIT_NOT_FINALIZED" })
    expect(verifySubmitArtifact({ workspace, requestedPath: "docs/other.md", finalized }))
      .toMatchObject({ ok: false, code: "E_SUBMIT_PATH_MISMATCH" })
    expect(verifySubmitArtifact({ workspace, requestedPath: docPath, finalized }))
      .toMatchObject({ ok: false, code: "E_REQUIREMENT_MODEL_REQUIRED" })

    // 模型投影绑定有效但不满足业务结构（无清洗规则）时，继续返回结构校验错误。
    const draft = {
      schemaVersion: REQUIREMENT_MODEL_SCHEMA_VERSION,
      documentHash: "0".repeat(64),
      indicators: [], cleaningRules: [], qualityRules: [], acceptanceItems: [], deliveryObjects: [], openQuestions: [],
    }
    const projected = createDocumentFromRequirementModel(draft, "sales")
    const projectedHash = sha256Text(projected)
    fs.writeFileSync(path.join(workspace, docPath), projected)
    writeRequirementModel(workspace, docPath, normalizeRequirementModel(draft, { documentHash: projectedHash }))
    finalized.docHash = projectedHash
    expect(verifySubmitArtifact({ workspace, requestedPath: docPath, finalized }))
      .toMatchObject({ ok: false, code: "E_SUBMIT_VALIDATION_FAILED" })

    fs.appendFileSync(path.join(workspace, docPath), "changed")
    expect(verifySubmitArtifact({ workspace, requestedPath: docPath, finalized }))
      .toMatchObject({ ok: false, code: "E_SUBMIT_DOC_CHANGED" })
  })
})
