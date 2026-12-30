/** VdsStore：版本化文档存储主逻辑（00 文档 §5、§10 vds 服务方法）。
 *
 * 文件本体是唯一编辑真相；版本链 append-only，provenance 由版本链重放计算；
 * agent 的 patch 先入 run 暂存区，commitVersion 时原子化为一个版本；
 * author=user 的版本仅经 commitUserEdit（watcher 专用路径）产生。
 */
import fs from "node:fs"
import path from "node:path"
import { ErrCodes, ToolFailure } from "../../shared/errors"
import { isQualitySqlPath } from "../../sdk/workspace"
import { Events } from "../../shared/events"
import type {
  ArtifactOutline,
  Block,
  CodeVerificationEvidence,
  LineProvenance,
  ModuleOutline,
  Patch,
  PatchOutcome,
  VersionAuthor,
  VersionNode,
} from "../../shared/model"
import type { WorkspaceLayout } from "../../sdk/workspace"
import {
  assertSafeWorkspaceDirectory,
  assertSafeWorkspaceFile,
  CODE_ARTIFACT_DIRS,
  isCodeArtifactPath,
  listWorkspaceFiles,
  resolveInsideWorkspace,
} from "../../shared/workspace-paths"
import { atomicWriteFileSync } from "../../shared/atomic-file"
import { fingerprint } from "./fingerprint"
import { diffLines, diffToPatches } from "./line-diff"
import { CODE_MODULE, parseCode, segmentStructureBroken, type ParsedCode } from "./parse-code"
import { parseDoc } from "./parse-doc"
import { openIndexStore, type EntityAnchorRecord, type IndexStore, type VersionRecord } from "./index-store"
import { evaluateCodeCommitGate, type VerificationRecord } from "../code/verification"
import { staticLint, type SandboxIssue } from "../code/sandbox"
import { parseSchedulingHeader } from "../code/scheduling-header"

export interface StagedEdit {
  runId?: string
  patches: Patch[]
  blocksChanged: string[]
  /** 本次 run 覆盖 user 行时记录的放行来源。 */
  overrideApprovedBy?: string
}

export interface OverrideApproval {
  approvedBy: string
  reason: string
  approvedAt: string
}

export interface PatchContext {
  runId?: string
  /** 落盘前对合并后全文做确定性归一（如代码头 @依赖 回填），结果参与校验与写盘。 */
  transformContent?: (nextContent: string) => string
  /** 落盘前对合并后全文做确定性校验；抛错则本次 patch 不写盘。 */
  validateContent?: (nextContent: string) => void
}

export interface VersionMetaInput {
  author?: VersionAuthor
  runId?: string
  designDocId?: string
  entitiesCommitted?: string[]
  overrideApprovedBy?: string
  /** 会话钉定的发布快照版本（代码提交门禁核对 -- @publish 用）。 */
  publishVersion?: number
  /** 脚手架模板占位内容豁免落盘前规范校验（仅 code_scaffold 内部使用；提交门禁仍强制校验）。 */
  skipSpecValidation?: boolean
}

export interface InsertModuleInput {
  moduleId: string
  title: string
  afterModule?: string
  contentLines?: string[]
}

export interface InsertFenceInput {
  module: string
  entityType: string
  entityId: string
  yamlLines: string[]
}

export interface BlockMatch {
  blockId: string
  docLine: number
  line: string
}

export interface UserEditSummary {
  version: number
  timestamp: string
  designDocId?: string
  patches: Patch[]
}

export interface PlatformEvent {
  type: string
  payload: Record<string, unknown>
  timestamp: string
}

export interface VdsStoreOptions {
  layout: WorkspaceLayout
  /** 事件出口：插件层接 ctx.emit + events.jsonl；core 内不依赖 cordis。 */
  onEvent?: (event: PlatformEvent) => void
}

const FENCE_OPEN = /^\s*```df-entity\s/

export class VdsStore {
  readonly index: IndexStore
  private readonly root: string
  private readonly versionsDir: string
  private readonly onEvent?: (event: PlatformEvent) => void
  /** artifact → run 暂存区（单 workspace 单 run 互斥；watcher 冻结期拒绝追加）。 */
  private staging = new Map<string, StagedEdit>()
  /** 代码工件 → 沙箱验证记录（run 内证据；文件被写入/提交后失效）。 */
  private verificationLog = new Map<string, VerificationRecord[]>()
  /**
   * 受管写入（agent/平台自身）产生的文件内容指纹。
   * watcher 据此识别自有写入，避免把 agent patch 误判成用户手改生成 author=user 版本。
   */
  private selfWrites = new Map<string, Set<string>>()
  /** 用户在对话中明确放行后记录的覆盖授权（按 artifact，run 内有效）。 */
  private overrideApprovals = new Map<string, OverrideApproval>()

  constructor(opts: VdsStoreOptions) {
    this.root = opts.layout.root
    this.versionsDir = path.join(opts.layout.vdsDir, "versions")
    this.onEvent = opts.onEvent
    assertSafeWorkspaceDirectory(this.root, ".vds")
    assertSafeWorkspaceDirectory(this.root, ".vds/versions")
    fs.mkdirSync(this.versionsDir, { recursive: true })
    this.index = openIndexStore(opts.layout.vdsDir)
  }

  // ── 基础读取 ─────────────────────────────────────────────────────

  abs(artifact: string): string {
    return resolveInsideWorkspace(this.root, artifact)
  }

  readArtifact(artifact: string): string {
    const file = this.abs(artifact)
    if (!fs.existsSync(file)) throw new ToolFailure(ErrCodes.VDS_NOT_FOUND, `artifact 不存在: ${artifact}`)
    return fs.readFileSync(file, "utf8")
  }

  isDoc(artifact: string): boolean {
    return /\.md$/.test(artifact)
  }

  parse(artifact: string, content: string): { blocks: Block[]; modules: ModuleOutline[]; code?: ParsedCode } {
    if (this.isDoc(artifact)) {
      const parsed = parseDoc(artifact, content)
      return { blocks: parsed.blocks, modules: parsed.modules }
    }
    const code = parseCode(artifact, content)
    return { blocks: code.segments, modules: [], code }
  }

  /** 文件存在但尚无版本链时补 v1（platform 基线），保证 provenance 重放有起点。 */
  ensureVersioned(artifact: string): void {
    if (this.index.latestVersion(artifact)) return
    const content = this.readArtifact(artifact)
    this.writeSnapshot(artifact, 1, content, {
      artifact,
      version: 1,
      parent: 0,
      author: "platform",
      patches: [],
      blocksChanged: [],
      entitiesCommitted: [],
      contentHash: fingerprint(content),
      timestamp: now(),
    })
  }

  latestVersion(artifact: string): VersionRecord | undefined {
    return this.index.latestVersion(artifact)
  }

  versionText(artifact: string, version: number): string {
    const file = this.snapshotPath(artifact, version)
    if (!fs.existsSync(file)) throw new ToolFailure(ErrCodes.VDS_NOT_FOUND, `版本快照不存在: ${artifact} v${version}`)
    return (JSON.parse(fs.readFileSync(file, "utf8")) as { text: string }).text
  }

  /** 设计文档变更基线版本（修改前快照；未记录返回 undefined）。 */
  designDocBaselineVersion(artifact: string): number | undefined {
    const value = this.readDocBaselines()[artifact]
    return typeof value === "number" && value > 0 ? value : undefined
  }

  /** code 侧消费设计变更后推进基线到当前版本，避免重复报告同一批变更。 */
  advanceDesignDocBaseline(artifact: string, currentDocument?: string): void {
    const latest = this.index.latestVersion(artifact)
    if (!latest) return
    if (currentDocument !== undefined) {
      try {
        if (this.versionText(artifact, latest.version) !== currentDocument) return
      } catch {
        return
      }
    }
    const baselines = this.readDocBaselines()
    if (baselines[artifact] === latest.version) return
    baselines[artifact] = latest.version
    this.writeDocBaselines(baselines)
  }

  /** 设计文档首次写入时记录修改前版本作为变更基线；后续写入与用户手改不覆盖。 */
  private noteDesignDocBaseline(artifact: string, versionBefore: number | undefined): void {
    if (!this.isDoc(artifact) || versionBefore === undefined || versionBefore <= 0) return
    const baselines = this.readDocBaselines()
    if (baselines[artifact] !== undefined) return
    baselines[artifact] = versionBefore
    this.writeDocBaselines(baselines)
  }

  /** 基线按文件读取（跨会话/跨实例共享，避免进程内缓存落后于其他实例写入）。 */
  private readDocBaselines(): Record<string, number> {
    const out: Record<string, number> = {}
    try {
      const file = assertSafeWorkspaceFile(this.root, ".vds/design-doc-baseline.json")
      if (fs.existsSync(file)) {
        const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>
        for (const [key, value] of Object.entries(parsed)) {
          if (typeof value === "number" && Number.isFinite(value) && value > 0) out[key] = Math.trunc(value)
        }
      }
    } catch {
      // 基线文件损坏/不可读时忽略，delta 回退到版本链对比。
    }
    return out
  }

  private writeDocBaselines(baselines: Record<string, number>): void {
    try {
      const file = assertSafeWorkspaceFile(this.root, ".vds/design-doc-baseline.json")
      atomicWriteFileSync(file, JSON.stringify(baselines), 0o600)
    } catch {
      // 基线持久化失败不阻断主流程。
    }
  }

  // ── outline / read / search ─────────────────────────────────────

  outline(artifact: string): ArtifactOutline {
    this.ensureVersioned(artifact)
    const parsed = this.parse(artifact, this.readArtifact(artifact))
    const prov = this.provenance(artifact)
    const node = this.index.latestVersion(artifact)
    return {
      artifact,
      version: node?.version ?? 0,
      modules: parsed.modules,
      provenance: { agentLines: prov.filter((p) => p.author !== "user").reduce((n, p) => n + (p.lineEnd - p.lineStart + 1), 0), userLines: prov.filter((p) => p.author === "user").reduce((n, p) => n + (p.lineEnd - p.lineStart + 1), 0) },
    }
  }

  /** blockId → {artifact, block}；blockId 首个 '#' 前为 artifact（路径不含 '#'）。 */
  resolveBlock(blockId: string): { artifact: string; block: Block; parsed: ReturnType<VdsStore["parse"]>; content: string } {
    const idx = blockId.indexOf("#")
    if (idx <= 0) throw new ToolFailure(ErrCodes.E_ARGS, `blockId 非法: ${blockId}`)
    const artifact = blockId.slice(0, idx)
    const content = this.readArtifact(artifact)
    this.ensureVersioned(artifact)
    const parsed = this.parse(artifact, content)
    const block = parsed.blocks.find((b) => b.blockId === blockId)
    if (!block) throw new ToolFailure(ErrCodes.VDS_NOT_FOUND, `块不存在: ${blockId}`, { details: { artifact } })
    return { artifact, block, parsed, content }
  }

  readBlock(blockId: string, lineRange?: [number, number]): { blockId: string; block: Block; lines: string[]; lineStart: number; lineEnd: number } {
    const { block, content } = this.resolveBlock(blockId)
    const lines = content.split("\n")
    let [s, e] = [block.lineStart, block.lineEnd]
    if (lineRange) {
      s = Math.max(block.lineStart, lineRange[0])
      e = Math.min(block.lineEnd, lineRange[1])
      if (s > e) throw new ToolFailure(ErrCodes.VDS_BAD_RANGE, `行区间超出块范围: ${JSON.stringify(lineRange)} ∉ [${block.lineStart}, ${block.lineEnd}]`)
    }
    return { blockId, block, lines: lines.slice(s - 1, e), lineStart: s, lineEnd: e }
  }

  searchBlocks(artifact: string, pattern: string, flags = ""): BlockMatch[] {
    this.ensureVersioned(artifact)
    const content = this.readArtifact(artifact)
    const re = new RegExp(pattern, flags.includes("g") ? flags : flags + "g")
    const parsed = this.parse(artifact, content)
    const lines = content.split("\n")
    const matches: BlockMatch[] = []
    for (const block of parsed.blocks) {
      for (let lineNo = block.lineStart; lineNo <= block.lineEnd; lineNo += 1) {
        const line = lines[lineNo - 1] ?? ""
        re.lastIndex = 0
        if (re.test(line)) matches.push({ blockId: block.blockId, docLine: lineNo, line })
      }
    }
    return matches
  }

  // ── 代码侧 ───────────────────────────────────────────────────────

  /** 代码通道物理隔离：仅接受代码目录下的非 markdown 工件（防 md 旁路读写/伪造 fixture）。 */
  private assertCodeArtifact(file: string): void {
    if (this.isDoc(file) || !isCodeArtifactPath(file)) {
      throw new ToolFailure(
        ErrCodes.E_TOOL_FORBIDDEN,
        `E_TOOL_FORBIDDEN: 代码通道仅接受 ${CODE_ARTIFACT_DIRS.join("/")} 下的代码工件，拒绝访问: ${file}`,
      )
    }
  }

  codeOutline(file: string): { artifact: string; filePublish?: number; broken?: string; segments: import("./parse-code").CodeSegment[] } {
    this.assertCodeArtifact(file)
    this.ensureVersioned(file)
    const parsed = this.parse(file, this.readArtifact(file))
    const code = parsed.code!
    return { artifact: file, filePublish: code.filePublish, broken: segmentStructureBroken(code), segments: code.segments }
  }

  readCodeRange(file: string, range: [number, number]): { lines: string[]; lineStart: number; lineEnd: number } {
    this.assertCodeArtifact(file)
    this.ensureVersioned(file)
    const content = this.readArtifact(file)
    const lines = content.split("\n")
    const [s, e] = range
    if (s < 1 || e < s || e > lines.length) throw new ToolFailure(ErrCodes.VDS_BAD_RANGE, `行区间非法: [${s}, ${e}]，文件共 ${lines.length} 行`)
    return { lines: lines.slice(s - 1, e), lineStart: s, lineEnd: e }
  }

  searchCode(file: string, pattern: string, flags = ""): BlockMatch[] {
    this.assertCodeArtifact(file)
    return this.searchBlocks(file, pattern, flags)
  }

  patchCode(file: string, patches: Patch[], ctx?: PatchContext): PatchOutcome[] {
    this.assertCodeArtifact(file)
    const content = this.readArtifact(file)
    const parsed = this.parse(file, content)
    const broken = segmentStructureBroken(parsed.code!)
    if (broken) throw new ToolFailure(ErrCodes.VDS_SEGMENT_BROKEN, broken)
    // 落盘前规范校验：禁止引入新的规范违规；已有违规允许在修复过程中逐步消除。
    const baselineCounts = new Map<string, number>()
    for (const issue of codeSpecIssues(file, content)) {
      const key = specIssueKey(issue)
      baselineCounts.set(key, (baselineCounts.get(key) ?? 0) + 1)
    }
    return this.patchLines(patches, {
      ...ctx,
      validateContent: (nextContent) => {
        const seen = new Map<string, number>()
        const introduced = codeSpecIssues(file, nextContent).filter((issue) => {
          const key = specIssueKey(issue)
          const count = (seen.get(key) ?? 0) + 1
          seen.set(key, count)
          return count > (baselineCounts.get(key) ?? 0)
        })
        if (introduced.length > 0) {
          throw new ToolFailure(
            ErrCodes.PC_SEMANTIC_INVALID,
            formatCodeSpecFailure(file, introduced),
            { docLine: introduced[0]?.docLine, details: { file, issues: introduced } },
          )
        }
      },
    })
  }

  newCodeFile(file: string, content: string, meta?: VersionMetaInput): VersionNode {
    this.assertCodeArtifact(file)
    if (!meta?.skipSpecValidation) this.assertCodeSpec(file, content)
    return this.createCodeFile(file, content, meta)
  }

  /** 落盘前代码规范校验（只针对 sql/{engine}/ 下的 SQL 工件；DDL 由 docs_writeTargetDdl 的专用校验负责）。 */
  private assertCodeSpec(file: string, content: string): void {
    const issues = codeSpecIssues(file, content)
    if (issues.length > 0) {
      throw new ToolFailure(
        ErrCodes.PC_SEMANTIC_INVALID,
        formatCodeSpecFailure(file, issues),
        { docLine: issues[0]?.docLine, details: { file, issues } },
      )
    }
  }

  private createCodeFile(file: string, content: string, meta?: VersionMetaInput): VersionNode {
    const abs = this.abs(file)
    if (fs.existsSync(abs)) throw new ToolFailure(ErrCodes.E_ARGS, `代码文件已存在: ${file}`)
    this.noteSelfWrite(file, content)
    this.writeFileAtomic(abs, content)
    this.verificationLog.delete(file)
    return this.writeSnapshot(file, 1, content, {
      artifact: file,
      version: 1,
      parent: 0,
      author: meta?.author ?? "agent",
      runId: meta?.runId,
      designDocId: meta?.designDocId,
      patches: [],
      blocksChanged: [],
      entitiesCommitted: meta?.entitiesCommitted ?? [],
      contentHash: fingerprint(content),
      timestamp: now(),
    })
  }

  /**
   * docs 模式受管工具写目标表 DDL：直接落盘并追加 agent 版本节点。
   * DDL 由 docs-agent 按设计模型生成，不经过 code-agent 的三绿提交门；
   * 其格式/锚点规范由 docs_writeTargetDdl 在调用前完成确定性校验。
   */
  writeManagedCodeFile(file: string, content: string, meta?: VersionMetaInput): VersionNode {
    this.assertCodeArtifact(file)
    const abs = this.abs(file)
    if (!fs.existsSync(abs)) return this.createCodeFile(file, content, meta)
    const latest = this.index.latestVersion(file)
    this.noteSelfWrite(file, content)
    this.writeFileAtomic(abs, content)
    this.verificationLog.delete(file)
    return this.writeSnapshot(file, (latest?.version ?? 0) + 1, content, {
      artifact: file,
      version: 0,
      parent: latest?.version ?? 0,
      author: meta?.author ?? "agent",
      runId: meta?.runId,
      designDocId: meta?.designDocId,
      patches: [],
      blocksChanged: [],
      entitiesCommitted: meta?.entitiesCommitted ?? [],
      contentHash: fingerprint(content),
      timestamp: now(),
    })
  }

  /**
   * 确定性补全代码头 @依赖：仅当当前值为「无」/空且该行非用户手改时改写并追加 agent 版本。
   * 代码头块注释位于 @segment 之外，无法通过 vds_patchCode 修改，故由脚手架/受管写入直接同步。
   */
  syncSchedulingHeaderDependency(
    file: string,
    dependency: string,
    meta?: VersionMetaInput,
  ): { updated: boolean; previous: string; value: string; skippedReason?: string } {
    this.assertCodeArtifact(file)
    const value = String(dependency ?? "").trim()
    if (!value || value === "无") return { updated: false, previous: "", value }
    if (/\s/.test(value)) return { updated: false, previous: "", value, skippedReason: "依赖值含空白字符" }
    this.ensureVersioned(file)
    const content = this.readArtifact(file)
    const parsed = parseSchedulingHeader(content)
    const previous = (parsed.fields["依赖"] ?? "").trim()
    if (parsed.style !== "block") return { updated: false, previous, value, skippedReason: "缺少块注释代码头" }
    if (previous && previous !== "无") return { updated: false, previous, value, skippedReason: "已有显式依赖" }
    const lines = content.split("\n")
    const lineIndex = lines.findIndex((line, index) => index < 20 && /^\s*\*\s*@依赖\s*[:：]/.test(line))
    if (lineIndex < 0) return { updated: false, previous, value, skippedReason: "代码头缺少 @依赖 字段" }
    const prov = this.lineAuthors(file, lines.length)
    if (prov[lineIndex]?.author === "user") {
      return { updated: false, previous, value, skippedReason: "代码头 @依赖 为用户手改" }
    }
    const replaced = lines[lineIndex]!.replace(/^(\s*\*\s*@依赖\s*[:：]\s*).*$/, `$1${value}`)
    if (replaced === lines[lineIndex]) return { updated: false, previous, value }
    lines[lineIndex] = replaced
    const nextContent = lines.join("\n")
    this.noteSelfWrite(file, nextContent)
    this.writeFileAtomic(this.abs(file), nextContent)
    this.verificationLog.delete(file)
    const latest = this.index.latestVersion(file)
    this.writeSnapshot(file, (latest?.version ?? 0) + 1, nextContent, {
      artifact: file,
      version: 0,
      parent: latest?.version ?? 0,
      author: meta?.author ?? "agent",
      runId: meta?.runId,
      designDocId: meta?.designDocId,
      patches: [],
      blocksChanged: [],
      entitiesCommitted: meta?.entitiesCommitted ?? [],
      contentHash: fingerprint(nextContent),
      timestamp: now(),
    })
    return { updated: true, previous, value }
  }

  // ── patch 协议 ───────────────────────────────────────────────────

  patchLines(patches: Patch[], ctx?: PatchContext): PatchOutcome[] {
    if (patches.length === 0) return []
    const artifacts = new Set(patches.map((p) => p.blockId.slice(0, p.blockId.indexOf("#"))))
    if (artifacts.size > 1) throw new ToolFailure(ErrCodes.E_ARGS, "一次 patchLines 调用只允许单个 artifact")
    const artifact = [...artifacts][0]!

    if (this.index.isFrozen(artifact)) throw new ToolFailure(ErrCodes.VDS_ARTIFACT_FROZEN, `watcher 正在处理外部编辑，patch 暂存区冻结: ${artifact}`)

    this.ensureVersioned(artifact)
    const content = this.readArtifact(artifact)
    const lines = content.split("\n")
    const parsed = this.parse(artifact, content)
    const blockById = new Map(parsed.blocks.map((b) => [b.blockId, b]))
    const prov = this.lineAuthors(artifact, lines.length)

    // 1. 全量校验（坐标以批次应用前的文件状态为基准）
    for (const patch of patches) {
      this.validatePatch(artifact, patch, blockById, lines, prov)
    }

    // 2. 按 lineStart 降序应用，消除行号位移干扰
    const ordered = [...patches].sort((a, b) => b.lineStart - a.lineStart || b.lineEnd - a.lineEnd)
    const blocksChanged: string[] = []
    for (const patch of ordered) {
      for (const block of parsed.blocks) {
        if (block.lineEnd >= patch.lineStart && block.lineStart <= Math.max(patch.lineEnd, patch.lineStart - 1)) {
          blocksChanged.push(block.blockId)
        }
      }
      const start = patch.lineStart - 1
      if (patch.op === "delete") {
        lines.splice(start, patch.lineEnd - patch.lineStart + 1)
      } else if (patch.op === "replace") {
        lines.splice(start, patch.lineEnd - patch.lineStart + 1, ...(patch.newContent ?? []))
      } else {
        lines.splice(start, 0, ...(patch.newContent ?? []))
      }
    }

    const nextContent = ctx?.transformContent ? ctx.transformContent(lines.join("\n")) : lines.join("\n")
    ctx?.validateContent?.(nextContent)
    this.noteSelfWrite(artifact, nextContent)
    this.writeFileAtomic(this.abs(artifact), nextContent)
    // 内容已变更：旧验证记录不再对应当前文件 hash
    this.verificationLog.delete(artifact)

    // 3. 入 run 暂存区（保持调用顺序），commitVersion 时落版本
    const staged = this.staging.get(artifact) ?? { runId: ctx?.runId, patches: [], blocksChanged: [] }
    this.staging.set(artifact, staged)
    staged.runId = ctx?.runId ?? staged.runId
    const approval = this.overrideApprovals.get(artifact)
    if (approval && patches.some((patch) => patch.overrideReason && this.patchTouchesUserLines(patch, prov))) {
      staged.overrideApprovedBy = approval.approvedBy
    }
    staged.patches.push(...patches)
    staged.blocksChanged.push(...blocksChanged)

    for (const patch of patches) {
      this.emit(Events.vdsBlockPatched, { artifact, blockId: patch.blockId, op: patch.op })
    }
    return patches.map((p) => ({ blockId: p.blockId, op: p.op, applied: true }))
  }

  private validatePatch(artifact: string, patch: Patch, blockById: Map<string, Block>, lines: string[], prov: { author: VersionAuthor }[]): void {
    const block = blockById.get(patch.blockId)
    if (!block) throw new ToolFailure(ErrCodes.VDS_NOT_FOUND, `块不存在: ${patch.blockId}`)

    const { op, lineStart, lineEnd } = patch
    if (op === "insert") {
      if (lineEnd !== lineStart - 1) throw new ToolFailure(ErrCodes.VDS_BAD_RANGE, `insert 的 lineEnd 必须为 lineStart-1: ${patch.blockId}`)
      // table-row 块后允许跳过分隔行追加数据行（表头块 lineEnd+2）
      const maxStart = block.type === "table-row" ? block.lineEnd + 2 : block.lineEnd + 1
      if (lineStart < block.lineStart || lineStart > maxStart) throw new ToolFailure(ErrCodes.VDS_BAD_RANGE, `insert 位置越界: ${patch.blockId} @${lineStart}`)
    } else {
      if (lineEnd < lineStart) throw new ToolFailure(ErrCodes.VDS_BAD_RANGE, `行区间倒挂: ${patch.blockId} [${lineStart}, ${lineEnd}]`)
      if (lineStart < block.lineStart || lineEnd > block.lineEnd) {
        throw new ToolFailure(ErrCodes.VDS_BAD_RANGE, `行区间超出块范围: ${patch.blockId} [${lineStart}, ${lineEnd}] ∉ [${block.lineStart}, ${block.lineEnd}]`)
      }
      const first = lines[lineStart - 1] ?? ""
      if (patch.oldFingerprint && fingerprint(first) !== patch.oldFingerprint) {
        throw anchorMismatch(patch, block, lines, `区间首行指纹失配 @${lineStart}`)
      }
    }

    // 上下文行校验（行号漂移即拒绝）
    if (patch.contextBefore !== undefined && (lines[lineStart - 2] ?? "") !== patch.contextBefore) {
      throw anchorMismatch(patch, block, lines, `contextBefore 失配 @${lineStart - 1}`)
    }
    if (patch.contextAfter !== undefined && (lines[Math.max(patch.lineEnd, lineStart - 1)] ?? "") !== patch.contextAfter) {
      throw anchorMismatch(patch, block, lines, `contextAfter 失配 @${Math.max(patch.lineEnd, lineStart)}`)
    }

    // provenance 保护：覆盖 user 行需显式理由 + 用户放行授权；仅给理由仍拒绝。
    if (op !== "insert") {
      for (let i = lineStart; i <= lineEnd; i += 1) {
        if (prov[i - 1]?.author === "user") {
          if (!patch.overrideReason) {
            throw new ToolFailure(ErrCodes.VDS_OVERRIDE_NEEDS_REASON, `覆盖 user 行需在输出中给出显式理由并请求用户放行 @${i}`)
          }
          const approval = this.overrideApprovals.get(artifact)
          if (!approval) {
            throw new ToolFailure(ErrCodes.VDS_USER_LINE_PROTECTED, `VDS_USER_LINE_PROTECTED: 行 @${i} 为用户手改（provenance=user），需用户放行后才可覆盖`, {
              details: { blockId: patch.blockId, overrideReason: patch.overrideReason, docLine: i, needsUserApproval: true },
            })
          }
        }
      }
    }
  }

  /** 用户明确回复放行后记录覆盖授权；供随后带 overrideReason 的 patch 使用。 */
  approveUserLineOverride(artifact: string, input: { approvedBy?: string; reason: string }): OverrideApproval {
    const reason = String(input.reason ?? "").trim()
    if (!reason) throw new ToolFailure(ErrCodes.E_ARGS, "放行必须提供显式理由 reason")
    const absolute = this.abs(artifact)
    if (!fs.existsSync(absolute)) throw new ToolFailure(ErrCodes.VDS_NOT_FOUND, `artifact 不存在: ${artifact}`)
    const approval: OverrideApproval = {
      approvedBy: String(input.approvedBy ?? "user").trim() || "user",
      reason,
      approvedAt: now(),
    }
    this.overrideApprovals.set(artifact, approval)
    return approval
  }

  private patchTouchesUserLines(patch: Patch, prov: { author: VersionAuthor }[]): boolean {
    if (patch.op === "insert") return false
    for (let i = patch.lineStart; i <= patch.lineEnd; i += 1) {
      if (prov[i - 1]?.author === "user") return true
    }
    return false
  }

  // ── insertModule / insertFence（模板落位，内部 insert patch 管线）──

  insertModule(artifact: string, input: InsertModuleInput, ctx?: { runId?: string }): { patch: Patch } {
    if (!this.isDoc(artifact)) throw new ToolFailure(ErrCodes.E_ARGS, `insertModule 仅适用于 markdown 文档: ${artifact}`)
    const content = this.readArtifact(artifact)
    const parsed = this.parse(artifact, content)
    const target = input.afterModule ? parsed.modules.find((m) => m.moduleId === input.afterModule) : parsed.modules[parsed.modules.length - 1]
    const insertAt = (target?.lineEnd ?? content.split("\n").length) + 1
    const newLines = ["", `## ${input.moduleId} ${input.title}`.trim(), "", ...(input.contentLines ?? [])]
    const patch: Patch = { blockId: `${artifact}#${input.moduleId}`, op: "insert", lineStart: insertAt, lineEnd: insertAt - 1, newContent: newLines }
    this.applyRaw(artifact, [patch], ctx)
    return { patch }
  }

  insertFence(artifact: string, input: InsertFenceInput, ctx?: { runId?: string }): { patch: Patch; blockId: string } {
    if (!this.isDoc(artifact)) throw new ToolFailure(ErrCodes.E_ARGS, `insertFence 仅适用于 markdown 文档: ${artifact}`)
    const content = this.readArtifact(artifact)
    const parsed = this.parse(artifact, content)
    const module = parsed.modules.find((m) => m.moduleId === input.module)
    if (!module) throw new ToolFailure(ErrCodes.VDS_NOT_FOUND, `模块不存在: ${artifact}#${input.module}`)
    const insertAt = module.lineEnd + 1
    const newLines = ["", `\`\`\`df-entity ${input.entityType} ${input.entityId}`, ...input.yamlLines, "\`\`\`"]
    const patch: Patch = { blockId: `${artifact}#${input.module}`, op: "insert", lineStart: insertAt, lineEnd: insertAt - 1, newContent: newLines }
    this.applyRaw(artifact, [patch], ctx)
    // 重解析定位新块
    const reparsed = this.parse(artifact, this.readArtifact(artifact))
    const created = reparsed.blocks.find((b) => b.type === "fence" && b.entityId === input.entityId && b.module === input.module)
    return { patch, blockId: created?.blockId ?? patch.blockId }
  }

  /** 不经块锚定校验的内部插入（模板落位用）：仍走冻结检查 + 暂存区。 */
  private applyRaw(artifact: string, patches: Patch[], ctx?: { runId?: string }): void {
    if (this.index.isFrozen(artifact)) throw new ToolFailure(ErrCodes.VDS_ARTIFACT_FROZEN, `patch 暂存区冻结: ${artifact}`)
    this.ensureVersioned(artifact)
    const content = this.readArtifact(artifact)
    const lines = content.split("\n")
    const parsed = this.parse(artifact, content)
    const blocksChanged: string[] = []
    for (const patch of [...patches].sort((a, b) => b.lineStart - a.lineStart)) {
      const host = parsed.blocks.find((b) => b.blockId === patch.blockId)
      const moduleId = patch.blockId.split("#")[1]
      const changedId = host?.blockId ?? (parsed.modules.some((m) => m.moduleId === moduleId) ? `${artifact}#${moduleId}` : patch.blockId)
      blocksChanged.push(changedId)
      lines.splice(patch.lineStart - 1, 0, ...(patch.newContent ?? []))
    }
    const nextContent = lines.join("\n")
    this.noteSelfWrite(artifact, nextContent)
    this.writeFileAtomic(this.abs(artifact), nextContent)
    this.verificationLog.delete(artifact)
    const staged = this.staging.get(artifact) ?? { runId: ctx?.runId, patches: [], blocksChanged: [] }
    this.staging.set(artifact, staged)
    staged.patches.push(...patches)
    staged.blocksChanged.push(...blocksChanged)
    for (const patch of patches) this.emit(Events.vdsBlockPatched, { artifact, blockId: patch.blockId, op: patch.op })
  }

  /** 该 artifact 是否存在未提交的 run 暂存 patch。 */
  hasStagedPatches(artifact: string): boolean {
    return (this.staging.get(artifact)?.patches.length ?? 0) > 0
  }

  /**
   * 受管文档写入（如 docs_designDoc 投影）追加版本节点：按文本 diff 生成 patches。
   * 禁止非首版本写 patches=[]（否则 provenance 重放不会更新行作者，user 行保护坐标会错位）。
   * 两文本相同或 patches 为空时不追加；返回值缺省表示未产生新版本。
   */
  appendManagedDocVersion(
    artifact: string,
    previousText: string,
    nextText: string,
    meta?: { author?: VersionAuthor; runId?: string },
  ): VersionNode | undefined {
    if (previousText === nextText) return undefined
    // 尚无版本链时先以写入前文本建立 v1 基线，保证后续 diff 坐标以旧文本为基准。
    if (!this.index.latestVersion(artifact)) {
      this.writeSnapshot(artifact, 1, previousText, {
        artifact,
        version: 1,
        parent: 0,
        author: "platform",
        patches: [],
        blocksChanged: [],
        entitiesCommitted: [],
        contentHash: fingerprint(previousText),
        timestamp: now(),
      })
    }
    this.noteDesignDocBaseline(artifact, this.index.latestVersion(artifact)?.version)
    const ops = diffLines(previousText, nextText)
    const patches = diffToPatches(previousText, ops)
    if (patches.length === 0) return undefined
    const oldLines = previousText.split("\n")
    for (const patch of patches) {
      if (patch.op !== "insert" && !patch.oldFingerprint) {
        patch.oldFingerprint = fingerprint(oldLines[patch.lineStart - 1] ?? "")
      }
    }
    const parsed = this.parse(artifact, nextText)
    const blocksChanged = unique(
      patches.flatMap((patch) =>
        parsed.blocks
          .filter((block) => {
            const delta = (patch.newContent?.length ?? 0) - (patch.op === "insert" ? 0 : patch.lineEnd - patch.lineStart + 1)
            const oldEnd = patch.op === "insert" ? patch.lineStart - 1 : patch.lineEnd
            const newStart = patch.lineStart
            const newEnd = oldEnd + delta
            return block.lineStart <= Math.max(newEnd, oldEnd) && block.lineEnd >= Math.min(newStart, patch.lineStart)
          })
          .map((block) => block.blockId),
      ),
    )
    const latest = this.index.latestVersion(artifact)?.version ?? 1
    const version = latest + 1
    const node = this.writeSnapshot(artifact, version, nextText, {
      artifact,
      version: 0,
      parent: latest,
      author: meta?.author ?? "agent",
      ...(meta?.runId ? { runId: meta.runId } : {}),
      patches,
      blocksChanged,
      entitiesCommitted: [],
      contentHash: fingerprint(nextText),
      timestamp: now(),
    })
    // 文档结构变化后旧块锚定的 blockId 可能已失效：清理该 artifact 锚定，由 ensureAnchors 按新结构懒重建。
    if (this.index.listAnchors({ artifact }).length > 0) {
      this.index.replaceAnchors(artifact, [])
    }
    return node
  }

  // ── 版本提交 ─────────────────────────────────────────────────────

  stagingOf(artifact: string): StagedEdit | undefined {
    return this.staging.get(artifact)
  }

  /** 记录沙箱验证结果（代码文件当前内容证据）；同一 kind(+ruleId) 仅保留最新一条。 */
  recordVerification(entry: VerificationRecord): void {
    const list = this.verificationLog.get(entry.file) ?? []
    this.verificationLog.set(entry.file, [
      ...list.filter((item) => item.kind !== entry.kind || item.ruleId !== entry.ruleId),
      entry,
    ])
  }

  verificationRecords(file: string): VerificationRecord[] {
    return [...(this.verificationLog.get(file) ?? [])]
  }

  /** run 末原子版本提交：本次 run 全部暂存 patch 收敛为一个版本节点。author=user 禁入（watcher 走 commitUserEdit）。
   * 代码工件强制过三绿门（提交门禁）：@publish = 会话钉定版本、无 stale 锚定实体、当前内容 hash 的
   * dry-run/样例/DQ 验证记录均 verified=true；门禁证据写入版本节点，失败返回 VDS_COMMIT_GATE_FAILED。 */
  commitVersion(artifact: string, meta: VersionMetaInput): VersionNode {
    if (meta.author === "user") throw new ToolFailure(ErrCodes.E_ARGS, "author=user 禁止经 commitVersion 提交（watcher 专用 commitUserEdit）")
    const staged = this.staging.get(artifact)
    if (!staged || staged.patches.length === 0) throw new ToolFailure(ErrCodes.E_ARGS, `无暂存 patch，无可提交版本: ${artifact}`)
    const content = this.readArtifact(artifact)
    const isDoc = this.isDoc(artifact)
    let verification: CodeVerificationEvidence | undefined
    if (!isDoc) {
      this.assertCodeArtifact(artifact)
      verification = this.enforceCommitGate(artifact, content, meta.publishVersion)
    }
    if (isDoc) this.noteDesignDocBaseline(artifact, this.index.latestVersion(artifact)?.version)
    const node = this.writeSnapshot(artifact, (this.index.latestVersion(artifact)?.version ?? 0) + 1, content, {
      artifact,
      version: 0, // writeSnapshot 内回填
      parent: this.index.latestVersion(artifact)?.version ?? 0,
      author: meta.author ?? "agent",
      runId: meta.runId ?? staged.runId,
      designDocId: meta.designDocId,
      patches: staged.patches,
      blocksChanged: unique(staged.blocksChanged),
      entitiesCommitted: meta.entitiesCommitted ?? [],
      overrideApprovedBy: meta.overrideApprovedBy ?? staged.overrideApprovedBy,
      contentHash: fingerprint(content),
      ...(verification ? { verification } : {}),
      timestamp: now(),
    })
    this.staging.delete(artifact)
    this.overrideApprovals.delete(artifact)
    if (!isDoc) this.verificationLog.delete(artifact)
    return node
  }

  /** 代码提交门禁：评估三绿门并返回证据；未通过时抛出 VDS_COMMIT_GATE_FAILED（details.issues 列出全部缺口）。 */
  private enforceCommitGate(artifact: string, content: string, pinnedPublishVersion?: number): CodeVerificationEvidence {
    const parsed = parseCode(artifact, content)
    const entityIds = unique(parsed.segments.flatMap((segment) => segment.entityAnchors))
    const staleEntities = entityIds.filter((entityId) =>
      this.index.listAnchors({ entityId }).some((anchor) => anchor.stale === true),
    )
    const isQuality = isQualitySqlPath(artifact)
    const gate = evaluateCodeCommitGate({
      file: artifact,
      contentHash: fingerprint(content),
      filePublish: parsed.filePublish,
      pinnedPublishVersion,
      records: this.verificationRecords(artifact),
      staleEntities,
      isQuality,
      content,
    })
    const specIssues = codeSpecIssues(artifact, content)
    if (!gate.ok || specIssues.length > 0) {
      const issues = [
        ...gate.issues,
        ...specIssues.map((issue) => ({ code: "VDS_GATE_SPEC_INVALID", message: `${issue.docLine ? `@${issue.docLine} ` : ""}${issue.message}` })),
      ]
      throw new ToolFailure(
        ErrCodes.VDS_COMMIT_GATE_FAILED,
        `E_COMMIT_GATE: 代码提交门禁未通过（三绿门/规范校验）：${issues.map((issue) => `${issue.code}(${issue.message})`).join("；")}`,
        { details: { file: artifact, issues } },
      )
    }
    return gate.evidence
  }

  // ── 受管写入指纹（watcher 自有写入抑制）────────────────────────

  /** 记录平台/agent 自身写入产生的全文指纹，供 watcher 识别并跳过 user 版本。 */
  noteSelfWrite(artifact: string, content: string): void {
    const hash = fingerprint(content)
    const hashes = this.selfWrites.get(artifact) ?? new Set<string>()
    hashes.add(hash)
    if (hashes.size > 32) {
      const oldest = hashes.values().next().value
      if (oldest !== undefined) hashes.delete(oldest)
    }
    this.selfWrites.set(artifact, hashes)
  }

  /** watcher 处理变更时调用：命中自有写入指纹则消费并返回 true（不是用户手改）。 */
  consumeSelfWrite(artifact: string, contentHash: string): boolean {
    const hashes = this.selfWrites.get(artifact)
    if (!hashes?.has(contentHash)) return false
    hashes.delete(contentHash)
    if (hashes.size === 0) this.selfWrites.delete(artifact)
    return true
  }

  /** watcher 专用：用户手改 → 行级 diff → author=user 版本；结构破坏时返回 broken 信息不落版本。 */
  commitUserEdit(artifact: string, prevText: string): { changed: boolean; version?: VersionNode; broken?: { docLine?: number; message: string } } {
    this.ensureVersioned(artifact)
    const text = this.readArtifact(artifact)
    if (text === prevText) return { changed: false }

    const broken = this.detectBroken(artifact, text)
    if (broken) return { changed: true, broken }

    const ops = diffLines(prevText, text)
    const patches = diffToPatches(prevText, ops)
    if (patches.length === 0) return { changed: false }

    const parsed = this.parse(artifact, text)
    const oldLines = prevText.split("\n")
    const blocksChanged = unique(
      patches.flatMap((p) =>
        parsed.blocks
          .filter((b) => {
            // 受影响块：新状态区间与变更区域相交，或旧区间（经内容量修正）相交
            const delta = (p.newContent?.length ?? 0) - (p.op === "insert" ? 0 : p.lineEnd - p.lineStart + 1)
            const oldEnd = p.op === "insert" ? p.lineStart - 1 : p.lineEnd
            const newStart = p.lineStart
            const newEnd = oldEnd + delta
            return b.lineStart <= Math.max(newEnd, oldEnd) && b.lineEnd >= Math.min(newStart, p.lineStart)
          })
          .map((b) => b.blockId),
      ),
    )
    // 上下文补全（diffToPatches 产生的指纹已按旧行计算）
    for (const p of patches) {
      if (p.op !== "insert" && !p.oldFingerprint) p.oldFingerprint = fingerprint(oldLines[p.lineStart - 1] ?? "")
    }

    const version = (this.index.latestVersion(artifact)?.version ?? 0) + 1
    const node = this.writeSnapshot(artifact, version, text, {
      artifact,
      version: 0,
      parent: version - 1,
      author: "user",
      patches,
      blocksChanged,
      entitiesCommitted: [],
      contentHash: fingerprint(text),
      timestamp: now(),
    })
    // user 行覆盖的块锚定过期标记由网关/watcher 层基于 blocksChanged + entity_anchor 处理
    return { changed: true, version: node }
  }

  /** 文档/代码结构破坏检测（watcher.block.broken 判定）。 */
  detectBroken(artifact: string, text: string): { docLine?: number; message: string } | undefined {
    if (this.isDoc(artifact)) {
      const lines = text.split("\n")
      let inPlainFence = false
      let plainFenceLine = 0
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i] ?? ""
        if (FENCE_OPEN.test(line)) {
          const close = lines.findIndex((l, j) => j > i && l.trim() === "```")
          if (close === -1) return { docLine: i + 1, message: "df-entity 围栏未闭合" }
          i = close
          continue
        }
        if (/^\s*``?\s*df-entity/.test(line)) return { docLine: i + 1, message: "df-entity info 行非法（应为 ```df-entity <type> <id>）" }
        if (!inPlainFence && /^\s*```/.test(line)) {
          inPlainFence = true
          plainFenceLine = i + 1
          continue
        }
        if (inPlainFence && line.trim() === "```") inPlainFence = false
      }
      if (inPlainFence) return { docLine: plainFenceLine, message: "代码围栏未闭合" }
      return undefined
    }
    const broken = segmentStructureBroken(parseCode(artifact, text))
    return broken ? { message: broken } : undefined
  }

  getUserEdits(artifact: string, sinceVersion = 0): UserEditSummary[] {
    return this.index
      .listVersions(artifact)
      .filter((v) => v.version > sinceVersion && v.author === "user")
      .map((v) => ({ version: v.version, timestamp: v.timestamp, designDocId: v.designDocId, patches: v.patches }))
  }

  // ── provenance（版本链重放）──────────────────────────────────────

  /** 行级 provenance：v1 全文为基线，其后逐版本重放 patch。返回压缩区间（当前文本坐标）。 */
  provenance(artifact: string): LineProvenance[] {
    this.ensureVersioned(artifact)
    const versions = this.index.listVersions(artifact)
    let authors: { author: VersionAuthor; version: number }[] = []
    for (const v of versions) {
      if (v.version === 1) {
        const lineCount = this.versionText(artifact, 1).split("\n").length
        authors = Array.from({ length: lineCount }, () => ({ author: v.author, version: 1 }))
        continue
      }
      for (const patch of v.patches) {
        const start = patch.lineStart - 1
        if (patch.op === "delete") {
          authors.splice(start, patch.lineEnd - patch.lineStart + 1)
        } else if (patch.op === "replace") {
          authors.splice(start, patch.lineEnd - patch.lineStart + 1, ...(patch.newContent ?? []).map(() => ({ author: v.author, version: v.version })))
        } else {
          authors.splice(start, 0, ...(patch.newContent ?? []).map(() => ({ author: v.author, version: v.version })))
        }
      }
    }
    // 压缩为连续区间
    const result: LineProvenance[] = []
    for (let i = 0; i < authors.length; i += 1) {
      const cur = authors[i]!
      const last = result[result.length - 1]
      if (last && last.author === cur.author && last.version === cur.version) last.lineEnd = i + 1
      else result.push({ lineStart: i + 1, lineEnd: i + 1, author: cur.author, version: cur.version })
    }
    return result
  }

  private lineAuthors(artifact: string, lineCount: number): { author: VersionAuthor }[] {
    const compressed = this.provenance(artifact)
    const authors: { author: VersionAuthor }[] = new Array(lineCount)
    for (const seg of compressed) {
      for (let i = seg.lineStart; i <= seg.lineEnd; i += 1) authors[i - 1] = { author: seg.author }
    }
    // 索引重放与当前文件行数不一致（外部未感知修改）时兜底为 agent
    for (let i = 0; i < lineCount; i += 1) authors[i] ??= { author: "agent" }
    return authors
  }

  // ── 冻结 / 锚定 ──────────────────────────────────────────────────

  freeze(artifact: string): void {
    this.index.freeze(artifact)
  }

  unfreeze(artifact: string): void {
    this.index.unfreeze(artifact)
  }

  isFrozen(artifact: string): boolean {
    return this.index.isFrozen(artifact)
  }

  anchors(filter?: { artifact?: string; entityId?: string }): EntityAnchorRecord[] {
    return this.index.listAnchors(filter)
  }

  /** entityId 锚定（含自动发现）：索引未登记时扫描 docs/ 围栏块 + 代码侧 @entity 段补登记
   * （W1 首次回执锚定 / 编排接缝影响分析）。 */
  ensureAnchors(entityId: string): EntityAnchorRecord[] {
    const known = this.index.listAnchors({ entityId })
    if (known.length > 0) return known
    const scanDirs: Array<{ dir: string; kinds: string[] }> = [
      { dir: "docs", kinds: ["fence", "table-row"] },
      { dir: "sql", kinds: ["segment"] },
      { dir: "ddl", kinds: ["segment"] },
      { dir: "spark-app", kinds: ["segment"] },
      { dir: "flink-app", kinds: ["segment"] },
    ]
    const found = new Map<string, EntityAnchorRecord[]>()
    let updated = false
    for (const { dir, kinds } of scanDirs) {
      const absDir = path.join(this.root, dir)
      if (!fs.existsSync(absDir)) continue
      for (const file of listWorkspaceFiles(this.root, dir)) {
        const artifact = `${dir}/${path.relative(absDir, file).replaceAll(path.sep, "/")}`
        try {
          const parsed = this.parse(artifact, this.readArtifact(artifact))
          for (const block of parsed.blocks) {
            const hit = block.entityId === entityId || (block.type === "segment" && (block as import("./parse-code").CodeSegment).entityAnchors?.includes(entityId))
            if (!hit || !kinds.includes(block.type)) continue
            const list = found.get(artifact) ?? this.index.listAnchors({ artifact })
            list.push({ entityId, entityType: block.entityType ?? "", artifact, blockId: block.blockId, stale: false })
            found.set(artifact, list)
            updated = true
          }
        } catch {
          // 不可解析的文件跳过
        }
      }
    }
    if (updated) for (const [artifact, rows] of found) this.index.replaceAnchors(artifact, rows)
    return this.index.listAnchors({ entityId })
  }

  setAnchors(artifact: string, anchors: EntityAnchorRecord[]): void {
    this.index.replaceAnchors(artifact, anchors)
  }

  markStale(entityId: string, stale: boolean): void {
    this.index.markStale(entityId, stale)
  }

  // ── 内部 ─────────────────────────────────────────────────────────

  private snapshotPath(artifact: string, version: number): string {
    const safeArtifact = artifact.replaceAll("/", "__")
    if (!/^[\w.:\-\u4e00-\u9fff]+$/.test(safeArtifact)) {
      throw new ToolFailure(ErrCodes.E_PATH_INVALID, `非法版本工件名: ${artifact}`)
    }
    assertSafeWorkspaceDirectory(this.root, ".vds/versions")
    return assertSafeWorkspaceFile(this.root, `.vds/versions/${safeArtifact}/v${version}.json`)
  }

  private writeSnapshot(artifact: string, version: number, text: string, record: VersionRecord): VersionNode {
    const file = this.snapshotPath(artifact, version)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    atomicWriteFileSync(file, JSON.stringify({ ...record, version, text }), 0o600)
    this.index.appendVersion({ ...record, version })
    const node: VersionNode = { ...record, version }
    this.emit(Events.vdsVersionCommitted, { artifact, version, author: node.author })
    return node
  }

  private writeFileAtomic(file: string, content: string): void {
    atomicWriteFileSync(file, content, 0o644)
  }

  private emit(type: string, payload: Record<string, unknown>): void {
    this.onEvent?.({ type, payload, timestamp: now() })
  }
}

function anchorMismatch(patch: Patch, block: Block, lines: string[], message: string): ToolFailure {
  return new ToolFailure(ErrCodes.VDS_ANCHOR_MISMATCH, `${message}（blockId=${patch.blockId}），请按当前内容重对齐`, {
    details: {
      blockId: patch.blockId,
      currentRange: [block.lineStart, block.lineEnd],
      currentContent: lines.slice(block.lineStart - 1, block.lineEnd),
    },
  })
}

function unique(values: string[]): string[] {
  return [...new Set(values)]
}

/** 代码规范校验范围：sql/{engine}/ 下的 SQL 工件（DDL 由 docs_writeTargetDdl 专用校验负责）。 */
function codeSpecIssues(file: string, content: string): SandboxIssue[] {
  const normalized = file.replaceAll("\\", "/")
  if (!/^sql\/[^/]+\/.+\.sql$/i.test(normalized)) return []
  return staticLint(content, normalized)
}

function specIssueKey(issue: SandboxIssue): string {
  return issue.message
}

function formatCodeSpecFailure(file: string, issues: SandboxIssue[]): string {
  const head = issues
    .slice(0, 8)
    .map((issue) => `${issue.docLine ? `@${issue.docLine} ` : ""}${issue.message}`)
    .join("；")
  const more = issues.length > 8 ? `；另有 ${issues.length - 8} 项` : ""
  return `E_CODE_SPEC_INVALID: ${file} 未通过代码规范校验（${issues.length} 项）：${head}${more}`
}

function now(): string {
  return new Date().toISOString()
}

export { CODE_MODULE }
