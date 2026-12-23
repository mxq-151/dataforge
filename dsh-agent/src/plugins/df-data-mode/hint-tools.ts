/**
 * 可选辅助工具（无法确定业务词典规范词时调用）：把从用户问题提取的多个关键词提交
 * `POST /asset-contract/ask-data/query-hints`，从业务语义词典匹配规范业务词（related_words）与 warnings；
 * 只返回业务词典词条（对象/维度/过滤/度量族/粒度/时间粒度/清洗意图/同义词/时间词），
 * 不返回字段注释、字段名、表名、指标名或规则名等本体资产内容；仅作生成 keywords 最小词组时的参考，不替代 data_resolve_metrics，
 * 也不再是必经的第 1 步。
 */
import type { AskDataQueryHintsResponseVO } from "../../core/gateway/client"
import { defineTool, objSchema } from "../../sdk/define-tool"
import { ErrCodes, ToolFailure } from "../../shared/errors"
import { ok } from "./presenters"
import { dataToolContext } from "./tool-deps"
import { rememberDiscoveredVersion, requestedVersion } from "./state"

const MAX_KEYWORDS = 16
const MAX_KEYWORD_CODE_POINTS = 64

/** 与后端一致：trim、去空、去重（保留首次出现顺序），校验数量与单项长度。 */
function normalizeKeywords(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: keywords 必须是字符串数组")
  }
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== "string") {
      throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: keywords 数组项必须为字符串")
    }
    const keyword = item.trim()
    if (!keyword) continue
    if ([...keyword].length > MAX_KEYWORD_CODE_POINTS) {
      throw new ToolFailure(
        ErrCodes.E_ARGS,
        `E_ARGS: keywords 单个关键词长度不能超过 ${MAX_KEYWORD_CODE_POINTS} 个字符`,
      )
    }
    if (!out.includes(keyword)) out.push(keyword)
  }
  if (out.length === 0) {
    throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: keywords 必填且不能为空")
  }
  if (out.length > MAX_KEYWORDS) {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: keywords 数量不能超过 ${MAX_KEYWORDS}`)
  }
  return out
}

export function createHintTools(config?: Record<string, unknown>) {
  return [
    defineTool<Record<string, unknown>>({
      name: "data_query_hints",
      description: [
        "可选辅助（仅当无法确定业务词典规范词时调用，不是必经步骤）：把从用户问题提取的关键词数组提交 POST /asset-contract/ask-data/query-hints，获取业务语义词典命中的规范业务词汇（related_words）与 warnings。",
        "请求体 {keywords, publish_version?}：keywords 必填 1~16 个、单个 ≤64 字符，保留用户原词/别名及度量、对象、维度、过滤、时间、清洗等限定词，不要整句照搬；publish_version 由会话钉定版本自动填充。",
        "服务端只按业务词典做整词/包含匹配（最多 100 个业务词，来源于对象/维度/过滤/度量族/粒度/时间粒度/清洗意图/同义词/时间词及其同义扩展），不调用模型、不读取本体图谱或向量索引，不返回意图候选或槽位建议；不返回字段注释、字段名、表名、指标名或规则名等本体资产内容。",
        "本工具仅作生成 keywords 最小词组的参考：结合问题语义选用 related_words 中的度量/对象/维度/过滤/粒度/时间等业务词拆分最小词组（表/字段/指标/规则由 data_resolve_metrics 检索返回）；仍必须调用 data_resolve_metrics（第 1 步）检索本体资源；related_words 为空或带 W_ASKDATA_QUERY_HINTS_NO_TERM_MATCH 时保留用户原词，不得编造术语或指标。",
      ].join("\n"),
      parameters: objSchema(
        {
          keywords: {
            type: "array",
            items: { type: "string" },
            minItems: 1,
            maxItems: MAX_KEYWORDS,
            description: "从用户问题提取的关键词数组（必填，1~16 个，每个 ≤64 字符）；保留用户原词/别名与业务限定词",
          },
        },
        ["keywords"],
      ),
      concurrencySafe: false,
      execute: async (args, exec) => {
        const { state, runtime, gateway } = dataToolContext(config, exec.agent)
        const keywords = normalizeKeywords(args.keywords)
        const requested = requestedVersion(exec.agent, state, runtime)
        const response: AskDataQueryHintsResponseVO = await gateway.client.queryHints({
          keywords,
          ...(typeof requested === "number" ? { publish_version: requested } : {}),
        })
        const responseVersion = typeof response.publish_version === "number" ? response.publish_version : requested
        const discovered = rememberDiscoveredVersion(exec.agent, state, runtime, responseVersion, requested)
        const publishVersion = typeof discovered === "number" ? discovered : responseVersion
        const relatedWords = Array.isArray(response.related_words)
          ? response.related_words.filter((word): word is string => typeof word === "string")
          : []
        const warnings = Array.isArray(response.warnings) ? response.warnings : []
        return ok({
          ok: true,
          stage: "hints",
          ...(publishVersion !== undefined ? { publishVersion } : {}),
          keywords,
          related_words: relatedWords,
          warnings,
          nextAction: relatedWords.length > 0
            ? "related_words 为业务语义词典命中的规范业务词（仅作候选，不含指标/规则/字段/表等资产内容）：结合问题语义筛选真正相关的业务词（剔除无关/过宽词，保留必要原词与限定词），把筛选后的词按最小粒度拆成关键词组 keywords 并连同原始 question 调用 data_resolve_metrics（第 1 步）检索本体资源；不得把 related_words 当作已确认指标。"
            : "未命中任何业务词典词（见 warnings）：保留用户原词与业务限定词，按最小粒度拆成关键词组 keywords 并连同原始 question 调用 data_resolve_metrics（第 1 步）检索，不得猜测或编造术语/指标。",
        })
      },
    }),
  ]
}
