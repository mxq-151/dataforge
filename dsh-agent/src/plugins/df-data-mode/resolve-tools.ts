/**
 * 问数语义网关第 1 步：调用 /qa-agent/v1/metrics/resolve 获取候选指标定义与数据清洗规则。
 *
 * 服务端不返回命中/歧义等语义裁决，全部由智能体结合 sql_define 判断；
 * 同一轮最多允许 3 次关键词调整重试；每次成功解析都会清空本轮旧校验结果。
 */
import { agentSessionId } from "../../sdk/execution"
import { defineTool, arrayOf, objSchema, str } from "../../sdk/define-tool"
import { sessionContextForAgent } from "../../sdk/session-context"
import type { QaResolveHintsVO, QaResolveTimeHintVO } from "../../core/gateway/client"
import { ErrCodes, ToolFailure } from "../../shared/errors"
import { requireSessionDatasource } from "./datasource"
import { ok } from "./presenters"
import { dataToolContext } from "./tool-deps"
import {
  MAX_RESOLVE_ATTEMPTS,
  MAX_WORKFLOW_ROUNDS,
  rememberDiscoveredVersion,
  requestedVersion,
} from "./state"

const MAX_HINT_ITEMS = 20
const MAX_HINT_LENGTH = 200
const MAX_CHINESE_KEYWORD_CHARS = 4

function cjkCount(value: string): number {
  return (value.match(/[\u3400-\u4DBF\u4E00-\u9FFF]/g) ?? []).length
}

function normalizeHintList(value: unknown, field: string): string[] | undefined {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value)) {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: hints.${field} 必须是字符串数组`)
  }
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== "string") {
      throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: hints.${field} 必须是字符串数组`)
    }
    const term = item.trim()
    if (!term) continue
    if (term.length > MAX_HINT_LENGTH) {
      throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: hints.${field} 单项不能超过 ${MAX_HINT_LENGTH} 字符`)
    }
    const chineseChars = cjkCount(term)
    if (chineseChars > MAX_CHINESE_KEYWORD_CHARS) {
      throw new ToolFailure(
        ErrCodes.E_ARGS,
        `E_ARGS: hints.${field} 关键词「${term}」含 ${chineseChars} 个汉字，超过 ${MAX_CHINESE_KEYWORD_CHARS} 个字；请提取不超过 ${MAX_CHINESE_KEYWORD_CHARS} 个汉字的短关键词，不要传入整句`,
      )
    }
    if (!out.includes(term)) out.push(term)
  }
  if (out.length > MAX_HINT_ITEMS) {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: hints.${field} 最多 ${MAX_HINT_ITEMS} 项`)
  }
  return out.length > 0 ? out : undefined
}

function normalizeTimeHint(value: unknown): QaResolveTimeHintVO | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: hints.time 必须是对象")
  }
  const raw = value as Record<string, unknown>
  const pick = (key: string): string | undefined => {
    const item = raw[key]
    if (typeof item !== "string") return undefined
    const trimmed = item.trim()
    return trimmed ? trimmed : undefined
  }
  const boundary = pick("boundary")
  if (boundary && boundary !== "start_inclusive_end_exclusive" && boundary !== "start_inclusive_end_inclusive") {
    throw new ToolFailure(
      ErrCodes.E_ARGS,
      "E_ARGS: hints.time.boundary 仅支持 start_inclusive_end_exclusive / start_inclusive_end_inclusive",
    )
  }
  const time: QaResolveTimeHintVO = {
    ...(pick("text") ? { text: pick("text") } : {}),
    ...(pick("from") ? { from: pick("from") } : {}),
    ...(pick("to") ? { to: pick("to") } : {}),
    ...(boundary ? { boundary } : {}),
    ...(pick("eventTimeRole") ? { eventTimeRole: pick("eventTimeRole") } : {}),
  }
  return Object.keys(time).length > 0 ? time : undefined
}

function normalizeHints(value: unknown): QaResolveHintsVO | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: hints 必须是对象")
  }
  const raw = value as Record<string, unknown>
  const metricTerms = normalizeHintList(raw.metricTerms, "metricTerms")
  const dimensions = normalizeHintList(raw.dimensions, "dimensions")
  const filters = normalizeHintList(raw.filters, "filters")
  const time = normalizeTimeHint(raw.time)
  const hints: QaResolveHintsVO = {
    ...(metricTerms ? { metricTerms } : {}),
    ...(dimensions ? { dimensions } : {}),
    ...(filters ? { filters } : {}),
    ...(time ? { time } : {}),
  }
  return Object.keys(hints).length > 0 ? hints : undefined
}

function buildInstruction(input: {
  round: number
  metricCount: number
  cleaningCount: number
  unknownTerms: string[]
  remainingResolveAttempts: number
}): string {
  const parts: string[] = []
  if (input.metricCount > 0) {
    parts.push(
      "请结合用户目标核对 candidate_metrics[].sql_define 是否匹配：唯一明确匹配则选用其 asset_id，并依据该指标 sql_define 与 candidate_cleanings（asset_id 位于该指标 upstream_asset_ids 中）生成 SQL；存在多个相似候选且无法确定时必须向用户展示候选并请其选择，不得静默任选或使用相近指标替代。若候选不符合需求，可调整关键词重新调用 data_resolve_metrics。",
    )
  } else if (input.cleaningCount > 0) {
    parts.push(
      "未返回候选指标，但返回了相关数据清洗规则：属于无标准指标定义的自定义查询场景，必须先向用户说明，再按 candidate_cleanings 的全部 asset_id（adhoc 模式）编写 SQL 并提交 data_validate_sql；不得冒充标准指标口径，也不得用相近指标替代。若规则仍不符合需求，可调整关键词重试或请用户确认。",
    )
  } else {
    parts.push(
      "未返回候选指标或数据清洗规则：请向用户说明未找到已发布定义，引导用户补充描述/澄清，或按提示调整关键词重试；不得编造指标、规则、字段或用代理口径生成数值。",
    )
  }
  if (input.unknownTerms.length > 0) {
    parts.push(`unknownTerms 包含未被识别的术语（${input.unknownTerms.slice(0, 10).join("、")}），可据此向用户澄清或调整关键词，不要猜测其含义。`)
  }
  parts.push(
    input.remainingResolveAttempts > 0
      ? `当前为第 ${input.round}/${MAX_WORKFLOW_ROUNDS} 轮，本轮还可调用 data_resolve_metrics ${input.remainingResolveAttempts} 次。`
      : "本轮 data_resolve_metrics 调用次数已用完，不得继续调整关键词重试；请使用已有候选继续校验，或向用户澄清/说明缺失来源。",
  )
  return parts.join("")
}

export function createResolveTools(config?: Record<string, unknown>) {
  return [
    defineTool<Record<string, unknown>>({
      name: "data_resolve_metrics",
      description: [
        "第 1 步（指标与清洗规则发现）：把用户问题转换为 /metrics/resolve 请求，获取候选指标定义（candidate_metrics）与数据清洗规则（candidate_cleanings）。",
        "question 传用户原始问题；hints 为可选检索提示：metricTerms 放指标/口径关键词，dimensions 放维度关键词，filters 放过滤/状态关键词，time 放时间短语或时间范围。",
        "关键词必须短：每个关键词单独一项、不要传整句，中文关键词不超过 4 个字；时间短语只放 hints.time，不放进 metricTerms。",
        "服务端不返回命中/歧义结论，由你根据 candidate_metrics[].sql_define 与用户目标判断；不符合需求时可调整关键词再次调用，同一轮最多 3 次。",
        "返回 publishVersion、candidate_metrics、candidate_cleanings、unknownTerms；后续 data_validate_sql 会固定使用该发布版。",
      ].join("\n"),
      parameters: objSchema(
        {
          question: { type: "string", description: "用户原始问题（必填）" },
          hints: {
            type: "object",
            description: "结构化检索提示（可选）：每个数组项为简短关键词，中文不超过 4 个字",
            properties: {
              metricTerms: {
                ...arrayOf(str),
                description: "指标名称/别名/概念关键词；短关键词（中文<=4字），不要放整句或时间词",
              },
              dimensions: { ...arrayOf(str), description: "维度关键词（中文<=4字）" },
              filters: { ...arrayOf(str), description: "过滤/状态/属性关键词（中文<=4字）" },
              time: {
                type: "object",
                description: "时间短语/时间范围提示，不进入 metricTerms",
                properties: {
                  text: { type: "string" },
                  from: { type: "string" },
                  to: { type: "string" },
                  boundary: {
                    type: "string",
                    enum: ["start_inclusive_end_exclusive", "start_inclusive_end_inclusive"],
                  },
                  eventTimeRole: { type: "string" },
                },
              },
            },
          },
        },
        ["question"],
      ),
      concurrencySafe: false,
      execute: async (args, exec) => {
        const { state, runtime, gateway } = dataToolContext(config, exec.agent)
        const selection = requireSessionDatasource(exec.agent)
        const question = typeof args.question === "string" ? args.question.trim() : ""
        if (!question) {
          throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: question 不能为空；需要传用户原始问题")
        }
        const hints = normalizeHints(args.hints)

        if (state.exhausted) {
          return {
            ok: false,
            data: {
              ok: false,
              stage: "resolve",
              code: ErrCodes.E_REPAIR_LIMIT,
              round: state.round,
              maxRounds: MAX_WORKFLOW_ROUNDS,
              repairExhausted: true,
              nextAction: `已完成 ${MAX_WORKFLOW_ROUNDS} 轮仍未通过 SQL 校验，必须停止自动重试，把 issues 与缺失来源交还用户确认口径后再试。`,
            },
            error: {
              code: ErrCodes.E_REPAIR_LIMIT,
              message: `问数流程已用完 ${MAX_WORKFLOW_ROUNDS} 轮，请停止自动重试并交还用户确认`,
            },
          }
        }
        if (state.resolveAttempts >= MAX_RESOLVE_ATTEMPTS) {
          return {
            ok: false,
            data: {
              ok: false,
              stage: "resolve",
              code: ErrCodes.E_METRIC_RESOLVE_LIMIT,
              round: state.round,
              attempts: state.resolveAttempts,
              limit: MAX_RESOLVE_ATTEMPTS,
              resolveExhausted: true,
              nextAction: `本轮已调用 data_resolve_metrics ${MAX_RESOLVE_ATTEMPTS} 次，不得继续调整关键词重试；请使用已返回候选继续生成 SQL 并校验，或向用户澄清/说明缺失来源。`,
            },
            error: {
              code: ErrCodes.E_METRIC_RESOLVE_LIMIT,
              message: `当前轮最多调用 data_resolve_metrics ${MAX_RESOLVE_ATTEMPTS} 次，已达上限`,
            },
          }
        }

        state.resolveAttempts += 1
        const requested = requestedVersion(exec.agent, state, runtime)
        const sessionContext = sessionContextForAgent(exec.agent)
        const sessionId = sessionContext?.dataforgeSessionId ?? `agent:${agentSessionId(exec.agent) ?? "local"}`
        const response = await gateway.client.resolveMetrics({
          question,
          ...(hints ? { hints } : {}),
          context: { sessionId, datasource: selection.name },
          ...(typeof requested === "number" ? { publishVersion: requested } : {}),
        })
        const discovered = rememberDiscoveredVersion(exec.agent, state, runtime, response.publishVersion, requested)
        const publishVersion = typeof discovered === "number" ? discovered : response.publishVersion
        const candidateMetrics = Array.isArray(response.candidate_metrics) ? response.candidate_metrics : []
        const candidateCleanings = Array.isArray(response.candidate_cleanings) ? response.candidate_cleanings : []
        const unknownTerms = Array.isArray(response.unknownTerms) ? response.unknownTerms : []

        state.resolution = {
          publishVersion,
          question,
          ...(hints ? { hints } : {}),
          candidateMetrics,
          candidateCleanings,
          unknownTerms,
        }
        // 新的解析结果意味着旧的 SQL 校验结论不再适用。
        state.validation = undefined

        const remainingResolveAttempts = Math.max(0, MAX_RESOLVE_ATTEMPTS - state.resolveAttempts)
        return ok({
          ok: true,
          stage: "resolve",
          publishVersion,
          datasource: selection.name,
          candidate_metrics: candidateMetrics,
          candidate_cleanings: candidateCleanings,
          unknownTerms,
          round: state.round,
          maxRounds: MAX_WORKFLOW_ROUNDS,
          resolveAttempt: state.resolveAttempts,
          maxResolveAttempts: MAX_RESOLVE_ATTEMPTS,
          remainingResolveAttempts,
          instruction: buildInstruction({
            round: state.round,
            metricCount: candidateMetrics.length,
            cleaningCount: candidateCleanings.length,
            unknownTerms,
            remainingResolveAttempts,
          }),
        })
      },
    }),
  ]
}
