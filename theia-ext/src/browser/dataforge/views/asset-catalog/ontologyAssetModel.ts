/**
 * 本体资产页签的纯模型层（数据指标 / 清洗规则 / 质检规则共用）。
 *
 * 只放无 React/CSS 依赖的装载与派生逻辑，供页签组件与单测共用：
 * - 清单条目（/publish/assets 行，内容随清单带回）或摘要+详情 → AssetRow
 *   （payload/relations 展开 + 主表归属 + 关联表 + 业务域辅助信息）；
 * - 分组口径：每条资产只归一个主表，优先级为 payload.sourceTable → 显式关系/
 *   计算口径/目标字段 → 清洗规则资产路径；字段父表必须用已发布 SourceEntity
 *   清单精确匹配，不能按斜杠段数猜测（新身份 table:{engine}/{db}/{table}
 *   与旧字段 ID 段数相同）。没有任何真实表证据时归「未关联表」；
 * - 业务域只保留为详情辅助徽章：由关联表名规范或表声明解析，不参与左树分组。
 */

import type { AssetDetailVO, AssetFieldVO, PublishedAssetVO } from '../../api/ontology';
import { parseTableName, TABLE_LAYERS } from '../../utils/tableConvention';

/** 页签种类：数据指标 / 清洗规则 / 质检规则。 */
export type OntologyAssetKind = 'metric' | 'cleaning' | 'quality';

type JsonObject = Record<string, unknown>;

/** 未分类业务域 key（仅用于详情辅助信息，不参与按表分组）。 */
export const UNCLASSIFIED_KEY = '__unclassified__';

/** 未关联到任何已发布表的资产分组 key（展示层转成「未关联表」）。 */
export const UNLINKED_TABLE_KEY = '__unlinked_table__';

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

/** 单条资产行：payload/relations 展开 + 主表归属 + 业务域辅助信息。 */
export interface AssetRow {
  assetId: string;
  entityType: string;
  state: string;
  assetVersion: number;
  payload: JsonObject;
  relations: JsonObject;
  /** 主归属表资产 id；null = 没有可信的已发布表身份（仍可能有裸表名证据）。 */
  tableId: string | null;
  /** 分组稳定 key：优先表资产 id，其次 `name:db.table`，最后 UNLINKED_TABLE_KEY。 */
  tableKey: string;
  /** 主表展示名 `db.table`；无库名时退化为表名，未关联为 null。 */
  tableLabel: string | null;
  /** 资产涉及的全部表资产 id（含明确声明但未出现在本次清单中的 table: 引用）。 */
  tableIds: string[];
  /** 解析出的主业务域码；null = 未解析出（仅用于详情徽章）。 */
  domainCode: string | null;
  /** 资产涉及的全部业务域码（多表跨域时用于详情展示）。 */
  domainCodes: string[];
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

/** 表清单与字段归属索引：已发布表身份与 hasField 声明是父表判定的优先依据。 */
export interface TableDirectory {
  /** 已发布 SourceEntity 的完整 assetId 集合。 */
  ids: Set<string>;
  /** 表名 / `db.table`（小写）→ 表 assetId，用于 payload.sourceTable 裸表名。 */
  byName: Map<string, string>;
  /** 同名键对应多个表资产时标记歧义，不能取第一个冒充归属。 */
  ambiguousNames: Set<string>;
  /** 表 assetId → `db.table` 展示名。 */
  labels: Map<string, string>;
  /** 表 assetId → 已声明业务域码（payload.businessDomains / belongsToBusinessDomain）。 */
  domains: Map<string, string[]>;
  /** 字段 assetId → 父表 assetId（表 relations.hasField 的精确声明）。 */
  fieldParents: Map<string, string>;
}

function parseJsonValue(value: unknown): unknown {
  if (typeof value !== 'string') {
    return value;
  }
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function asObject(value: unknown): JsonObject {
  const parsed = parseJsonValue(value);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as JsonObject) : {};
}

function textValues(value: unknown): string[] {
  const parsed = parseJsonValue(value);
  let values: unknown[];
  if (Array.isArray(parsed)) {
    values = parsed;
  } else if (typeof parsed === 'string') {
    values = parsed.split(',');
  } else if (parsed !== undefined) {
    // JSON 对象/数字不是引用列表，不能回退去 split 原始 JSON 文本。
    return [];
  } else if (typeof value === 'string') {
    values = value.split(',');
  } else {
    values = [];
  }
  return values
    .map(item => (typeof item === 'string' ? item.trim() : ''))
    .filter(Boolean);
}

/** 从一组表引用解析业务域码集合（保留给资产概况等旧调用；左树已改为按表）。 */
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

/** 从表资产 id 取库名：新旧身份的库名都在表名前一段。 */
export function databaseOfTableId(tableId: string): string {
  const body = tableId.startsWith('table:') ? tableId.slice('table:'.length) : tableId;
  const segments = body.split('/').filter(Boolean);
  return segments.length >= 2 ? segments[segments.length - 2] : '';
}

/** 表资产 id → `db.table`；段数不足时只返回能确认的表名。 */
export function tableLabelOfId(tableId: string): string {
  const table = leafOf(tableId);
  const db = databaseOfTableId(tableId);
  return db ? `${db}.${table}` : table;
}

/**
 * 已发布表清单 → 精确归属索引。
 * 入参也兼容纯 assetId（单测/轻量调用）；正式页面传入 SourceEntity 发布行，
 * 以读取 db/table、hasField 与业务域声明。
 */
export function createTableDirectory(
  tables: Iterable<PublishedAssetVO | string> = []
): TableDirectory {
  const directory: TableDirectory = {
    ids: new Set(),
    byName: new Map(),
    ambiguousNames: new Set(),
    labels: new Map(),
    domains: new Map(),
    fieldParents: new Map()
  };
  for (const item of tables) {
    const assetId = typeof item === 'string' ? item : item.assetId;
    if (!assetId || !assetId.startsWith('table:')) {
      continue;
    }
    directory.ids.add(assetId);
    let tableName = leafOf(assetId);
    let dbName = databaseOfTableId(assetId);
    const domains: string[] = [];
    if (typeof item !== 'string' && item.payload) {
      const { payload, relations } = contentOf({ payload: item.payload });
      tableName = textOf(payload, 'table') || textOf(payload, 'tableName') || tableName;
      dbName = textOf(payload, 'db') || textOf(payload, 'database') || textOf(payload, 'schema') || dbName;
      for (const domainRef of [
        ...textValues(payload.businessDomains),
        ...textValues(payload.domainCodes),
        ...textValues(payload.domainCode),
        ...textValues(relList(relations, 'belongsToBusinessDomain'))
      ]) {
        const domain = domainRef.replace(/^bdomain:/, '');
        if (domain && !domains.includes(domain)) {
          domains.push(domain);
        }
      }
      for (const fieldRef of relList(relations, 'hasField')) {
        directory.fieldParents.set(fieldRef, assetId);
      }
    }
    const label = dbName && !tableName.includes('.') ? `${dbName}.${tableName}` : tableName;
    directory.labels.set(assetId, label);
    directory.domains.set(assetId, domains);
    const nameKeys = new Set([tableName.toLowerCase(), leafOf(tableName).toLowerCase()]);
    if (dbName) {
      nameKeys.add(`${dbName}.${tableName}`.toLowerCase());
    }
    for (const key of nameKeys) {
      const existing = directory.byName.get(key);
      if (existing && existing !== assetId) {
        directory.ambiguousNames.add(key);
      } else {
        directory.byName.set(key, assetId);
      }
    }
  }
  return directory;
}

const EMPTY_TABLE_DIRECTORY: TableDirectory = createTableDirectory();
const BARE_TABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/;

export type TableDirectoryInput = TableDirectory | Iterable<PublishedAssetVO | string>;

function asTableDirectory(input: TableDirectoryInput | undefined): TableDirectory {
  if (!input) {
    return EMPTY_TABLE_DIRECTORY;
  }
  if (typeof (input as TableDirectory).ids?.has === 'function') {
    return input as TableDirectory;
  }
  return createTableDirectory(input as Iterable<PublishedAssetVO | string>);
}

/** 关系中的表/字段引用 → 已发布表 id；只认精确表、已声明父表或表 ID 前缀。 */
export function resolveTableRef(
  ref: string,
  directory: TableDirectory,
  allowAmbiguousFourSegmentTable = false
): string | null {
  if (!ref.startsWith('table:')) {
    return null;
  }
  if (directory.ids.has(ref)) {
    return ref;
  }
  const declared = directory.fieldParents.get(ref);
  if (declared && directory.ids.has(declared)) {
    return declared;
  }
  // 最长前缀匹配，避免同名前缀表误归属；新三段/旧四段身份都适用。
  let matched: string | null = null;
  for (const tableId of directory.ids) {
    if (ref.startsWith(`${tableId}/`) && (!matched || tableId.length > matched.length)) {
      matched = tableId;
    }
  }
  if (matched) {
    return matched;
  }
  // 旧字段身份至少 5 段（cluster/catalog/db/table/column），结构上可确定父表；
  // 恰好 4 段可能是旧表或新字段，只有明确兼容旧域筛选时才按表本身处理。
  const segments = ref.slice('table:'.length).split('/').filter(Boolean);
  if (segments.length >= 5) {
    return `table:${segments.slice(0, -1).join('/')}`;
  }
  return allowAmbiguousFourSegmentTable && segments.length === 4 ? ref : null;
}

/** 裸表名（table / db.table）→ 已发布表 id；显式库名不允许跨库兜底，重名不猜。 */
export function resolveBareTableName(raw: string, directory: TableDirectory): string | null {
  const value = raw.trim();
  if (!BARE_TABLE_NAME.test(value)) {
    return null;
  }
  const lower = value.toLowerCase();
  if (directory.ambiguousNames.has(lower)) {
    return null;
  }
  const exact = directory.byName.get(lower);
  if (exact) {
    return exact;
  }
  // 写了 db.table 就必须库名匹配；裸 table 的唯一匹配已在上面返回。
  return null;
}

/** 递归收集计算口径中的 fromField（agg 直接声明或 expr.operands 内均可）。 */
export function computationFieldRefs(payload: JsonObject): string[] {
  const computation = parseJsonValue(payload.computation ?? payload.calculation);
  const refs: string[] = [];
  const seen = new Set<string>();
  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object') {
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        visit(item);
      }
      return;
    }
    for (const [key, child] of Object.entries(value as JsonObject)) {
      if (key === 'fromField') {
        for (const ref of textValues(child)) {
          if (ref.startsWith('table:') && !seen.has(ref)) {
            seen.add(ref);
            refs.push(ref);
          }
        }
      } else {
        visit(child);
      }
    }
  };
  visit(computation);
  return refs;
}

/** 清洗 payload.target.fields（可能是 JSON 字符串）：只按字段引用解析父表。 */
export function targetFieldRefs(payload: JsonObject): string[] {
  const target = asObject(payload.target);
  return textValues(target.fields).filter(field => field.startsWith('table:'));
}

/** 清洗 payload.target.table/tableId：显式声明的目标表，允许独立作为表证据。 */
export function targetTableRefs(payload: JsonObject): string[] {
  const target = asObject(payload.target);
  const refs: string[] = [];
  for (const key of ['table', 'tableId']) {
    const value = textOf(target, key);
    if (value) {
      refs.push(value);
    }
  }
  return refs;
}

/** 各类资产用于主表归属的关系键（按优先级排列）。 */
export function domainRelationKeys(kind: OntologyAssetKind, entityType: string): string[] {
  if (kind === 'metric') {
    return ['fromField', 'timeField'];
  }
  if (kind === 'cleaning') {
    return entityType === 'CleaningVersion' ? ['appliesToField'] : ['targetsField'];
  }
  // 质检规则的 on 可指向表或字段，由表清单区分，不再按段数猜测。
  return ['on'];
}

/** payload 里显式声明的来源表；三类资产都可能有（质检为后期补齐的冗余证据）。 */
export function payloadTableHints(_kind: OntologyAssetKind, payload: JsonObject): string[] {
  const hint = textOf(payload, 'sourceTable');
  return hint ? [hint] : [];
}

/** 清洗规则/版本 assetId 常以表身份为路径前缀，如 cleaning:hive/db/table/rs/v4/rule。 */
export function tableFromAssetPath(assetId: string, directory: TableDirectory): string | null {
  const body = assetId.includes(':') ? assetId.slice(assetId.indexOf(':') + 1) : assetId;
  let matched: string | null = null;
  for (const tableId of directory.ids) {
    const tableBody = tableId.slice('table:'.length);
    if (body.startsWith(`${tableBody}/`) && (!matched || tableId.length > matched.length)) {
      matched = tableId;
    }
  }
  return matched;
}

/** 主表锚点：tableId 一定有真实身份；label 允许来自未入发布清单的显式 sourceTable。 */
interface TableAnchor {
  tableId: string | null;
  key: string;
  label: string;
}

function anchorFromRawTable(
  raw: string,
  directory: TableDirectory,
  trustUnresolvedId: boolean,
  allowAmbiguousFourSegmentTable = false
): TableAnchor | null {
  const value = raw.trim();
  if (!value) {
    return null;
  }
  if (value.startsWith('table:')) {
    const resolved = resolveTableRef(value, directory, allowAmbiguousFourSegmentTable);
    if (resolved) {
      return { tableId: resolved, key: resolved, label: directory.labels.get(resolved) ?? tableLabelOfId(resolved) };
    }
    if (trustUnresolvedId) {
      // sourceTable/referencedTables 明确声明“这是表”，即使未出现在本次 SourceEntity
      // 清单中也可独立成组；关系里的 table: 可能是字段，不能做同样猜测。
      return { tableId: null, key: value, label: tableLabelOfId(value) };
    }
    return null;
  }
  const resolved = resolveBareTableName(value, directory);
  if (resolved) {
    return { tableId: resolved, key: resolved, label: directory.labels.get(resolved) ?? tableLabelOfId(resolved) };
  }
  if (BARE_TABLE_NAME.test(value)) {
    return { tableId: null, key: `name:${value.toLowerCase()}`, label: value };
  }
  return null;
}

/** 清单摘要最小形状（发布版行 / 旧读面摘要行共有的字段）。 */
export interface AssetSummaryLike {
  assetId: string;
  entityType: string;
  state: string;
  assetVersion: number;
}

/**
 * 清单摘要 → 行：解析唯一主表、全部关联表与业务域辅助信息。
 *
 * 主表只决定左树分组，不复制资产到多个表：sourceTable 优先，其次按页签关系、
 * 计算口径/target/keyColumns 等显式字段证据，最后用清洗 assetId 路径。
 * 第四参传已发布 SourceEntity 清单（推荐先 createTableDirectory 复用索引）。
 */
export interface ToRowOptions {
  /**
   * 仅旧「发布历史」域筛选用：目录缺失时把 4 段 table: 引用视为旧表 ID。
   * 新左树必须保持 false，否则会把 `hive/db/field` 误当表。
   */
  allowAmbiguousFourSegmentTable?: boolean;
}

export function toRow(
  kind: OntologyAssetKind,
  summary: AssetSummaryLike,
  detail?: AssetContentLike,
  tableInput?: TableDirectoryInput,
  options: ToRowOptions = {}
): AssetRow {
  const { payload, relations } = detail
    ? contentOf(detail)
    : { payload: {} as JsonObject, relations: {} as JsonObject };
  const directory = asTableDirectory(tableInput);
  const anchors: TableAnchor[] = [];
  const seenKeys = new Set<string>();
  const pushRaw = (raw: unknown, trustUnresolvedId = false) => {
    for (const value of textValues(raw)) {
      const anchor = anchorFromRawTable(
        value,
        directory,
        trustUnresolvedId,
        options.allowAmbiguousFourSegmentTable === true
      );
      if (anchor && !seenKeys.has(anchor.key)) {
        seenKeys.add(anchor.key);
        anchors.push(anchor);
      }
    }
  };

  // 1) 显式 sourceTable：跨表质检的主对象以它为准，避免 on 中维度表抢主分组。
  for (const hint of payloadTableHints(kind, payload)) {
    pushRaw(hint, true);
  }
  // 2) 各类资产的主关系（字段或表）。
  if (detail) {
    for (const key of domainRelationKeys(kind, summary.entityType)) {
      for (const ref of relList(relations, key)) {
        pushRaw(ref);
      }
    }
  }
  // 3) 关系缺失时的结构化内容兜底：计算口径、清洗 target、质检 keyColumns。
  for (const ref of computationFieldRefs(payload)) {
    pushRaw(ref);
  }
  for (const ref of targetFieldRefs(payload)) {
    pushRaw(ref);
  }
  for (const ref of targetTableRefs(payload)) {
    pushRaw(ref, true);
  }
  for (const ref of textValues(payload.keyColumns)) {
    pushRaw(ref);
  }
  // 4) referencedTables 是明确的表引用，可作为没有字段关系时的次要证据。
  for (const ref of textValues(payload.referencedTables)) {
    pushRaw(ref, true);
  }
  // 5) 清洗规则路径中的表身份（行级规则可能既无 targetsField 也无 target.fields）。
  const pathTable = tableFromAssetPath(summary.assetId, directory);
  if (pathTable) {
    pushRaw(pathTable, true);
  }

  const primary = anchors[0] ?? null;
  const tableIds = anchors
    .map(anchor => anchor.tableId ?? (anchor.key.startsWith('table:') ? anchor.key : null))
    .filter((tableId): tableId is string => Boolean(tableId));
  const domainCodes: string[] = [];
  const pushDomain = (domain: string) => {
    if (domain && !domainCodes.includes(domain)) {
      domainCodes.push(domain);
    }
  };
  for (const anchor of anchors) {
    if (anchor.tableId) {
      // 业务建模里显式声明的域优先于表名规范：olist_* 表名的第二段常是项目名。
      const declared = directory.domains.get(anchor.tableId) ?? [];
      if (declared.length > 0) {
        declared.forEach(pushDomain);
        continue;
      }
      const parsed = parseTableName(leafOf(anchor.tableId));
      if (parsed.domainCode) {
        pushDomain(parsed.domainCode);
      }
    } else {
      const parsed = parseTableName(anchor.label);
      if (parsed.domainCode) {
        pushDomain(parsed.domainCode);
      }
    }
  }

  return {
    assetId: summary.assetId,
    entityType: summary.entityType,
    state: summary.state,
    assetVersion: summary.assetVersion,
    payload,
    relations,
    tableId: primary?.tableId ?? null,
    tableKey: primary?.key ?? UNLINKED_TABLE_KEY,
    tableLabel: primary?.label ?? null,
    tableIds,
    domainCode: domainCodes.length > 0 ? domainCodes[0] : null,
    domainCodes
  };
}

/** 左树表分组：一个主表对应一组资产；未关联表固定最后。 */
export interface AssetTableGroup {
  key: string;
  label: string;
  tableId: string | null;
  layerCode: string | null;
  rows: AssetRow[];
}

/** 分层顺序：贴源 → 维度 → 明细 → 汇总 → 应用 → 质检/临时 → 其他 → 未关联。 */
export const TABLE_GROUP_LAYER_ORDER = ['ods', 'dim', 'dwd', 'dws', 'ads', 'dqc', 'tmp'];

function layerRank(layerCode: string | null): number {
  const index = layerCode ? TABLE_GROUP_LAYER_ORDER.indexOf(layerCode) : -1;
  return index >= 0 ? index : TABLE_GROUP_LAYER_ORDER.length;
}

/**
 * 分组层级优先取表名规范（dwd_orders_d）；表名不带层级时再看库名
 * （如 olist_ods.olist_orders 的 ods 在库名里），两者都无则为其他。
 */
export function tableLayerOfLabel(label: string): string | null {
  const fromName = parseTableName(label).layerCode;
  if (fromName) {
    return fromName;
  }
  const dot = label.lastIndexOf('.');
  if (dot < 0) {
    return null;
  }
  const dbSegments = label.slice(0, dot).toLowerCase().split(/[_-]/);
  return dbSegments.find(segment => TABLE_LAYERS.has(segment)) ?? null;
}

/**
 * 按主表聚合，不复制跨表资产。排序先数仓分层，再按 `db.table` 稳定排序；
 * 未关联表始终最后。组内保持 rows 原顺序（页面已按标题排序）。
 */
export function groupRowsByTable(rows: AssetRow[]): AssetTableGroup[] {
  const map = new Map<string, AssetTableGroup>();
  for (const row of rows) {
    const key = row.tableKey || UNLINKED_TABLE_KEY;
    let group = map.get(key);
    if (!group) {
      const label = key === UNLINKED_TABLE_KEY ? '未关联表' : row.tableLabel || leafOf(key);
      group = {
        key,
        label,
        tableId: row.tableId,
        layerCode: key === UNLINKED_TABLE_KEY ? null : tableLayerOfLabel(label),
        rows: []
      };
      map.set(key, group);
    }
    group.rows.push(row);
  }
  return [...map.values()].sort((a, b) => {
    if (a.key === UNLINKED_TABLE_KEY) {
      return 1;
    }
    if (b.key === UNLINKED_TABLE_KEY) {
      return -1;
    }
    const byLayer = layerRank(a.layerCode) - layerRank(b.layerCode);
    return byLayer || a.label.localeCompare(b.label, 'zh-CN', { numeric: true });
  });
}

/** 搜索文本：标题/副标题/资产 ID + 主表名，使搜表名能整组命中。 */
export function rowSearchText(kind: OntologyAssetKind, row: AssetRow): string {
  return [
    rowTitle(kind, row),
    rowSubtitle(kind, row),
    row.assetId,
    row.tableLabel ?? '',
    ...row.tableIds
  ]
    .join(' ')
    .toLowerCase();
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
 * includePayload=false 的引用行 payload 为 null，等价无详情（归入未关联表）。
 */
export function toRowFromPublished(
  kind: OntologyAssetKind,
  asset: PublishedAssetVO,
  tableInput?: TableDirectoryInput
): AssetRow {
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
    { payload: asset.payload ?? undefined },
    tableInput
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
