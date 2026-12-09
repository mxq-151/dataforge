/**
 * 本体资产页签的纯模型层（数据指标 / 清洗规则 / 质检规则共用）。
 *
 * 只放无 React/CSS 依赖的装载与派生逻辑，供页签组件与单测共用：
 * - 清单条目（/publish/assets 行，内容随清单带回）或摘要+详情 → AssetRow
 *   （payload/relations 展开 + 域解析 + 关联表）；
 * - 域口径：资产经关系挂到库表（字段引用取父表），再用表名规范
 *   `{分层}_{业务域}_{实体}_{周期}`（utils/tableConvention）解析业务域；
 *   关系缺失时回退 payload 表名字段，解析不出归「未分类」。
 */

import type { AssetDetailVO, AssetFieldVO, PublishedAssetVO } from '../../api/ontology';
import { parseTableName } from '../../utils/tableConvention';

/** 页签种类：数据指标 / 清洗规则 / 质检规则。 */
export type OntologyAssetKind = 'metric' | 'cleaning' | 'quality';

type JsonObject = Record<string, unknown>;

/** 未分类域 key（展示层负责转成「未分类」）。 */
export const UNCLASSIFIED_KEY = '__unclassified__';

/** 每类页签装载的实体类型与展示元数据。 */
export const KIND_CONFIG: Record<
  OntologyAssetKind,
  { label: string; entityTypes: string[]; emptyText: string; searchPlaceholder: string }
> = {
  metric: {
    label: '数据指标',
    entityTypes: ['Metric'],
    emptyText: '暂无已发布指标',
    searchPlaceholder: '搜索指标名 / 编码...'
  },
  cleaning: {
    label: '清洗规则',
    entityTypes: ['CleaningRule', 'CleaningVersion'],
    emptyText: '暂无已发布清洗规则/版本',
    searchPlaceholder: '搜索规则编码 / 版本号...'
  },
  quality: {
    label: '质检规则',
    entityTypes: ['QualityRule'],
    emptyText: '暂无已发布质检规则',
    searchPlaceholder: '搜索规则名 / 类型...'
  }
};

/** 单条资产行：payload/relations 展开 + 域解析结果。 */
export interface AssetRow {
  assetId: string;
  entityType: string;
  state: string;
  assetVersion: number;
  payload: JsonObject;
  relations: JsonObject;
  /** 解析出的业务域码；null = 未分类。 */
  domainCode: string | null;
  /** 资产涉及的全部域码（多表跨域时用于展示）。 */
  domainCodes: string[];
  /** 关联的父表资产 id（按关系展开，保持出现顺序）。 */
  tableIds: string[];
}

/** 内容形态：新旧读面共有的最小结构（payload 必有，relations 可能缺失）。 */
export interface AssetContentLike {
  payload?: unknown;
  relations?: unknown;
}

/** 解出内容根：兼容 payload 内层再包一层 { payload, relations } 的旧形态。 */
export function contentOf(detail: AssetContentLike): {
  payload: JsonObject;
  relations: JsonObject;
} {
  const asObj = (value: unknown): JsonObject =>
    value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonObject) : {};
  const root = asObj(detail.payload);
  const inner = asObj(root.payload);
  const payload = Object.keys(inner).length > 0 ? inner : root;
  const innerRel = asObj(root.relations);
  const relations = Object.keys(innerRel).length > 0 ? innerRel : asObj(detail.relations);
  return { payload, relations };
}

export function textOf(payload: JsonObject, key: string): string {
  const value = payload[key];
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return '';
}

/** 关系取值统一成字符串数组（单值/多值都兼容）。 */
export function relList(relations: JsonObject, key: string): string[] {
  const value = relations[key];
  if (typeof value === 'string') {
    return value ? [value] : [];
  }
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

/** assetId 末段（`:body` 剥前缀，`/` 取最后一段）——表资产即表名。 */
export function leafOf(assetId: string): string {
  const body = assetId.includes(':') ? assetId.slice(assetId.indexOf(':') + 1) : assetId;
  const slash = body.lastIndexOf('/');
  return slash >= 0 ? body.slice(slash + 1) : body;
}

/**
 * 字段引用 → 父表资产 id（旧四段表身份的启发式解析）。
 *
 * 旧字段 id 形如 `table:{cluster}/{catalog}/{db}/{table}/{column}`（body ≥ 5 段）；
 * body 恰好 4 段视为表资产本身。新身份表为 3 段、字段为 4 段，与旧表 ID 同形，
 * 精确归属必须使用 resolveParentTableId（结合已加载表集合或 hasField 声明）。
 * 非 `table:` 前缀（术语/域/其他指标等）返回 null。
 */
export function parentTableId(ref: string): string | null {
  if (!ref.startsWith('table:')) {
    return null;
  }
  const body = ref.slice('table:'.length);
  const segments = body.split('/').filter(Boolean);
  if (segments.length < 4) {
    return null;
  }
  return segments.length === 4 ? ref : `table:${segments.slice(0, -1).join('/')}`;
}

/**
 * 在已发布表 ID 集合中解析字段的父表：
 * 1. 表 content.relations.hasField 已声明的归属优先；
 * 2. 否则要求字段 id 以某个已加载表 ID + `/` 为前缀（最长匹配，兼容新旧段数）；
 * 3. 无法确认时返回 null，避免把表资产误判成字段。
 */
export function resolveParentTableId(
  fieldAssetId: string,
  tableIds: Iterable<string>,
  declaredParentIds: ReadonlyMap<string, string> = new Map()
): string | null {
  const declared = declaredParentIds.get(fieldAssetId);
  if (declared) {
    return declared;
  }
  const candidates = [...tableIds]
    .filter(tableId => fieldAssetId.startsWith(`${tableId}/`))
    .sort((a, b) => b.length - a.length);
  return candidates[0] ?? null;
}

/** payload.ordinal（兼容字符串与 {payload:{...}} 包裹），缺失排最后。 */
export function fieldOrdinal(payload: unknown): number {
  const { payload: content } = contentOf({ payload });
  const raw = content.ordinal;
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
  return Number.isFinite(num) ? num : Number.MAX_SAFE_INTEGER;
}

/**
 * 发布版表 + 字段清单 → 表详情（AssetDetailVO 形态，替代旧按 assetId 的单表详情接口）。
 *
 * 字段归属优先使用表 content.relations.hasField（后端写入的精确父子关系），
 * 再用已加载表 ID 前缀兜底；不能按固定段数切父表（新旧身份段数不同）。
 * 字段先按 payload.ordinal 排序再分组，保证按建表列序展示。
 */
export function buildTableDetails(
  tables: PublishedAssetVO[],
  fields: PublishedAssetVO[]
): Record<string, AssetDetailVO> {
  const tableIds = new Set(tables.map(table => table.assetId));
  const declaredParents = new Map<string, string>();
  for (const table of tables) {
    const { relations } = contentOf({ payload: table.payload ?? undefined });
    for (const fieldRef of relList(relations, 'hasField')) {
      // hasField 是后端写入的精确父子声明，允许字段仍使用迁移前的旧 cluster/catalog 身份。
      declaredParents.set(fieldRef, table.assetId);
    }
  }

  const sortedFields = [...fields].sort(
    (a, b) => fieldOrdinal(a.payload) - fieldOrdinal(b.payload) || a.assetId.localeCompare(b.assetId)
  );
  const byTable = new Map<string, AssetFieldVO[]>();
  for (const field of sortedFields) {
    const parentId = resolveParentTableId(field.assetId, tableIds, declaredParents);
    if (!parentId || parentId === field.assetId) {
      continue;
    }
    const list = byTable.get(parentId) ?? [];
    list.push({
      assetId: field.assetId,
      entityType: field.entityType,
      assetVersion: field.assetVersion,
      state: 'published',
      contentHash: field.contentHash,
      payload: field.payload ?? {}
    });
    byTable.set(parentId, list);
  }

  const out: Record<string, AssetDetailVO> = {};
  for (const table of tables) {
    out[table.assetId] = {
      assetId: table.assetId,
      entityType: table.entityType,
      assetVersion: table.assetVersion,
      state: 'published',
      contentHash: table.contentHash,
      deleteTag: 0,
      publishVersion: null,
      payload: table.payload ?? {},
      relations: null,
      fields: byTable.get(table.assetId) ?? []
    };
  }
  return out;
}

/** 从一组表引用解析域码集合：表名规范解析业务域，未命中规范的表不贡献域。 */
export function domainsOfTableIds(tableIds: string[]): string[] {
  const domains: string[] = [];
  const seen = new Set<string>();
  for (const tableId of tableIds) {
    const parsed = parseTableName(leafOf(tableId));
    if (parsed.domainCode && !seen.has(parsed.domainCode)) {
      seen.add(parsed.domainCode);
      domains.push(parsed.domainCode);
    }
  }
  return domains;
}

/** 各类资产参与域解析的关系键（字段/表引用）。 */
export function domainRelationKeys(kind: OntologyAssetKind, entityType: string): string[] {
  if (kind === 'metric') {
    return ['fromField', 'timeField'];
  }
  if (kind === 'cleaning') {
    return entityType === 'CleaningVersion' ? ['appliesToField'] : ['targetsField'];
  }
  // 质检规则的 on 可指向表或字段，parentTableId 两者都兼容。
  return ['on'];
}

/** payload 里兜底的表名键（关系缺失时用，如 CleaningVersion.sourceTable 必填）。 */
export function payloadTableHints(kind: OntologyAssetKind, payload: JsonObject): string[] {
  const hint = textOf(payload, 'sourceTable');
  if ((kind === 'cleaning' || kind === 'metric') && hint) {
    return [hint];
  }
  return [];
}

/** 清单摘要最小形状（发布版行 / 旧读面摘要行共有的字段）。 */
export interface AssetSummaryLike {
  assetId: string;
  entityType: string;
  state: string;
  assetVersion: number;
}

/** 清单摘要 → 行：解析域与关联表（详情缺失时域为 null，走未分类）。 */
export function toRow(
  kind: OntologyAssetKind,
  summary: AssetSummaryLike,
  detail?: AssetContentLike
): AssetRow {
  const { payload, relations } = detail
    ? contentOf(detail)
    : { payload: {} as JsonObject, relations: {} as JsonObject };
  const tableIds: string[] = [];
  const seenTables = new Set<string>();
  const pushTable = (ref: string) => {
    const parentId = parentTableId(ref);
    if (parentId && !seenTables.has(parentId)) {
      seenTables.add(parentId);
      tableIds.push(parentId);
    }
  };
  if (detail) {
    for (const key of domainRelationKeys(kind, summary.entityType)) {
      for (const ref of relList(relations, key)) {
        pushTable(ref);
      }
    }
  }
  // 关系缺失时的兜底：payload 里的表名（db.table / 资产 id 形态都由 parseTableName 处理）。
  const domainCodes = domainsOfTableIds(tableIds);
  for (const hint of payloadTableHints(kind, payload)) {
    const parsed = parseTableName(hint);
    if (parsed.domainCode && !domainCodes.includes(parsed.domainCode)) {
      domainCodes.push(parsed.domainCode);
    }
  }
  // 主域：多域时取第一个（关系展开顺序）；全部解析不出 → 未分类。
  return {
    assetId: summary.assetId,
    entityType: summary.entityType,
    state: summary.state,
    assetVersion: summary.assetVersion,
    payload,
    relations,
    domainCode: domainCodes.length > 0 ? domainCodes[0] : null,
    domainCodes,
    tableIds
  };
}

/** 节点主标题：指标名/规则编码/版本号，缺失时退回 assetId 末段。 */
export function rowTitle(kind: OntologyAssetKind, row: AssetRow): string {
  const { payload } = row;
  if (kind === 'metric') {
    return textOf(payload, 'name') || textOf(payload, 'code') || leafOf(row.assetId);
  }
  if (kind === 'cleaning') {
    if (row.entityType === 'CleaningVersion') {
      return (
        textOf(payload, 'cleaningVersion') || textOf(payload, 'rulesetCode') || leafOf(row.assetId)
      );
    }
    return textOf(payload, 'ruleCode') || leafOf(row.assetId);
  }
  return (
    textOf(payload, 'name') ||
    textOf(payload, 'ruleName') ||
    textOf(payload, 'ruleCode') ||
    leafOf(row.assetId)
  );
}

/** 节点副标题（右侧灰字）：编码/单位/动作/严重度等一眼可辨的字段。 */
export function rowSubtitle(kind: OntologyAssetKind, row: AssetRow): string {
  const { payload } = row;
  if (kind === 'metric') {
    return [textOf(payload, 'code'), textOf(payload, 'unit')].filter(Boolean).join(' · ');
  }
  if (kind === 'cleaning') {
    if (row.entityType === 'CleaningVersion') {
      return [textOf(payload, 'rulesetCode'), textOf(payload, 'status')].filter(Boolean).join(' · ');
    }
    return [textOf(payload, 'action'), textOf(payload, 'phase')].filter(Boolean).join(' · ');
  }
  return [textOf(payload, 'ruleType'), textOf(payload, 'severity')].filter(Boolean).join(' · ');
}

/**
 * 已发布资源条目（GET /v2/publish/assets 行）→ 行。
 * 发布版只含已发布资产（state 固定 published），内容随清单直接带回，
 * payload 是 `{ payload, relations }` 包裹形态（contentOf 兼容解包）；
 * includePayload=false 的引用行 payload 为 null，等价无详情（域走未分类）。
 */
export function toRowFromPublished(kind: OntologyAssetKind, asset: PublishedAssetVO): AssetRow {
  return toRow(
    kind,
    {
      assetId: asset.assetId,
      entityType: asset.entityType,
      state: 'published',
      assetVersion: asset.assetVersion
    },
    // contentOf 以 detail.payload 为内容根：新接口的 payload（{ payload, relations } 包裹
    // 或播种器裸属性包）正是内容根，套一层 { payload } 送入，null（引用行）等价无详情。
    { payload: asset.payload ?? undefined }
  );
}

/** collectPublishedAssets 选项：单页条数与最大页数（防失控大清单）。 */
export interface CollectOptions {
  /** 单页条数（/publish/assets 后端上限 100），默认 100。 */
  pageSize?: number;
  /** 最多取多少页，超出停止并置 truncated，默认 10。 */
  maxPages?: number;
}

/** 分页累加结果：rows 全部条目、total 服务端总数、truncated 是否因页数上限截断。 */
export interface CollectResult<T> {
  rows: T[];
  total: number;
  truncated: boolean;
}

/**
 * offset/limit 分页累加器（对齐 /publish/assets 的 offset 语义）：
 * 逐页取数，直到取满 total / 出现空页 / 达到 maxPages 页。fetchPage 由调用方注入
 * （组件里包 ontologyApi.listPublishedAssets），本函数不触网，流程可单测。
 */
export async function collectPublishedAssets<T>(
  fetchPage: (offset: number, limit: number) => Promise<{ assets: T[]; total: number }>,
  options: CollectOptions = {}
): Promise<CollectResult<T>> {
  const pageSize = options.pageSize ?? 100;
  const maxPages = options.maxPages ?? 10;
  const rows: T[] = [];
  let total = 0;
  for (let page = 0; page < maxPages; page += 1) {
    const batch = await fetchPage(page * pageSize, pageSize);
    total = batch.total;
    const assets = batch.assets ?? [];
    rows.push(...assets);
    if (rows.length >= total || assets.length === 0) {
      return { rows, total, truncated: false };
    }
  }
  // 达到页数上限仍未取满：按截断处理，让页面给出显式提示。
  return { rows, total, truncated: rows.length < total };
}
