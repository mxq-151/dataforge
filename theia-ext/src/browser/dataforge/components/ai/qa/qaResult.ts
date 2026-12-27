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

/** 口径候选：主口径 / 备选口径（由模型在口径段固定输出）。 */
export interface QaCaliberOption {
  role: 'primary' | 'alternative';
  text: string;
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
  /** 口径候选（主口径/备选口径）；未按契约输出时为空数组 */
  caliberOptions: QaCaliberOption[];
  /** 结论首行的「口径选择：...」声明 */
  caliberDeclaration?: string;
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

const QA_TITLES = SECTION_TITLES.map(item => item.title).join('|');
/** 六段标题：允许标题两侧被模型加粗（## **结论**）。 */
const QA_HEADING = new RegExp(`^##\\s+\\*{0,2}(${QA_TITLES})\\*{0,2}\\s*$`, 'gm');
/** 模型可能把「## 结论」直接接在上一句末尾（Q4 首跑即如此），解析前补齐换行。 */
const GLUED_HEADING = new RegExp(`([^\\n])[ \\t]*(##[ \\t]*(?:${QA_TITLES})[ \\t]*(?=\\n|$))`, 'g');

export function normalizeQaHeadings(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(GLUED_HEADING, '$1\n$2');
}

interface QaHeadingMatch {
  key: QaSectionKey;
  title: string;
  start: number;
  contentStart: number;
}

function collectQaHeadings(text: string): QaHeadingMatch[] {
  const matches: QaHeadingMatch[] = [];
  QA_HEADING.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = QA_HEADING.exec(text))) {
    const title = match[1];
    const key = TITLE_TO_KEY.get(title);
    if (!key) continue;
    matches.push({ key, title, start: match.index, contentStart: match.index + match[0].length });
  }
  return matches;
}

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

/** 元信息值清洗：去掉模型加的加粗/反引号；版本类只接受“以数字开头”的值。 */
function cleanMetaValue(raw: string | undefined, numeric = false): string | undefined {
  const text = (raw ?? '').replace(/[*`]/g, '').trim();
  if (!text) return undefined;
  if (!numeric) return text;
  // 模型常写「publishVersion：使用 xxx（99,441 行…）」这类散文，
  // 直接取首个数字会把数量（99,441 → 99）当成版本号，必须只接受版本形态。
  const normalized = text.replace(/^v(?:ersion)?\s*/i, '').replace(/^第\s*/, '');
  const matched = normalized.match(/^(\d+)(?:\.\d+)*/);
  if (!matched) return undefined;
  const rest = normalized.slice(matched[0].length);
  if (rest.startsWith(',') || rest.startsWith('，')) return undefined;
  return matched[0];
}

/** 从「口径来源：xxx；queryId：xxx」脚注/数据范围里读取元信息。 */
function readMeta(markdown: string): Pick<QaAnswerCard, 'metricAssetId' | 'queryId' | 'publishVersion' | 'schemaVersion'> {
  const asset = markdown.match(/口径来源[：:]\s*([^；;\n）)]+)/);
  const query = markdown.match(/queryId[：:]\s*([^；;\n）)]+)/i);
  const publish = markdown.match(/publishVersion[：:=]\s*([^；;\n）)]+)/i);
  const schema = markdown.match(/schemaVersion[：:=]\s*([^；;\n）)]+)/i);
  return {
    metricAssetId: cleanMetaValue(asset?.[1]),
    queryId: cleanMetaValue(query?.[1]),
    publishVersion: cleanMetaValue(publish?.[1], true),
    schemaVersion: cleanMetaValue(schema?.[1])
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

/** 从「口径」段解析主口径/备选口径条目（契约：- 主口径：xxx / - 备选口径：xxx）。 */
export function parseCaliberOptions(caliber: string | null | undefined): QaCaliberOption[] {
  if (!caliber) return [];
  const options: QaCaliberOption[] = [];
  for (const raw of caliber.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim().replace(/^[-*+]\s+/, '');
    const primary = line.match(/^主口径\s*[：:]\s*(.+)$/);
    const alternative = line.match(/^备选口径\s*[：:]\s*(.+)$/);
    if (primary) options.push({ role: 'primary', text: primary[1].trim() });
    else if (alternative) options.push({ role: 'alternative', text: alternative[1].trim() });
  }
  return options.filter(item => Boolean(item.text) && item.text !== '无');
}

/** 结论首行的「口径选择：...」声明；用于在卡片顶部固定展示本问口径。 */
export function parseCaliberDeclaration(conclusion: string | null | undefined): string | undefined {
  if (!conclusion) return undefined;
  for (const raw of conclusion.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim().replace(/^[-*+]\s+/, '').replace(/\*{1,2}/g, '');
    if (!line) continue;
    const match = line.match(/^口径选择\s*[：:]\s*(.+)$/);
    if (match?.[1]?.trim()) return match[1].trim();
    // 只检查第一段有内容的行，避免误抓正文中的偶然表述。
    break;
  }
  return undefined;
}

/**
 * 解析 qa-answer 的固定六段 markdown。
 * 不是六段答案（标题不足或缺少结论/口径）时返回 null，交回普通 Markdown 渲染。
 */
export function parseQaAnswerMarkdown(markdown: string | null | undefined): QaAnswerCard | null {
  if (!markdown || !markdown.trim()) return null;
  const text = normalizeQaHeadings(markdown);

  const matches = collectQaHeadings(text);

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
    caliberOptions: parseCaliberOptions(sections.caliber),
    caliberDeclaration: parseCaliberDeclaration(sections.conclusion),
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

/**
 * 文本是否已包含问数六段骨架（结论 + 口径 + 至少 4 段）。
 *
 * 只做便宜的标题扫描，供流式兜底使用：即使消息完成事件丢失，只要六段已经写完，
 * 就能在文本稳定后进入卡片解析，避免「消息完成但卡片空白」。
 */
export function hasQaAnswerHeadings(markdown: string | null | undefined): boolean {
  if (!markdown || !markdown.includes('##')) return false;
  const matches = collectQaHeadings(normalizeQaHeadings(markdown));
  if (matches.length < 4) return false;
  const keys = new Set(matches.map(item => item.key));
  return keys.has('conclusion') && keys.has('caliber');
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
  /** 真实产物摘要（S0 钉版版本、S5 执行语句数），仅作为 tooltip/说明展示。 */
  detail?: string;
}

/** data 模式受管工具与问数阶段的对齐：data-agent 实际调用 data_*，
 * 卡片阶段条需按等价关系点亮，否则真实问数会全部显示待执行。 */
const QA_TOOL_ALIASES: Record<string, readonly string[]> = {
  // S0 需要解析结果里的 publishVersion 才算完成：新工作流为 data_resolve_metrics，兼容旧 data_search_semspec。
  'qa-scope': ['data_resolve_metrics', 'data_search_semspec'],
  'qa-retrieve': ['data_resolve_metrics', 'data_search_semspec', 'data_reason_semspec', 'data_query_graph'],
  // 指标锁定由候选解析完成；校验也会再次绑定指标/清洗规则契约。
  'qa-resolve': ['data_resolve_metrics', 'data_validate_sql'],
  // Jena/GraphDB 推理与受控图查询对应 S3；它是可选增强，不替代 SQL 校验和执行。
  'qa-reason': ['data_reason_semspec', 'data_query_graph'],
  // data 模式的 /sql/validate 是执行前唯一校验门禁；data_run_sql 结果附带校验摘要。
  'qa-validate': ['data_validate_sql', 'data_run_sql'],
  // S5 只认校验/执行入参里的实际 SQL，不按工具名直接点亮。
  'qa-sql': ['data_validate_sql', 'data_run_sql'],
  'qa-run': ['data_run_sql']
};

/** 依赖真实产物才能点亮的阶段：工具名存在但产物缺失时保持未完成。 */
const EVIDENCE_GATED_STAGES = new Set<QaStageCode>(['S0', 'S5']);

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
  tool: string;
  status: string;
  index: number;
  input: Record<string, unknown>;
  output?: string;
}

function snapshot(part: Part, index: number): ToolSnapshot | null {
  if (part.type !== 'tool') return null;
  const tool = (part as { tool?: string }).tool;
  if (!tool || !ALL_QA_TOOL_NAMES.has(tool)) return null;
  const state = (part as {
    state?: { status?: string; input?: Record<string, unknown>; output?: unknown };
  }).state;
  return {
    tool,
    status: state?.status ?? 'pending',
    index,
    input: state?.input ?? {},
    output: typeof state?.output === 'string' ? state.output : undefined
  };
}

interface QaEvidence {
  ready: boolean;
  detail: string;
  /** 产物里的钉版版本（S0 用于卡片 meta 兜底）。 */
  publishVersion?: number;
  datasource?: string;
}

function parseOutputData(output: string | undefined): Record<string, unknown> | null {
  if (!output) return null;
  try {
    const parsed = JSON.parse(output) as { data?: unknown };
    const data = parsed?.data;
    return data && typeof data === 'object' ? (data as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function normalizedPublishVersion(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** S0 钉版预检：只认 data_resolve_metrics（或旧 data_search_semspec）返回的 publishVersion。 */
function scopeEvidence(item: ToolSnapshot): QaEvidence {
  const data = parseOutputData(item.output);
  const version = normalizedPublishVersion(data?.publishVersion);
  if (version === null) {
    return { ready: false, detail: '检索结果缺少 publishVersion（未钉版）' };
  }
  const datasource = typeof data?.datasource === 'string' && data.datasource ? data.datasource : undefined;
  return {
    ready: true,
    detail: `publishVersion=${version}${datasource ? ` · ${datasource}` : ''}`,
    publishVersion: version,
    datasource
  };
}

function countStatements(sql: string): number {
  return sql
    .split(';')
    .map(segment => segment.trim())
    .filter(Boolean).length;
}

function firstSqlLine(sql: string): string {
  const line = sql.split('\n').map(item => item.trim()).find(Boolean) ?? '';
  return line.length > 60 ? `${line.slice(0, 60)}…` : line;
}

/** S5 SQL 生成：只认 data_run_sql 入参里实际提交的 SQL。 */
function sqlEvidence(item: ToolSnapshot): QaEvidence {
  const sql = typeof item.input.sql === 'string' ? item.input.sql.trim() : '';
  if (!sql) return { ready: false, detail: '缺少实际执行 SQL' };
  const statements = Math.max(countStatements(sql), 1);
  return { ready: true, detail: `${statements} 条语句 · ${firstSqlLine(sql)}` };
}

function evidenceOf(stage: QaStageCode, item: ToolSnapshot): QaEvidence {
  return stage === 'S0' ? scopeEvidence(item) : sqlEvidence(item);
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
 * S0/S5 额外要求真实产物（检索 meta 的 publishVersion / 执行入参的 SQL），
 * 产物缺失时即使工具调用过也保持未完成，不假设。
 */
export function buildQaStageProgress(parts: readonly Part[] | null | undefined): QaStageProgress[] {
  const latest = new Map<string, ToolSnapshot>();
  (parts ?? []).forEach((part, index) => {
    const item = snapshot(part, index);
    if (item) latest.set((part as { tool: string }).tool, item);
  });

  const answer = latest.get('qa-answer');
  // data 模式没有 qa-answer 工具：以 data_run_sql 完成视为链路跑完（S8/S9 视为 skipped）。
  const dataRunDone = latest.get('data_run_sql')?.status === 'completed';
  const pipelineDone = answer?.status === 'completed' || dataRunDone;

  return QA_STAGES.map(stage => {
    const candidates = stageToolNames(stage.tool)
      .map(name => latest.get(name))
      .filter((item): item is ToolSnapshot => Boolean(item))
      .sort((left, right) => right.index - left.index);
    const item = candidates[0];
    let status: QaStageStatus;
    let detail: string | undefined;
    if (stage.code === 'S9') {
      // S9 交付在 qa-answer 完成时才成立；运行中保持待执行。
      status = !answer ? (pipelineDone ? 'skipped' : 'pending') : answer.status === 'completed' ? 'done' : answer.status === 'error' ? 'error' : 'pending';
    } else if (!item) {
      status = pipelineDone ? 'skipped' : 'pending';
    } else if (EVIDENCE_GATED_STAGES.has(stage.code) && item.tool !== stage.tool) {
      // 仅对 data 模式的等价工具做产物校验：qa-scope / qa-sql 本身就是阶段产物。
      const evidence = evidenceOf(stage.code, item);
      detail = evidence.detail;
      // 产物缺失 → 未完成（即使整条链路已跑完也记 skipped，而不是 done）。
      status = item.status === 'completed' ? (evidence.ready ? 'done' : 'skipped') : mapStatus(item.status);
    } else {
      status = mapStatus(item.status);
    }
    return { ...stage, status, ...(detail ? { detail } : {}) };
  });
}

export interface QaPinnedScope {
  publishVersion: number;
  datasource?: string;
}

/** 本轮检索真实钉定的版本（S0 产物）；没有检索或 meta 缺版本时返回 null。 */
export function extractPinnedScope(parts: readonly Part[] | null | undefined): QaPinnedScope | null {
  let pinned: QaPinnedScope | null = null;
  (parts ?? []).forEach((part, index) => {
    const item = snapshot(part, index);
    const tool = (part as { tool?: string }).tool;
    if (!item || (tool !== 'data_resolve_metrics' && tool !== 'data_search_semspec')) return;
    if (item.status !== 'completed') return;
    const evidence = scopeEvidence(item);
    if (!evidence.ready || evidence.publishVersion === undefined) return;
    pinned = {
      publishVersion: evidence.publishVersion,
      ...(evidence.datasource ? { datasource: evidence.datasource } : {})
    };
  });
  return pinned;
}

export interface QaExecutedSql {
  sql: string;
  statementCount: number;
}

/**
 * 本轮最后一次真正提交执行的 SQL：优先取 data_run_sql 返回体的 executedSql（校验门禁可能返回
 * 优化后 SQL 并按它执行），缺失时回退到入参 sql，用于与卡片 SQL 段保持一致。
 */
export function extractExecutedSql(parts: readonly Part[] | null | undefined): QaExecutedSql | null {
  let executed: QaExecutedSql | null = null;
  (parts ?? []).forEach((part, index) => {
    const item = snapshot(part, index);
    if (!item) return;
    const tool = (part as { tool?: string }).tool;
    if (tool !== 'data_run_sql' && tool !== 'qa-run') return;
    if (item.status !== 'completed') return;
    const data = parseOutputData(item.output);
    const outputSql = typeof data?.executedSql === 'string' && data.executedSql.trim()
      ? data.executedSql.trim()
      : '';
    const inputSql = typeof item.input.sql === 'string' && item.input.sql.trim()
      ? item.input.sql.trim()
      : '';
    const sql = outputSql || inputSql;
    if (!sql) return;
    executed = {
      sql,
      statementCount: Math.max(countStatements(sql), 1)
    };
  });
  return executed;
}

/** 供标题/空态快速判断：文本是否是 qa-answer 的六段答案。 */
export function isQaAnswerMarkdown(markdown: string | null | undefined): boolean {
  return parseQaAnswerMarkdown(markdown) !== null;
}

/** 流式兜底阈值：文本含六段骨架且超过该时长没有新增字符，就按完成态解析卡片。 */
export const QA_SETTLE_MS = 1200;

/**
 * 「消息完成但卡片空白」的兜底判定。
 *
 * 消息的 `time.completed` 依赖 turn 结束事件；一旦该事件丢失，文本会一直停留在
 * 流式 Markdown。这里用「六段标题已齐 + 文本稳定」作为第二判据，让卡片照常渲染。
 */
export function shouldParseQaSettled(text: string | null | undefined, stableMs: number): boolean {
  if (!text) return false;
  return stableMs >= QA_SETTLE_MS && hasQaAnswerHeadings(text);
}
