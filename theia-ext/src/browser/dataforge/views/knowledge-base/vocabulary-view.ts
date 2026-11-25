/**
 * 规范词表面板的纯函数：抽象类拆分与关系定义域展示。
 *
 * v1.5 清洗扩展引入 `abstract: true` 的抽象父类（Rule / RuleContainer）：
 * - 它们进 RDF 类层次，但**不计实体数**（后端 entityClassCount 只数具体类）；
 * - 面板若照旧平铺，会把「32 实体」显示成 34 条，且表格里出现没有实例的父类；
 * - 关系的 `domains[]`（hasRule 的 CleaningVersion ∪ RuleSet）也需要合并展示。
 *
 * 这里不依赖 React / Theia，便于单测。
 */

export type VocabularyEntityClass = {
  name: string
  label?: string
  relations?: string[]
  abstract?: boolean
}

export type VocabularyRelation = {
  name: string
  domain?: string
  domains?: string[]
  range?: string
  multiValued?: boolean
}

export type EntityClassSplit = {
  /** 具体类：计实体数、正常列表展示。 */
  concrete: VocabularyEntityClass[]
  /** 抽象父类：只进类层次，单独标注、不计实体数。 */
  abstract: VocabularyEntityClass[]
}

/** 按 `abstract` 标记拆分实体类，保持词表原顺序。 */
export function splitEntityClasses(classes: readonly VocabularyEntityClass[]): EntityClassSplit {
  const concrete: VocabularyEntityClass[] = []
  const abstract: VocabularyEntityClass[] = []
  for (const cls of classes) {
    if (cls.abstract) {
      abstract.push(cls)
    } else {
      concrete.push(cls)
    }
  }
  return { concrete, abstract }
}

/** 关系定义域展示：多域用 ∪ 连接；都缺省时返回空串（调用方展示占位符）。 */
export function formatRelationDomains(relation: VocabularyRelation): string {
  const many = (relation.domains || []).filter(domain => !!domain)
  if (many.length > 0) {
    return many.join(' ∪ ')
  }
  return relation.domain || ''
}
