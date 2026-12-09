/** 反向渲染（00 §7.6）：EntityCommit → YAML 围栏块行（与抽取器同构，round-trip 不变）。 */
import YAML from "yaml"
import type { EntityCommit } from "../../shared/model"

/** 键序规范化的 YAML 序列化（sorted keys → 确定性输出）。 */
export function yamlLinesOf(value: unknown): string[] {
  const text = YAML.stringify(sortDeep(value), { lineWidth: 0 }).replace(/\n$/, "")
  return text.split("\n")
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep)
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      out[k] = sortDeep((value as Record<string, unknown>)[k])
    }
    return out
  }
  return value
}

/** EntityCommit → 围栏块行（info 行 + YAML + 闭合）。 */
export function renderFence(entity: EntityCommit): string[] {
  const payload: Record<string, unknown> = { ...entity.payload }
  if (entity.relations && Object.keys(entity.relations).length > 0) {
    payload["relations"] = entity.relations
  }
  return [`\`\`\`df-entity ${entity.entityType} ${entity.entityId}`, ...yamlLinesOf(payload), "\`\`\`"]
}

/** 表格行 → markdown 行（表清单 / 规则清单回写用）。 */
export function renderTableRow(headers: string[], cells: Record<string, unknown>): string {
  return `| ${headers.map((h) => String(cells[h] ?? "")).join(" | ")} |`
}
