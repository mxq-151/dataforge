/**
 * 步骤 0（问题相关术语提示）：把用户原始问题提交 `POST /ontology/v2/ask-data/query-hints`，
 * 获取与当前问题相关的业务术语命中（term_matches）、意图候选（intent_candidates）与
 * 建议槽位草稿（suggested_slots）；仅作生成 query_slots 的参考，不替代 data_resolve_metrics。
 */
import type { AskDataQueryHintsResponseVO } from "../../core/gateway/client"
import { defineTool, objSchema, str } from "../../sdk/define-tool"
import { ErrCodes, ToolFailure } from "../../shared/errors"
import { ok } from "./presenters"
import { dataToolContext } from "./tool-deps"
import { rememberDiscoveredVersion, requestedVersion } from "./state"

const MAX_QUERY_LENGTH = 2000

export function createHintTools(config?: Record<string, unknown>) {
  return [
    defineTool<Record<string, unknown>>({
      name: "data_query_hints",
      description: [
        "步骤 0（问题相关术语提示）：把用户原始问题提交 POST /ontology/v2/ask-data/query-hints，获取与问题相关的术语命中（term_matches）、意图候选（intent_candidates）与建议槽位草稿（suggested_slots）。",
        "只返回与当前问题相关的少量术语（按类别/匹配方式打分并重叠消解），不返回全量术语表；服务端确定性词典/本体匹配，不调用模型。",
        "返回 term_matches[].category：object/metric/measure_family/grain/dimension/filter/time_grain/time_range/cleaning；metric 项带 asset_id/unit/grain/aggregation；suggested_slots.ambiguous=true 或 measure_candidates 多候选时不得静默任选。",
        "本工具仅作生成 query_slots 的参考：生成后仍必须调用 data_resolve_metrics 校验；query_slots 与术语未覆盖时保留原词，不得编造术语或指标。",
      ].join("\n"),
      parameters: objSchema(
        {
          query: { type: "string", description: "用户原始问题（必填，≤2000 字符）" },
        },
        ["query"],
      ),
      concurrencySafe: false,
      execute: async (args, exec) => {
        const { state, runtime, gateway } = dataToolContext(config, exec.agent)
        const query = typeof args.query === "string" ? args.query.trim() : ""
        if (!query) {
          throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: query 不能为空；需要传用户原始问题")
        }
        if (query.length > MAX_QUERY_LENGTH) {
          throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: query 长度不能超过 ${MAX_QUERY_LENGTH} 字符`)
        }
        const requested = requestedVersion(exec.agent, state, runtime)
        const response: AskDataQueryHintsResponseVO = await gateway.client.queryHints({
          query,
          ...(typeof requested === "number" ? { publish_version: requested } : {}),
        })
        const responseVersion = typeof response.publish_version === "number" ? response.publish_version : requested
        const discovered = rememberDiscoveredVersion(exec.agent, state, runtime, responseVersion, requested)
        const publishVersion = typeof discovered === "number" ? discovered : responseVersion
        return ok({
          ok: true,
          stage: "hints",
          ...(publishVersion !== undefined ? { publishVersion } : {}),
          query,
          intent_candidates: Array.isArray(response.intent_candidates) ? response.intent_candidates : [],
          term_matches: Array.isArray(response.term_matches) ? response.term_matches : [],
          suggested_slots: response.suggested_slots ?? {},
          unresolved_terms: Array.isArray(response.unresolved_terms) ? response.unresolved_terms : [],
          warnings: Array.isArray(response.warnings) ? response.warnings : [],
          nextAction: "按 term_matches / intent_candidates 生成最终 query_slots（suggested_slots 仅作草稿，ambiguous 或多候选不得静默任选）；随后调用 data_resolve_metrics 校验口径与候选。",
        })
      },
    }),
  ]
}
