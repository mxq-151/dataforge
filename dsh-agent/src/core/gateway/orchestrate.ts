/** 校验/提交编排（00 §6.4–§6.6）：拓扑排序 → 批量校验 → 违规定位 → 草稿/直提分路 → 回执锚定。 */
import path from "node:path"
import { ErrCodes, ToolFailure } from "../../shared/errors"
import { listWorkspaceFiles } from "../../shared/workspace-paths"
import type { AssetReceipt, EntityCommit, Violation } from "../../shared/model"
import type { VdsStore } from "../vds/store"
import type { EntityAnchorRecord } from "../vds/index-store"
import { OntologyClient, normalizeViolations, type OntologyEntityVO } from "./client"

/** 依赖序（00 §6.4 拓扑排序）。 */
const TOPO_ORDER = [
  "BusinessDomain",
  "SourceEntity",
  "SourceField",
  "Dimension",
  "DimensionLevel",
  "DimensionValueMap",
  "CleaningRule",
  "CleaningVersion",
  "Metric",
  "QualityRule",
  "LineageEdge",
  "DataTask",
  "DeliveryObject",
  "AcceptanceItem",
  "BusinessGoal",
  "OpenQuestion",
]

const MACHINE_DIRECT = new Set(["SourceEntity", "SourceField", "LineageEdge", "DataTask", "OpenQuestion"])

export function topoSort(entities: EntityCommit[]): EntityCommit[] {
  const rank = new Map(TOPO_ORDER.map((t, i) => [t, i]))
  return [...entities].sort((a, b) => (rank.get(a.entityType) ?? 999) - (rank.get(b.entityType) ?? 999))
}

/** 本地定位：entityId → blockId → 文档行区间（entity_anchor 索引）。 */
function localize(store: VdsStore, violation: Violation): Violation {
  const anchor = store.anchors({ entityId: violation.entityId })[0]
  if (!anchor) return violation
  try {
    const { block } = store.resolveBlock(anchor.blockId)
    return { ...violation, blockId: anchor.blockId, docLine: block.lineStart }
  } catch {
    return { ...violation, blockId: anchor.blockId }
  }
}

export interface ValidateOutcome {
  resultState: string
  violations: Violation[]
  errorCount: number
  warnCount: number
}

/** 校验编排：单次 POST validation（全部实体一起送）+ 违规清单本地定位。 */
export async function validateOrchestrated(store: VdsStore, client: OntologyClient, entities: EntityCommit[]): Promise<ValidateOutcome> {
  if (entities.length === 0) return { resultState: "ok", violations: [], errorCount: 0, warnCount: 0 }
  const vo = await client.validate(topoSort(entities))
  const violations = normalizeViolations(vo).map((v) => localize(store, v))
  const errorCount = violations.filter((v) => v.level === "error").length
  return {
    resultState: vo.resultState ?? (errorCount > 0 ? "violations" : "ok"),
    violations,
    errorCount,
    warnCount: violations.length - errorCount,
  }
}

/** 本地引用完整性：entity_anchor ∪ .ontology-cache，缺失时远端 exists 兜底（00 §7.1 ④）。 */
export async function checkReferences(
  store: VdsStore,
  client: OntologyClient,
  entities: EntityCommit[],
  cacheDir: string,
): Promise<Array<{ entityId: string; ref: string; source: string }>> {
  const known = new Set<string>(entities.map((e) => e.entityId))
  for (const anchor of store.anchors()) known.add(anchor.entityId)
  // .ontology-cache 实例缓存；拒绝符号链接/越界目录。
  try {
    const root = path.dirname(path.resolve(cacheDir))
    for (const file of listWorkspaceFiles(root, ".ontology-cache")) known.add(path.basename(file))
  } catch (error) {
    if ((error as { code?: string }).code === "E_PATH_ESCAPE" || (error as { code?: string }).code === "E_PATH_INVALID") throw error
    // 缓存目录不存在则跳过。
  }
  const missing: Array<{ entityId: string; ref: string; source: string }> = []
  const refs: Array<{ entityId: string; ref: string }> = []
  for (const entity of entities) {
    for (const targets of Object.values(entity.relations ?? {})) {
      for (const t of Array.isArray(targets) ? targets : [targets]) {
        if (!known.has(t)) refs.push({ entityId: entity.entityId, ref: t })
      }
    }
  }
  if (refs.length === 0) return missing
  const remote = await client.exists([...new Set(refs.map((r) => r.ref))])
  for (const { entityId, ref } of refs) {
    if (!remote.has(ref)) missing.push({ entityId, ref, source: "remote-missing" })
  }
  return missing
}

// ── 提交编排（00 §6.5/§6.6 覆盖矩阵）───────────────────────────────

export interface SubmitOutcome {
  drafts: Array<AssetReceipt & { entityId: string; entityType: string }>
  committed: Array<AssetReceipt & { entityId: string; entityType: string }>
  failed: Array<{ entityId: string; error: { code: string; message: string } }>
}

/** 提交前提：error 违规清零（warn 按 01 §8 处置矩阵由 agent 决定）。 */
export function assertSubmittable(validation: ValidateOutcome): void {
  if (validation.errorCount > 0) {
    throw new ToolFailure(ErrCodes.ONT_PRECONDITION, `存在 ${validation.errorCount} 个 error 级违规，须先进入修正循环清零`, {
      details: { violations: validation.violations.filter((v) => v.level === "error") },
    })
  }
}

/**
 * 提交编排：机器确定性资产直提 / 语义资产建草稿；回执写回 entity_anchor。
 * 需求差异增量：draftUpdate 提供时走 PUT 乐观锁（W2）。
 */
export async function submitOrchestrated(
  store: VdsStore,
  client: OntologyClient,
  entities: EntityCommit[],
  opts?: { designDocId?: string; releaseVersion?: string; onEvent?: (type: string, payload: Record<string, unknown>) => void },
): Promise<SubmitOutcome> {
  const outcome: SubmitOutcome = { drafts: [], committed: [], failed: [] }
  // 回执写回 entity_anchor（按 artifact 汇总一次性落索引）
  const updated = new Map<string, Map<string, EntityAnchorRecord>>()
  const ensure = (artifact: string): Map<string, EntityAnchorRecord> => {
    let m = updated.get(artifact)
    if (!m) {
      m = new Map(store.anchors({ artifact }).map((a) => [a.blockId, { ...a }]))
      updated.set(artifact, m)
    }
    return m
  }

  for (const entity of topoSort(entities)) {
    const base = { entityId: entity.entityId, entityType: entity.entityType }
    try {
      let receipt: AssetReceipt
      if (MACHINE_DIRECT.has(entity.entityType)) {
        const receipts = await client.commitMachine({ releaseVersion: opts?.releaseVersion, entities: [entity] })
        receipt = receipts[0] ?? { assetId: entity.entityId, assetVersion: 0, contentHash: "" }
        outcome.committed.push({ ...base, ...receipt })
      } else {
        // W2 增量：已有本地锚定版本 → PUT 草稿更新（expectedContentHash 乐观锁）
        const anchor = store.ensureAnchors(entity.entityId)[0]
        receipt =
          anchor?.ontologyVersion && anchor.ontologyVersion > 0
            ? await client.updateDraft(entity.entityId, anchor.ontologyVersion, {
                payload: entity.payload,
                relations: entity.relations,
                expectedContentHash: (await client.assetHead(entity.entityId).catch(() => undefined))?.contentHash ?? "",
              })
            : await client.createDraft({
                entityType: entity.entityType,
                assetId: entity.entityId,
                payload: entity.payload,
                relations: entity.relations,
              })
        outcome.drafts.push({ ...base, ...receipt })
      }
      for (const anchor of store.ensureAnchors(entity.entityId)) {
        const m = ensure(anchor.artifact)
        if (anchor.stale) opts?.onEvent?.("watcher.entity.stale.cleared", { entityId: entity.entityId })
        m.set(anchor.blockId, { ...anchor, ontologyVersion: receipt.assetVersion, stale: false })
      }
    } catch (error) {
      const err = error as { code?: string; message?: string }
      outcome.failed.push({ entityId: entity.entityId, error: { code: err.code ?? ErrCodes.ONT_BACKEND_ERROR, message: err.message ?? String(error) } })
    }
  }
  for (const [artifact, m] of updated) store.setAnchors(artifact, [...m.values()])
  return outcome
}

/** 读取当前头（冲突重试 / schema 摘要用）。 */
export async function headsOf(client: OntologyClient, assetIds: string[]): Promise<Map<string, OntologyEntityVO | undefined>> {
  const out = new Map<string, OntologyEntityVO | undefined>()
  await Promise.all(
    assetIds.map(async (id) => {
      try {
        out.set(id, await client.assetDetail(id))
      } catch {
        out.set(id, undefined)
      }
    }),
  )
  return out
}
