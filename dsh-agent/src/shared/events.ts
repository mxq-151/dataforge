/** 平台事件目录（00 文档 §10）。事件经 Cordis ctx.emit 广播，并落 .vds/events.jsonl。 */

export const Events = {
  /** 外部变更确认中；vds 冻结该文件 patch 暂存区。payload: {artifact} */
  watcherArtifactEdit: "watcher.artifact.edit",
  /** payload: {artifact, version, author} */
  vdsVersionCommitted: "vds.version.committed",
  /** payload: {artifact, blockId} */
  vdsBlockPatched: "vds.block.patched",
  /** payload: {assetId, assetVersion} */
  semspecDraftCreated: "semspec.draft.created",
  /** payload: {assetId, assetVersion} */
  semspecCommitted: "semspec.committed",
  /** 全局发布定版；跨 agent 编排触发器。payload: {publishVersion} */
  semspecReleased: "semspec.released",
  /** payload: {blockId, docLine} */
  watcherBlockBroken: "watcher.block.broken",
  /** payload: {entityId} */
  watcherEntityStale: "watcher.entity.stale",
  /** payload: {entityId} */
  watcherEntityStaleCleared: "watcher.entity.stale.cleared",
  /** payload: {runId, traceRef} */
  runCompleted: "run.completed",
} as const
