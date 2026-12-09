/** 行/块内容指纹（sha256，00 §5.3 oldFingerprint 语义）。 */
import crypto from "node:crypto"

export function fingerprint(text: string): string {
  return "sha256:" + crypto.createHash("sha256").update(text, "utf8").digest("hex")
}

export function fingerprintLines(lines: string[]): string {
  return fingerprint(lines.join("\n"))
}

/** 规范化 JSON（键序稳定），用于 specDigest 等确定性序列化。 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(",")}}`
}
