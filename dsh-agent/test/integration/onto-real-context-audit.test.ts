/**
 * 可选的真实 DDL 快照审计：
 *   ONTO_REAL_CONTEXT=/path/to/ddl-context.json npx vitest run test/integration/onto-real-context-audit.test.ts
 *
 * 快照可以是后端 Result 信封 {data:DdlContext} 或直接 DdlContext。
 * 未设置环境变量时跳过；真实业务表数据不进入仓库。
 */
import fs from "node:fs"
import { describe, expect, it } from "vitest"
import { completeModelForStage } from "../../src/core/onto/context-completion"
import { auditOntoModel } from "../../src/core/onto/quality-audit"
import { emptyModelSpec, type DdlContext } from "../../src/core/onto/model-spec"

const snapshot = process.env.ONTO_REAL_CONTEXT

describe.skipIf(!snapshot)("真实 DDL 上下文质量审计", () => {
  it("三阶段机械补全满足结构质量门禁", () => {
    const raw = JSON.parse(fs.readFileSync(snapshot!, "utf8")) as DdlContext | { data: DdlContext }
    const context = "data" in raw && raw.data ? raw.data as DdlContext : raw as DdlContext
    let model = completeModelForStage(emptyModelSpec(), context, "entities")
    model = completeModelForStage(model, context, "attributes")
    model = completeModelForStage(model, context, "relations")
    const report = auditOntoModel(context, model)
    expect(report.issues.filter(issue => issue.severity === "error")).toEqual([])
    expect(report.score.physicalEntities).toBe(context.tables.length)
    expect(report.score.boundAttributes).toBe(report.score.columns)
    expect(report.score.declaredForeignKeys).toBeGreaterThan(0)
    console.log(JSON.stringify({ ok: report.ok, score: report.score, entities: report.entities }, null, 2))
  })
})
