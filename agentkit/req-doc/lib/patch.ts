/**
 * 字段级补丁：只改已存在的标量字段，不允许新增键/数组元素。
 *
 * 为什么不用子 agent 改一个时间字符串：一次修订 spawn 要付 ~19.6K 冷启动 +
 * 重读章节 + 多轮提交；字段级补丁由工具改 + schema 复验，确定性且 0 轮往返。
 */

export type PatchOp = { path: string; value: string | number | boolean | null }

export type PatchResult =
  | { ok: true; payload: any; changed: string[] }
  | { ok: false; code: string; path?: string; message: string }

const SEGMENT = /^([A-Za-z_$][A-Za-z0-9_$]*)(?:\[(\d+)\])?$/
const FORBIDDEN = new Set(["__proto__", "prototype", "constructor"])
const MAX_DEPTH = 6

/** `outputs[0].access` → ["outputs", 0, "access"]；非法写法返回 null。 */
export function parsePatchPath(path: string): (string | number)[] | null {
  if (!path || path.length > 160) return null
  const segments: (string | number)[] = []
  for (const part of path.split(".")) {
    const matched = SEGMENT.exec(part)
    if (!matched) return null
    if (FORBIDDEN.has(matched[1])) return null
    segments.push(matched[1])
    if (matched[2] !== undefined) segments.push(Number(matched[2]))
  }
  return segments.length > MAX_DEPTH ? null : segments
}

export function applyPatchOps(payload: unknown, ops: PatchOp[]): PatchResult {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, code: "E_PATCH_SHAPE", message: "章节 payload 不是对象，不能打补丁。" }
  }
  const draft = JSON.parse(JSON.stringify(payload))
  const changed: string[] = []

  for (const op of ops) {
    const segments = parsePatchPath(op.path)
    if (!segments) {
      return {
        ok: false,
        code: "E_PATCH_PATH",
        path: op.path,
        message: "路径非法：只支持 key / a.b / list[0].key，不允许新增键或数组越界。",
      }
    }

    let cursor: any = draft
    for (let index = 0; index < segments.length - 1; index += 1) {
      const key = segments[index]
      if (cursor === null || typeof cursor !== "object" || !(key in cursor)) {
        return {
          ok: false,
          code: "E_PATCH_PATH_MISSING",
          path: op.path,
          message: `路径不存在：${op.path}（在第 ${index + 1} 段断开）。补丁只能改已有字段。`,
        }
      }
      cursor = cursor[key as never]
    }

    const last = segments[segments.length - 1]
    if (cursor === null || typeof cursor !== "object") {
      return { ok: false, code: "E_PATCH_PATH_MISSING", path: op.path, message: `路径不存在：${op.path}` }
    }
    if (Array.isArray(cursor)) {
      if (typeof last !== "number" || last < 0 || last >= cursor.length) {
        return {
          ok: false,
          code: "E_PATCH_PATH_MISSING",
          path: op.path,
          message: `数组下标越界或不是数字：${op.path}`,
        }
      }
    } else if (typeof last !== "string" || !Object.prototype.hasOwnProperty.call(cursor, last)) {
      return {
        ok: false,
        code: "E_PATCH_PATH_MISSING",
        path: op.path,
        message: `字段不存在：${op.path}。补丁不能新增字段；需要新增请交回 writer。`,
      }
    }

    const current = cursor[last as never]
    if (current !== null && typeof current === "object") {
      return {
        ok: false,
        code: "E_PATCH_OBJECT",
        path: op.path,
        message: `只能改标量字段，${op.path} 是对象/数组；结构变更请交回 writer。`,
      }
    }

    if (current !== op.value) {
      cursor[last as never] = op.value
      changed.push(op.path)
    }
  }

  return { ok: true, payload: draft, changed }
}
