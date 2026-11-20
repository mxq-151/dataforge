/**
 * 识别「命令模板被展开成用户消息」的文本，并还原用户真正输入的那部分。
 *
 * 背景：AgentKit 工作流走 session.command，服务端把 $ARGUMENTS 替换进 command
 * 模板后，**整段模板**会成为 user message 的 text。于是界面上每条消息都是几十行
 * 状态机说明，真正属于用户输入的只有模板里 `现象描述：` 后面那一段。诊断浮层还会
 * 自动构造一份结构化上下文，外壳更长。
 *
 * 这里只做纯文本解析，不依赖 React、不发请求：
 * 1. 用双签名（`# 任务` 开头 + 含 diag-orchestrator 状态机说明）确认是模板，避免
 *    把用户手写的同形文本误折叠；
 * 2. 从 `现象描述：` 截到下一个一级标题，剥掉包裹的反引号，得到 $ARGUMENTS 原文；
 * 3. 若该原文是 taskDiagnosis 生成的结构化上下文，解析出任务名 / 实例 ID /
 *    applicationId / 日志行数，供展示层渲染成一行摘要。
 *
 * 兼容两代模板：老模板 47 行、`$ARGUMENTS` 被单反引号包裹；新模板只保留
 * `# 任务` / `现象描述：` / `# 执行` 三段，$ARGUMENTS 独立成段。
 */

/** 只在诊断命令模板里出现的句子，作为模板指纹。 */
const DIAG_COMMAND_SIGNATURE = '按 `diag-orchestrator` 的完整状态机执行';

/** 模板里承载用户输入的段落标题。 */
const ARGUMENT_HEADING = '现象描述：';

export interface DiagnosisPromptSummary {
  /** 分析方向：错误分析 / 性能分析 */
  modeLabel: string;
  taskName?: string;
  taskInstanceId?: string;
  applicationId?: string;
  logLineCount?: string;
}

export interface InjectedCommandMatch {
  /** 目前只识别 diag-task；后续其它 command 需要单独加指纹 */
  command: 'diag-task';
  /** 服务端展开后的完整文本，展开「查看完整提示词」时原样给出 */
  raw: string;
  /** $ARGUMENTS 的原文（即用户真正输入 / 按钮构造的那段） */
  argument: string;
  /** argument 是结构化诊断上下文时的解析结果；纯自然语言追问时为 undefined */
  diagnosis?: DiagnosisPromptSummary;
}

/** 去掉包裹 $ARGUMENTS 的反引号（老模板单反引号、新模板无包裹、三反引号都兼容）。 */
function stripWrapping(value: string): string {
  let out = value.trim();
  if (out.startsWith('```')) {
    out = out.slice(3);
    const end = out.lastIndexOf('```');
    if (end >= 0) out = out.slice(0, end);
    // 去掉代码块的语言标记行
    return out.replace(/^[^\n]*\n/, '').trim();
  }
  if (out.startsWith('`')) out = out.slice(1);
  if (out.endsWith('`')) out = out.slice(0, -1);
  return out.trim();
}

/** 截取 `现象描述：` 到下一个一级标题之间的内容。 */
function extractArgument(raw: string): string | null {
  const start = raw.indexOf(ARGUMENT_HEADING);
  if (start < 0) return null;

  let rest = raw.slice(start + ARGUMENT_HEADING.length);
  // 模板的后续章节（# 执行 / # 判断诊断类型的规则 / # 硬性要求）是边界
  const nextSection = rest.search(/\n#[^\n#]/);
  if (nextSection >= 0) rest = rest.slice(0, nextSection);

  const value = stripWrapping(rest);
  return value || null;
}

/** 读 `- 标签：值` 形式的字段。 */
function readField(text: string, label: string): string | undefined {
  const match = text.match(new RegExp(`^-\\s*${label}：(.+)$`, 'm'));
  return match ? match[1].trim() : undefined;
}

/**
 * 解析 taskDiagnosis.buildDiagnosisPrompt 生成的结构化上下文。
 * 不是该形态（例如用户只打了一句追问）时返回 undefined。
 */
export function parseDiagnosisArgument(argument: string): DiagnosisPromptSummary | undefined {
  const header = argument.match(/^(错误分析|性能分析)请求：/);
  if (!header) return undefined;

  // applicationId 后面常跟「（来源：日志正文）」；未取到时是「未提供（将使用…）」
  const rawApplication = readField(argument, 'applicationId') ?? '';
  const applicationId = rawApplication.match(/^application_\d+_\d+/)?.[0];
  const logLineCount = readField(argument, '日志范围')?.match(/(\d+)\s*行/)?.[1];

  return {
    modeLabel: header[1],
    taskName: readField(argument, '任务名'),
    taskInstanceId: readField(argument, '任务实例 ID'),
    applicationId,
    logLineCount
  };
}

/**
 * 判断一条 user message 是否是命令模板展开的产物，并解析出可展示的部分。
 * 返回 null 表示「正常用户输入」，调用方按原样渲染。
 */
export function parseInjectedCommandText(text: string | null | undefined): InjectedCommandMatch | null {
  if (!text) return null;

  const raw = text.trim();
  if (!raw.startsWith('# 任务')) return null;
  if (!raw.includes(DIAG_COMMAND_SIGNATURE)) return null;

  const argument = extractArgument(raw);
  if (!argument) return null;

  return {
    command: 'diag-task',
    raw,
    argument,
    diagnosis: parseDiagnosisArgument(argument)
  };
}

export interface DiagnosisSummaryLines {
  /** 一行主标题：错误分析 · data_check · #147 */
  title: string;
  /** 一行副标题：application_xxx · 163 行日志；无可用字段时为空 */
  detail?: string;
}

/** 把解析结果压成两行摘要，供 UserMessageDisplay 直接渲染。 */
export function describeDiagnosis(summary: DiagnosisPromptSummary): DiagnosisSummaryLines {
  const title = [summary.modeLabel, summary.taskName, summary.taskInstanceId ? `#${summary.taskInstanceId}` : undefined]
    .filter((part): part is string => Boolean(part))
    .join(' · ');

  const detail = [summary.applicationId, summary.logLineCount ? `${summary.logLineCount} 行日志` : undefined]
    .filter((part): part is string => Boolean(part))
    .join(' · ');

  return { title, detail: detail || undefined };
}
