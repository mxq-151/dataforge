import { normalizeHash } from "../doc-ledger"

/** 回执只对当前磁盘重算 hash 的同一文件有效。 */
export function coverageHashMatches(
  receiptHash: string | undefined,
  actualHash: string | undefined,
): boolean {
  if (!receiptHash || !actualHash || actualHash === "missing") return false
  return normalizeHash(receiptHash) === normalizeHash(actualHash)
}
