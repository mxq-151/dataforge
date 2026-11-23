/**
 * lookup-catalog：S0 之前的**可选**取证。
 *
 * 用途只有三处，别的都不做：
 * 1. 第 3 章指标是否已有同名/近义定义（复用口径，避免到 dw-dev G2 才撞重名）；
 * 2. 第 1 章 dataOwner 是否有现成的业务/技术负责人（来自指标 VO）；
 * 3. 第 9 章源系统是否存在、是否可读（库表检索 + 表详情）。
 *
 * 硬约束（写在返回值里，不指望模型记住远处的小字）：
 * - 查不到就登记第 9 章待确认，**禁止编造**；查不到/不可达都不是停流程的理由；
 * - 表名、字段名是技术信息，只能用来判断可行性/对齐业务含义，**不得写进正文**（R15）。
 */
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import {
  indicatorDetail,
  searchIndicators,
  searchTables,
  tableDetail,
  type CatalogResult,
  type IndicatorBrief,
  type TableCandidate,
  type TableDetail,
} from "../lib/catalog"

const ACTIONS = ["search_indicators", "indicator_detail", "search_tables", "table_detail"] as const

/** 正文禁技术细节，交付映射才要；这里只回业务可读的字段，并统一截断。 */
function cut(text: string | undefined, limit = 240): string | undefined {
  if (!text) return undefined
  const value = text.trim().replace(/\s+/g, " ")
  return value.length > limit ? `${value.slice(0, limit)}…` : value
}

function brief(item: IndicatorBrief) {
  return {
    id: item.id,
    code: item.code,
    name: item.name,
    topic: item.topic,
    projectCode: item.projectCode,
    businessDefinition: cut(item.businessDefinition),
    businessOwner: item.businessOwner,
    techOwner: item.techOwner,
    refreshDesc: item.refreshDesc,
    updatedAt: item.updatedAt,
  }
}

function candidate(item: TableCandidate) {
  return {
    name: item.name ?? item.table,
    database: item.database,
    table: item.table,
    comment: cut(item.comment, 120),
    layerCode: item.layerCode,
    domainCode: item.domainCode,
    score: item.score,
  }
}

function detail(item: TableDetail) {
  const columns = (item.columns ?? []).slice(0, 20).map((column) => ({
    name: column.columnName,
    type: column.columnType,
    comment: cut(column.columnComment, 80),
  }))
  return {
    database: item.databaseName,
    table: item.tableName,
    comment: cut(item.tableComment, 200),
    tableType: item.tableType,
    rowCount: item.rowCount,
    canRead: item.canRead,
    columnCount: item.columns?.length ?? 0,
    columns,
  }
}

/** 统一的失败返回：说明「不是流程失败」，并给出该记到第 9 章还是该问用户。 */
function failed(action: string, result: CatalogResult<unknown>, extra: Record<string, unknown> = {}) {
  const requirements: Record<string, string[]> = {
    unauthenticated: [
      "未登录或访问凭证已失效（缺少 token、token 无效或已过期）",
      "重新登录后重启 agent：token 只在进程启动时注入，运行中的进程不会自动刷新",
    ],
    forbidden: ["当前账号没有元数据读取权限", "请与数据平台管理员申请元数据读取授权后重试"],
    // 兼容值：历史落盘数据未区分 401/403。
    auth: ["认证或授权失败（历史记录未区分 401/403）", "重新登录并重启 agent；若仍失败，再申请元数据读取授权"],
    unavailable: ["确认 dataforge-server 可访问", "确认 DATAFORGE_API_HOST 已注入"],
    bad_request: ["检查查询参数（业务词、库名、表名）"],
    conflict: ["对象状态冲突：刷新后重试，或确认表是否正在变更"],
    not_found: ["确认库表/指标是否存在"],
  }
  return JSON.stringify({
    ok: false,
    action,
    status: result.status,
    message: result.error,
    error: result.error,
    ...extra,
    requirements: requirements[result.status] ?? [],
    hint:
      ["unauthenticated", "forbidden", "auth", "unavailable", "bad_request", "conflict"].includes(result.status)
        ? "目录服务不可用：不要因此中断写作，按用户口述继续，并在第 9 章把「未能核实的源系统/已有指标」登记为待确认。"
        : "未查到：不要编造，登记第 9 章待确认，或换一个业务词再查一次（最多两次）。",
  })
}

export default tool({
  description:
    "只读目录查询：search_indicators 按名称/编码模糊查已有指标（返回业务口径、负责人、刷新周期）、"
    + "indicator_detail 按 ID 取详情、search_tables 用业务词检索库表、table_detail 看表注释与字段。"
    + "仅用于写需求前对齐已有口径与源系统；不可达返回 unverified，不阻断写作；查不到必须登记第 9 章，禁止编造。",
  args: {
    action: z.enum(ACTIONS),
    keyword: z.string().optional().describe("指标检索关键词（指标名/编码的一部分）"),
    topic: z.string().optional().describe("指标主题域，用于缩小检索范围"),
    projectCode: z.string().optional().describe("指标所属项目编码，用于缩小检索范围"),
    indicatorId: z.number().int().positive().optional().describe("指标 ID（indicator_detail 用）"),
    keywords: z.array(z.string().min(1)).min(1).max(8).optional().describe("库表检索用的业务词，如 订单/退款/履约"),
    datasource: z.string().optional().describe("限定数据源（不确定就不要传）"),
    databaseName: z.string().optional().describe("库名（table_detail 用）"),
    tableName: z.string().optional().describe("表名（table_detail 用）"),
    limit: z.number().int().min(1).max(20).optional().describe("库表检索条数，默认 10"),
  },
  async execute(args) {
    switch (args.action) {
      case "search_indicators": {
        if (!args.keyword && !args.topic && !args.projectCode) {
          return JSON.stringify({
            ok: false,
            action: args.action,
            status: "bad_request",
            message: "至少给一个 keyword / topic / projectCode",
            error: "至少给一个 keyword / topic / projectCode",
            hint: "用指标名的一部分当 keyword 再查一次；没有关键词就别查，直接问用户。",
          })
        }
        const result = await searchIndicators({
          keyword: args.keyword,
          topic: args.topic,
          projectCode: args.projectCode,
        })
        if (result.status !== "ok") return failed(args.action, result)
        const limit = Math.min(args.limit ?? 10, 20)
        const items = (result.data ?? []).slice(0, limit).map(brief)
        return JSON.stringify({
          ok: true,
          action: args.action,
          status: result.status,
          count: result.data?.length ?? 0,
          returned: items.length,
          items,
          note: items.length
            ? "命中已有指标：第 3 章必须复用其名称与业务口径，不要另造同义指标；负责人可填第 1 章 dataOwner。"
            : "没有命中：说明该口径可能尚未登记，按用户口述写，并在第 9 章登记「待指标管理侧确认」。",
        })
      }

      case "indicator_detail": {
        if (!args.indicatorId) {
          return JSON.stringify({
            ok: false,
            action: args.action,
            status: "bad_request",
            message: "缺少 indicatorId",
            error: "缺少 indicatorId",
            hint: "先用 search_indicators 拿到 id，再取详情。",
          })
        }
        const result = await indicatorDetail(args.indicatorId)
        if (result.status !== "ok" || !result.data) return failed(args.action, result, { indicatorId: args.indicatorId })
        return JSON.stringify({
          ok: true,
          action: args.action,
          status: result.status,
          indicator: {
            ...brief(result.data),
            calcExpr: cut(result.data.calcExpr),
            defaultFilter: cut(result.data.defaultFilter),
          },
          note: "计算表达式/过滤条件只用于理解口径，禁止写进正文（R15）；正文只写业务定义。",
        })
      }

      case "search_tables": {
        if (!args.keywords?.length) {
          return JSON.stringify({
            ok: false,
            action: args.action,
            status: "bad_request",
            message: "缺少 keywords",
            error: "缺少 keywords",
            hint: "用业务词（订单/退款/履约）检索，不要用猜的物理表名。",
          })
        }
        const result = await searchTables({
          keywords: args.keywords,
          datasource: args.datasource,
          limit: args.limit ?? 10,
        })
        if (result.status !== "ok") return failed(args.action, result)
        const limit = Math.min(args.limit ?? 10, 20)
        const items = (result.data ?? []).slice(0, limit).map(candidate)
        return JSON.stringify({
          ok: true,
          action: args.action,
          status: result.status,
          count: result.data?.length ?? 0,
          returned: items.length,
          items,
          note: items.length
            ? "这些是技术对象：只能用来确认「源系统是否存在、是否可读」，正文里写业务系统名，不要出现库名/表名（R15）。"
            : "没有命中：源系统以用户口径为准，登记第 9 章待确认。",
        })
      }

      case "table_detail": {
        if (!args.databaseName || !args.tableName) {
          return JSON.stringify({
            ok: false,
            action: args.action,
            status: "bad_request",
            message: "缺少 databaseName / tableName",
            error: "缺少 databaseName / tableName",
            hint: "库表名来自 search_tables 的结果，不要自己拼。",
          })
        }
        const result = await tableDetail(args.databaseName, args.tableName)
        if (result.status !== "ok" || !result.data) {
          return failed(args.action, result, { databaseName: args.databaseName, tableName: args.tableName })
        }
        return JSON.stringify({
          ok: true,
          action: args.action,
          status: result.status,
          table: detail(result.data),
          note:
            "字段名/类型是技术信息：只用于判断该表能否支撑需求、对齐业务含义，**不得写进需求文档正文**（R15/E15_TECH_TERM）；"
            + "表级负责人元数据里没有，别在这里找，问用户。",
        })
      }

      default:
        return JSON.stringify({
          ok: false,
          status: "bad_request",
          message: `未知 action：${String(args.action)}`,
          error: `未知 action：${String(args.action)}`,
        })
    }
  },
})
