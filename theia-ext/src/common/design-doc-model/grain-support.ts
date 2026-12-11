/**
 * 粒度支撑关系校验（三元一致性）——通用机制，不含任何业务词。
 *
 * 判定三类关系：
 * - A 指标可算：指标的行粒度/实体粒度必须能被血缘上游的 dwd 事实表支撑；
 * - B 交付可上卷：交付对象的维度原子必须被其 ads 表 grain 覆盖（表可以更细）；
 * - C 方向不反：同一时间族里，表粒度不能比交付更粗。
 *
 * 语义来自数据而不是代码：
 * - 行类型 = dwd 表的单原子 grain（一行是什么），实体 = dim 表的单原子 grain（一个实体一行）；
 * - 实体可用的列 = 该维表的列清单（来自 DDL/字段资产）；
 * - 行类型的上卷关系（明细 → 汇总）由 `design.grainVocabulary.rollups` 声明；
 * - 时间单位序（日 < 周 < 月 < 季 < 年）是语言常量，与业务域无关。
 *
 * 换业务域时只需换词典数据，不改本文件。
 */
import type { DesignDocIssue, DesignDocModel } from './types';
import { parseGrain } from './grain';

/** 词典：实体原子 → 上游事实表应具备的列。 */
export interface GrainVocabularyEntity {
  atom: string;
  columns: string[];
}

/** 词典：更细行类型 → 更粗行类型的上卷关系。 */
export interface GrainVocabularyRollup {
  from: string;
  to: string;
  keyColumns: string[];
}

/** 项目级粒度词典：只声明自动推导不出来的语义。 */
export interface GrainVocabulary {
  entities?: GrainVocabularyEntity[];
  rollups?: GrainVocabularyRollup[];
}

/**
 * 时间单位序：语言级常量，不承载业务含义；值越大越粗。
 * 时间族前缀（原子去掉单位后的部分）从原子自身切出，不需要词典。
 */
const TIME_UNIT_RANKS: Record<string, number> = {
  hour: 0, 小时: 0, 时: 0,
  day: 1, 日: 1, 天: 1,
  week: 2, 周: 2,
  month: 3, 月: 3,
  quarter: 4, 季: 4,
  year: 5, 年: 5,
};

const TIME_UNIT_PATTERN = new RegExp(
  `^(.*?)(_?(?:${Object.keys(TIME_UNIT_RANKS).sort((left, right) => right.length - left.length).join('|')}))$`,
  'i',
);

function parseTimeAtom(atom: string): { family: string; rank: number } | null {
  const match = atom.match(TIME_UNIT_PATTERN);
  if (!match) return null;
  const rank = TIME_UNIT_RANKS[match[2].toLowerCase()];
  if (rank === undefined) return null;
  return { family: match[1].replace(/[_\s]+$/, ''), rank };
}

function physicalRefTable(ref: string | undefined): string {
  const value = String(ref ?? '').trim().replace(/^[`"']+|[`"']+$/g, '');
  if (!value) return '';
  return value.replaceAll('\\', '/').split('/').filter(Boolean).pop() ?? value;
}

function singleAtom(grain: string | undefined): string | null {
  const atoms = parseGrain(grain).filter(Boolean);
  return atoms.length === 1 ? atoms[0] : null;
}

export interface GrainSupportOptions {
  /** 物理表 → 列名（小写）；提供后才能做实体列、上卷键列判定。 */
  tableFields?: Record<string, string[]>;
  /** 项目词典；缺省时只用自动推导（dwd/dim 单原子 grain + 表列）。 */
  vocabulary?: GrainVocabulary;
}

interface MappingRow {
  layer: string;
  table: string;
  grain: string;
  sources: string[];
  deliveryCode?: string;
  materializes: string[];
}

export function designDocGrainSupportIssues(
  model: DesignDocModel,
  options: GrainSupportOptions = {},
): DesignDocIssue[] {
  const issues: DesignDocIssue[] = [];
  const mappings: MappingRow[] = (model.design?.tableMappings ?? []).map(mapping => ({
    layer: mapping.layer,
    table: mapping.table,
    grain: String(mapping.grain ?? ''),
    sources: (mapping.sources ?? []).map(physicalRefTable).filter(Boolean),
    ...(mapping.deliveryCode ? { deliveryCode: mapping.deliveryCode } : {}),
    materializes: mapping.materializes ?? [],
  }));
  if (mappings.length === 0) return issues;

  const byTable = new Map(mappings.map(mapping => [mapping.table, mapping]));
  const columnsOf = (table: string): string[] => {
    const inventory = options.tableFields ?? {};
    const columns = inventory[table] ?? inventory[table.toLowerCase()];
    return Array.isArray(columns) ? columns.map(column => column.toLowerCase()) : [];
  };

  // 自动推导：dwd 单原子 grain = 行类型；dim 单原子 grain = 实体（列取自该表）。
  const rowTypes = new Set<string>();
  const entities = new Map<string, string[]>();
  for (const mapping of mappings) {
    const atom = singleAtom(mapping.grain);
    if (!atom) continue;
    if (mapping.layer === 'dwd') rowTypes.add(atom);
    else if (mapping.layer === 'dim') entities.set(atom, columnsOf(mapping.table));
  }
  const vocabulary = options.vocabulary ?? model.design?.grainVocabulary ?? {};
  for (const entity of vocabulary.entities ?? []) {
    if (!entity.atom) continue;
    entities.set(entity.atom, entity.columns.map(column => column.toLowerCase()));
  }
  const rollups = vocabulary.rollups ?? [];

  /** 沿 sources 上溯，收集 dwd 层事实表。 */
  const upstreamFacts = (start: MappingRow): MappingRow[] => {
    const seen = new Set<string>();
    const facts: MappingRow[] = [];
    const queue: MappingRow[] = [start];
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (seen.has(current.table)) continue;
      seen.add(current.table);
      if (current.layer === 'dwd') { facts.push(current); continue; }
      for (const source of current.sources) {
        const next = byTable.get(source);
        if (next) queue.push(next);
      }
    }
    return facts;
  };

  // ── A 指标可算 ────────────────────────────────────────────────
  for (const indicator of model.indicators) {
    if (indicator.changeStatus === 'removed') continue;
    const atoms = parseGrain(indicator.fields?.grain ?? indicator.fields?.granularity).filter(Boolean);
    if (atoms.length === 0) continue;
    const anchoringRows = mappings.filter(mapping => mapping.materializes.includes(indicator.code));
    if (anchoringRows.length === 0) continue;
    const facts = anchoringRows
      .flatMap(row => upstreamFacts(row))
      .filter(fact => parseGrain(fact.grain).length > 0);
    if (facts.length === 0) continue;
    const factTables = [...new Set(facts.map(fact => fact.table))];

    for (const atom of atoms) {
      if (rowTypes.has(atom)) {
        const direct = facts.some(fact => parseGrain(fact.grain).includes(atom));
        const rolled = direct || rollups.some((rollup) => {
          if (rollup.to !== atom) return false;
          return facts.some((fact) => {
            if (!parseGrain(fact.grain).includes(rollup.from)) return false;
            if (rollup.keyColumns.length === 0) return true;
            if (!options.tableFields) return true;
            const columns = columnsOf(fact.table);
            return rollup.keyColumns.every(key => columns.includes(key.toLowerCase()));
          });
        });
        if (!rolled) {
          const hint = rollups.some(rollup => rollup.to === atom)
            ? '（已声明上卷关系，但上游事实表缺少所需关联列）'
            : '（如需由更细行类型上卷，请在 design.grainVocabulary.rollups 声明）';
          issues.push({
            code: 'E_GRAIN_UNSUPPORTED_INDICATOR',
            message: `指标 ${indicator.code} 的行粒度「${atom}」无法由上游 dwd 事实表（${factTables.join('、')}）支撑${hint}`,
            collection: 'indicators', itemRef: indicator.code, field: 'grain:row-type',
          });
        }
        continue;
      }

      const entityColumns = entities.get(atom);
      if (!entityColumns || entityColumns.length === 0) continue; // 未归类/无列清单：不臆断
      if (!options.tableFields) continue;
      const supported = facts.some(fact => {
        const columns = columnsOf(fact.table);
        return entityColumns.some(column => columns.includes(column));
      });
      if (!supported) {
        issues.push({
          code: 'E_GRAIN_UNSUPPORTED_INDICATOR',
          message: `指标 ${indicator.code} 的实体粒度「${atom}」无法被上游 dwd 事实表支撑（需要列 ${entityColumns.join('/')}）`,
          collection: 'indicators', itemRef: indicator.code, field: 'grain:entity',
        });
      }
    }
  }

  // ── B 交付可上卷 / C 时间方向 ──────────────────────────────────
  for (const delivery of model.deliveryObjects) {
    if (delivery.changeStatus === 'removed') continue;
    const atoms = parseGrain(delivery.fields?.grain).filter(Boolean);
    if (atoms.length === 0) continue;
    const tables = mappings.filter(mapping => mapping.deliveryCode === delivery.code);
    if (tables.length === 0) continue;

    const coverage = tables
      .map(table => ({ table, atoms: parseGrain(table.grain) }))
      .filter(candidate => candidate.atoms.length > 0);
    if (coverage.length === 0) continue; // 表未填 grain：不臆断
    const covering = coverage.find(candidate => atoms.every(atom => candidate.atoms.includes(atom)));
    if (covering) continue;

    // 覆盖失败时先分清「方向反了」还是「真缺维度」：同族更粗才是方向问题。
    const best = coverage
      .map(candidate => ({ ...candidate, missing: atoms.filter(atom => !candidate.atoms.includes(atom)) }))
      .sort((left, right) => left.missing.length - right.missing.length)[0];
    const directionIssues: DesignDocIssue[] = [];
    const dimensionMissing: string[] = [];
    for (const atom of best.missing) {
      const deliveryTime = parseTimeAtom(atom);
      const coarser = deliveryTime
        ? best.atoms.find((tableAtom) => {
          const tableTime = parseTimeAtom(tableAtom);
          return tableTime !== null && tableTime.family === deliveryTime.family && tableTime.rank > deliveryTime.rank;
        })
        : undefined;
      if (coarser) {
        directionIssues.push({
          code: 'E_GRAIN_TIME_DIRECTION',
          message: `交付对象 ${delivery.code} 按「${atom}」展示，但表 ${best.table.table} 只有「${coarser}」（更粗，无法下钻）`,
          collection: 'deliveryObjects', itemRef: delivery.code, field: 'grain:time',
        });
      } else {
        dimensionMissing.push(atom);
      }
    }
    if (directionIssues.length > 0) {
      issues.push(...directionIssues);
      continue;
    }
    issues.push({
      code: 'E_GRAIN_UNSUPPORTED_DELIVERY',
      message: `交付对象 ${delivery.code} 的粒度「${atoms.join(' × ')}」无法由 ${best.table.table} 支撑，缺维度：${dimensionMissing.join('、')}`,
      collection: 'deliveryObjects', itemRef: delivery.code, field: 'grain:rollup',
    });
  }

  return issues;
}
