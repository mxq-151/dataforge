/** G7：生成 handoff v1（下游/审计入口）；只读发布预检，不 publish。 */
import { DW_HANDOFF_VERSION } from "./constants"
import { coverageOf } from "./contract"
import type { DwContract, DwRunState, RequirementSpec } from "./types"

export type DeliverablePaths = {
  designDoc: string
  ddl: string[]
  code: string[]
  tests: string[]
}

export type FinalizeInput = {
  contract: DwContract
  spec: RequirementSpec
  run: DwRunState
  deliverables: DeliverablePaths
  writeback?: {
    mode: string
    manifestPath: string
    receiptPath: string
    pendingApproval: number
  }
}

export function buildDwHandoff(input: FinalizeInput): Record<string, unknown> {
  const coverage = coverageOf(input.spec, input.contract)
  return {
    version: DW_HANDOFF_VERSION,
    kit: "dw-dev",
    runId: input.run.runId,
    status: "final",
    sourceHandoffId: input.run.handoffId,
    contractPath: input.run.contractPath ?? "",
    contractHash: input.contract.trace.contractHash ?? "",
    deliverables: {
      designDoc: input.deliverables.designDoc,
      ddl: input.deliverables.ddl,
      code: input.deliverables.code,
      tests: input.deliverables.tests,
    },
    coverage: {
      reqItems: coverage.reqItems,
      bound: coverage.bound,
      targetTables: coverage.targetTables,
      tasks: coverage.tasks,
      lineageEdges: coverage.lineageEdges,
      deliveryObjects: coverage.deliveryObjects,
    },
    writeback: input.writeback ?? {
      mode: "none",
      manifestPath: "",
      receiptPath: "",
      pendingApproval: 0,
    },
    readiness: {
      qa: input.run.blockers.length ? "blocked" : "ready",
      blockers: input.run.blockers,
    },
  }
}
