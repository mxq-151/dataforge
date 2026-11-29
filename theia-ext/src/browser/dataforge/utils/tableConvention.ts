/**
 * 表名规范解析（对齐后端 com.bigdata.common.metadata.TableNameConventionParser）。
 *
 * 资产管理「按域划分」的域口径来源：表名规范 `{分层}_{业务域}_{实体}_{周期}`，如
 * `dwd_sales_order_d` → 分层 dwd、业务域 sales、实体 order、周期 d。
 * 「数据指标 / 清洗规则 / 质检规则」三个页签把资产挂到关联表上，再用本解析器取业务域，
 * 与「资产概况」盘点看板 byDomain 的域口径保持同一来源（后端同样用该解析器聚合）。
 *
 * 解析规则（与后端逐条对齐，改动前先核对 jar 内字节码）：
 * - 整名 trim + 小写后按 `_` 切段；
 * - 末段若属于刷新周期集合 {d,h,w,m,y,r,f} 且总段数 ≥ 2，则剥离为周期；
 * - 首段命中分层集合 {ods,dwd,dws,ads,dim,dqc,tmp} 才算分层，否则分层为空；
 * - 剥离周期后剩余段数 ≥ 3 时，第 2 段命中域正则 `^[a-z][a-z0-9]{1,31}$` 才算业务域：
 *   命中 → 域 = 第 2 段、实体描述 = 第 3 段起；未命中 → 整体视为实体描述；
 * - 剩余段数 = 2 时只有实体描述（第 2 段），业务域为空。
 *
 * 注意：`parsed`（五要素齐全）只在「新建表名是否合规」场景有意义；分组场景只看
 * `domainCode` 是否非空，与后端 overview 的聚合条件（layer 与 domain 都非空才计入
 * byDomain）一致，未命中的表归入「未分类」。
 */

/** 表名规范解析结果（字段名与后端 Parsed record 对齐）。 */
export interface ParsedTableName {
  /** 数仓分层码（ods/dwd/dws/ads/dim/dqc/tmp）；未命中规范分层时为 null。 */
  layerCode: string | null;
  /** 业务域码（表名第 2 段，域正则命中时）；未命中时为 null。 */
  domainCode: string | null;
  /** 实体描述（业务域之后的段，或未识别业务域时的第 2 段起）。 */
  entityDesc: string | null;
  /** 刷新周期码（d/h/w/m/y/r/f）；表名末段未命中时为 null。 */
  refreshCycle: string | null;
  /** 分层、业务域、实体描述、周期四要素是否齐全（建表合规口径）。 */
  parsed: boolean;
}

/** 与后端 DEFAULT_LAYERS 对齐的分层集合。 */
export const TABLE_LAYERS: ReadonlySet<string> = new Set(['ods', 'dwd', 'dws', 'ads', 'dim', 'dqc', 'tmp']);

/** 与后端 REFRESH_CYCLES 对齐的刷新周期集合。 */
export const TABLE_REFRESH_CYCLES: ReadonlySet<string> = new Set(['d', 'h', 'w', 'm', 'y', 'r', 'f']);

/** 与后端 DOMAIN 正则对齐：小写字母开头，2~32 位字母数字。 */
const DOMAIN_PATTERN = /^[a-z][a-z0-9]{1,31}$/;

/** 分层码 → 中文名（与后端 layerLabel 一致）。 */
const LAYER_LABELS: Record<string, string> = {
  ods: '贴源层',
  dwd: '明细层',
  dws: '汇总层',
  ads: '应用层',
  dim: '维度层',
  dqc: '质检层',
  tmp: '临时层'
};

/** 刷新周期码 → 中文名（与后端 refreshCycleLabel 一致）。 */
const REFRESH_CYCLE_LABELS: Record<string, string> = {
  d: '日',
  h: '小时',
  w: '周',
  m: '月',
  y: '年',
  r: '实时',
  f: '全量'
};

/** 空白/空串 → 全空的未解析结果（与后端 unparsed 对齐）。 */
export function unparsedTableName(): ParsedTableName {
  return { layerCode: null, domainCode: null, entityDesc: null, refreshCycle: null, parsed: false };
}

/**
 * 按表名规范解析业务域/分层/实体/周期。入参兼容三种形态：
 * 纯表名（`dwd_sales_order_d`）、`db.table`（取最后一个 `.` 之后）、
 * 表资产 id（`table:{cluster}/{catalog}/{db}/{table}`，取最后一个 `/` 之后）。
 */
export function parseTableName(rawName: string | null | undefined): ParsedTableName {
  if (!rawName || rawName.trim() === '') {
    return unparsedTableName();
  }
  // 资产 id / db.table 形态：表名是最后一段（表名本身不含 `/` 与 `.`，取尾段是安全的）。
  const slash = rawName.lastIndexOf('/');
  let name = slash >= 0 ? rawName.slice(slash + 1) : rawName;
  const dot = name.lastIndexOf('.');
  if (dot >= 0) {
    name = name.slice(dot + 1);
  }
  const normalized = name.trim().toLowerCase();
  if (normalized === '') {
    return unparsedTableName();
  }
  const segments = normalized.split('_');
  let count = segments.length;
  let refreshCycle: string | null = null;
  if (count >= 2 && TABLE_REFRESH_CYCLES.has(segments[count - 1])) {
    refreshCycle = segments[count - 1];
    count -= 1;
  }
  const layerCode = TABLE_LAYERS.has(segments[0]) ? segments[0] : null;
  let domainCode: string | null = null;
  let entityDesc: string | null = null;
  if (count >= 3) {
    const second = segments[1];
    if (DOMAIN_PATTERN.test(second)) {
      domainCode = second;
      entityDesc = segments.slice(2, count).join('_');
    } else {
      entityDesc = segments.slice(1, count).join('_');
    }
  } else if (count === 2) {
    entityDesc = segments[1];
  }
  const parsed = Boolean(
    layerCode && domainCode && entityDesc !== null && entityDesc.trim() !== '' && refreshCycle
  );
  return { layerCode, domainCode, entityDesc, refreshCycle, parsed };
}

/** 分层码中文名；未收录时原样返回。 */
export function layerLabel(layerCode: string | null | undefined): string {
  if (!layerCode) {
    return '';
  }
  return LAYER_LABELS[layerCode] || layerCode;
}

/** 刷新周期码中文名；未收录时原样返回。 */
export function refreshCycleLabel(cycle: string | null | undefined): string {
  if (!cycle) {
    return '';
  }
  return REFRESH_CYCLE_LABELS[cycle] || cycle;
}
