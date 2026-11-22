/**
 * S2 复核门禁（复合工具）。
 *
 * R13 与 R14 互不依赖，但此前是两个工具、两个模型轮次；这里一次执行并合并裁决，
 * 编排器只读一个结论（blocking 列表按 chapter 路由），不再分别解析两份返回。
 * 仍保留 validate-json / check-logic-graph 两个单品工具，用于针对性重跑。
 */
import { tool } from "@opencode-ai/plugin"
import checkLogicGraph from "./check-logic-graph"
import validateJson from "./validate-json"

type Issue = { code: string; chapter: number; message: string }

export default tool({
  description:
    "S2 复核门禁（复合）：一次执行 R13 JSON 完整性与 R14 逻辑图校验，返回合并后的 blocking 列表与统计。门禁前用这个，不要分别调两个工具。",
  args: {},
  async execute(_args, context) {
    const json = JSON.parse(String(await validateJson.execute({}, context)))
    const logic = JSON.parse(String(await checkLogicGraph.execute({}, context)))

    const blocking: Issue[] = [
      ...(json.errors ?? []).map((item: any) => ({
        code: item.code,
        chapter: item.chapter,
        message: item.message,
      })),
      ...(logic.issues ?? [])
        .filter((item: any) => item.severity === "error")
        .map((item: any) => ({ code: item.code, chapter: item.chapter, message: item.message })),
    ]

    const ok = json.ok === true && logic.blocking === 0

    return JSON.stringify({
      ok,
      blocking,
      json: {
        ok: json.ok,
        errorCount: json.errorCount,
        errors: json.errors,
        errorsTruncated: json.errorsTruncated,
        stats: json.stats,
      },
      logic: {
        ok: logic.ok,
        blocking: logic.blocking,
        total: logic.total,
        issues: logic.issues,
        issuesTruncated: logic.issuesTruncated,
      },
      files: { errors: ".work/errors.json", logic: ".work/logic-errors.json" },
      message: ok
        ? "S2 代码门禁通过，可进入 C 类审查。"
        : `S2 未通过：${blocking.length} 条阻断。按 blocking 的 chapter 路由给对应 writer，修完只重跑受影响的一步。`,
    })
  },
})
