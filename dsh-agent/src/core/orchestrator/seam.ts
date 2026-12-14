/** 跨 agent 编排接缝（00 §10，确定性代码，无 LLM）：
 * 1. 发布 → code 任务：ontology.released → 发布 diff 影响分析（entity_anchor 全局检索）→ code 任务包出包入队；
 * 2. code → docs 缺口回流：结构化缺口清单 → OpenQuestion 机器直提。
 */
import fs from "node:fs"
import path from "node:path"
import { ErrCodes, ToolFailure } from "../../shared/errors"
import type { EntityCommit } from "../../shared/model"
import type { OntologyClient, OntologyEntityVO } from "../gateway/client"
import { VdsStore } from "../vds/store"
import { atomicWriteFileSync } from "../../shared/atomic-file"
import { assertSafeWorkspaceDirectory, assertSafeWorkspaceFile, resolveInsideWorkspace } from "../../shared/workspace-paths"

export interface CodeTaskItem {
  taskId: string
  createdAt: string
  baseline: { publishVersion: number }
  /** 发布 diff：新增/变更/失效实体。 */
  impacted: { entityId: string; entityType: string; change: "added" | "changed" | "removed" }[]
  /** 代码侧 @entity 锚定命中段。 */
  codeHits: Array<{ artifact: string; blockId: string; entityId: string }>
  task: string
  transitionalEntities: string[]
  status: "queued" | "dispatched"
}

export interface GapItem {
  entityId?: string
  missingField?: string
  reason: string
  runId?: string
}

/** 影响分析：上一发布快照 vs 当前发布的实体 diff × 代码侧锚定。 */
export async function impactAnalysis(
  store: VdsStore,
  client: OntologyClient,
  opts: { publishVersion: number; previousPublishVersion?: number; workspaceRoot: string },
): Promise<CodeTaskItem[]> {
  const current = await fetchAll(client, opts.publishVersion)
  const previous = opts.previousPublishVersion ? await fetchAll(client, opts.previousPublishVersion) : []
  const prevMap = new Map(previous.map((e) => [e.entityId, e]))
  const impacted: CodeTaskItem["impacted"] = []
  for (const e of current) {
    const prev = prevMap.get(e.entityId)
    if (!prev) impacted.push({ entityId: e.entityId, entityType: e.entityType, change: "added" })
    else if (JSON.stringify(e.payload) !== JSON.stringify(prev.payload) || JSON.stringify(e.relations) !== JSON.stringify(prev.relations)) {
      impacted.push({ entityId: e.entityId, entityType: e.entityType, change: "changed" })
    }
    prevMap.delete(e.entityId)
  }
  for (const [entityId, e] of prevMap) impacted.push({ entityId, entityType: e.entityType, change: "removed" })

  // 代码侧命中：entity_anchor（文档+代码）检索变更实体
  const anchorHits = new Map<string, CodeTaskItem["codeHits"]>()
  for (const item of impacted) {
    for (const anchor of store.ensureAnchors(item.entityId)) {
      const list = anchorHits.get(item.entityId) ?? []
      list.push({ artifact: anchor.artifact, blockId: anchor.blockId, entityId: item.entityId })
      anchorHits.set(item.entityId, list)
    }
  }

  // 每个有代码命中的变更实体生成一个任务包（人工确认触发，此处仅入队）
  const items: CodeTaskItem[] = []
  const ts = new Date().toISOString().replace(/[:.]/g, "-")
  impacted
    .filter((i) => i.change !== "removed" && (anchorHits.get(i.entityId)?.length ?? 0) > 0)
    .forEach((impactedItem, idx) => {
      items.push({
        taskId: `code-task-${ts}-${idx}`,
        createdAt: new Date().toISOString(),
        baseline: { publishVersion: opts.publishVersion },
        impacted: [impactedItem],
        codeHits: anchorHits.get(impactedItem.entityId)!,
        task: `发布 v${opts.publishVersion} 变更实体 ${impactedItem.entityId} 的代码同步`,
        transitionalEntities: [],
        status: "queued",
      })
    })
  return items
}

/** 任务包入队（.vds/queue/code-tasks/*.json），人工确认后由 code run 消费。 */
export function enqueueCodeTasks(root: string, items: CodeTaskItem[]): string[] {
  assertSafeWorkspaceDirectory(root, ".vds")
  assertSafeWorkspaceDirectory(root, ".vds/queue")
  assertSafeWorkspaceDirectory(root, ".vds/queue/code-tasks")
  const dir = path.join(root, ".vds", "queue", "code-tasks")
  fs.mkdirSync(dir, { recursive: true })
  assertSafeWorkspaceDirectory(root, ".vds/queue/code-tasks")
  const files: string[] = []
  for (const item of items) {
    if (!/^code-task-[\w.:-]+$/.test(item.taskId)) throw new ToolFailure(ErrCodes.E_ARGS, `非法 taskId: ${item.taskId}`)
    const file = resolveInsideWorkspace(root, `.vds/queue/code-tasks/${item.taskId}.json`)
    atomicWriteFileSync(file, JSON.stringify(item, null, 2), 0o600)
    files.push(file)
  }
  return files
}

/** 消费队列（code run 取包）。 */
export function dequeueCodeTasks(root: string): CodeTaskItem[] {
  assertSafeWorkspaceDirectory(root, ".vds")
  assertSafeWorkspaceDirectory(root, ".vds/queue")
  const dir = path.join(root, ".vds", "queue", "code-tasks")
  if (!fs.existsSync(dir)) return []
  assertSafeWorkspaceDirectory(root, ".vds/queue/code-tasks")
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json") && /^[\w.:-]+\.json$/.test(f))
    .map((f) => {
      const file = assertSafeWorkspaceFile(root, `.vds/queue/code-tasks/${f}`)
      return JSON.parse(fs.readFileSync(file, "utf8")) as CodeTaskItem
    })
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}

/** code 缺口清单 → OpenQuestion 实体直提回流（00 §10 接缝 2）。 */
export async function reflowOpenQuestions(
  client: OntologyClient,
  gaps: GapItem[],
  opts?: { designDocId?: string },
): Promise<EntityCommit[]> {
  if (gaps.length === 0) return []
  const ts = new Date().toISOString().slice(0, 10).replaceAll("-", "")
  const entities: EntityCommit[] = gaps.map((gap, idx) => ({
    entityId: `oq_code_gap_${ts}_${String(idx + 1).padStart(3, "0")}`,
    entityType: "OpenQuestion",
    name: gap.reason.slice(0, 50),
    payload: {
      question: gap.reason,
      status: "open",
      source: "code-agent",
      relatedEntityId: gap.entityId,
      missingField: gap.missingField,
      runId: gap.runId,
    },
  }))
  const receipts = await client.commitMachine({ entities })
  void opts
  if (receipts.length !== entities.length) {
    throw new ToolFailure(ErrCodes.ONT_BACKEND_ERROR, `OpenQuestion 直提回执数量不符：${receipts.length}/${entities.length}`)
  }
  return entities
}

async function fetchAll(client: OntologyClient, publishVersion: number): Promise<OntologyEntityVO[]> {
  const out: OntologyEntityVO[] = []
  const limit = 100
  for (let offset = 0; ; offset += limit) {
    const page = await client.publishedAssets({ publishVersion, offset, limit, includePayload: true })
    const rows = page.list
    out.push(...rows)
    if (rows.length < limit) break
  }
  return out
}
