/**
 * G6：写回计划与执行（W0–W6）。
 *
 * 只写实现事实：表/字段/任务/血缘/交付对象/可执行质量与清洗规则/未决问题。
 * Metric、BusinessEntity 等语义资产永不写；语义资产只 draft，DataTask/LineageEdge
 * 才允许 machine-commit；agent 永不 approve、永不 publish。
 */
import crypto from "node:crypto"
import {
  ALLOWED_WRITEBACK_TYPES,
  MACHINE_COMMIT_TYPES,
  WRITEBACK_MANIFEST_SCHEMA,
  WRITEBACK_RECEIPT_SCHEMA,
} from "./constants"
import { DW_ERROR, blocker, hasBlockers, type DwIssue } from "./errors"
import { hashValue, physicalTable } from "./contract"
import type {
  DwContract,
  HandoffProposal,
  JsonObject,
  RequirementSpec,
  WritebackManifest,
  WritebackReceipt,
  WritebackReceiptUnit,
  WritebackUnit,
} from "./types"

export type PublishedAsset = {
  contentHash?: string | null
  entityType?: string | null
  state?: string | null
  assetVersion?: number | null
}

export type PlanOptions = {
  mode?: "drafts" | "mixed" | "machine-commit"
  batchId?: string
  publishedAssets?: Record<string, PublishedAsset>
  domain?: string
  scope?: "table" | "task" | "lineage" | "delivery" | "quality" | "cleaning" | "question" | "all"
}

const SCOPE_TYPES: Record<string, string[]> = {
  table: ["SourceEntity", "SourceField"],
  task: ["DataTask"],
  lineage: ["LineageEdge"],
  delivery: ["DeliveryObject"],
  quality: ["QualityRule"],
  cleaning: ["CleaningVersion", "CleaningRule"],
  question: ["OpenQuestion"],
}

const REQUIRED_PAYLOAD: Record<string, string[]> = {
  SourceEntity: ["name"],
  SourceField: ["name", "dataType"],
  DataTask: ["jobName", "namespace", "taskType"],
  LineageEdge: ["lineageType"],
  DeliveryObject: ["name", "layerCode"],
  QualityRule: ["ruleType", "remediation"],
  CleaningVersion: ["sourceTable", "rulesetCode", "cleaningVersion"],
  CleaningRule: ["ruleCode", "action", "phase"],
  OpenQuestion: ["question"],
}

const slug = (value: string): string =>
  value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "") || "x"

function shortHash(value: string): string {
  return crypto.createHash("sha1").update(value).digest("hex").slice(0, 12)
}

function timestamp(): string {
  const now = new Date()
  const pad = (value: number) => String(value).padStart(2, "0")
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

function unit(input: {
  assetId: string
  entityType: string
  sourceReqRefs: string[]
  payload: JsonObject
  relations?: Record<string, string[]>
  ruleId?: string
  approvalRequired?: boolean
}): WritebackUnit {
  const content = { payload: input.payload, relations: input.relations ?? {} }
  return {
    assetId: input.assetId,
    entityType: input.entityType,
    action: MACHINE_COMMIT_TYPES.has(input.entityType) ? "machine-commit" : "create-draft",
    ruleId: input.ruleId,
    sourceReqRefs: [...new Set(input.sourceReqRefs)].filter(Boolean),
    approvalRequired: input.approvalRequired ?? !MACHINE_COMMIT_TYPES.has(input.entityType),
    content,
    contentHash: hashValue(content),
    expectedContentHash: null,
  }
}

function tableDescription(contract: DwContract, name: string, layer: string): string {
  return `${contract.scope.businessName}-${layer}；来源 ${contract.contractId} v${contract.contractVersion}；需求 ${contract.source.specId} v${contract.source.specVersion}`
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []
}

function candidates(contract: DwContract, spec: RequirementSpec, domain: string): WritebackUnit[] {
  const units: WritebackUnit[] = []

  // contract.writebackPlan 里的显式候选（含人工/LLM 误加的 Metric 等）也必须过白名单
  for (const raw of contract.writebackPlan ?? []) {
    if (!raw || typeof raw !== "object") continue
    const record = raw as JsonObject
    const assetId = typeof record.assetId === "string" ? record.assetId : ""
    const entityType = typeof record.entityType === "string" ? record.entityType : ""
    if (!assetId || !entityType) continue
    const content = (record.content && typeof record.content === "object" ? record.content : {}) as JsonObject
    const payload = (content.payload && typeof content.payload === "object" ? content.payload : record.payload ?? {}) as JsonObject
    const relations = (content.relations && typeof content.relations === "object"
      ? content.relations
      : record.relations ?? {}) as Record<string, string[]>
    units.push({
      assetId,
      entityType,
      action: "create-draft",
      ruleId: typeof record.ruleId === "string" ? record.ruleId : undefined,
      sourceReqRefs: stringArray(record.sourceReqRefs),
      approvalRequired: true,
      content: { payload, relations },
      contentHash: hashValue({ payload, relations }),
      expectedContentHash: null,
    })
  }

  for (const table of contract.targetTables.filter((item) => item.status === "proposed")) {
    units.push(
      unit({
        assetId: table.tableId,
        entityType: "SourceEntity",
        sourceReqRefs: table.reqRefs,
        payload: { name: table.name, layerCode: table.layer, description: tableDescription(contract, table.name, table.layer) },
        relations: {
          hasField: table.columns.map((column) => `${table.tableId}/${column.name}`),
          belongsToBusinessDomain: [`domain:${domain}`],
        },
      }),
    )
    for (const column of table.columns) {
      units.push(
        unit({
          assetId: `${table.tableId}/${column.name}`,
          entityType: "SourceField",
          sourceReqRefs: table.reqRefs,
          payload: {
            name: column.name,
            dataType: column.type,
            nullable: column.nullable,
            description: column.comment ?? column.name,
            ordinal: column.ordinal ?? table.columns.indexOf(column) + 1,
          },
        }),
      )
    }
  }

  for (const task of contract.tasks) {
    units.push(
      unit({
        assetId: task.assetId,
        entityType: "DataTask",
        sourceReqRefs: task.reqRefs,
        payload: {
          jobName: task.jobName,
          namespace: task.namespace,
          taskType: task.taskType,
          codeUri: task.codePath,
          demandKey: contract.contractId,
          description: `${contract.scope.businessName}-${task.jobName}；契约 ${contract.contractId} v${contract.contractVersion}`,
        },
        relations: { reads: task.reads, writes: task.writes, dependsOn: task.dependsOn },
      }),
    )
  }

  for (const edge of contract.lineage) {
    const assetId = `lineage:sha1:${shortHash(`${edge.upstream}|${edge.downstream}|${edge.id}`)}`
    units.push(
      unit({
        assetId,
        entityType: "LineageEdge",
        sourceReqRefs: edge.reqRefs,
        payload: {
          lineageCode: edge.id,
          lineageType: edge.lineageType,
          lineageSource: edge.lineageSource,
          lineageConfidence: edge.lineageConfidence,
          description: `${physicalTable(contract, edge.upstream)} → ${physicalTable(contract, edge.downstream)}`,
        },
        relations: {
          upstreamTable: [edge.upstream],
          downstreamTable: [edge.downstream],
          producedBy: [edge.producedBy],
        },
      }),
    )
  }

  for (const object of contract.deliveryObjects) {
    const metricAssets = object.metrics
      .map((ref) => contract.metricBindings.find((binding) => binding.reqRef === ref)?.assetId)
      .filter((value): value is string => Boolean(value))
    units.push(
      unit({
        assetId: object.assetId,
        entityType: "DeliveryObject",
        sourceReqRefs: [object.reqRef, ...object.metrics],
        payload: { name: object.name, layerCode: object.layerCode },
        relations: {
          materializes: metricAssets,
          deliveredTable: object.deliveredTable ? [object.deliveredTable] : [],
        },
      }),
    )
  }

  for (const binding of contract.qualityBindings) {
    const assetId = binding.assetId ?? binding.proposedId ?? `quality:${contract.scope.targetDatabase}/${slug(binding.ruleId)}`
    units.push(
      unit({
        assetId,
        entityType: "QualityRule",
        ruleId: binding.ruleId,
        sourceReqRefs: [binding.reqRef],
        payload: {
          ruleType: binding.ruleType,
          remediation: binding.severity === "P0" ? "block" : "warn",
          description: `实现 ${binding.ruleId}；任务 ${binding.implementation.task ?? "-"}`,
        },
        relations: { on: binding.targets },
      }),
    )
  }

  for (const binding of contract.cleaningBindings) {
    const sourceName = binding.target.table.split("/").pop() ?? "table"
    const versionId =
      binding.assetId ??
      binding.proposedId ??
      `cleaning:${contract.scope.targetDatabase}/${slug(sourceName)}/${slug(binding.reqRef)}/v1`
    const ruleId = `${versionId}/${slug(binding.action)}`
    units.push(
      unit({
        assetId: versionId,
        entityType: "CleaningVersion",
        ruleId: binding.ruleId,
        sourceReqRefs: [binding.reqRef],
        payload: {
          sourceTable: binding.target.table,
          rulesetCode: slug(binding.reqRef).toUpperCase(),
          cleaningVersion: 1,
          specDigest: contract.source.specHash,
          scope: "field",
          materialization: binding.execution.materialized ? "materialized" : "logical",
          status: "draft",
          outputTable: binding.execution.outputTable ?? binding.target.table,
          jobRef: binding.execution.task ?? "",
          replaySafe: binding.idempotency === "idempotent",
        },
        relations: {
          appliesToField: binding.target.fields.map((field) => `${binding.target.table}/${field}`),
          hasRule: [ruleId],
        },
      }),
    )
    units.push(
      unit({
        assetId: ruleId,
        entityType: "CleaningRule",
        ruleId: binding.ruleId,
        sourceReqRefs: [binding.reqRef],
        payload: {
          ruleCode: `${slug(binding.reqRef).toUpperCase()}_${slug(binding.action).toUpperCase()}`,
          action: binding.action,
          phase: binding.phase,
          executionOrder: 1,
          idempotency: binding.idempotency,
          status: "draft",
          target: binding.target.table,
          params: binding.params,
        },
        relations: { targetsField: binding.target.fields.map((field) => `${binding.target.table}/${field}`) },
      }),
    )
  }

  for (const gap of contract.gaps) {
    const question = typeof gap.message === "string" ? gap.message : "设计缺口待确认"
    units.push(
      unit({
        assetId: `question:${contract.scope.targetDatabase}/${slug(gap.ref ?? gap.code)}`,
        entityType: "OpenQuestion",
        ruleId: gap.ref && /^S-\d+$/.test(gap.ref) ? gap.ref : undefined,
        sourceReqRefs: gap.ref ? [gap.ref] : [],
        payload: {
          question,
          category: gap.source === "design" ? "design" : "scope",
          blocking: gap.blocking === true,
          status: "open",
        },
      }),
    )
  }

  // spec 的 S-n 待确认问题：必须带 ruleId=S-n，published 时只读绑定
  for (const raw of Array.isArray(spec.openQuestions) ? spec.openQuestions : []) {
    const record = raw as JsonObject
    const ref = typeof record.id === "string" ? record.id : ""
    if (!/^S-\d+$/.test(ref)) continue
    const assetId = typeof record.assetId === "string"
      ? record.assetId
      : typeof record.proposedId === "string"
        ? record.proposedId
        : `question:${contract.scope.targetDatabase}/${slug(ref)}`
    units.push(
      unit({
        assetId,
        entityType: "OpenQuestion",
        ruleId: ref,
        sourceReqRefs: [ref],
        payload: {
          question: typeof record.question === "string" ? record.question : ref,
          category: typeof record.category === "string" ? record.category : "scope",
          blocking: record.blocking === true,
          status: "open",
        },
      }),
    )
  }

  return dedupeUnits(units)
}

/** 实体类型分类：deny 的类型永不进入写回单元。 */
export function classifyEntityType(entityType: string): "machine-commit" | "draft" | "deny" {
  if (MACHINE_COMMIT_TYPES.has(entityType)) return "machine-commit"
  if ((ALLOWED_WRITEBACK_TYPES as readonly string[]).includes(entityType)) return "draft"
  return "deny"
}

function dedupeUnits(units: WritebackUnit[]): WritebackUnit[] {
  const byId = new Map<string, WritebackUnit>()
  for (const unit of units) byId.set(unit.assetId, unit)
  return [...byId.values()]
}

function proposalStatusOf(proposals: HandoffProposal[] | undefined): Map<string, HandoffProposal> {
  return new Map((proposals ?? []).map((proposal) => [proposal.reqRef, proposal]))
}

/** 构建 manifest（W0–W4 预检只读，不写资产）。 */
export function buildWritebackPlan(input: {
  contract: DwContract
  spec: RequirementSpec
  proposals?: HandoffProposal[]
  options?: PlanOptions
}): { manifest: WritebackManifest; blockers: DwIssue[] } {
  const { contract, spec } = input
  const options = input.options ?? {}
  const mode = options.mode ?? "mixed"
  const domain = options.domain ?? contract.scope.domainCodes[0] ?? contract.scope.businessName
  const published = options.publishedAssets ?? {}
  const proposalMap = proposalStatusOf(input.proposals)
  const units: WritebackUnit[] = []
  const excluded: WritebackManifest["excluded"] = []
  const issues: DwIssue[] = []

  for (const candidate of candidates(contract, spec, domain)) {
    const unit = { ...candidate }
    if (!ALLOWED_WRITEBACK_TYPES.includes(unit.entityType as (typeof ALLOWED_WRITEBACK_TYPES)[number])) {
      excluded.push({
        assetId: unit.assetId,
        entityType: unit.entityType,
        reason: `实体类型 ${unit.entityType} 禁止由 dw-dev 写回`,
        code: DW_ERROR.WRITEBACK_DENIED,
        ruleId: unit.ruleId,
      })
      continue
    }

    // C/Q/S 必须绑定 ruleId 并读取 handoff proposals
    if (unit.entityType === "QualityRule" || unit.entityType === "CleaningVersion" || unit.entityType === "CleaningRule") {
      if (!unit.ruleId || !/^[CQ]-\d+$/.test(unit.ruleId)) {
        issues.push(blocker(DW_ERROR.RULEID_UNBOUND, `写回单元 ${unit.assetId} 缺少合法 ruleId`, unit.ruleId))
        continue
      }
      const proposal = proposalMap.get(unit.ruleId)
      if (!proposal) {
        issues.push(blocker(DW_ERROR.HANDOFF_PROPOSALS_GAP, `handoff.proposals[] 缺少 ${unit.ruleId}`, unit.ruleId))
        continue
      }
      if (proposal.status === "published") {
        excluded.push({
          assetId: proposal.assetId ?? unit.assetId,
          entityType: unit.entityType,
          reason: `proposals[]=published，只读绑定 ${proposal.assetId ?? proposal.proposedId}`,
          code: "E_WRITEBACK_BIND_ONLY",
          ruleId: unit.ruleId,
        })
        continue
      }
      if (proposal.status === "pushed" || proposal.status === "approval-pending") {
        excluded.push({
          assetId: proposal.proposedId || unit.assetId,
          entityType: unit.entityType,
          reason: `proposals[]=${proposal.status}，等待平台发布，不重复 draft`,
          code: "E_WRITEBACK_DEFERRED",
          ruleId: unit.ruleId,
          pendingApproval: true,
        })
        continue
      }
      if (
        unit.entityType !== "CleaningRule" &&
        proposal.proposedId &&
        proposal.proposedId !== unit.assetId
      ) {
        issues.push(
          blocker(DW_ERROR.WRITEBACK_CONFLICT, `proposals[${unit.ruleId}].proposedId 与写回单元不一致`, unit.ruleId),
        )
        continue
      }
    }

    if (unit.entityType === "OpenQuestion" && unit.ruleId && /^S-\d+$/.test(unit.ruleId)) {
      const proposal = proposalMap.get(unit.ruleId)
      if (proposal?.status === "published") {
        excluded.push({
          assetId: proposal.assetId ?? unit.assetId,
          entityType: "OpenQuestion",
          reason: "proposals[]=published，只读绑定",
          code: "E_WRITEBACK_BIND_ONLY",
          ruleId: unit.ruleId,
        })
        continue
      }
      if (proposal?.status === "pushed" || proposal?.status === "approval-pending") {
        excluded.push({
          assetId: proposal.proposedId || unit.assetId,
          entityType: "OpenQuestion",
          reason: `proposals[]=${proposal.status}，等待平台发布`,
          code: "E_WRITEBACK_DEFERRED",
          ruleId: unit.ruleId,
          pendingApproval: true,
        })
        continue
      }
    }

    // 模式：drafts 模式全部 draft；machine-commit 模式只允许白名单
    if (mode === "drafts" && MACHINE_COMMIT_TYPES.has(unit.entityType)) unit.action = "create-draft"
    if (mode === "machine-commit" && !MACHINE_COMMIT_TYPES.has(unit.entityType)) {
      excluded.push({
        assetId: unit.assetId,
        entityType: unit.entityType,
        reason: "machine-commit 模式只允许 DataTask/LineageEdge",
        code: DW_ERROR.WRITEBACK_DENIED,
      })
      continue
    }

    // 幂等 / 冲突
    const existing = published[unit.assetId]
    if (existing) {
      if (existing.contentHash && existing.contentHash === unit.contentHash) {
        unit.action = "skip"
      } else if (MACHINE_COMMIT_TYPES.has(unit.entityType)) {
        if (!existing.assetVersion) {
          issues.push(
            blocker(DW_ERROR.WRITEBACK_CONFLICT, `更新 ${unit.assetId} 需要当前 assetVersion 做 CAS`, unit.assetId),
          )
          continue
        }
        unit.action = "machine-commit"
        unit.expectedContentHash = existing.contentHash ?? null
        unit.assetVersion = existing.assetVersion
      } else {
        issues.push(
          blocker(DW_ERROR.WRITEBACK_CONFLICT, `已发布资产 ${unit.assetId} 内容不同，语义资产不允许原地覆盖`, unit.assetId, {
            current: existing.contentHash ?? null,
            planned: unit.contentHash,
          }),
        )
        continue
      }
    }

    units.push(unit)
  }

  // W1 词表/形状
  for (const unit of units) {
    if (unit.action === "skip") continue
    const required = REQUIRED_PAYLOAD[unit.entityType] ?? []
    const missing = required.filter((key) => !(key in unit.content.payload))
    if (missing.length) {
      issues.push(blocker(DW_ERROR.WRITEBACK_SCHEMA, `${unit.entityType} 缺少必填 payload：${missing.join("、")}`, unit.assetId))
    }
  }

  // W2 引用闭合
  const known = new Set<string>([
    ...units.map((unit) => unit.assetId),
    ...Object.keys(published),
    ...contract.targetTables.map((table) => table.tableId),
    ...contract.targetTables.flatMap((table) => table.columns.map((column) => `${table.tableId}/${column.name}`)),
    ...contract.tasks.map((task) => task.taskId),
    ...contract.tasks.map((task) => task.assetId),
    ...contract.sourceBindings.flatMap((binding) => binding.sourceTables),
    ...contract.sourceBindings.flatMap((binding) => binding.fields),
    ...contract.metricBindings.map((binding) => binding.assetId),
    ...contract.metricBindings.map((binding) => binding.reqRef),
    ...contract.deliveryObjects.map((object) => object.reqRef),
    ...contract.qualityBindings.map((binding) => binding.reqRef),
    ...contract.cleaningBindings.map((binding) => binding.reqRef),
    ...contract.scope.domainCodes.map((code) => `domain:${code}`),
  ])
  for (const unit of units) {
    if (unit.action === "skip") continue
    for (const [relation, targets] of Object.entries(unit.content.relations)) {
      for (const target of targets) {
        if (target && !known.has(target) && !target.startsWith("domain:")) {
          issues.push(
            blocker(DW_ERROR.WRITEBACK_RELATION, `${unit.assetId} 的 ${relation} 指向悬空引用：${target}`, unit.assetId),
          )
        }
      }
    }
  }

  // W3 语义闭合
  for (const join of contract.joins) {
    if (join.status !== "RESOLVED") {
      issues.push(blocker(DW_ERROR.WRITEBACK_SEMANTIC, `join ${join.id} 未解析，禁止写回跨表实现`, join.id))
    }
  }
  for (const gap of contract.gaps) {
    if (gap.blocking) issues.push(blocker(DW_ERROR.WRITEBACK_SEMANTIC, `阻断缺口：${gap.message}`, gap.ref))
  }

  const schemaFail = issues.some((issue) => issue.code === DW_ERROR.WRITEBACK_SCHEMA)
  const relationFail = issues.some((issue) => issue.code === DW_ERROR.WRITEBACK_RELATION)
  const semanticFail = issues.some((issue) => issue.code === DW_ERROR.WRITEBACK_SEMANTIC)
  const conflictFail = issues.some((issue) => issue.code === DW_ERROR.WRITEBACK_CONFLICT)
  const blockers = issues.filter((issue) => issue.severity === "blocker")

  const scopeTypes = options.scope && options.scope !== "all" ? new Set(SCOPE_TYPES[options.scope] ?? []) : null
  const scopedUnits = scopeTypes ? units.filter((unit) => scopeTypes.has(unit.entityType)) : units
  const scopedExcluded = scopeTypes ? excluded.filter((item) => scopeTypes.has(item.entityType)) : excluded
  const manifest: WritebackManifest = {
    schemaVersion: WRITEBACK_MANIFEST_SCHEMA,
    batchId: options.batchId ?? `WB-${timestamp()}-${crypto.randomBytes(2).toString("hex")}`,
    contractId: contract.contractId,
    contractHash: contract.trace.contractHash ?? "",
    mode,
    units: scopedUnits,
    excluded: scopedExcluded,
    precheck: {
      schema: schemaFail ? "fail" : "pass",
      relations: relationFail ? "fail" : "pass",
      semantic: semanticFail ? "fail" : "pass",
      conflict: conflictFail ? "fail" : "pass",
      issues,
    },
    blockers,
    createdAt: new Date().toISOString(),
  }
  return { manifest, blockers }
}

// ── 执行 ─────────────────────────────────────────────────────────────────

export type WritebackClient = {
  createDraft(unit: WritebackUnit): Promise<{ assetVersion?: number | null; contentHash?: string | null }>
  updateDraft(unit: WritebackUnit): Promise<{ assetVersion?: number | null; contentHash?: string | null }>
  commitMachine(unit: WritebackUnit): Promise<{ assetVersion?: number | null; contentHash?: string | null }>
  discardDraft(assetId: string): Promise<void>
}

export type ExecuteInput = {
  manifest: WritebackManifest
  contract: DwContract
  client: WritebackClient
  confirm: boolean
}

export type ExecuteResult = { ok: boolean; code?: string; receipt: WritebackReceipt }

function emptyReceipt(manifest: WritebackManifest): WritebackReceipt {
  return {
    schemaVersion: WRITEBACK_RECEIPT_SCHEMA,
    batchId: manifest.batchId,
    contractId: manifest.contractId,
    contractHash: manifest.contractHash,
    mode: manifest.mode,
    units: [],
    summary: { drafted: 0, committed: 0, skipped: 0, denied: 0, failed: 0, pendingApproval: 0 },
    precheck: manifest.precheck,
    rollback: { discardDrafts: [], restore: [] },
    createdAt: new Date().toISOString(),
  }
}

/**
 * 执行写回。W0–W4 未通过时一个资产都不写；失败时回滚本批新建 draft，
 * machine commit 已发生的只在回执记录，由人工决定后续版本修正（agent 不删除）。
 */
export async function executeWriteback(input: ExecuteInput): Promise<ExecuteResult> {
  const receipt = emptyReceipt(input.manifest)
  if (input.confirm !== true) {
    return { ok: false, code: "E_WRITEBACK_CONFIRM_REQUIRED", receipt }
  }
  if (input.contract.trace.contractHash !== input.manifest.contractHash) {
    return { ok: false, code: DW_ERROR.WRITEBACK_CONFLICT, receipt }
  }
  if (hasBlockers(input.manifest.blockers) || Object.values(input.manifest.precheck).some((value) => value === "fail")) {
    const code = input.manifest.blockers[0]?.code ?? DW_ERROR.WRITEBACK_PRECHECK
    return { ok: false, code, receipt }
  }

  const created: string[] = []
  const units: WritebackReceiptUnit[] = []
  try {
    for (const unit of input.manifest.units) {
      if (unit.action === "skip") {
        units.push({ assetId: unit.assetId, entityType: unit.entityType, action: "skip", status: "skipped", contentHash: unit.contentHash })
        continue
      }
      if (unit.action === "bind-only" || unit.action === "defer") {
        units.push({ assetId: unit.assetId, entityType: unit.entityType, action: unit.action, status: "pending-approval", contentHash: unit.contentHash })
        continue
      }
      if (unit.action === "deny") {
        units.push({ assetId: unit.assetId, entityType: unit.entityType, action: "deny", status: "failed", code: DW_ERROR.WRITEBACK_DENIED })
        continue
      }
      if (unit.action === "create-draft" || unit.action === "update-draft") {
        const result =
          unit.action === "create-draft"
            ? await input.client.createDraft(unit)
            : await input.client.updateDraft(unit)
        created.push(unit.assetId)
        units.push({
          assetId: unit.assetId,
          entityType: unit.entityType,
          action: unit.action,
          status: "drafted",
          assetVersion: result.assetVersion ?? null,
          contentHash: result.contentHash ?? unit.contentHash,
        })
        continue
      }
      if (unit.action === "machine-commit") {
        const result = await input.client.commitMachine(unit)
        units.push({
          assetId: unit.assetId,
          entityType: unit.entityType,
          action: "machine-commit",
          status: "committed",
          assetVersion: result.assetVersion ?? null,
          contentHash: result.contentHash ?? unit.contentHash,
        })
        continue
      }
      units.push({ assetId: unit.assetId, entityType: unit.entityType, action: unit.action, status: "failed", code: "E_WRITEBACK_UNKNOWN_ACTION" })
    }
  } catch (error) {
    // 整批回滚：只丢弃本批新建的 draft，已 commit/已发布资产不删除。
    const discard: string[] = []
    for (const assetId of [...created].reverse()) {
      try {
        await input.client.discardDraft(assetId)
        discard.push(assetId)
        const entry = units.find((item) => item.assetId === assetId)
        if (entry) entry.status = "rolled-back"
      } catch {
        /* 回滚失败也要在回执记录 */
      }
    }
    receipt.units = units
    receipt.rollback.discardDrafts = discard
    receipt.units.push({
      assetId: "batch",
      entityType: "batch",
      action: "deny",
      status: "failed",
      code: DW_ERROR.WRITEBACK_PARTIAL,
      message: error instanceof Error ? error.message : String(error),
    })
    receipt.summary = summarize(units, input.manifest.excluded)
    return { ok: false, code: DW_ERROR.WRITEBACK_PARTIAL, receipt }
  }

  receipt.units = units
  receipt.summary = summarize(units, input.manifest.excluded)
  return { ok: true, receipt }
}

function summarize(
  units: WritebackReceiptUnit[],
  excluded: WritebackManifest["excluded"],
): WritebackReceipt["summary"] {
  return {
    drafted: units.filter((unit) => unit.status === "drafted").length,
    committed: units.filter((unit) => unit.status === "committed").length,
    skipped: units.filter((unit) => unit.status === "skipped").length,
    denied: excluded.filter((item) => item.code === DW_ERROR.WRITEBACK_DENIED).length,
    failed: units.filter((unit) => unit.status === "failed").length,
    pendingApproval: excluded.filter((item) => item.pendingApproval).length,
  }
}
