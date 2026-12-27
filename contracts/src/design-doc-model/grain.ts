/**
 * 粒度（grain）书写契约：`维度1 × 维度2 × …`
 *
 * - 分隔符固定为 `×`（U+00D7），渲染统一 ` × `；不接受 , ， 、 / | ; 等写法；
 * - 每个原子是一个纯维度词（中文/字母数字/下划线，2~24 字），不带括号注解、不带限定符；
 * - 原子不得重复；顺序不参与校验（按集合语义比较，写「下单日 × 品类」或「品类 × 下单日」等价）；
 * - 事实表的行粒度、维度表的实体粒度也写成单个原子（如「订单商品行」「客户」），保持同一语法；
 * - 注解（主键、保留原因等）不写进 grain，放到字段说明或 DDL 注释。
 *
 * 只校验语法与原子形态；维度词到物理列/维表的映射留给维度词典契约，避免误判。
 */
import type { DesignDocIssue, DesignDocModel } from './types';

export const GRAIN_SEPARATOR = '×';

const ATOM_PATTERN = /^[\u4e00-\u9fa5A-Za-z0-9_]{2,24}$/;
/** 不是分隔符，但常被误用作分隔符的字符。 */
const WRONG_SEPARATORS = /[,，、/|;；xX*]/;

/** 拆分 grain 文本（不做合法性判断，调用方自行校验）。 */
export function parseGrain(value: string | undefined): string[] {
  const raw = String(value ?? '').trim();
  if (!raw) return [];
  return raw.split(GRAIN_SEPARATOR).map(atom => atom.trim());
}

/** 规范渲染：`A × B`。 */
export function formatGrain(atoms: string[]): string {
  return atoms.map(atom => atom.trim()).filter(Boolean).join(` ${GRAIN_SEPARATOR} `);
}

export interface GrainEntry {
  /** 展示用定位：如「指标 olist_m01_gmv」。 */
  owner: string;
  /** 该处 grain 是否必填（指标/交付对象必填；物理表缺失由投影回落，不强制）。 */
  required: boolean;
  collection: 'indicators' | 'deliveryObjects' | 'tableMappings';
  itemRef: string;
  value: string;
}

/** 收集三处需要遵守 grain 契约的位置。 */
export function collectGrainEntries(model: DesignDocModel): GrainEntry[] {
  const entries: GrainEntry[] = [];
  for (const item of model.indicators) {
    entries.push({
      owner: `指标 ${item.code}`, collection: 'indicators', itemRef: item.code, required: true,
      // 单一 Markdown 事实源下 2.2 只承载统计粒度 metricGrain；旧模型的 fields.grain/granularity 仅作兼容回退。
      value: String(item.fields?.grain ?? item.fields?.granularity ?? item.fields?.metricGrain ?? ''),
    });
  }
  for (const item of model.deliveryObjects) {
    entries.push({
      owner: `交付对象 ${item.code}`, collection: 'deliveryObjects', itemRef: item.code, required: true,
      value: String(item.fields?.grain ?? ''),
    });
  }
  for (const mapping of model.design?.tableMappings ?? []) {
    entries.push({
      owner: `物理表 ${mapping.layer}.${mapping.table}`, collection: 'tableMappings', itemRef: mapping.code, required: false,
      value: String(mapping.grain ?? ''),
    });
  }
  return entries;
}

/** 校验单个 grain 文本；返回问题描述（空数组表示合规）。 */
export function grainTextIssues(value: string): Array<{ code: string; message: string }> {
  const raw = String(value ?? '').trim();
  if (!raw) return [{ code: 'grain-missing', message: '粒度不能为空' }];
  const problems: Array<{ code: string; message: string }> = [];

  const wrongSeparator = raw.match(WRONG_SEPARATORS);
  if (wrongSeparator) {
    problems.push({
      code: 'grain-separator',
      message: `粒度只允许用「×」分隔，检测到「${wrongSeparator[0]}」；应写成 维度1 × 维度2`,
    });
  }

  const atoms = parseGrain(raw);
  for (const atom of atoms) {
    if (!atom) {
      problems.push({ code: 'grain-atom-empty', message: '存在空维度（多余的「×」或首尾分隔符）' });
      continue;
    }
    if (!ATOM_PATTERN.test(atom)) {
      problems.push({
        code: 'grain-atom-invalid',
        message: `维度「${atom}」不合规：只能是 2~24 字的中文/字母数字/下划线，注解请移到字段说明`,
      });
    }
  }
  const duplicated = atoms.filter((atom, index) => atom && atoms.indexOf(atom) !== index);
  if (duplicated.length > 0) {
    problems.push({ code: 'grain-atom-duplicate', message: `维度重复：${[...new Set(duplicated)].join('、')}` });
  }
  return problems;
}

/** 全模型 grain 契约校验。 */
export function designDocGrainIssues(model: DesignDocModel): DesignDocIssue[] {
  const issues: DesignDocIssue[] = [];
  for (const entry of collectGrainEntries(model)) {
    const problems = grainTextIssues(entry.value)
      .filter(problem => entry.required || problem.code !== 'grain-missing');
    for (const problem of problems) {
      issues.push({
        code: 'E_GRAIN_INVALID',
        message: `${entry.owner} 的粒度不合规：${problem.message}`,
        ...(entry.collection === 'tableMappings' ? {} : { collection: entry.collection }),
        itemRef: entry.itemRef,
        field: `grain:${problem.code}`,
      });
    }
  }
  return issues;
}
