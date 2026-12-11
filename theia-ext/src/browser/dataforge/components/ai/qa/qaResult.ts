/**
 * 问数（agentkit/qa）结果卡的纯逻辑：六段答案解析 + S0~S9 阶段进度。
 *
 * 只做文本/part 解析，不依赖 React，便于单测。答案卡片以 qa-answer 生成的
 * 固定六段 markdown 为输入：结论 / 口径 / SQL / 数据范围 / 假设与限制 / 可继续追问。
 * 截断与敏感列掩码必须在卡片上显式提示，不能只藏在「假设与限制」正文里。
 */
import type { Part } from '../../../types/agent-backend';

export type QaSectionKey = 'conclusion' | 'caliber' | 'sql' | 'range' | 'assumptions' | 'followUps';

export interface QaAnswerSection {
  key: QaSectionKey;
  title: string;
  content: string;
}

export interface QaAnswerCard {
  /** 六段原文（缺失的段为空字符串） */
  sections: Record<QaSectionKey, string>;
  /** 按模板顺序返回已解析出的段落 */
  orderedSections: QaAnswerSection[];
  conclusion: string;
  caliber: string;
  sql: string;
  dataRange: string;
  /** 假设与限制的条目（已剥离列表符号） */
  assumptions: string[];
  /** 可继续追问（已剥离序号/列表符号） */
  followUps: string[];
  /** 口径来源 assetId */
  metricAssetId?: string;
  queryId?: string;
  publishVersion?: string;
  schemaVersion?: string;
  /** 结果是否被截断（达到行数上限） */
  truncated: boolean;
  rowCount?: number;
  /** 被后端掩码的敏感列名 */
  sensitiveColumns: string[];
  /** 「仅供参考」等免责声明 */
  disclaimer?: string;
}

const SECTION_TITLES: Array<{ key: QaSectionKey; title: string }> = [
  { key: 'conclusion', title: '结论' },
  { key: 'caliber', title: '口径' },
  { key: 'sql', title: 'SQL' },
  { key: 'range', title: '数据范围' },
  { key: 'assumptions', title: '假设与限制' },
  { key: 'followUps', title: '可继续追问' }
];

const TITLE_TO_KEY = new Map(SECTION_TITLES.map(item => [item.title, item.key] as const));

function emptySections(): Record<QaSectionKey, string> {
  return {
    conclusion: '',
    caliber: '',
    sql: '',
    range: '',
    assumptions: '',
    followUps: ''
  };
}

/** 去掉内容里的 Markdown 代码围栏（用于 SQL 段落）。 */
export function stripCodeFence(content: string): string {
  return content
    .replace(/```[a-zA-Z0-9_-]*\s*\n?/g, '')
    .replace(/```/g, '')
    .trim();
}

/** 去掉段尾不属于该段的免责声明 / 口径来源脚注（它们跟在最后一段之后）。 */
function trimTrailingMeta(content: string): string {
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  const index = lines.findIndex(line => {
    const text = line.trim();
    return /^>/.test(text) || /^（?口径来源[：:]/.test(text);
  });
  return (index >= 0 ? lines.slice(0, index) : lines).join('\n').trim();
}

/** 把 `- xxx` / `1. xxx` 形式的列表拆成条目。 */
function splitList(content: string): string[] {
  return content
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => line.replace(/^[-*+]\s+/, '').replace(/^\d+[.、)]\s+/, '').trim())
    .filter(line => Boolean(line) && line !== '无');
}

/** 从「口径来源：xxx；queryId：xxx」脚注/数据范围里读取元信息。 */
function readMeta(markdown: string): Pick<QaAnswerCard, 'metricAssetId' | 'queryId' | 'publishVersion' | 'schemaVersion'> {
  const asset = markdown.match(/口径来源[：:]\s*([^；;\n）)]+)/);
  const query = markdown.match(/queryId[：:]\s*([^；;\n）)]+)/i);
  const publish = markdown.match(/publishVersion[：:]\s*([^；;\n）)]+)/i);
  const schema = markdown.match(/schemaVersion[：:]\s*([^；;\n）)]+)/i);
  return {
    metricAssetId: asset?.[1]?.trim() || undefined,
    queryId: query?.[1]?.trim() || undefined,
    publishVersion: publish?.[1]?.trim() || undefined,
    schemaVersion: schema?.[1]?.trim() || undefined
  };
}

/** 解析「敏感列已由后端掩码：a、b」中的列名。 */
export function parseSensitiveColumns(markdown: string): string[] {
  const names = new Set<string>();
  const pattern = /敏感列(?:已由后端|被)?掩码[：:]\s*([^\n]+)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(markdown))) {
    const line = match[1].replace(/[。；;].*$/, '').trim();
    for (const item of line.split(/[、,，/]/)) {
      const name = item.trim();
      if (name && name !== '无') names.add(name);
    }
  }
  return [...names];
}

/**
 * 解析 qa-answer 的固定六段 markdown。
 * 不是六段答案（标题不足或缺少结论/口径）时返回 null，交回普通 Markdown 渲染。
 */
export function parseQaAnswerMarkdown(markdown: string | null | undefined): QaAnswerCard | null {
  if (!markdown || !markdown.trim()) return null;
  const text = markdown.replace(/\r\n?/g, '\n');

  const heading = /^##\s+(结论|口径|SQL|数据范围|假设与限制|可继续追问)\s*$/gm;
  const matches: Array<{ key: QaSectionKey; title: string; start: number; contentStart: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = heading.exec(text))) {
    const title = match[1];
    const key = TITLE_TO_KEY.get(title);
    if (!key) continue;
    matches.push({
      key,
      title,
      start: match.index,
      contentStart: match.index + match[0].length
    });
  }

  if (matches.length < 4) return null;
  const keys = new Set(matches.map(item => item.key));
  if (!keys.has('conclusion') || !keys.has('caliber')) return null;

  const sections = emptySections();
  const orderedSections: QaAnswerSection[] = [];
  for (let index = 0; index < matches.length; index++) {
    const current = matches[index];
    const end = index + 1 < matches.length ? matches[index + 1].start : text.length;
    const content = trimTrailingMeta(text.slice(current.contentStart, end));
    sections[current.key] = content;
    orderedSections.push({ key: current.key, title: current.title, content });
  }

  const meta = readMeta(text);
  const range = sections.range;
  const rowCountMatch = range.match(/行数[：:]\s*(\d+)/);
  // 页面/答案里出现「已截断」即视为截断；同时兼容 qa-answer 的 anomalies 文案。
  const truncated = /(已截断|结果被截断|truncated\s*[=:]\s*true)/i.test(text);
  const disclaimer = (text.match(/^>\s*(.+)$/gm) ?? [])
    .map(line => line.replace(/^>\s*/, '').trim())
    .filter(Boolean)
    .join(' ');

  return {
    sections,
    orderedSections,
    conclusion: sections.conclusion,
    caliber: sections.caliber,
    sql: stripCodeFence(sections.sql),
    dataRange: sections.range,
    assumptions: splitList(sections.assumptions),
    followUps: splitList(sections.followUps),
    metricAssetId: meta.metricAssetId,
    queryId: meta.queryId,
    publishVersion: meta.publishVersion,
    schemaVersion: meta.schemaVersion,
    truncated,
    rowCount: rowCountMatch ? Number(rowCountMatch[1]) : undefined,
    sensitiveColumns: parseSensitiveColumns(text),
    disclaimer: disclaimer || undefined
  };
}

// ── S0~S9 阶段进度 ────────────────────────────────────────────

export type QaStageCode = 'S0' | 'S1' | 'S2' | 'S3' | 'S4' | 'S5' | 'S6' | 'S7' | 'S8' | 'S9';

export interface QaStageDef {
  code: QaStageCode;
  tool: string;
  label: string;
}

/** 与设计文档 3.2 阶段总表一致；S8/S9 都由 qa-answer 承担。 */
export const QA_STAGES: readonly QaStageDef[] = [
  { code: 'S0', tool: 'qa-scope', label: '钉版预检' },
  { code: 'S1', tool: 'qa-retrieve', label: '候选召回' },
  { code: 'S2', tool: 'qa-resolve', label: '指标锁定' },
  { code: 'S3', tool: 'qa-reason', label: '语义补全' },
  { code: 'S4', tool: 'qa-plan', label: '查询计划' },
  { code: 'S5', tool: 'qa-sql', label: 'SQL 生成' },
  { code: 'S6', tool: 'qa-validate', label: '校验' },
  { code: 'S7', tool: 'qa-run', label: '执行' },
  { code: 'S8', tool: 'qa-answer', label: '解释' },
  { code: 'S9', tool: 'qa-answer', label: '交付' }
];

export type QaStageStatus = 'pending' | 'running' | 'done' | 'error' | 'skipped';

export interface QaStageProgress extends QaStageDef {
  status: QaStageStatus;
}

/** data 模式受管工具与问数阶段的对齐：data-agent 实际调用 data_*，
 * 卡片阶段条需按等价关系点亮，否则真实问数会全部显示待执行。 */
const QA_TOOL_ALIASES: Record<string, readonly string[]> = {
  'qa-retrieve': ['data_search_ontology'],
  'qa-validate': ['data_validate_sql'],
  'qa-run': ['data_run_sql']
};

function stageToolNames(tool: string): readonly string[] {
  return [tool, ...(QA_TOOL_ALIASES[tool] ?? [])];
}

const ALL_QA_TOOL_NAMES = new Set(QA_STAGES.flatMap(stage => stageToolNames(stage.tool)));

/** 当前 part 是否为问数工具调用（qa-* 或 data 模式的等价受管工具）。 */
export function isQaToolPart(part: Part): boolean {
  return part.type === 'tool' && ALL_QA_TOOL_NAMES.has((part as { tool: string }).tool);
}

/** 本轮对话是否包含问数工具调用（用于显示 live 阶段进度）。 */
export function hasQaToolParts(parts: readonly Part[] | null | undefined): boolean {
  return (parts ?? []).some(isQaToolPart);
}

interface ToolSnapshot {
  status: string;
}

function snapshot(part: Part): ToolSnapshot | null {
  if (part.type !== 'tool') return null;
  const tool = (part as { tool?: string }).tool;
  if (!tool || !ALL_QA_TOOL_NAMES.has(tool)) return null;
  const state = (part as { state?: { status?: string } }).state;
  return { status: state?.status ?? 'pending' };
}

function mapStatus(status: string): QaStageStatus {
  if (status === 'completed') return 'done';
  if (status === 'error') return 'error';
  if (status === 'running' || status === 'pending') return 'running';
  return 'pending';
}

/**
 * 从同一轮对话的 parts 里汇总 S0~S9 进度。
 * 找不到对应工具时：qa-answer 已完成（整条链路跑完）视为 skipped，否则视为 pending。
 */
export function buildQaStageProgress(parts: readonly Part[] | null | undefined): QaStageProgress[] {
  const latest = new Map<string, ToolSnapshot>();
  for (const part of parts ?? []) {
    const item = snapshot(part);
    if (item) latest.set((part as { tool: string }).tool, item);
  }

  const answer = latest.get('qa-answer');
  // data 模式没有 qa-answer 工具：以 data_run_sql 完成视为链路跑完（S8/S9 视为 skipped）。
  const dataRunDone = latest.get('data_run_sql')?.status === 'completed';
  const pipelineDone = answer?.status === 'completed' || dataRunDone;

  return QA_STAGES.map(stage => {
    const item = stageToolNames(stage.tool).map(name => latest.get(name)).find(Boolean);
    let status: QaStageStatus;
    if (stage.code === 'S9') {
      // S9 交付在 qa-answer 完成时才成立；运行中保持待执行。
      status = !answer ? (pipelineDone ? 'skipped' : 'pending') : answer.status === 'completed' ? 'done' : answer.status === 'error' ? 'error' : 'pending';
    } else if (item) {
      status = mapStatus(item.status);
    } else {
      status = pipelineDone ? 'skipped' : 'pending';
    }
    return { ...stage, status };
  });
}

/** 供标题/空态快速判断：文本是否是 qa-answer 的六段答案。 */
export function isQaAnswerMarkdown(markdown: string | null | undefined): boolean {
  return parseQaAnswerMarkdown(markdown) !== null;
}
