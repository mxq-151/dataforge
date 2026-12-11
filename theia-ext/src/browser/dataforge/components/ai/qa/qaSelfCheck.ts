/**
 * 问数答案自检：交付前对「结论文字」与「结论表格」做数值一致性比对。
 *
 * 背景（验证报告 8.4）：Q4 首跑结论句写「已送达订单总体……（合计 98,666 单 / 112,650 件）」，
 * 但表格里 delivered 是 96,478 单 / 110,197 件——98,666/112,650 其实是全量合计。
 * 这里用保守启发式只抓「明确把全量合计挂在某一行名下」的情况，避免误报：
 * - 只在结论里出现 合计/总计/总体/全量 等词、且该句点名了唯一一行时检查；
 * - 只有当句中的数字等于某列合计、且不等于该行该列数值时才报。
 */
import type { QaAnswerCard } from './qaResult';

export interface QaSelfCheckIssue {
  code: string;
  message: string;
  detail?: string;
}

interface MarkdownTable {
  header: string[];
  rows: string[][];
}

const TOTAL_WORDS = /(合计|总计|总体|全量|整体|全部)/;

function cleanCell(cell: string): string {
  return cell
    .replace(/\*\*/g, '')
    .replace(/`/g, '')
    .replace(/^\s+|\s+$/g, '');
}

function splitRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map(cleanCell);
}

function isSeparator(line: string): boolean {
  return /\|/.test(line) && /^[\s|:-]+$/.test(line) && /-/.test(line);
}

/** 解析 markdown 表格（GFM）；无表格时返回空数组。 */
export function parseMarkdownTables(markdown: string | null | undefined): MarkdownTable[] {
  if (!markdown) return [];
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const tables: MarkdownTable[] = [];
  for (let index = 0; index < lines.length - 1; index++) {
    const line = lines[index];
    if (!line.includes('|') || !isSeparator(lines[index + 1])) continue;
    const header = splitRow(line);
    const rows: string[][] = [];
    let cursor = index + 2;
    while (cursor < lines.length) {
      const row = lines[cursor];
      if (!row.includes('|') || !row.trim()) break;
      const cells = splitRow(row);
      if (cells.some(cell => cell.length > 0)) rows.push(cells);
      cursor += 1;
    }
    tables.push({ header, rows });
    index = cursor - 1;
  }
  return tables;
}

/** 单元格/句子里的数字：允许千分位、小数、负号；百分比去掉 % 后按原值比较。 */
export function toNumber(text: string | null | undefined): number | null {
  if (!text) return null;
  const cleaned = text
    .replace(/,/g, '')
    .replace(/[％%]/g, '')
    .replace(/\s/g, '')
    .replace(/(BRL|R\$|CNY|USD|¥|\$|元|单|件|个|人|条|期)/g, '');
  if (!/^-?\d+(?:\.\d+)?$/.test(cleaned)) return null;
  const value = Number(cleaned);
  return Number.isFinite(value) ? value : null;
}

function extractNumbers(text: string): number[] {
  const matches = text.match(/-?\d[\d,]*(?:\.\d+)?/g) ?? [];
  return matches.map(item => toNumber(item)).filter((item): item is number => item !== null);
}

function nearlyEqual(a: number, b: number): boolean {
  return Math.abs(a - b) <= 0.005;
}

function formatNumber(value: number): string {
  return value.toLocaleString('en-US', { maximumFractionDigits: 4 });
}

function rowLabels(firstCell: string): string[] {
  const labels = new Set<string>();
  for (const token of firstCell.split(/[\s,，/（）()]+/)) {
    const trimmed = token.trim();
    if (trimmed.length >= 2) labels.add(trimmed);
  }
  if (firstCell.trim().length >= 2) labels.add(firstCell.trim());
  return [...labels];
}

/** 找出某列合计；列内数字单元格占比不足一半时不算数值列。 */
function numericColumnTotals(table: MarkdownTable): Array<{ index: number; total: number }> {
  const result: Array<{ index: number; total: number }> = [];
  const width = table.header.length;
  for (let column = 0; column < width; column++) {
    const values: number[] = [];
    for (const row of table.rows) {
      const value = toNumber(row[column]);
      if (value !== null) values.push(value);
    }
    if (values.length === 0 || values.length * 2 < table.rows.length) continue;
    result.push({ index: column, total: values.reduce((sum, value) => sum + value, 0) });
  }
  return result;
}

/**
 * 是否存在「口径被收窄」的证据：SQL 过滤了 canceled/unavailable，或假设段写明剔除/排除。
 * 供卡片决定是否强制展示「口径未声明」提示，避免对没有歧义的回答误报。
 */
export function hasCaliberNarrowing(answer: Pick<QaAnswerCard, 'sql' | 'assumptions'>): boolean {
  const sql = answer.sql ?? '';
  const filtered = /(not\s+in|!=|<>)\s*\(?[^)\n]*(canceled|unavailable)/i.test(sql);
  const mentioned = /(剔除|排除|不含|未计入|仅保留|只保留)/.test(answer.assumptions.join(' '));
  return filtered || mentioned;
}

/**
 * 交付前自检。返回的每条 issue 都会在问数卡顶部以 warning 呈现，
 * 不修改答案正文（原文仍可追溯）。
 */
export function checkQaAnswer(answer: Pick<QaAnswerCard, 'conclusion' | 'sql' | 'assumptions' | 'caliberOptions' | 'caliberDeclaration'>): QaSelfCheckIssue[] {
  const issues: QaSelfCheckIssue[] = [];
  const tables = parseMarkdownTables(answer.conclusion);

  for (const table of tables) {
    const totals = numericColumnTotals(table);
    if (totals.length === 0) continue;

    for (const rawLine of answer.conclusion.replace(/\r\n?/g, '\n').split('\n')) {
      const line = rawLine.trim();
      if (!line || line.includes('|') || !TOTAL_WORDS.test(line)) continue;
      const lowered = line.toLowerCase();
      const matchedRows = table.rows.filter(row => {
        const label = row[0] ?? '';
        return rowLabels(label).some(token => lowered.includes(token.toLowerCase()));
      });
      if (matchedRows.length !== 1) continue;
      const row = matchedRows[0];
      const numbers = extractNumbers(line);
      if (numbers.length === 0) continue;

      const mismatches: string[] = [];
      for (const { index, total } of totals) {
        if (!Number.isFinite(total) || Math.abs(total) < 1) continue;
        const rowValue = toNumber(row[index]);
        const claimed = numbers.find(value => nearlyEqual(value, total) && (rowValue === null || !nearlyEqual(value, rowValue)));
        if (claimed === undefined) continue;
        const header = table.header[index] ?? `第 ${index + 1} 列`;
        mismatches.push(
          `${header}：句中 ${formatNumber(claimed)}（=全量合计）vs 行内 ${rowValue === null ? '—' : formatNumber(rowValue)}`
        );
      }
      if (mismatches.length === 0) continue;
      issues.push({
        code: 'conclusion-total-row-mismatch',
        message: `结论句把全量合计挂在「${row[0]}」名下，请核对口径（${mismatches.join('；')}）。`,
        detail: line
      });
    }
  }

  // 口径静默收窄：SQL 过滤了取消/不可用订单，但没有给主/备口径。
  const disclosed = answer.caliberOptions.length > 0 || Boolean(answer.caliberDeclaration);
  if (hasCaliberNarrowing(answer) && !disclosed) {
    issues.push({
      code: 'caliber-silent-narrowing',
      message: '本次 SQL 剔除了 canceled/unavailable 订单，但未按契约给出主口径与备选口径数值；如需含取消单口径，请在追问中指定。'
    });
  }

  return issues;
}
