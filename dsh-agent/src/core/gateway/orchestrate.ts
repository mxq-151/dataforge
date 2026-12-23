/** 提交编排（00 §6.5/§6.6）：拓扑排序 → 草稿/直提分路 → 回执锚定。 */
import { ErrCodes, ToolFailure } from "../../shared/errors"
import type { AssetReceipt, EntityCommit } from "../../shared/model"
import type { VdsStore } from "../vds/store"
import type { EntityAnchorRecord } from "../vds/index-store"
import { OntologyClient } from "./client"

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

export interface SubmitOutcome {
  drafts: Array<AssetReceipt & { entityId: string; entityType: string }>
  committed: Array<AssetReceipt & { entityId: string; entityType: string }>
  failed: Array<{ entityId: string; error: { code: string; message: string } }>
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
