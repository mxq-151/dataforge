/**
 * 识别「命令模板被展开成用户消息」的文本，并还原用户真正输入的那部分。
 *
 * 背景：AgentKit 工作流走 session.command，服务端把 $ARGUMENTS 替换进 command
 * 模板后，**整段模板**会成为 user message 的 text。于是界面上每条消息都是几十行
 * 状态机说明，真正属于用户输入的只有模板里承载 $ARGUMENTS 的那一段。
 *
 * 这里只做纯文本解析，不依赖 React、不发请求：
 * 1. 用「`# 任务` 开头 + 命令模板指纹」双签名确认是模板，避免把用户手写的同形
 *    文本误折叠；
 * 2. 按命令模板里承载 $ARGUMENTS 的标签（业务名称/用户输入/问题描述/现象描述）
 *    截出原文，剥掉包裹的反引号；
 * 3. 诊断命令的结构化上下文额外解析出任务名 / 实例 ID / applicationId / 日志行数，
 *    供展示层渲染成一行摘要。
 *
 * 新增 AgentKit command 时，只需在 COMMAND_TEMPLATES 里补一条指纹 + 标签。
 * **改版 command 模板时必须同步对应指纹**（2026-11-26 write-req 3.1.0 改版把
 * 「S0→S1→S2→S3 执行」改成「写审循环执行」，指纹未同步导致整段模板原文渲染，
 * 用户输入被淹没——指纹选取应避开容易随流程演进的编号/步骤名，选稳定概念词）。
 */

/** AgentKit 目前会经 session.command 发送的命令 */
export type AgentKitCommandName = 'write-req' | 'dw-build' | 'dw-verify' | 'ana-analyze' | 'diag-task' | 'qa-ask';

/**
 * 命令模板指纹与参数位置。
 *
 * signature 必须只在对应模板里出现，用来区分「模板展开」与「用户手写」；
 * label 是模板中包住 $ARGUMENTS 的标签，参数被反引号包裹时取到下一个反引号。
 * diag-task 的 $ARGUMENTS 是独立段落，走 extractArgument 单独处理。
 */
interface CommandTemplate {
  command: AgentKitCommandName;
  signature: string;
  label?: string;
  /**
   * 多行载荷用的段落标记。命中后取其后的围栏代码块，
   * 用于 write-req 的「业务名 + 需求描述」两段式输入。
   */
  fencedMarker?: string;
}

const COMMAND_TEMPLATES: CommandTemplate[] = [
  {
    command: 'write-req',
    // 3.1.0 起执行段为「写审循环」（旧指纹「S0→S1→S2→S3 执行」随改版失配已更新）；
    // 「写审循环」是 req-doc 的核心机制名，比步骤编号稳定。
    signature: '按 `doc-orchestrator` 的写审循环执行，不要跳步',
    label: '业务名称：',
    fencedMarker: '业务名称与需求描述：'
  },
  {
    command: 'dw-build',
    signature: '严格按 `dw-orchestrator` 状态机，不跳 Gate',
    label: '用户输入：'
  },
  {
    command: 'dw-verify',
    signature: '只做校验，不生成任何产物',
    label: '用户输入：'
  },
  {
    command: 'ana-analyze',
    signature: '按 `ana-orchestrator` 的状态机执行，不要跳步',
    label: '问题描述：'
  },
  {
    command: 'diag-task',
    signature: '按 `diag-orchestrator` 的完整状态机执行'
  },
  {
    command: 'qa-ask',
    // 「按问数链路依次调用工具」是 qa-ask 的核心机制名，避免用会随流程演进的阶段编号做指纹。
    signature: '按问数链路依次调用工具，不要跳步、不要手写 SQL',
    label: '用户提出了一个数据/指标问题：'
  }
];

/** 模板里承载用户输入的段落标题（诊断命令专用）。 */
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
  /** 命中的命令名 */
  command: AgentKitCommandName;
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

/**
 * 截取「标签：`$ARGUMENTS`」里的参数。
 *
 * 只接受反引号包裹的形态（write-req / dw-build / dw-verify / ana-analyze 都是这种）；
 * 找不到标签或没有闭合反引号时返回 null，宁可不折叠也不猜。
 */
function extractLabeledArgument(raw: string, label: string): string | null {
  const start = raw.indexOf(label);
  if (start < 0) return null;

  let rest = raw.slice(start + label.length).trimStart();
  if (!rest.startsWith('`')) return null;
  rest = rest.slice(1);

  const end = rest.indexOf('`');
  if (end < 0) return null;

  const value = rest.slice(0, end).trim();
  return value || null;
}

/**
 * 截取「标记：」之后第一个围栏代码块的内容。
 *
 * 用于多行载荷（业务名 + 需求描述）：用户文本可以含反引号、换行与标点，
 * 只要模板用 ``` 包裹，就不会被单反引号截断。
 * 找不到标记、找不到起始围栏或没有闭合围栏时返回 null，宁可不折叠也不猜。
 */
function extractFencedArgument(raw: string, marker: string): string | null {
  const markerIndex = raw.indexOf(marker);
  if (markerIndex < 0) return null;

  const lines = raw
    .slice(markerIndex + marker.length)
    .replace(/\r\n?/g, '\n')
    .split('\n');

  let index = 0;
  while (index < lines.length && !lines[index].trim().startsWith('```')) index += 1;
  if (index >= lines.length) return null;

  // 跳过起始围栏整行（含 ```text 这类语言标记）
  index += 1;
  const body: string[] = [];
  for (; index < lines.length; index += 1) {
    if (lines[index].trim().startsWith('```')) break;
    body.push(lines[index]);
  }
  if (index >= lines.length) return null;

  const value = body.join('\n').trim();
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
 * 清理 fenced 载荷里模板自带的空标签占位行。
 *
 * write-req 的模板载荷是「业务名称：\\n需求描述：\\n<用户输入>」：用户没填业务名
 * 时前两行是空占位，原样展示会让用户以为输出了多余内容。只剔除「标签行且冒号后
 * 无内容」的行；有值（如「业务名称：门店零售」）或剔除后变空的，保持原样。
 */
function stripEmptyLabelLines(argument: string): string {
  const lines = argument.replace(/\r\n?/g, '\n').split('\n');
  const filtered = lines.filter(line => !/^\s*[^：]{1,16}：\s*$/.test(line));
  const cleaned = filtered.join('\n').trim();
  // 过滤后没有剩余内容（全是空标签）时宁可不清理，也不给空串
  return cleaned || argument.trim();
}

/**
 * 判断一条 user message 是否是命令模板展开的产物，并解析出可展示的部分。
 * 返回 null 表示「正常用户输入」，调用方按原样渲染。
 */
export function parseInjectedCommandText(text: string | null | undefined): InjectedCommandMatch | null {
  if (!text) return null;

  const raw = text.trim();
  if (!raw.startsWith('# 任务')) return null;

  const template = COMMAND_TEMPLATES.find(item => raw.includes(item.signature));
  if (!template) return null;

  const extracted =
    template.command === 'diag-task'
      ? extractArgument(raw)
      : template.fencedMarker
        ? extractFencedArgument(raw, template.fencedMarker) ??
          (template.label ? extractLabeledArgument(raw, template.label) : null)
        : template.label
          ? extractLabeledArgument(raw, template.label)
          : null;
  if (!extracted) return null;
  // fenced 载荷（write-req 两段式输入）剔除模板自带的空标签占位行，只展示用户输入
  const argument = template.fencedMarker ? stripEmptyLabelLines(extracted) : extracted;
  if (!argument) return null;

  return {
    command: template.command,
    raw,
    argument,
    diagnosis: template.command === 'diag-task' ? parseDiagnosisArgument(argument) : undefined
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
