/**
 * D1 盘点：当前发布版的数据概况（只读，零副作用）。
 *
 * 用户问「现在有哪些数据可以分析 / 有哪些数据指标 / 有哪些清洗规则 / 能分析什么」时
 * 用本工具直接回答：发布信息、六类资产计数、结构识别（声明外键）、可分析场景、缺口。
 * 拉取失败分两种语义如实转述：403=无权限（用户身份被后端拒绝），空=尚未建模/未发布。
 *
 * 边界（2026-11-29 数据概况方案）：
 * - 不建 run、不写 procs、不落 artifacts——与 onto-retrieve 的 S0「建 run」划清界限；
 * - 不走语义检索——检索服务的是「找特定业务的资源」（D2），盘点问题在这里解决；
 * - 必须带 includePayload=true——清单接口不传时 payload 为 null，注释/口径/外键全带不出来。
 */
import { tool } from "../../shared/lib/opencode"
import { z } from "zod"
import { instrumentTool } from "../../shared/lib/events"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { getPublishCurrent, listAssets, type AssetSummaryVO } from "../../shared/lib/ontology"
import {
  buildOntologyOverview,
  OVERVIEW_ENTITY_TYPES,
  type OverviewAssetRecord,
  type OverviewBucket,
  type OverviewEntityType,
} from "../../shared/lib/ontology-overview"

const FULL_ITEM_CAP = 30
const FOCUS_ITEM_CAP = 50
/** 字段明细拉取上限：超出时结构识别降级（不区分事实/主体），总数仍准确。 */
const FIELD_DETAIL_CAP = 400

const def = tool({
  description:
    "D1 盘点：只读拉取当前发布版的数据概况（发布信息、六类资产计数、表结构识别、可分析场景、缺口提示）。"
    + "用户问「有哪些数据 / 有哪些数据指标 / 有哪些清洗规则 / 能分析什么」时用本工具，拿到结果后"
    + "**在对话里完整转述**（可压缩措辞不得砍块）——禁止只回「请去某某页面」（用户可能没有页面权限），"
    + "禁止走 onto-retrieve，本工具不建 run。entityType 聚焦单类型盘点（如 Metric=有哪些指标）。",
  args: {
    entityType: z
      .enum(["SourceEntity", "SourceField", "Metric", "CleaningRule", "QualityRule", "BusinessDomain"])
      .optional()
      .describe(
        "聚焦单一资产类型：Metric=有哪些数据指标、CleaningRule=有哪些清洗规则、QualityRule=质检规则、"
        + "SourceEntity=有哪些表；缺省返回全量六类型概况",
      ),
    limit: z
      .number()
      .int()
      .positive()
      .max(50)
      .optional()
      .describe("聚焦类型的名单上限（默认 50，最大 50）；全量模式固定 30"),
  },
  async execute(args, context) {
    try {
      void context
      const focus = args.entityType as OverviewEntityType | undefined
      const itemCap = focus ? Math.min(args.limit ?? FOCUS_ITEM_CAP, FOCUS_ITEM_CAP) : FULL_ITEM_CAP

      // 1) 发布信息（失败语义分流：403=无权限、404=未发布、其余=不可用）
      const publish = await getPublishCurrent()
      if (publish.status !== "ok") {
        if (publish.status === "forbidden") {
          return toolFail(
            "E_ONTOLOGY_FORBIDDEN",
            "本体接口拒绝访问：当前用户身份无权限读取发布资产（后端 403）。这不是「没有数据」，如实告知用户无权限即可。",
            { code: publish.code, message: publish.message },
          )
        }
        if (publish.status === "not_found") {
          return toolFail(
            "E_ONTOLOGY_EMPTY",
            "后端尚无发布版本——本体资产还未发布（未建模 ≠ 无权限）。引导用户在平台完成发布后重试。",
            { code: publish.code, message: publish.message },
          )
        }
        return toolFail("E_MODEL_UNAVAILABLE", `本体接口不可用：${publish.message}`, {
          status: publish.status,
          code: publish.code,
        })
      }
      const publishInfo = publish.data

      // 2) 六类型清单（并发 6；单类型失败降级为 0 并记录 warning，不拖垮整体概况）
      const warnings: string[] = []
      const results = await Promise.all(
        OVERVIEW_ENTITY_TYPES.map(async (entityType) => {
          const isFocus = focus === entityType
          // 全量模式全部带 payload；聚焦模式只给聚焦类型带 payload，其余仅取计数
          const needPayload = focus === undefined || isFocus
          const size = needPayload ? (entityType === "SourceField" ? FIELD_DETAIL_CAP : isFocus ? itemCap : FULL_ITEM_CAP) : 1
          try {
            // 同一次概况内固定发布版，避免 getPublishCurrent 与清单读取之间发生新发布导致口径混读。
            const page = await listAssets({
              entityType,
              scope: "published",
              publishVersion: publishInfo.publishVersion,
              includePayload: needPayload,
              size,
            })
            if (page.status !== "ok") {
              warnings.push(`${entityType} 清单读取失败（${page.status}:${page.code}），按 0 计`)
              return { entityType, total: 0, records: [] as AssetSummaryVO[] }
            }
            return { entityType, total: page.data.total ?? page.data.records.length, records: page.data.records }
          } catch (error) {
            warnings.push(`${entityType} 清单读取异常：${error instanceof Error ? error.message : String(error)}`)
            return { entityType, total: 0, records: [] as AssetSummaryVO[] }
          }
        }),
      )

      // 3) 收敛为概况（records 统一收敛成 OverviewAssetRecord；payload 双包由纯函数解）
      const buckets: Partial<Record<OverviewEntityType, OverviewBucket>> = {}
      for (const result of results) {
        const records: OverviewAssetRecord[] = result.records.map((record) => ({
          assetId: record.assetId,
          payload: record.payload ?? null,
        }))
        buckets[result.entityType] = { entityType: result.entityType, total: result.total, records }
      }

      const overview = buildOntologyOverview(
        { publishedAt: publishInfo.publishedAt ?? null },
        buckets,
        { focus: focus ?? null, itemLimit: FULL_ITEM_CAP, focusItemLimit: itemCap },
      )

      return toolOk(
        {
          ok: true,
          note:
            "概况只读、未建 run。在对话里完整转述：发布信息、计数、结构、可分析场景、缺口——用户可能没有页面权限，"
            + "禁止只指路；页面入口只作末尾一句中性提示（资产管理 → 数据资产页签）。403=无权限、空=未建模，两种结果须区分转述。",
          // 只给发布语义，不给版本号：版本号属于平台内部账本，不进 LLM 上下文。
          publish: {
            publishedAt: publishInfo.publishedAt ?? null,
            assetCount: publishInfo.assetCount ?? null,
          },
          overview,
          ...(warnings.length > 0 ? { warnings } : {}),
        },
        { maxBytes: 24 * 1024 },
      )
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("req-doc", "onto-overview", def)
