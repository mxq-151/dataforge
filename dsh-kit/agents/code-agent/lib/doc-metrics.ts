/**
 * code-agent 的文档指标编码与增量状态。
 *
 * 提取：
 * 1. `指标编码：X` 行；
 * 2. 第 5 章「指标定义」Markdown 表格行首单元格；
 * 3. 第 5 章表后「指标状态」清单：`- CODE：状态=删除|调整；说明=...`。
 *
 * 增量语义：
 * - 编码必须稳定；删除/调整不删行、不改码，只在状态清单里显式登记；
 * - 当前生效指标 = 表格/标注编码 − 状态=删除；
 * - 与上一历史文档对比得到 added/changed/removed/unchanged；
 *   没有历史版本时视为首次实现（全部 added）。
 *
 * 缓存按 run 隔离（code-load-doc 每轮重置），code-plan / code-write 共享。
 */
import { sliceChapters } from "../../docs-agent/tools/validate"

export interface MetricChangeSet {
  added: string[]
  changed: string[]
  removed: string[]
  unchanged: string[]
  deleted: string[]
  adjusted: string[]
}

export interface DocMetricState {
  active: Set<string>
  deleted: Set<string>
  adjusted: Set<string>
  changes: MetricChangeSet
}

const cache = new Map<string, DocMetricState>()

const EMPTY_CHANGES: MetricChangeSet = {
  added: [],
  changed: [],
  removed: [],
  unchanged: [],
  deleted: [],
  adjusted: [],
}

const CODE_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/
const DELETE_WORDS = new Set(["删除", "废弃", "下线"])
const STATUS_RE =
  /^\s*[-*]?\s*([A-Za-z0-9][A-Za-z0-9_.-]*)\s*[：:]\s*状态\s*[=:：]\s*(删除|废弃|下线|调整)(?=\s*(?:[；;，,。]|$))(.*)$/

export function resetDocMetrics(sessionId: string): void {
  cache.delete(sessionId)
}

export function resetDocMetricsForTest(sessionId: string): void {
  resetDocMetrics(sessionId)
}

/** 兼容旧调用：只登记生效编码，清空增量状态。 */
export function setDocMetrics(sessionId: string, codes: readonly string[]): Set<string> {
  const active = new Set(codes.map((code) => code.trim().toUpperCase()).filter(Boolean))
  cache.set(sessionId, { active, deleted: new Set(), adjusted: new Set(), changes: { ...EMPTY_CHANGES } })
  return active
}

export function setDocMetricState(sessionId: string, state: DocMetricState): Set<string> {
  cache.set(sessionId, state)
  return state.active
}

export function getDocMetrics(sessionId: string): Set<string> | undefined {
  return cache.get(sessionId)?.active
}

export function getDocMetricState(sessionId: string): DocMetricState | undefined {
  return cache.get(sessionId)
}

export function getMetricChanges(sessionId: string): MetricChangeSet | undefined {
  return cache.get(sessionId)?.changes
}

/** 影响代码实现的指标字段；名称/负责人/业务域变化不触发重写。 */
const LOGIC_FIELDS = [
  "业务含义",
  "计算口径",
  "统计粒度",
  "时间维度",
  "可下钻维度",
  "过滤条件",
  "数据来源",
  "单位",
  "精度/格式",
]

/** 第 5 章表格行：编码 → 逻辑字段签名（列顺序/新增展示列不影响增量判断）。 */
function metricRowsOf(content: string): Map<string, { code: string; name: string; row: string }> {
  const rows = new Map<string, { code: string; name: string; row: string }>()
  const chapter5 = sliceChapters(content).get(5)
  if (!chapter5) return rows
  let header: string[] | null = null
  for (const line of chapter5.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith("|")) continue
    const cells = trimmed.split("|").slice(1, -1).map((cell) => cell.trim())
    if (cells.length < 2) continue
    if (cells.some((cell) => /指标编码/.test(cell))) {
      header = cells
      continue
    }
    if (cells.every((cell) => /^:?-{3,}:?$/.test(cell))) continue
    const code = cells[0].replace(/`/g, "")
    if (!CODE_RE.test(code)) continue
    const signature = header
      ? JSON.stringify(LOGIC_FIELDS.map((label) => {
          const index = header!.indexOf(label)
          return [label, index >= 0 ? (cells[index] ?? "") : ""]
        }))
      : cells.join(" | ")
    rows.set(code.toUpperCase(), { code: code.toUpperCase(), name: cells[1] ?? "", row: signature })
  }
  return rows
}

/** 第 5 章表后「指标状态」清单。 */
function statusesOf(content: string): { deleted: Set<string>; adjusted: Set<string> } {
  const deleted = new Set<string>()
  const adjusted = new Set<string>()
  const chapter5 = sliceChapters(content).get(5)
  if (!chapter5) return { deleted, adjusted }
  for (const line of chapter5.split(/\r?\n/)) {
    const match = line.match(STATUS_RE)
    if (!match) continue
    const code = match[1].toUpperCase()
    if (DELETE_WORDS.has(match[2])) deleted.add(code)
    else adjusted.add(code)
  }
  return { deleted, adjusted }
}

/**
 * 从文档内容提取生效指标编码：
 * - `指标编码：X`（全文）；
 * - 第 5 章 Markdown 表格行首单元格；
 * - 排除状态=删除/废弃/下线。
 */
export function extractDocMetricCodes(content: string): string[] {
  const codes = new Set<string>()
  for (const match of content.matchAll(/指标编码\s*[：:]\s*([A-Za-z0-9_.\-]+)/g)) {
    codes.add(match[1].toUpperCase())
  }
  for (const code of metricRowsOf(content).keys()) codes.add(code)
  for (const code of statusesOf(content).deleted) codes.delete(code)
  return [...codes]
}

export function extractDocMetricStatuses(content: string): { deleted: Set<string>; adjusted: Set<string> } {
  return statusesOf(content)
}

/**
 * 对比上一历史文档与当前文档，得到指标增量：
 * - removed：上一版生效、当前不再生效（含显式状态=删除）；
 * - changed：两版都存在，但指标行内容变化或当前显式状态=调整；
 * - added：当前新增；
 * - unchanged：两版一致且未标记调整。
 */
export function diffMetricRequirements(previousContent: string, currentContent: string): MetricChangeSet {
  const previousRows = metricRowsOf(previousContent)
  const currentRows = metricRowsOf(currentContent)
  const previousStatuses = statusesOf(previousContent)
  const currentStatuses = statusesOf(currentContent)

  const previousActive = new Set([...previousRows.keys()].filter((code) => !previousStatuses.deleted.has(code)))
  const currentActive = new Set([...currentRows.keys()].filter((code) => !currentStatuses.deleted.has(code)))

  const added: string[] = []
  const removed: string[] = []
  const changed: string[] = []
  const unchanged: string[] = []

  for (const code of currentActive) {
    if (!previousActive.has(code)) {
      added.push(code)
      continue
    }
    const previousRow = previousRows.get(code)?.row ?? ""
    const currentRow = currentRows.get(code)?.row ?? ""
    if (
      previousRow !== currentRow ||
      currentStatuses.adjusted.has(code) ||
      previousStatuses.adjusted.has(code)
    ) {
      changed.push(code)
    } else {
      unchanged.push(code)
    }
  }
  for (const code of previousActive) {
    if (!currentActive.has(code)) removed.push(code)
  }

  return {
    added: added.sort(),
    changed: changed.sort(),
    removed: removed.sort(),
    unchanged: unchanged.sort(),
    deleted: [...currentStatuses.deleted].sort(),
    adjusted: [...currentStatuses.adjusted].sort(),
  }
}
