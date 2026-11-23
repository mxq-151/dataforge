/**
 * 业务名称闸：把「用户在对话里说的一句话」和「真正的业务名称」分开。
 *
 * 为什么需要：`write-req` / `review-req` 的 `$ARGUMENTS` 直接取自输入框原文。用户在
 * 「需求编写」任务里问「你是谁」，这句话会原样成为 businessName，S0 便去拼
 * `docs/你是谁_开发需求.md`；再往下跑 S1~S3，9 章业务目标/指标口径/数据负责人只能靠编造，
 * 直接违反「禁止凭空编造外部信息」。
 *
 * 为什么放在工具层而不是只写进 prompt：分诊规则可能被模型忽略，工具返回值绕不过去。
 * 判定只拦「明显不是业务名称」的输入（提问、寒暄、元问题、裸指令、路径、整段描述）；
 * 拿不准的一律放行——宁可让用户多确认一次，也不要误伤「复购提升」这类真实业务名。
 */

export const BUSINESS_NAME_CODE = "E00_BUSINESS_NAME_INVALID"

/** 业务名称上限：再长基本是一句话或一段描述了，做文件名也不合适。 */
const MAX_LENGTH = 30

/** 路径分隔符与上跳：拼 `docs/{业务名称}_开发需求.md` 时会造成越界写。 */
const PATH_CHARS = /[\\/]|\.\./

/** 控制字符（含换行）：业务名称是单行短名。 */
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/

/** 句读：业务名称里不会出现句号/感叹号/分号。 */
const SENTENCE_PUNCT = /[。！!；;]/

/** 问号与句末语气词：出现即视为提问。 */
const QUESTION = /[?？]/
const INTERROGATIVE_TAIL = /[吗呢吧]\s*$/

/** 至少要有文字或数字，纯标点（如「？？？」）不是名称。 */
const HAS_TEXT = /[\p{L}\p{N}]/u

/** 包裹符号：用户把名称写在引号/书名号里时剥掉一层。 */
const WRAPPERS: [string, string][] = [
  ["`", "`"],
  ["\"", "\""],
  ["'", "'"],
  ["「", "」"],
  ["“", "”"],
  ["《", "》"],
]

/** 与助手对话的固定说法：命中即判定为「不是业务名称」。 */
const CONVERSATION_PATTERNS: { reason: string; pattern: RegExp; kind?: "exploration" | "writing" }[] = [
  {
    reason: "是问候或寒暄",
    pattern:
      /^(你好|您好|hi|hello|hey|在吗|在不在|早上好|下午好|晚上好|早|谢谢|多谢|感谢|再见|拜拜)([!！,，。.~～\s]|$)/i,
  },
  {
    reason: "在问助手是谁 / 能做什么",
    pattern:
      /(你是谁|您是谁|我是谁|你叫什么|你是(谁|干嘛的|干什么的)|你是什么(东西|模型|助手|工具)|你能(做|干)什么|你会(做|干)什么|你有哪些?(功能|能力)|你有什么(功能|能力)|介绍一下你(自己)?|自我介绍)/,
  },
  {
    reason: "在问怎么用 / 要帮助",
    pattern: /(怎么用|如何使用|使用说明|使用手册|帮助文档|操作指引|有什么限制|支持哪些|能帮我做什么|你可以帮我做什么)/,
  },
  {
    reason: "是求助口吻的一整句",
    pattern: /^(请问|请帮|帮我|帮忙|麻烦|我想问|想请教|请教|问一下|咨询|解释一下|说明一下|告诉我|查一下|看一下|看看)/,
  },
  {
    reason: "是一句需求描述，不是业务名称",
    pattern: /^(我想|我要|我需要|想看|希望|想要|准备|打算)/,
  },
  {
    reason: "以疑问词开头",
    pattern: /^(如何|怎么|为什么|为何|什么是|是什么|是否|能否|可不可以|可以帮)/,
  },
  {
    reason: "只给了动作，没给业务名称",
    pattern:
      /^(做|写|生成|创建|开始|继续|执行|跑|来)(一个|一份|一篇|个|份|篇)?(需求|文档|需求文档|开发需求)?(吧|呀|啊)?$/,
  },
  {
    // 「根据 test_db 中的 25 张表编写数据开发需求文档」这类整句：是任务描述，不是名字
    reason: "是一句写作指令，不是业务名称",
    kind: "writing",
    pattern: /(编写|撰写|写[一]?[份个篇]?|生成|整理|输出|产出|做[一]?[份个篇]?).{0,24}(需求文档|开发需求|需求|文档)$/,
  },
  {
    // 「先看一眼 test_db 里这 25 张表的业务主题」：是让我们先摸数据，不是业务名
    reason: "是一句数据探索指令，不是业务名称",
    kind: "exploration",
    pattern:
      /^(先|请|帮我|麻烦|我想|我想要|想要)?\s*(看一眼|看看|看一下|看下|查一下|查下|查查|摸一下|摸一摸|盘点|梳理|扫一遍|过一遍|列一下|列出|找出)/,
  },
  {
    // 含「几张表/表结构/数据摸底」等特征：是摸底描述；不含这些词的真实业务名（如「跨境订单履约时效分析」）不受影响
    reason: "是一句数据探索指令，不是业务名称",
    kind: "exploration",
    pattern: /(\d+\s*张表|\d+\s*个表|表结构|数据摸底|数据盘点|数据探查)/,
  },
  {
    // 「test_db」这类只给库名的输入：是探索的数据源，不是业务名称。
    // 只认 *_db 后缀，避免误伤「跨境订单履约时效分析」这类真实业务名。
    reason: "只给了数据库名（*_db），不是业务名称",
    kind: "exploration",
    pattern: /^[A-Za-z][A-Za-z0-9_-]*_db$/i,
  },
  {
    // 「test_db 里有哪些表」「test_db 表主题」：按库/表枚举的描述
    reason: "是一句数据探索指令，不是业务名称",
    kind: "exploration",
    pattern: /((里|中|内).{0,10}(有哪些|有多少|几个|几张).{0,6}(表|库|指标)|(表|库|数据库)\s*主题)/,
  },
]

export interface BusinessNameOptions {
  /** 用户明确坚持「就用这个名字」后由编排器传 true，跳过判定。 */
  confirmed?: boolean
}

export type BusinessNameRejectKind = "invalid" | "conversation" | "exploration"

export type BusinessNameCheck =
  | { ok: true; name: string }
  | { ok: false; code: string; received: string; reason: string; hint: string; kind: BusinessNameRejectKind }

function clean(raw: string): string {
  let name = raw.trim()
  for (const [open, close] of WRAPPERS) {
    if (name.length > open.length + close.length && name.startsWith(open) && name.endsWith(close)) {
      name = name.slice(open.length, -close.length).trim()
      break
    }
  }
  return name
}

/**
 * 拦下之后给模型的行动指引。
 *
 * 关键是说清「这不是流水线失败」——否则编排器会把 E00 当成一次 S0 失败播报给用户，
 * 用户看到的仍然是「暂停在 S0」，只是换了个错误码。
 */
function hintFor(received: string): string {
  return [
    `「${received}」不是业务名称，已在 S0 之前被参数校验拦下：本次没有创建任何文件，也没有消耗章节写作。`,
    "这不是流水线失败，不要向用户播报错误码，不要重试本工具：",
    "1) 用户在打招呼、问你是谁/能做什么/怎么用，或问与需求文档无关的事 → 直接用自然语言回答，本轮不要调用任何工具推进流程；",
    "2) 用户只是想先看数据有什么（只给库名、主题词或「看看这几张表」）→ 调用 probe-catalog 做临时探索，不要先要业务名、不要建业务 run、不要生成交付文档；拿到证据后请用户确认业务名，再走 extract-context，并把 probeId 传给 data-inventory 复用；",
    "3) 用户确实要写/审查需求但没给业务名称 → 只回一句「要写哪个业务的需求文档？例如：订单域」，等用户给出名称再重新开始；用户已经描述过需求时，把那段描述保留为 requestText，拿到名称后一起传给 extract-context；",
    "4) 用户明确坚持就用这句话当业务名称（少见）→ 先复述确认，得到肯定答复后带 confirmed=true 重新调用。",
  ].join("\n")
}

function reject(received: string, reason: string, kind: BusinessNameRejectKind = "conversation"): BusinessNameCheck {
  return { ok: false, code: BUSINESS_NAME_CODE, received, reason, hint: hintFor(received), kind }
}

/**
 * 判定一个字符串是否可以作为业务名称。
 * 通过时返回 `name`（已去掉包裹符号与首尾空白），供拼路径用。
 */
export function checkBusinessName(raw: string, options: BusinessNameOptions = {}): BusinessNameCheck {
  const name = clean(raw ?? "")
  if (!name) return reject(raw ?? "", "业务名称为空", "invalid")
  if (!HAS_TEXT.test(name)) return reject(name, "只有标点符号，没有文字", "invalid")
  if (CONTROL_CHARS.test(name)) return reject(name, "含换行或控制字符，看起来是一段话而不是名称", "invalid")
  if (PATH_CHARS.test(name)) return reject(name, "含路径分隔符或 ..，不能用作文件名", "invalid")
  // 写作指令优先：整句「根据 N 张表编写需求文档」虽然含「N 张表」，但去向是写作而不是 probe。
  for (const { reason, pattern, kind } of CONVERSATION_PATTERNS) {
    if (kind !== "writing") continue
    if (options.confirmed) continue
    if (pattern.test(name)) return reject(name, reason, "conversation")
  }
  // 数据探索优先判定：像「查一下订单相关表结构」也会命中求助口吻，
  // 但它的正确去向是 probe，而不是普通对话。confirmed 也不能绕过。
  for (const { reason, pattern, kind } of CONVERSATION_PATTERNS) {
    if (kind !== "exploration") continue
    if (pattern.test(name)) return reject(name, reason, "exploration")
  }
  for (const { reason, pattern, kind } of CONVERSATION_PATTERNS) {
    if (kind) continue
    // confirmed 只允许用户坚持非常规业务名，不能绕过数据探索规则。
    if (options.confirmed) continue
    if (pattern.test(name)) return reject(name, reason, "conversation")
  }
  if (SENTENCE_PUNCT.test(name)) return reject(name, "含句号/感叹号/分号，是一句话而不是名称", "invalid")
  if (QUESTION.test(name) || INTERROGATIVE_TAIL.test(name)) return reject(name, "是一个问句", "invalid")
  if (name.length > MAX_LENGTH) return reject(name, `超过 ${MAX_LENGTH} 字，像是一段描述`, "invalid")
  return { ok: true, name }
}
