/** 块模型 / 版本链 / patch 协议 / EntityCommit 的核心类型（00 文档 §5、§6.2、§7）。 */

// ── 块模型 ───────────────────────────────────────────────────────

export type BlockType = "table-row" | "fence" | "segment" | "prose"

export interface Block {
  blockId: string
  artifact: string
  /** 模块 ID：文档 REQ M0..M4 / DW N0..N6；代码文件恒为 C0。 */
  module: string
  type: BlockType
  /** 闭区间 [lineStart, lineEnd]，1 基文档绝对行号。 */
  lineStart: number
  lineEnd: number
  contentHash: string
  /** 围栏块 / 表格行块锚定的语义规约实体。 */
  entityType?: string
  entityId?: string
  /** 围栏块 info 行声明的 schema 版本。 */
  schemaVersion?: string
  /** 提交回执回写的语义规约版本。 */
  semspecVersion?: number
}

export interface ModuleOutline {
  moduleId: string
  title: string
  lineStart: number
  lineEnd: number
  blocks: Pick<Block, "blockId" | "type" | "lineStart" | "lineEnd" | "entityId" | "entityType">[]
}

export interface ArtifactOutline {
  artifact: string
  version: number
  modules: ModuleOutline[]
  provenance: { agentLines: number; userLines: number }
}

// ── 行锚定 patch 协议（00 §5.3）─────────────────────────────────

export type PatchOp = "replace" | "insert" | "delete"

export interface Patch {
  blockId: string
  op: PatchOp
  lineStart: number
  /** replace/delete 的闭区间末行；insert 时等于 lineStart - 1。 */
  lineEnd: number
  /** 区间首行内容 hash（sha256:…，对当前行文本计算）。 */
  oldFingerprint?: string
  /** 应用前的相邻行内容校验。 */
  contextBefore?: string
  contextAfter?: string
  /** replace/insert 的新内容（按行）。 */
  newContent?: string[]
  /**
   * 覆盖 provenance=user 行的显式理由；给出理由仍拒绝，
   * 需用户放行后由平台在版本元数据记录 overrideApprovedBy。
   */
  overrideReason?: string
}

export interface PatchOutcome {
  blockId: string
  op: PatchOp
  applied: boolean
  error?: {
    code: string
    message: string
    /** 锚定失配时回传当前区间内容，供 agent 重对齐。 */
    currentContent?: string[]
    currentRange?: [number, number]
  }
}

// ── 版本链（00 §5.2）────────────────────────────────────────────

export type VersionAuthor = "agent" | "user" | "platform"

export interface VersionNode {
  artifact: string
  version: number
  parent: number
  author: VersionAuthor
  runId?: string
  designDocId?: string
  patches: Patch[]
  blocksChanged: string[]
  entitiesCommitted: string[]
  overrideApprovedBy?: string
  contentHash: string
  /** 代码工件提交时的三绿门证据（提交门禁通过后写入，供事后审计）。 */
  verification?: CodeVerificationEvidence
  timestamp: string
}

/** 代码提交门禁证据：随版本节点持久化。 */
export interface CodeVerificationEvidence {
  checkedAt: string
  file: string
  contentHash: string
  filePublish?: number
  pinnedPublishVersion?: number
  checks: Array<{
    kind: "dryrun" | "test" | "dq"
    verified: boolean
    ok: boolean
    ruleId?: string
    violations?: number
    rows?: number
  }>
}

/** 行级 provenance 标记。 */
export interface LineProvenance {
  lineStart: number
  lineEnd: number
  author: VersionAuthor
  version: number
}

// ── EntityCommit（00 §6.2）──────────────────────────────────────

export interface EntityCommit {
  entityId: string
  entityType: string
  name?: string
  status?: string
  payload: Record<string, unknown>
  /** {关系名: [目标 entityId, ...]}，单值可为字符串。 */
  relations?: Record<string, string | string[]>
}

export interface Violation {
  entityId: string
  rule: string
  level: "error" | "warn"
  message: string
  /** 网关附加的本地定位（00 §6.4）。 */
  blockId?: string
  docLine?: number
}
