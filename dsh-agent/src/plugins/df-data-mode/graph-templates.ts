/**
 * data-agent 受控图查询模板。
 *
 * 只允许参数化的只读 SELECT/ASK，不向模型开放任意 SPARQL。模板直接使用发布图中的
 * df:entityId / df:relationName / df:targetId / df:fromEntity 等重ification结构；
 * 物理 join 列可能在嵌套 payload 中，需要时再由 /assets/published 详情补齐。
 */

export type GraphTemplateName =
  | "join-edges-between"
  | "source-existence-check"
  | "reverse-dependency-count"

export const GRAPH_TEMPLATE_NAMES: readonly GraphTemplateName[] = [
  "join-edges-between",
  "source-existence-check",
  "reverse-dependency-count",
]

export interface GraphTemplateInput {
  template: GraphTemplateName
  /** join-edges-between: [起点, 终点]；其余模板的种子 assetId。 */
  seeds?: string[]
  /** source-existence-check 的名称/编码/ID 关键词，逐个精确包含匹配。 */
  keywords?: string[]
  /** source-existence-check 的实体类型，如 SourceEntity / SourceField / Metric。 */
  entityTypes?: string[]
  /** reverse-dependency-count 的关系名，如 fromField / usesCleaning / on。 */
  relations?: string[]
  limit?: number
}

const DF = "https://ontology.dataforge.local/vocab#"
const DATA = "https://ontology.dataforge.local/data/"

const PREFIXES = `PREFIX df: <${DF}>\nPREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>\n`

/** 转义 SPARQL 字符串字面量；所有用户输入都必须经过这里。 */
function literal(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\r/g, "\\r")}"`
}

function clean(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

function iriForAssetId(assetId: string): string | null {
  // assetId 的首个冒号前是实体类型小写前缀，剩余部分与 data IRI 的类型/路径对应。
  const match = /^([a-z]+):(.+)$/.exec(assetId)
  if (!match) return null
  const [, kind, rest] = match
  const typeMap: Record<string, string> = {
    table: rest.startsWith("hive/") ? (rest.split("/").length > 3 ? "SourceField" : "SourceEntity") : "SourceEntity",
    metric: "Metric",
    cleaning: "CleaningRule",
    quality: "QualityRule",
    bentity: "BusinessEntity",
    brelation: "BusinessRelation",
    term: "BusinessTerm",
    bdomain: "BusinessDomain",
    delivery: "DeliveryObject",
  }
  const type = typeMap[kind]
  if (!type) return null
  const encoded = rest.split("/").map(encodeURIComponent).join("/")
  return `<${DATA}${type}/${encoded}>`
}

function requireSeeds(input: GraphTemplateInput, count?: 2): string[] {
  const seeds = (input.seeds ?? []).map(clean).filter(Boolean)
  if (count === 2 && seeds.length !== 2) {
    throw new Error("join-edges-between 需要恰好两个 seeds：[起点 assetId, 终点 assetId]")
  }
  if (!count && seeds.length === 0) {
    throw new Error("seeds 不能为空")
  }
  return seeds
}

export interface CompiledGraphTemplate {
  query: string
  /** 供工具结果展示，不包含完整查询。 */
  description: string
  defaultLimit: number
}

export function compileGraphTemplate(input: GraphTemplateInput): CompiledGraphTemplate {
  const requestedLimit = Number(input.limit ?? 50)
  const limit = Number.isFinite(requestedLimit)
    ? Math.max(1, Math.min(200, Math.trunc(requestedLimit)))
    : 50
  switch (input.template) {
    case "join-edges-between": {
      const [start, end] = requireSeeds(input, 2)
      const startIri = iriForAssetId(start)
      const endIri = iriForAssetId(end)
      if (!startIri || !endIri) {
        throw new Error("join-edges-between 仅支持 bentity/brelation/table 形式的完整 assetId")
      }
      // fromEntity/toEntity 是 BusinessRelation 的直接边；同时输出 assetId 与方向。
      const query = `${PREFIXES}
SELECT ?relationId ?relationName ?fromId ?toId ?derivation ?cardinality WHERE {
  ?relation df:entityType "BusinessRelation" ;
            df:entityId ?relationId ;
            df:name ?relationName ;
            df:fromEntity ?fromNode ;
            df:toEntity ?toNode .
  ?fromNode df:entityId ?fromId .
  ?toNode df:entityId ?toId .
  OPTIONAL { ?relation df:payload ?payload . ?payload df:derivation ?derivation }
  OPTIONAL { ?relation df:payload ?cardPayload . ?cardPayload df:cardinality ?cardinality }
  FILTER(
    (?fromNode = ${startIri} && ?toNode = ${endIri}) ||
    (?fromNode = ${endIri} && ?toNode = ${startIri})
  )
}
LIMIT ${limit}`
      return {
        query,
        description: `精确筛选 ${start} 与 ${end} 之间已发布的业务关系；物理主外键列请再读关系资产 payload`,
        defaultLimit: 50,
      }
    }

    case "source-existence-check": {
      const keywords = (input.keywords ?? []).map(clean).filter(Boolean).slice(0, 10)
      if (keywords.length === 0) throw new Error("source-existence-check 至少需要一个 keyword")
      const types = (input.entityTypes ?? []).map(clean).filter(Boolean).slice(0, 20)
      const query = `${PREFIXES}
SELECT ?assetId ?type ?name WHERE {
  ?s df:entityId ?assetId ;
     df:entityType ?type .
  OPTIONAL { ?s df:name ?name }
  ${types.length ? `VALUES ?type { ${types.map(literal).join(" ")} }` : ""}
  VALUES ?keyword { ${keywords.map(literal).join(" ")} }
  FILTER(
    CONTAINS(LCASE(STR(?assetId)), LCASE(?keyword)) ||
    CONTAINS(LCASE(STR(?name)), LCASE(?keyword))
  )
}
LIMIT ${limit}`
      return {
        query,
        description: "按关键词核查当前发布图中是否存在某类事实/字段/指标；中文词或完整英文语义词更可靠，rma 等短缩写可能误命中 normalize 等词，应改用完整 assetId；空结果只表示当前版本未匹配，不等于业务世界绝对不存在",
        defaultLimit: 50,
      }
    }

    case "reverse-dependency-count": {
      const seeds = requireSeeds(input)
      const relations = (input.relations ?? []).map(clean).filter(Boolean).slice(0, 20)
      const targetValues = seeds.map(literal).join(" ")
      const relationValues = relations.length
        ? `VALUES ?relationName { ${relations.map(literal).join(" ")} }`
        : ""
      const query = `${PREFIXES}
SELECT ?sourceType ?relationName (COUNT(DISTINCT ?sourceId) AS ?cnt) WHERE {
  ?source df:entityId ?sourceId ;
          df:entityType ?sourceType ;
          df:relation ?node .
  ?node df:relationName ?relationName ;
        df:targetId ?targetId .
  VALUES ?targetId { ${targetValues} }
  ${relationValues}
}
GROUP BY ?sourceType ?relationName
ORDER BY DESC(?cnt)
LIMIT ${limit}`
      return {
        query,
        description: "按来源实体类型和关系统计指向 seeds 的反向依赖数量；用于补充 impact-analysis 的聚合视图",
        defaultLimit: 50,
      }
    }
  }
}

/** 供单元测试检查 IRI 编码；不对外导出为任意查询能力。 */
export const __testing = { iriForAssetId, DF, DATA }
