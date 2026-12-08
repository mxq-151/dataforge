import { describe, expect, it } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileHash } from "../docs-agent/lib/evidence"
import { verifySubmitArtifact } from "../docs-agent/lib/submit-guard"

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
      .toMatchObject({ ok: false, code: "E_SUBMIT_VALIDATION_FAILED" })

    fs.appendFileSync(path.join(workspace, docPath), "changed")
    expect(verifySubmitArtifact({ workspace, requestedPath: docPath, finalized }))
      .toMatchObject({ ok: false, code: "E_SUBMIT_DOC_CHANGED" })
  })
})
