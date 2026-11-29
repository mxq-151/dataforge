/**
 * 本体资产页签的纯模型层（数据指标 / 清洗规则 / 质检规则共用）。
 *
 * 只放无 React/CSS 依赖的装载与派生逻辑，供页签组件与单测共用：
 * - 清单摘要 + 详情 → AssetRow（payload/relations 展开 + 域解析 + 关联表）；
 * - 域口径：资产经关系挂到库表（字段引用取父表），再用表名规范
 *   `{分层}_{业务域}_{实体}_{周期}`（utils/tableConvention）解析业务域；
 *   关系缺失时回退 payload 表名字段，解析不出归「未分类」。
 */

import type { AssetDetailVO, AssetSummaryVO } from '../../api/ontology';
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

/** 解出内容根：兼容 payload 内层再包一层 { payload, relations } 的旧形态。 */
export function contentOf(detail: Pick<AssetDetailVO, 'payload' | 'relations'>): {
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
 * 字段引用 → 父表资产 id。
 * 字段 id 形如 `table:{cluster}/{db}/{table}/{column}`（body ≥ 5 段）；body 恰好 4 段
 * 视为表资产本身；非 `table:` 前缀（术语/域/其他指标等）返回 null。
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

/** 清单摘要 → 行：解析域与关联表（详情缺失时域为 null，走未分类）。 */
export function toRow(
  kind: OntologyAssetKind,
  summary: Pick<AssetSummaryVO, 'assetId' | 'entityType' | 'state' | 'assetVersion'>,
  detail?: AssetDetailVO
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
