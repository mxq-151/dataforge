/**
 * 语义规约发布历史页签的纯模型层（语义管理 → 发布历史）。
 *
 * 只放无 React/CSS 依赖的类型配置与派生逻辑，供页签组件与单测共用：
 * - 资源类型清单：模态框按此顺序逐类型读资产、分组展示；
 * - assetId 显示名：字段显示 `表.列`，其余取 assetId 末段；
 * - 类型分组：把逐类型装载结果收成模态框区块（总数 + 截断标记）。
 */

import type { AssetDetailVO, PendingAssetVO, PublishedAssetVO } from '../../api/semspec';
import { contentOf, leafOf, parentTableId, toRow, type SemspecAssetKind } from '../asset-catalog/semspecAssetModel';
import { parseTableName } from '../../utils/tableConvention';

/** 已发布资源表格按此清单的顺序分类型展示（同时是 /publish/assets 的 entityType 合并串）。 */
export interface ResourceTypeInfo {
  entityType: string;
  label: string;
}

/**
 * 固定的资源类型展示清单。
 *
 * 新读面 GET /publish/assets 的 entityType 支持逗号分隔多类型，一个发布版的
 * 全部资源一次请求即可取回（offset 分页累加），再按行内 entityType 分组展示。
 * 覆盖发布工作区的业务可读资产：语义词典、物理（库表/字段）、指标、
 * 清洗（规则/版本）与质检规则。
 */
export const RESOURCE_TYPES: ResourceTypeInfo[] = [
  { entityType: 'SemanticLexicon', label: '语义词典' },
  { entityType: 'SourceEntity', label: '库表' },
  { entityType: 'SourceField', label: '字段' },
  { entityType: 'Metric', label: '指标' },
  { entityType: 'CleaningRule', label: '清洗规则' },
  { entityType: 'CleaningVersion', label: '清洗版本' },
  { entityType: 'QualityRule', label: '质检规则' }
];

/**
 * 按展示清单顺序把条目按 entityType 分组；清单未收录的 entityType 按首次出现顺序追加，
 * label 取原子类型名，避免后端新增资源类型时被静默丢弃（导致统计数量与列表行数不一致）。
 */
function groupByResourceType<T>(
  items: T[],
  entityTypeOf: (item: T) => string
): Array<{ type: ResourceTypeInfo; hits: T[] }> {
  const types: ResourceTypeInfo[] = [...RESOURCE_TYPES];
  const known = new Set(types.map(type => type.entityType));
  for (const item of items) {
    const entityType = entityTypeOf(item);
    if (!known.has(entityType)) {
      known.add(entityType);
      types.push({ entityType, label: entityType });
    }
  }
  return types
    .map(type => ({ type, hits: items.filter(item => entityTypeOf(item) === type.entityType) }))
    .filter(group => group.hits.length > 0);
}

/** 模态框内单个类型下最多展示的资产名条数；超出截断并提示（计数仍取 total）。 */
export const NAME_LIST_CAP = 100;

/**
 * 资产的显示名：字段资产显示 `表.列`（字段 assetId 的末段是列名，不带表名有歧义），
 * 其余类型取 assetId 末段（表资产即表名，bdomain/term/metric 等 code 类 id 即业务码）。
 */
export function displayNameOf(assetId: string, entityType: string): string {
  const leaf = leafOf(assetId);
  if (entityType === 'SourceField') {
    const parent = parentTableId(assetId);
    if (parent && parent !== assetId) {
      return `${leafOf(parent)}.${leaf}`;
    }
  }
  return leaf;
}

/** 已发布表格里单个资源类型的展示区块。 */
export interface ResourceSection {
  entityType: string;
  label: string;
  /** 该类型的条目数（合并清单内按行内 entityType 计数）。 */
  total: number;
  /** 展示条目（≤ NAME_LIST_CAP）：资源 id + 显示名 + 生命周态 + 创建/更新时间 + 按类型的 payload 摘要；
   *  增量模式区块额外带变更类型（added/modified）。 */
  entries: Array<{
    assetId: string;
    name: string;
    state: string;
    changeType?: string;
    createdAt: string;
    updatedAt: string;
    meta: string;
  }>;
  /** total 超过展示条数时为 true（提示「仅展示前 N 条」）。 */
  truncated: boolean;
}

/** tableKind 取值的中文标签（payload.tableKind：fact/dim/other）。 */
const TABLE_KIND_LABEL: Record<string, string> = {
  fact: '事实表',
  dim: '维度表',
  other: '其他表'
};

const textOf = (payload: Record<string, unknown>, key: string): string => {
  const value = payload[key];
  return value === null || value === undefined ? '' : String(value);
};

const listOf = (payload: Record<string, unknown>, key: string): string[] => {
  const value = payload[key];
  return Array.isArray(value) ? value.map(String) : [];
};

const flagOf = (payload: Record<string, unknown>, key: string): boolean =>
  payload[key] === true || payload[key] === 'true';

/**
 * 按资源类型把 payload 折叠成一行摘要（列表页展示用）。
 *
 * 只取「看得懂且稳定」的结构事实，不做业务解释：
 * - 库表：库 · 事实/维表 · 列数 · 主键 · 外键数 · 注释；
 * - 字段：类型 · 可空性 · 主键 · 外键目标 · 注释；
 * - 其他类型：displayName/name/title · status · 描述。
 */
export function summarizePayload(
  entityType: string,
  payload?: Record<string, unknown> | null
): string {
  if (!payload) {
    return '';
  }
  const parts: string[] = [];
  if (entityType === 'SourceEntity') {
    const db = textOf(payload, 'db');
    if (db) {
      parts.push(db);
    }
    const kind = textOf(payload, 'tableKind');
    if (kind) {
      parts.push(TABLE_KIND_LABEL[kind] ?? kind);
    }
    const columnCount = payload.columnCount;
    if (typeof columnCount === 'number' && columnCount >= 0) {
      parts.push(`${columnCount} 列`);
    }
    const primaryKeys = listOf(payload, 'pkColumns').length > 0
      ? listOf(payload, 'pkColumns')
      : listOf(payload, 'keyFields');
    if (primaryKeys.length > 0) {
      parts.push(`主键 ${primaryKeys.join(',')}`);
    }
    const foreignKeyCount = Array.isArray(payload.foreignKeys) ? payload.foreignKeys.length : 0;
    if (foreignKeyCount > 0) {
      parts.push(`${foreignKeyCount} 个外键`);
    }
    const comment = textOf(payload, 'comment');
    if (comment) {
      parts.push(comment);
    }
  } else if (entityType === 'SourceField') {
    const type = textOf(payload, 'type');
    if (type) {
      parts.push(type);
    }
    if (payload.nullable === false) {
      parts.push('非空');
    } else if (payload.nullable === true) {
      parts.push('可空');
    }
    if (flagOf(payload, 'isPrimaryKey')) {
      parts.push('主键');
    }
    const refTable = textOf(payload, 'referencedTable');
    if (refTable) {
      const refColumn = textOf(payload, 'referencedColumn');
      parts.push(`外键→${refTable}${refColumn ? `.${refColumn}` : ''}`);
    }
    const comment = textOf(payload, 'comment');
    if (comment) {
      parts.push(comment);
    }
  } else {
    const name = textOf(payload, 'displayName') || textOf(payload, 'name') || textOf(payload, 'title');
    if (name) {
      parts.push(name);
    }
    const status = textOf(payload, 'status');
    if (status) {
      parts.push(status);
    }
    const description = textOf(payload, 'description') || textOf(payload, 'comment');
    if (description) {
      parts.push(description);
    }
  }
  return parts.filter(part => part.length > 0).join(' · ');
}

/**
 * 已发布资源分组（新读面口径）：单一合并清单（/publish/assets 多类型逗号请求）
 * 按行内 entityType 分组，顺序随 RESOURCE_TYPES。
 *
 * - 发布版只含已发布资产：state 固定 published（无草稿/墓碑行）；
 * - 行内只有 publishedAt（进入该发布版的时间）：updatedAt 取它，createdAt 置空；
 * - meta 与待发布口径一致：payload（{payload,relations} 包裹兼容）解包后按类型折叠摘要。
 *
 * @param assets 合并清单行（includePayload=true 的结果）
 * @param total 服务端整体总数（写入 VersionResources.total 供页签头展示）
 */
export function buildResourceSections(
  assets: PublishedAssetVO[],
  total: number
): { sections: ResourceSection[]; total: number } {
  const sections: ResourceSection[] = groupByResourceType(assets, asset => asset.entityType)
    .map(({ type, hits }) => {
      const capped = hits.slice(0, NAME_LIST_CAP);
      return {
        entityType: type.entityType,
        label: type.label,
        total: hits.length,
        entries: capped.map(asset => ({
          assetId: asset.assetId,
          name: displayNameOf(asset.assetId, type.entityType),
          state: 'published',
          createdAt: '',
          updatedAt: asset.publishedAt ?? '',
          meta: summarizePayload(
            type.entityType,
            contentOf({ payload: asset.payload ?? {}, relations: null }).payload
          )
        })),
        truncated: hits.length > capped.length
      };
    });
  return { sections, total };
}

/**
 * 增量模式的变更清单按资源类型分组（与 buildResourceSections 同构，条目带 changeType）：
 * 顺序随 RESOURCE_TYPES，摘要/显示名口径一致，超 NAME_LIST_CAP 截断并标记。
 */
export function buildDeltaSections(
  changes: Array<{ asset: PublishedAssetVO; changeType: 'added' | 'modified' }>
): ResourceSection[] {
  return groupByResourceType(changes, change => change.asset.entityType)
    .map(({ type, hits }) => {
      const capped = hits.slice(0, NAME_LIST_CAP);
      return {
        entityType: type.entityType,
        label: type.label,
        total: hits.length,
        entries: capped.map(({ asset, changeType }) => ({
          assetId: asset.assetId,
          name: displayNameOf(asset.assetId, type.entityType),
          state: 'published',
          changeType,
          createdAt: '',
          updatedAt: asset.publishedAt ?? '',
          meta: summarizePayload(
            type.entityType,
            contentOf({ payload: asset.payload ?? {}, relations: null }).payload
          )
        })),
        truncated: hits.length > capped.length
      };
    });
}

/** 待发布变更类型文案（后端 publish/pending 的 changeType）。 */
export const PENDING_CHANGE_LABEL: Record<string, string> = {
  added: '新增',
  modified: '修改',
  deleted: '删除'
};

/** 后端 /releases/pending 的 state 是数字工作区状态：0=草稿，1=已审批。 */
const pendingStateKey = (state: number | null | undefined): string =>
  state === 1 ? 'approved' : 'draft';

/** 待发布页签里单个资源类型的分组。 */
export interface PendingSection {
  entityType: string;
  label: string;
  total: number;
  entries: Array<{
    assetId: string;
    name: string;
    changeType: string;
    state: string;
    updatedAt: string;
    meta: string;
  }>;
  truncated: boolean;
}

/**
 * 待发布增量按资源类型分组：只保留有变更的类型，顺序随 RESOURCE_TYPES（与全部资源口径一致）。
 * 变更明细来自后端 publish/pending，不再按 scope=latest 全量装载，避免把已发布资产算进来。
 */
export function buildPendingSections(assets: PendingAssetVO[]): PendingSection[] {
  return groupByResourceType(assets, asset => asset.entityType)
    .map(({ type, hits }) => {
      const capped = hits.slice(0, NAME_LIST_CAP);
      return {
        entityType: type.entityType,
        label: type.label,
        total: hits.length,
        entries: capped.map(asset => ({
          assetId: asset.assetId,
          name: displayNameOf(asset.assetId, asset.entityType),
          changeType: asset.changeType,
          state: pendingStateKey(asset.state),
          updatedAt: asset.updatedAt ?? '',
          // 清单 payload 与详情同构（可能是 {payload,relations} 信封），统一解包后再总结
          meta: summarizePayload(
            asset.entityType,
            contentOf({ payload: asset.payload ?? {}, relations: null }).payload
          )
        })),
        truncated: hits.length > capped.length
      };
    });
}

/**
 * 增量模式：本发布版相对上一发布版的资源变更。
 *
 * 口径与待发布增量一致（后端 /publish/pending 的工作区对比逻辑）：
 * - assetId 不在上一版本 → 新增（added）；
 * - assetId 在但 contentHash 不同（含一侧为 null）→ 修改（modified）；
 * - assetId 在且 contentHash 相同 → 未变化，不进入结果。
 *
 * @param current 本版本资源清单（/publish/assets 行）
 * @param previous 上一版本资源清单；null = 没有上一版本（首个发布版），全部按新增计
 */
export function diffPublishedAssets(
  current: PublishedAssetVO[],
  previous: PublishedAssetVO[] | null
): Array<{ asset: PublishedAssetVO; changeType: 'added' | 'modified' }> {
  const prevByAssetId = new Map<string, PublishedAssetVO>();
  for (const asset of previous ?? []) {
    prevByAssetId.set(asset.assetId, asset);
  }
  const result: Array<{ asset: PublishedAssetVO; changeType: 'added' | 'modified' }> = [];
  for (const asset of current) {
    const before = prevByAssetId.get(asset.assetId);
    if (!before) {
      result.push({ asset, changeType: 'added' });
    } else if ((before.contentHash ?? null) !== (asset.contentHash ?? null)) {
      result.push({ asset, changeType: 'modified' });
    }
  }
  return result;
}

/** 状态徽章文案：published 仅用于发布版快照，approved 用于待发布的工作区已审批资产。 */
export const PUBLISH_STATE_LABEL: Record<string, string> = {
  published: '已发布',
  approved: '已审批',
  deleted: '已删除',
  draft: '草稿'
};

/**
 * 发布时间格式化为 `YYYY-MM-DD HH:mm:ss`（时间线节点的展示口径）。
 * 非法时间原样返回入参，不造时间。
 */
export function formatPublishTime(value: string | null | undefined): string {
  if (!value) {
    return '';
  }
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) {
    return value;
  }
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;
}

/** 资源创建时间：精确到分钟（清单条目空间有限，秒没有信息量）。 */
export function formatAssetTime(value: string | null | undefined): string {
  const full = formatPublishTime(value);
  return full.length >= 16 ? full.slice(0, 16) : full;
}

// ── 域展开（域 → 资源类型 → 资源，点击资源看只读详情）────────────

export interface DomainResourceTypeInfo {
  entityType: string;
  label: string;
  /** 解析域归属是否需要资产详情（关系/payload 才有表线索；false 时仅凭 assetId 即可）。 */
  needDetail: boolean;
}

/**
 * 域展开下的资源类型（按展示顺序）：库表 / 指标 / 清洗规则 / 清洗版本 / 质检规则。
 * 字段（SourceField）跟随其表、建模资源（术语/实体/关系/维度）不归属单一业务域，均不在此列。
 */
export const DOMAIN_RESOURCE_TYPES: DomainResourceTypeInfo[] = [
  { entityType: 'SourceEntity', label: '库表', needDetail: false },
  { entityType: 'Metric', label: '指标', needDetail: true },
  { entityType: 'CleaningRule', label: '清洗规则', needDetail: true },
  { entityType: 'CleaningVersion', label: '清洗版本', needDetail: true },
  { entityType: 'QualityRule', label: '质检规则', needDetail: true }
]

/**
 * 单节点（发布版/待发布）解析域归属的详情上限：
 * 指标/清洗/质检要读 relations 才知道挂在哪张表，超上限的条目域归「未分类」并提示。
 */
export const DOMAIN_DETAIL_CAP = 300;

/**
 * 从资产内容（清单 payload 或详情 payload，均兼容 {payload,relations} 信封）读
 * SourceEntity 的语义规约域声明 payload.businessDomains（数组或逗号分隔串）。
 *
 * 这是域归属的第一来源：建表语句 TBLPROPERTIES 声明 business_domains →
 * 元数据同步 → 语义规约 payload.businessDomains / belongsToBusinessDomain 关系。
 * 读不到（未声明）返回空数组，调用方回落表名规范解析。
 */
export function declaredDomainsOf(content?: unknown): string[] {
  if (!content || typeof content !== 'object') {
    return [];
  }
  const { payload } = contentOf({
    payload: content as Record<string, unknown>,
    relations: null
  });
  const raw = payload.businessDomains;
  const list = Array.isArray(raw)
    ? raw.map(String)
    : typeof raw === 'string' && raw.trim() !== ''
      ? raw.split(',')
      : [];
  return list.map(code => code.trim()).filter(code => code !== '');
}

/**
 * 单资产 → 业务域码列表（一表可属多域）：
 * - 库表：优先语义规约域声明（payload.businessDomains，来自建表语句 business_domains 声明），
 *   未声明时回落表名规范解析（`{分层}_{域}_{实体}_{周期}`，第 2 段即域）；
 * - 指标/清洗/质检：关系字段引用 → 父表 → 表名解析，payload.sourceTable 兜底（toRow 内部实现）；
 * - 解析不出返回空数组（未分类）。
 *
 * @param content 清单行 payload（includePayload=true）或详情 payload；库表域声明从此读
 */
export function resolveDomainsFor(
  entityType: string,
  assetId: string,
  detail?: AssetDetailVO | Record<string, unknown> | null
): string[] {
  if (entityType === 'SourceEntity') {
    const declared = declaredDomainsOf(detail ?? null);
    if (declared.length > 0) {
      return declared;
    }
    const parsed = parseTableName(leafOf(assetId)).domainCode;
    return parsed ? [parsed] : [];
  }
  const kind: SemspecAssetKind | null =
    entityType === 'Metric'
      ? 'metric'
      : entityType === 'QualityRule'
        ? 'quality'
        : entityType === 'CleaningRule' || entityType === 'CleaningVersion'
          ? 'cleaning'
          : null;
  if (!kind) {
    return [];
  }
  const row = toRow(
    kind,
    { assetId, entityType, state: 'published', assetVersion: 0 },
    detail as AssetDetailVO | undefined,
    undefined,
    { allowAmbiguousFourSegmentTable: true }
  );
  // 发布历史的域筛选保留“一资产可属多域”：返回全部关联表的域，而不是主表域。
  return row.domainCodes;
}

/** 域展开下单个资源条目（域归属已在装载阶段解析好；空数组 = 未分类）。 */
export interface DomainResourceEntry {
  entityType: string;
  assetId: string;
  domainCodes: string[];
}

/** 展开某个域后的资源分组（只保留该域下有资源的类型，顺序随 DOMAIN_RESOURCE_TYPES）。 */
export interface DomainResourceGroup {
  entityType: string;
  label: string;
  total: number;
  entries: Array<{ assetId: string; name: string; domainCodes: string[] }>;
}

/**
 * 把已解析域归属的资源条目按域过滤并按类型分组。
 * `domainCode` 传 null 表示筛选「未分类」条目（domainCodes 为空）。
 * 多域条目会出现在其归属的每个域下（如一表可属多个域）。
 */
export function buildDomainGroups(
  entries: DomainResourceEntry[],
  domainCode: string | null
): DomainResourceGroup[] {
  const hit = entries.filter(entry =>
    domainCode === null
      ? entry.domainCodes.length === 0
      : entry.domainCodes.includes(domainCode)
  );
  const groups: DomainResourceGroup[] = [];
  for (const type of DOMAIN_RESOURCE_TYPES) {
    const typed = hit.filter(entry => entry.entityType === type.entityType);
    if (typed.length === 0) {
      continue;
    }
    groups.push({
      entityType: type.entityType,
      label: type.label,
      total: typed.length,
      entries: typed.map(entry => ({
        assetId: entry.assetId,
        name: displayNameOf(entry.assetId, entry.entityType),
        domainCodes: entry.domainCodes
      }))
    });
  }
  return groups;
}

