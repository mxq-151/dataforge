/**
 * onto-render：交付前闸门 + 快照/视图编排。
 *
 * 后端没有 render 端点，交付级判定在 agent 侧。这里先实现设计文档里工具能判定的部分：
 * - E_WEAK_DOMAIN：weak 域默认拒绝渲染，只有 allowWeakDomain=true 才放行；
 * - usesDimension 目标必须存在（按本次加载的实体集判断）；
 * - 派生指标 formula 占位符数必须等于 derivedFrom 数。
 *
 * 注意：这不是完整 G9 闭包。响应显式 closureEvaluated=false，避免把部分闸门说成已闭包。
 */
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import { buildSemanticView, createSnapshot, loadInstances } from "../lib/ontology"
import { toolFail, toolOk } from "../lib/result"

type LoadedEntity = {
  entityId?: string
  entityType?: string
  domainCode?: string
  payload?: Record<string, unknown>
  relations?: Record<string, unknown>
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function asArray(value: unknown): unknown[] | undefined {
  return Array.isArray(value) ? value : undefined
}

export default tool({
  description:
    "交付闸门与编排：加载域内实体，检查 weak 域（E_WEAK_DOMAIN）、usesDimension 目标、派生指标 formula 占位符；"
    + "通过后创建 render 快照，并按需构建语义视图。weak 域默认拒绝，只有 allowWeakDomain=true 才放行。",
  args: {
    projectKey: z.string().min(1).describe("项目 key"),
    domainCode: z.string().min(1).describe("要交付的域 code"),
    allowWeakDomain: z.boolean().optional().describe("显式覆盖 weak 域闸门；默认 false"),
    label: z.string().optional().describe("快照/视图标签"),
    buildView: z.boolean().optional().describe("是否构建语义视图，默认 true"),
  },
  async execute(args) {
    const loaded = await loadInstances({
      projectKey: args.projectKey,
      domainCode: args.domainCode,
      includeShared: true,
      limit: 500,
    })
    if (loaded.status !== "ok") {
      return toolFail(loaded.code, loaded.message, {
        action: "render",
        status: loaded.status,
        retryable: loaded.retryable,
        meta: loaded.meta,
      })
    }

    const data = (loaded.data ?? {}) as { entities?: unknown[] }
    const entities = (data.entities ?? []) as LoadedEntity[]
    const domain = entities.find((entity) => {
      if (entity.entityType !== "SubjectDomain") return false
      const payload = asObject(entity.payload) ?? {}
      return entity.entityId === args.domainCode
        || entity.domainCode === args.domainCode
        || payload.code === args.domainCode
        || payload.domainCode === args.domainCode
    })
    if (!domain) {
      return toolFail("E_ENTITY_NOT_FOUND", `未找到域 ${args.domainCode}`, {
        action: "render",
        status: "not_found",
        requirements: ["先提交 SubjectDomain，或检查 domainCode"],
      })
    }

    const payload = asObject(domain.payload) ?? {}
    const weakReasons = asArray(payload.weakReasons)?.filter((item): item is string => typeof item === "string") ?? []
    const weak = payload.weak === true || weakReasons.length > 0
    if (weak && !args.allowWeakDomain) {
      return toolFail("E_WEAK_DOMAIN", `域 ${args.domainCode} 是 weak 域，拒绝作为正常业务域渲染`, {
        action: "render",
        status: "bad_request",
        weak: true,
        weakReasons,
        requirements: ["修正域归属使 weakReasons 为空，或显式传 allowWeakDomain=true 并记录用户确认"],
      })
    }

    const ids = new Set(entities.map((entity) => entity.entityId).filter(Boolean) as string[])
    const missingDimensions: string[] = []
    for (const entity of entities) {
      if (entity.entityType !== "AnalyticScene") continue
      const relations = asObject(entity.relations) ?? {}
      for (const target of asArray(relations.usesDimension) ?? []) {
        if (typeof target !== "string" || !ids.has(target)) missingDimensions.push(String(target))
      }
    }
    if (missingDimensions.length > 0) {
      return toolFail("E_RELATION_TARGET_MISSING", "usesDimension 目标不存在", {
        action: "render",
        status: "bad_request",
        missing: missingDimensions,
        requirements: ["先创建缺失的 Dimension，或修正 AnalyticScene.usesDimension"],
      })
    }

    const formulaIssues: string[] = []
    for (const entity of entities) {
      if (entity.entityType !== "Metric") continue
      const relations = asObject(entity.relations) ?? {}
      const derived = asArray(relations.derivedFrom) ?? []
      if (derived.length === 0) continue
      const metricPayload = asObject(entity.payload) ?? {}
      const formula = typeof metricPayload.formula === "string" ? metricPayload.formula : ""
      const placeholders = formula.match(/\{ref\d+\}/g) ?? []
      if (placeholders.length !== derived.length) {
        formulaIssues.push(`${entity.entityId}: formula 占位符 ${placeholders.length} 个，derivedFrom ${derived.length} 个`)
      }
    }
    if (formulaIssues.length > 0) {
      return toolFail("E_FORMULA_PLACEHOLDER_MISMATCH", "派生指标 formula 占位符与 derivedFrom 不一致", {
        action: "render",
        status: "bad_request",
        issues: formulaIssues,
        requirements: ["按 derivedFrom 顺序把 formula 改成 {ref0}/{ref1}…"],
      })
    }

    const snapshot = await createSnapshot({
      projectKey: args.projectKey,
      purpose: "render",
      label: args.label ?? `${args.domainCode}-render`,
    })
    if (snapshot.status !== "ok") {
      return toolFail(snapshot.code, snapshot.message, {
        action: "render",
        status: snapshot.status,
        retryable: snapshot.retryable,
        meta: snapshot.meta,
      })
    }

    const view = args.buildView === false
      ? undefined
      : await buildSemanticView({ label: args.label ?? `${args.domainCode}-render` })
    if (view && view.status !== "ok") {
      return toolFail(view.code, view.message, {
        action: "render",
        status: view.status,
        retryable: view.retryable,
        snapshot: snapshot.data,
        meta: view.meta,
      })
    }

    return toolOk(
      {
        action: "render",
        projectKey: args.projectKey,
        domainCode: args.domainCode,
        weak,
        weakReasons,
        weakOverridden: weak && Boolean(args.allowWeakDomain),
        gatesEvaluated: ["E_WEAK_DOMAIN", "usesDimension.target", "formula.placeholder"],
        closureEvaluated: false,
        snapshot: snapshot.data,
        semanticView: view?.data,
        meta: view?.meta ?? snapshot.meta,
        note: "已执行工具可判定的闸门；完整 G9 闭包仍由渲染器负责，因此 closureEvaluated=false。",
      },
      { maxBytes: 64 * 1024 },
    )
  },
})
