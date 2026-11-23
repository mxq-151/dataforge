/**
 * 路由：这句话该发成 AgentKit 命令模板，还是按普通对话发出去？
 *
 * 背景：AgentKit 工作流把输入框原文当 `$ARGUMENTS` 塞进命令模板
 * （`业务名称：\`你是谁\``），模型就得顶着整段状态机说明回答，还会把一句提问
 * 当成业务名称开跑。所以判定前移到发送层：
 *   - 像本任务的参数 → `session.command`（命令模板 + 流程）
 *   - 不像 / 拿不准   → `session.prompt`（纯对话，编排器自己的「对话分诊」接管）
 *
 * 误判方向刻意偏「对话」：多聊一句只是少发一次模板，误开一条流水线才是事故。
 * 工具层还有一道兜底（agentkit/req-doc/lib/business-name.ts，防的是写出垃圾文件）；
 * 两份名单语义同源，改的时候一起看。
 *
 * 这里只做纯文本判断，不依赖 React、不发请求，便于单测。
 */
import { AGENTKIT_TASK_IDS, type AgentKitTaskDef } from './agentKitTasks';
import { parseDevelopTarget, parseRequirementInput } from './requirementInput';

export interface TaskInputRoute {
  /** true = 发 session.command（命令模板）；false = 发 session.prompt（普通对话） */
  command: boolean;
  /** 改走对话时的短原因，用于日志排查 */
  reason?: string;
}

export interface TaskInputRouteOptions {
  /**
   * requirement-docs 下已生成的域目录名（不含 `requirement-docs/` 前缀）。
   * 由调用方按真实目录读取，路由本身不再靠后缀正则猜名字。
   */
  requirementDomains?: string[];
}

/** 句末标点：用于把「你是谁？」「你好。」还原成可全串匹配的短句。 */
const TAIL_PUNCT = /[\s!！。.,，?？~～…、]+$/g;

/** 句末语气词：单独剥一层（「你好呀」→「你好」），但不影响「在吗」这类本身就是词的情况。 */
const TAIL_PARTICLE = /[啊呀呢嘛呗啦]+$/;

/**
 * 整句就是寒暄/元问题。必须**全串匹配**，避免把「你好，订单任务报错了」这种
 * 真实现象描述误判成闲聊。
 */
const META_EXACT: RegExp[] = [
  /^(你|您)(是|叫)(谁|什么)(东西|模型|助手|工具)?$/,
  /^(你|您)叫什么(名字)?$/,
  /^(你|您)(能|会)(做|干)(什么|啥)$/,
  /^(你|您)有什么(功能|能力)$/,
  /^(你|您)有哪些(功能|能力)$/,
  /^介绍一下(你|您)(自己)?$/,
  /^自我介绍$/,
  /^(你好|您好|hi|hello|hey|在吗|在不在|早上好|下午好|晚上好|早)$/i,
  /^(谢谢|多谢|感谢|再见|拜拜|好的|ok|嗯|哦)$/i,
  /^(这个|这个工具|它|你|您)?(怎么用|怎么使用|如何使用|使用说明|咋用)$/,
  /^(帮助|help)$/i
];

/** 业务名不可能长这样：命中即视为「用户在说话/提问，不是在给名字」。 */
const NAME_REJECT: { reason: string; pattern: RegExp }[] = [
  { reason: '是问句', pattern: /[?？]/ },
  { reason: '是一句话（含句读）', pattern: /[。！!；;，,]/ },
  { reason: '是多行文本', pattern: /\n/ },
  {
    reason: '是求助口吻',
    pattern: /^(请问|请帮|帮我|帮忙|麻烦|我想问|想请教|请教|问一下|咨询|解释一下|说明一下|告诉我|查一下|看一下|看看)/
  },
  { reason: '是需求描述，缺少业务名称', pattern: /^(我想|我要|我需要|想看|希望|想要|准备|打算)/ },
  { reason: '以疑问词开头', pattern: /^(如何|怎么|为什么|为何|什么是|是什么|是否|能否|可不可以|可以帮)/ },
  { reason: '是写作指令', pattern: /(编写|撰写|写[一]?[份个篇]?|生成|整理|输出|产出|做[一]?[份个篇]?).{0,24}(需求文档|开发需求|需求|文档)$/ },
  // 与 agentkit/req-doc/lib/business-name.ts 的探索规则保持同源：
  // 这些输入应发给编排器做 probe，而不是包成「业务名称：…」的命令模板。
  {
    reason: '是数据探索指令',
    pattern: /^(先|请|帮我|麻烦|我想|我想要|想要)?\s*(看一眼|看看|看一下|看下|查一下|查下|查查|摸一下|摸一摸|盘点|梳理|扫一遍|过一遍|列一下|列出|找出)/
  },
  { reason: '是数据探索指令', pattern: /(\d+\s*张表|\d+\s*个表|表结构|数据摸底|数据盘点|数据探查)/ },
  {
    reason: '是数据探索指令',
    pattern: /((里|中|内).{0,10}(有哪些|有多少|几个|几张).{0,6}(表|库|指标)|(表|库|数据库)\s*主题)/
  },
  { reason: '只给了数据库名，不是业务名称', pattern: /^[A-Za-z][A-Za-z0-9_-]*_db$/i },
  { reason: '含冒号，需求描述请另起一行', pattern: /[：:]/ },
  { reason: '句末是语气词', pattern: /[吗呢]$/ },
  { reason: '含路径分隔符', pattern: /[\\/]|\.\./ }
];

/** 业务名称上限：再长基本是一句话，做文件名也不合适。 */
const MAX_NAME_LENGTH = 30;

/**
 * 明确的业务专名后缀。这里只做「正向识别」：命中才直接进 S0。
 * 未命中的探索句、库名、长句默认走对话，由编排器先 probe，不再靠黑名单穷举说法。
 */
const BUSINESS_NAME_SUFFIX = /(域|业务|平台|系统|中心|项目|分析|运营|采购|销售|订单|会员|库存|履约|财务|风控|营销|客服|物流|供应链|数据|主题|看板|报表|专题|管理|中台|应用)$/;

/** 业务专名允许的字符：中文/字母/数字，以及常见连接符；空格与句读一律不算。 */
const BUSINESS_NAME_CHARS = /^[\u4e00-\u9fa5A-Za-z0-9·&（）()\-—_]+$/;

/** 明确的写作意图：即使没给业务名，也直接进入 S0（业务名由工具生成占位名）。 */
const WRITING_INTENT = /(编写|撰写|写[一]?[份个篇]?|生成|整理|输出|产出|做[一]?[份个篇]?).{0,24}(需求文档|开发需求|需求)$/;

/** 正向判断：短、单行、无句读、含中文且以业务后缀结尾。 */
export function isExplicitBusinessName(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > MAX_NAME_LENGTH) return false;
  // 两个字的泛词（会员/订单/销售）太含糊，默认先 probe；业务专名通常至少三个字。
  if (trimmed.length < 3) return false;
  if (!BUSINESS_NAME_CHARS.test(trimmed)) return false;
  if (!/[\u4e00-\u9fa5]/.test(trimmed)) return false;
  return BUSINESS_NAME_SUFFIX.test(trimmed);
}

export function hasWritingIntent(text: string): boolean {
  return WRITING_INTENT.test(text.trim());
}

/** 整句是否只是寒暄/在问助手本身。 */
export function isMetaChat(text: string): boolean {
  const trimmed = text.trim().replace(TAIL_PUNCT, '');
  if (!trimmed) return false;
  const candidates = [trimmed, trimmed.replace(TAIL_PARTICLE, '')];
  return META_EXACT.some(pattern => candidates.some(candidate => candidate.length > 0 && pattern.test(candidate)));
}

/** 业务名本身是否像一句对话（寒暄/元问题），避免「你好\n订单域」被开跑。 */
function isConversationalName(name: string): boolean {
  return isMetaChat(name);
}

/** 明确的开发意图：没有给路径/域名时，也说明用户想进开发流程，交给发送前校验补目标。 */
const DW_BUILD_INTENT = /(开发|建设|搭建|落地|实现|建模|建.{0,3}数仓|数仓建设|出数|跑数|写\s*sql)/i;

/** 问句（尤其「数仓开发流程是什么」）不按开发意图处理，避免把提问当任务参数。 */
function isQuestionLike(text: string): boolean {
  return /[?？]\s*$/.test(text) || /^(什么是|是什么|如何|怎么|为什么|为何|是否|能否)/.test(text.trim());
}

/**
 * 数仓开发专用路由：目标是主题域目录/旧需求文档，而不是业务名。
 * 裸域名必须与真实存在的 `requirement-docs/{domain}` 对得上才认。
 */
function routeDwInput(text: string, requirementDomains: string[]): TaskInputRoute {
  const parsed = parseRequirementInput(text);
  // 显式「业务名称：xxx」是用户明确给出的目标，进流程后由发送前校验列出可用域。
  if (parsed.explicitPrefix) return { command: true };

  const target = parseDevelopTarget(text);
  if (target.startsWith('requirement-docs/') || target.startsWith('docs/')) {
    return { command: true };
  }
  if (target && requirementDomains.includes(target)) return { command: true };

  if (DW_BUILD_INTENT.test(text) && !isQuestionLike(text)) return { command: true };
  return { command: false, reason: '未识别为主题域目录或开发指令，按对话处理' };
}

/**
 * 决定这条输入怎么发：命令模板 or 普通对话。
 * 空输入仍走命令（发送前校验会给出提示，保持原有行为）。
 *
 * 需求编写改为「默认先 probe」：只有显式「业务名称：」前缀，或正向识别为业务专名时才发命令；
 * 其余（含裸库名、探索句、长句）一律发 prompt，由编排器先摸数据。
 */
export function routeTaskInput(
  task: AgentKitTaskDef,
  raw: string,
  options: TaskInputRouteOptions = {}
): TaskInputRoute {
  const text = (raw ?? '').trim();
  if (!text) return { command: true };
  if (isMetaChat(text)) return { command: false, reason: '是寒暄或元问题' };
  // 现象/分析问题本来就是自然语言，只有寒暄才改走对话
  if (task.inputKind === 'freeform') return { command: true };
  // 发送前校验生成的结构化参数与需求文档路径，按任务输入处理
  if (/^--/.test(text) || /^docs\/.+_开发需求\.md$/.test(text)) return { command: true };
  // 数仓开发的输入语义已从业务名变成主题域目录，单独判定，不复用业务名规则
  if (task.id === AGENTKIT_TASK_IDS.DW_DEV) {
    return routeDwInput(text, options.requirementDomains ?? []);
  }

  const parsed = parseRequirementInput(text);

  // 明确的写作意图：直接进 S0，缺业务名由 extract-context 生成占位名，不再追问。
  if (parsed.explicitPrefix) {
    const name = parsed.businessName;
    if (!name) return hasWritingIntent(text)
      ? { command: true }
      : { command: false, reason: '缺少业务名称' };
    if (name.length > MAX_NAME_LENGTH) return { command: false, reason: '业务名称过长，像一段描述' };
    if (isConversationalName(name)) return { command: false, reason: '业务名称是寒暄或元问题' };
    for (const { reason, pattern } of NAME_REJECT) {
      if (pattern.test(name)) return { command: false, reason };
    }
    return { command: true };
  }

  // 没有显式前缀时只做正向识别；识别不出就不猜，默认先 probe。
  if (isExplicitBusinessName(parsed.businessName)) return { command: true };
  if (hasWritingIntent(text)) return { command: true };
  return { command: false, reason: '未识别出明确的业务名，默认先 probe' };
}
