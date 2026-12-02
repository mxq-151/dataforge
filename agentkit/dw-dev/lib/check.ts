/**
 * G5：需求 ↔ 设计 ↔ 代码 ↔ 本体 四向一致性校验。
 *
 * 只做受控校验：覆盖度/引用/DDL 反解析/代码反解析/规则是否被实现。
 * 不声称证明业务逻辑正确；手工 RDD/ProcessFunction 只能转人工评审。
 */
import { DW_ERROR, blocker, hasBlockers, warning, type DwIssue } from "./errors"
import { coverageOf, validateContract, verifyContractHash } from "./contract"
import { compareDdl } from "./ddl"
import { compareCode } from "./codegen"
import { proposalItems } from "./spec"
import type { CoverageSummary, DwContract, HandoffProposal, RequirementSpec } from "./types"

export type CheckInput = {
  contract: DwContract
  spec: RequirementSpec
  ddlFiles?: Array<{ tableId: string; content: string }>
  codeFiles?: Array<{ taskId: string; content: string }>
  proposals?: HandoffProposal[]
  ontologyIssues?: DwIssue[]
  strict?: boolean
}

export type CheckResult = {
  pass: boolean
  blockers: DwIssue[]
  warnings: DwIssue[]
  checks: {
    contract: number
    ddl: number
    code: number
    ontology: number
    coverage: CoverageSummary
  }
  issues: DwIssue[]
}

const DDL_HEADERS = ["契约", "契约哈希", "需求", "需求条目", "产出表"]

function checkDdlHeader(files: Array<{ tableId: string; content: string }>): DwIssue[] {
  const issues: DwIssue[] = []
  for (const file of files) {
    const head = file.content.split(/\r?\n/).slice(0, 20).join("\n")
    for (const key of DDL_HEADERS) {
      if (!new RegExp(`@${key}\\s`).test(head)) {
        issues.push(blocker(DW_ERROR.DDL_DRIFT, `DDL 头缺少 @${key}`, file.tableId))
      }
    }
  }
  return issues
}

export function runChecks(input: CheckInput): CheckResult {
  const { contract, spec } = input
  const issues: DwIssue[] = []

  // 1. contract schema / 覆盖度 / 引用 / ruleId
  const validated = validateContract(contract, spec)
  issues.push(...validated.issues)

  // 2. handoff.proposals[] 必须覆盖 C/Q/S（缺失即阻断）
  if (input.proposals) {
    const refs = new Set(input.proposals.map((proposal) => proposal.reqRef))
    for (const item of proposalItems(spec)) {
      if (!refs.has(item.ref)) {
        issues.push(blocker(DW_ERROR.HANDOFF_PROPOSALS_GAP, `handoff.proposals[] 未覆盖 ${item.ref}`, item.ref))
      }
    }
    for (const binding of [...contract.cleaningBindings, ...contract.qualityBindings]) {
      if (!refs.has(binding.ruleId)) {
        issues.push(blocker(DW_ERROR.HANDOFF_PROPOSALS_GAP, `ruleId ${binding.ruleId} 不在 handoff.proposals[]`, binding.ruleId))
      }
    }
  }

  // 3. 冻结与哈希
  if (contract.status !== "frozen") {
    issues.push(blocker(DW_ERROR.CONTRACT_FROZEN_EDIT, `contract 未冻结（status=${contract.status}）`))
  } else if (!verifyContractHash(contract)) {
    issues.push(blocker(DW_ERROR.CONTRACT_FROZEN_EDIT, "contractHash 校验失败：冻结后被修改"))
  }

  // 4. DDL 反向解析
  const ddlFiles = input.ddlFiles ?? []
  if (ddlFiles.length) {
    issues.push(...checkDdlHeader(ddlFiles))
    issues.push(...compareDdl(contract, ddlFiles))
  }
  const proposed = contract.targetTables.filter((table) => table.status === "proposed")
  if (proposed.length && !ddlFiles.length) {
    issues.push(blocker(DW_ERROR.DDL_DRIFT, "存在 proposed 表但没有任何 DDL 产物"))
  }
  for (const table of proposed) {
    if (ddlFiles.length && !ddlFiles.some((file) => file.tableId === table.tableId)) {
      issues.push(blocker(DW_ERROR.DDL_DRIFT, `表 ${table.name} 缺少 DDL`, table.tableId))
    }
  }

  // 5. 代码反向解析
  const codeFiles = input.codeFiles ?? []
  const parseableTasks = contract.tasks.filter((task) => task.taskType === "SPARK_SQL" || task.taskType === "PYSPARK")
  if (parseableTasks.length && !codeFiles.length) {
    issues.push(blocker(DW_ERROR.CODE_DRIFT, "存在可解析任务但没有任何代码产物"))
  }
  if (codeFiles.length) issues.push(...compareCode(contract, codeFiles))
  for (const task of contract.tasks) {
    if (task.taskType !== "SPARK_SQL" && task.taskType !== "PYSPARK") {
      issues.push(warning("E_CODE_UNPARSEABLE", `任务 ${task.taskId}（${task.taskType}）无法自动反解析，必须人工评审`, task.taskId))
    }
  }

  // 6. 规则实现：C/Q 必须在任务/列/血缘中有落点
  for (const binding of contract.cleaningBindings) {
    if (!binding.execution.task) {
      issues.push(blocker(DW_ERROR.RULEID_UNBOUND, `清洗 ${binding.ruleId} 没有执行任务`, binding.ruleId))
    }
  }
  for (const binding of contract.qualityBindings) {
    if (!binding.implementation.task) {
      issues.push(blocker(DW_ERROR.RULEID_UNBOUND, `质检 ${binding.ruleId} 没有执行任务`, binding.ruleId))
    }
  }

  // 7. 本体引用（由调用方注入，例如 join RESOLVED / domain-range）
  issues.push(...(input.ontologyIssues ?? []))

  const merged = dedupeIssues(issues)
  const blockers = merged.filter((issue) => issue.severity === "blocker")
  const warnings = merged.filter((issue) => issue.severity === "warning")
  return {
    pass: !hasBlockers(merged),
    blockers,
    warnings,
    checks: {
      contract: validated.issues.length,
      ddl: ddlFiles.length,
      code: codeFiles.length,
      ontology: (input.ontologyIssues ?? []).length,
      coverage: coverageOf(spec, contract),
    },
    issues: merged,
  }
}

function dedupeIssues(issues: DwIssue[]): DwIssue[] {
  const seen = new Set<string>()
  return issues.filter((issue) => {
    const key = `${issue.code}|${issue.ref ?? ""}|${issue.message}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}
