/**
 * code-agent 的文档指标编码对齐（run 会话缓存）。
 *
 * 提取：code-load-doc 读入文档后，从「指标编码：X」行与第 5 章「指标定义」
 * 的 Markdown 表格行首单元格提取指标编码（第 5 章切片避免把第 8 章表设计
 * 的表名误当指标编码；表头中文单元格与分隔行被 ASCII 编码模式自然排除）。
 * 缓存按 run 隔离（code-load-doc 每轮重置），code-plan 共享。
 *
 * 对齐语义：plan.metrics ⊆ 文档指标编码——文档里没有的指标直接失败
 * （E_METRIC_NOT_DECLARED，ok=false 状态不推进）；文档未提取到任何编码时
 * 跳过校验并给 warning（文档可能缺第 5 章，指标对齐无从谈起）。
 * 不做反向"文档指标全覆盖"检查：plan 是任务范围，不是全量实施。
 */
import { sliceChapters } from "../../docs-agent/tools/validate"

const cache = new Map<string, Set<string>>()

export function resetDocMetrics(sessionId: string): void {
  cache.delete(sessionId)
}

export function resetDocMetricsForTest(sessionId: string): void {
  resetDocMetrics(sessionId)
}

/** 指标编码统一大写比较（M001 与 m001 视为同一编码）。 */
export function setDocMetrics(sessionId: string, codes: readonly string[]): Set<string> {
  const set = new Set(codes.map((code) => code.trim().toUpperCase()).filter(Boolean))
  cache.set(sessionId, set)
  return set
}

export function getDocMetrics(sessionId: string): Set<string> | undefined {
  return cache.get(sessionId)
}

/**
 * 从文档内容提取指标编码：
 * 1. `指标编码：M001`（全角/半角冒号均可，全文匹配——第 8 章指标落位里引用同一编码也有效）；
 * 2. 第 5 章切片内 Markdown 表格的行首单元格（`| M001 | 销售额 | …`）；
 *    中文表头（指标编码）、分隔行（|---|）不满足 ASCII 编码模式，天然排除。
 */
export function extractDocMetricCodes(content: string): string[] {
  const codes = new Set<string>()
  for (const match of content.matchAll(/指标编码\s*[：:]\s*([A-Za-z0-9_.\-]+)/g)) {
    codes.add(match[1].toUpperCase())
  }
  const chapter5 = sliceChapters(content).get(5)
  if (chapter5) {
    // 编码首字符必须是字母/数字——分隔行 `| --- |` 的 `-` 不满足，被自然排除。
    for (const match of chapter5.matchAll(/^\s*\|\s*([A-Za-z0-9][A-Za-z0-9_.\-]*)\s*\|/gm)) {
      codes.add(match[1].toUpperCase())
    }
  }
  return [...codes]
}
