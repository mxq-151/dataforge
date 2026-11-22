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
import type { AgentKitTaskDef } from './agentKitTasks';
import { parseRequirementInput } from './requirementInput';

export interface TaskInputRoute {
  /** true = 发 session.command（命令模板）；false = 发 session.prompt（普通对话） */
  command: boolean;
  /** 改走对话时的短原因，用于日志排查 */
  reason?: string;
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
  { reason: '含冒号，需求描述请另起一行', pattern: /[：:]/ },
  { reason: '句末是语气词', pattern: /[吗呢]$/ },
  { reason: '含路径分隔符', pattern: /[\\/]|\.\./ }
];

/** 业务名称上限：再长基本是一句话，做文件名也不合适。 */
const MAX_NAME_LENGTH = 30;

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

/**
 * 决定这条输入怎么发：命令模板 or 普通对话。
 * 空输入仍走命令（发送前校验会给出提示，保持原有行为）。
 */
export function routeTaskInput(task: AgentKitTaskDef, raw: string): TaskInputRoute {
  const text = (raw ?? '').trim();
  if (!text) return { command: true };
  if (isMetaChat(text)) return { command: false, reason: '是寒暄或元问题' };
  // 现象/分析问题本来就是自然语言，只有寒暄才改走对话
  if (task.inputKind === 'freeform') return { command: true };
  // 发送前校验生成的结构化参数与需求文档路径，按任务输入处理
  if (/^--/.test(text) || /^docs\/.+_开发需求\.md$/.test(text)) return { command: true };

  // 需求编写：首行业务名 + 其余需求描述。只校验业务名这一段，
  // 需求描述里的标点、问句、多行不再把整条输入判成闲聊。
  const { businessName: name } = parseRequirementInput(text);
  if (!name) return { command: false, reason: '缺少业务名称' };
  if (name.length > MAX_NAME_LENGTH) return { command: false, reason: '业务名称过长，像一段描述' };
  if (isConversationalName(name)) return { command: false, reason: '业务名称是寒暄或元问题' };
  for (const { reason, pattern } of NAME_REJECT) {
    if (pattern.test(name)) return { command: false, reason };
  }
  return { command: true };
}
