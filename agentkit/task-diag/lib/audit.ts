/**
 * 上游追溯结果与「证据充分性复核」的确定性规则（纯函数，可单测）。
 *
 * 复核器不是第二个诊断专家：它只回答「当前 findings 能否支撑这个类别」，
 * 不修改 verdict、不补充事实。规则全部来自这次真实误判：
 * - UPSTREAM 结论必须能指到某个上游任务实例（taskInstanceId / jobName + 状态）；
 * - 只有 validator 侧 offset 快照、没有生产端任务状态时，最多是 L3，且必须列出缺口；
 * - 数据缺失类结论不能落在 CODE / ENV / CONFIG；
 * - 单快照不得得出「生产已停止」。
 */
import type { Finding, Gap } from "./schema"
import { offsetGrowth, type GateContext } from "./gate"

export type UpstreamJob = {
  jobName: string
  namespace?: string
  state?: string
  taskInstanceId?: string
  workflowInstanceId?: string
  workflowName?: string
  lastRunAt?: string
  startedAt?: string
  endedAt?: string
  durationMs?: number
  hop?: number
  type?: string
  errorMessage?: string
  errorClass?: string
}

export type UpstreamResult = {
  runId: string
  generatedAt: string
  /** resolved：拿到上游任务实例/状态；backend_missing：服务端无血缘/实例接口；unresolved：接口可用但没找到。 */
  status: "resolved" | "backend_missing" | "unresolved"
  dataset?: { type: "hive_table" | "kafka_topic" | "jfs_path" | "unknown"; name: string; partition?: string }
  producers: UpstreamJob[]
  gaps: Gap[]
  evidence: string[]
}

export type AuditIssue = {
  code: string
  severity: "fail" | "warn"
  message: string
}

export type AuditResult = {
  pass: boolean
  issues: AuditIssue[]
}

const PRODUCER_REF_RE = /(taskInstanceId|workflowInstanceId|实例)\s*[=:#]?\s*\d+/i
const JOB_REF_RE = /job\s*=\s*[\w./-]+/i

function textOf(finding: Finding): string {
  return [
    finding.verdict.rootCause ?? "",
    ...finding.evidence.map((item) => `${item.quote ?? ""} ${item.locator ?? ""}`),
  ].join("\n")
}

/**
 * 复核 findings。ctx.gate 来自校验器日志解析；ctx.upstream 来自 diag-trace-upstream。
 * 返回 pass=false 时，编排器必须让引擎 agent 重做一次（最多一次），不能直接落报告。
 */
export function auditFindings(input: {
  finding: Finding
  gate: GateContext | null
  upstream: UpstreamResult | null
}): AuditResult {
  const { finding, gate, upstream } = input
  const issues: AuditIssue[] = []
  const text = textOf(finding)
  const category = finding.verdict.category

  if (category !== "UNRESOLVED" && finding.evidence.length === 0) {
    issues.push({
      code: "NO_EVIDENCE",
      severity: "fail",
      message: "结论非 UNRESOLVED 但 evidence 为空：至少给一条可定位的证据。",
    })
  }

  // UPSTREAM 结论必须落到一个具体的上游生产任务/实例。
  if (category === "UPSTREAM") {
    const resolvedProducers = upstream?.status === "resolved" ? upstream.producers : []
    const pointsToProducer =
      PRODUCER_REF_RE.test(text)
      || JOB_REF_RE.test(text)
      || resolvedProducers.some(
        (item) =>
          (item.jobName ? text.includes(item.jobName) : false)
          || (item.taskInstanceId ? text.includes(item.taskInstanceId) : false)
          || (item.workflowInstanceId ? text.includes(item.workflowInstanceId) : false)
          || (item.errorClass ? text.includes(item.errorClass) : false),
      )
    if (!pointsToProducer) {
      issues.push({
        code: "UPSTREAM_WITHOUT_PRODUCER",
        severity: "fail",
        message:
          "UPSTREAM 结论没有指到任何上游任务实例（taskInstanceId / jobName + 状态）。"
          + "“上游停止产出”只是现象，必须追到生产任务本身。",
      })
    }
    if (!upstream || upstream.status !== "resolved") {
      issues.push({
        code: "UPSTREAM_NOT_TRACED",
        severity: "fail",
        message:
          "未取得上游生产任务实例/状态（diag-trace-upstream 未 resolved）。"
          + "不得把 UPSTREAM 作为最终根因，只能作为待验证方向并列出缺口。",
      })
    } else {
      const failed = upstream.producers.find((item) => /FAIL|ERROR|KILLED/i.test(item.state ?? ""))
      if (failed) {
        const root = finding.verdict.rootCause ?? ""
        const citesFailure = /FAIL|失败|异常|exit\s*[1-9]/i.test(root)
        const citesInstance = failed.taskInstanceId ? root.includes(failed.taskInstanceId) : false
        const cited =
          (failed.jobName ? root.includes(failed.jobName) : false)
          || (failed.errorClass ? root.includes(failed.errorClass) : false)
          || (citesInstance && citesFailure)
        if (!cited) {
          issues.push({
            code: "UPSTREAM_FAILURE_NOT_CITED",
            severity: "fail",
            message:
              `上游任务 ${failed.jobName ?? "(未知)"} 状态为 ${failed.state}，`
              + "但根因没有引用它的实例/异常类，等于没有解释“为什么停止”。",
          })
        }
        if (failed.errorClass && finding.verdict.level !== "L1") {
          issues.push({
            code: "UPSTREAM_LEVEL_BELOW_EVIDENCE",
            severity: "warn",
            message:
              `已拿到生产任务异常类 ${failed.errorClass}，具备 L1 条件；当前级别为 ${finding.verdict.level}，`
              + "确认是否缺少行号或首个业务栈帧。",
          })
        }
      }
      const running = upstream.producers.find((item) => /RUNNING|SUBMITTED/i.test(item.state ?? ""))
      if (running && !failed) {
        issues.push({
          code: "UPSTREAM_STILL_RUNNING",
          severity: "warn",
          message: `上游任务 ${running.jobName ?? "(未知)"} 仍为 ${running.state}；不能断言“生产已停止”。`,
        })
      }
    }
  }

  // 数据缺失类结论：分区不存在时不能归为代码/环境/配置。
  if (gate?.partitionExists === false && ["CODE", "ENV", "CONFIG", "RESOURCE"].includes(category)) {
    issues.push({
      code: "MISSING_PARTITION_WRONG_CATEGORY",
      severity: "fail",
      message: `分区不存在（${gate.partition ?? "未知分区"}）不能归因为 ${category}；应先判断数据是否被生产。`,
    })
  }

  // 单快照不能得出生产停止。
  if (gate && gate.snapshots.length === 1) {
    issues.push({
      code: "OFFSET_SINGLE_SNAPSHOT",
      severity: "warn",
      message: "只有 1 个 offset 快照，不能判断 produced_total 是否增长；需要至少 2 个不同时刻的快照。",
    })
  }

  // 有生产停止信号却仍归为 DATA/CODE，需要显式反证。
  if (gate) {
    const growth = offsetGrowth(gate.snapshots)
    if (growth.stalled === true && category !== "UPSTREAM") {
      issues.push({
        code: "DATA_WITH_STALLED_PRODUCER",
        severity: "warn",
        message:
          `窗口内 produced_total 与 end offsets 零增长（${growth.windowSeconds ?? "?"}s），`
          + `但结论类别是 ${category}；需要解释为何不是上游停止。`,
      })
    }
    if (growth.stalled === null && category === "UPSTREAM" && gate.snapshots.length < 2) {
      const hasFailedProducer =
        upstream?.status === "resolved"
        && upstream.producers.some((item) => /FAIL|ERROR|KILLED/i.test(item.state ?? ""))
      // 生产任务自身的 FAILED 状态是独立且更强的证据，可以替代第二个 offset 快照；
      // 只有在「没有生产任务证据、只靠单快照推断」时才判 fail。
      if (!hasFailedProducer) {
        issues.push({
          code: "UPSTREAM_FROM_SINGLE_SNAPSHOT",
          severity: "fail",
          message: "用单快照得出“上游停止”不成立；必须有 ≥2 个时刻的 offset 对比或生产任务状态。",
        })
      }
    }
  }

  return { pass: issues.every((issue) => issue.severity !== "fail"), issues }
}
