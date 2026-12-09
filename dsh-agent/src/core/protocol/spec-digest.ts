/** specDigest（00 §7.5）：sha256(canonical_json([规则按 executionOrder 排序, 键序规范化]))。 */
import crypto from "node:crypto"
import { canonicalJson } from "../vds/fingerprint"

export function specDigest(rules: Array<Record<string, unknown>>): string {
  const sorted = [...rules].sort((a, b) => Number(a["executionOrder"] ?? 0) - Number(b["executionOrder"] ?? 0))
  return "sha256:" + crypto.createHash("sha256").update(canonicalJson(sorted), "utf8").digest("hex")
}
