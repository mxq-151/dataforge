/** docs 上下文注入包（01 §4）：outline + 用户手改 diff + schema 卡片 + 破坏块 + OpenQuestion。
 * 预算纪律：run 内任何时刻文档内容只出现「outline + 必要块 + diff」，全文档永不整体进上下文。
 */
import path from "node:path"
import { listWorkspaceFiles } from "../../shared/workspace-paths"
import type { CompiledSchemaSet } from "../gateway/schema-sync"
import type { EventLog } from "../../sdk/event-log"
import type { VdsStore } from "../vds/store"

/** 粗略 token 估算（中文 ~1.5 char/tok，取 3 char/tok 上界）。 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3)
}

export function clampByTokens(text: string, maxTokens: number): string {
  const maxChars = maxTokens * 3
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars)}\n…（超出预算截断，共 ${text.length} 字符）`
}

export interface ContextPackInput {
  artifacts?: string[]
  designDocId?: string
  /** 各预算（token）。 */
  budgets?: { outline?: number; schemaCards?: number }
}

export interface ContextPack {
  artifacts: Array<{
    artifact: string
    version: number
    outline: string
    provenance: { agentLines: number; userLines: number }
    userEdits: Array<{ version: number; timestamp: string; summary: string }>
  }>
  schemaCards: string
  brokenBlocks: Array<{ artifact: string; blockId?: string; docLine?: number; message: string }>
  openQuestions: Array<{ entityId: string; question: string; status?: string }>
  budget: { outlineTokens: number; schemaCardsTokens: number }
}

export function buildContextPack(
  store: VdsStore,
  opts: {
    layoutVdsDir: string
    schemaCacheDir: string
    schemas?: CompiledSchemaSet
    eventLog?: EventLog
  },
  input: ContextPackInput,
): ContextPack {
  const outlineBudget = input.budgets?.outline ?? 1200
  const schemaBudget = input.budgets?.schemaCards ?? 2000

  // artifact 清单：显式指定，或扫描 docs/ 全部文档
  let artifacts = input.artifacts
  if (!artifacts || artifacts.length === 0) {
    const root = path.dirname(opts.layoutVdsDir)
    artifacts = listWorkspaceFiles(root, "docs")
      .filter((file) => file.endsWith(".md"))
      .map((file) => `docs/${path.relative(path.join(root, "docs"), file).replaceAll(path.sep, "/")}`)
  }

  const pack: ContextPack = {
    artifacts: [],
    schemaCards: "",
    brokenBlocks: [],
    openQuestions: [],
    budget: { outlineTokens: outlineBudget, schemaCardsTokens: schemaBudget },
  }

  for (const artifact of artifacts) {
    try {
      const outline = store.outline(artifact)
      const outlineText = renderOutline(outline)
      pack.artifacts.push({
        artifact,
        version: outline.version,
        outline: clampByTokens(outlineText, Math.floor(outlineBudget / artifacts.length)),
        provenance: outline.provenance,
        userEdits: store.getUserEdits(artifact).map((e) => ({
          version: e.version,
          timestamp: e.timestamp,
          summary: e.patches.map((p) => `${p.op}[${p.lineStart},${p.lineEnd}] ${p.newContent?.join(" ⏎ ") ?? ""}`.slice(0, 200)).join("; "),
        })),
      })
    } catch {
      // artifact 不存在等：跳过
    }
  }

  // schema 摘要卡片（≤2K tok）
  if (opts.schemas) {
    const cards = [...opts.schemas.cards.values()].map((c) => c.summary).join("\n")
    pack.schemaCards = clampByTokens(cards, schemaBudget)
  }

  // 破坏块修复任务（events.jsonl: watcher.block.broken）
  if (opts.eventLog) {
    for (const event of opts.eventLog.read()) {
      if (event.type === "watcher.block.broken") {
        pack.brokenBlocks.push({
          artifact: String(event["artifact"] ?? ""),
          blockId: event["blockId"] as string | undefined,
          docLine: event["docLine"] as number | undefined,
          message: String(event["message"] ?? "结构破坏"),
        })
      }
      if (event.type === "ontology.draft.created" && event["openQuestions"] !== undefined) {
        // 预留：OpenQuestion 事件化注入
      }
    }
  }

  return pack
}

function renderOutline(outline: ReturnType<VdsStore["outline"]>): string {
  const lines: string[] = [`artifact: ${outline.artifact}（v${outline.version}，agent 行 ${outline.provenance.agentLines} / user 行 ${outline.provenance.userLines}）`]
  for (const module of outline.modules) {
    lines.push(`## ${module.moduleId} ${module.title} [${module.lineStart}-${module.lineEnd}]`)
    for (const block of module.blocks) {
      const entity = block.entityId ? ` ← ${block.entityType ?? ""}:${block.entityId}` : ""
      lines.push(`  - ${block.blockId} ${block.type} [${block.lineStart}-${block.lineEnd}]${entity}`)
    }
  }
  return lines.join("\n")
}
