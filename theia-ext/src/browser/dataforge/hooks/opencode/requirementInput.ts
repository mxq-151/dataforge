/**
 * 「需求编写」输入的两段式解析：首行业务名，其余为需求描述。
 *
 * 供发送前校验（agentKitTasks）与发送路由（taskInputRouting）共用一份规则，
 * 避免「路由放行了、校验却按整句当业务名」这类漂移。
 *
 * 约定：
 * - 首行是业务名称；也兼容显式前缀「业务名称：xxx」或「业务名：xxx」；
 * - 业务名之后的全部内容都是需求描述，可含多行、标点与问句；
 * - 需求描述可以为空，此时退化为原来的「只给业务名」用法。
 */

const WRAPPERS: [string, string][] = [
  ['`', '`'],
  ['"', '"'],
  ["'", "'"],
  ['「', '」'],
  ['“', '”'],
  ['《', '》']
]

/** 显式业务名前缀，必须出现在首行。 */
const BUSINESS_NAME_PREFIX = /^(?:业务名称|业务名)\s*[：:]\s*(.*)$/

export interface RequirementInput {
  businessName: string
  requestText: string
  /** 使用了显式「业务名称：」前缀（而不是首行约定）。 */
  explicitPrefix: boolean
}

/** 去掉包裹业务名的反引号/引号/书名号。 */
export function unwrapQuotes(value: string): string {
  let out = value.trim()
  for (const [open, close] of WRAPPERS) {
    if (out.length > open.length + close.length && out.startsWith(open) && out.endsWith(close)) {
      out = out.slice(open.length, -close.length).trim()
      break
    }
  }
  return out
}

/** 需求描述可选前缀，出现在第二行起时剥掉，避免规范化后重复。 */
const REQUEST_TEXT_PREFIX = /^需求描述\s*[：:]\s*(.*)$/

function stripRequestTextPrefix(text: string): string {
  const lines = text.split('\n')
  const match = lines[0]?.trim().match(REQUEST_TEXT_PREFIX)
  if (!match) return text
  return [match[1], ...lines.slice(1)].join('\n').trim()
}

/** 把输入框原文拆成业务名与需求描述。 */
export function parseRequirementInput(raw: string): RequirementInput {
  const text = (raw ?? '').replace(/\r\n?/g, '\n').trim()
  if (!text) return { businessName: '', requestText: '', explicitPrefix: false }

  const lines = text.split('\n')
  const first = lines[0].trim()
  const rest = stripRequestTextPrefix(lines.slice(1).join('\n').trim())
  const prefix = first.match(BUSINESS_NAME_PREFIX)

  if (prefix) {
    return { businessName: unwrapQuotes(prefix[1]), requestText: rest, explicitPrefix: true }
  }

  return { businessName: unwrapQuotes(first), requestText: rest, explicitPrefix: false }
}

/**
 * 数仓开发的输入目标：显式「业务名称：」前缀 / requirement-docs 路径 / 旧 docs 文档 / 裸域名。
 *
 * 只做「用户把目标写出来了」的抽取，不判断目录是否存在；是否存在由调用方按真实
 * 目录（requirement-docs/{domain}）核对。返回空串表示这段输入里没有可用目标。
 */
export function parseDevelopTarget(raw: string): string {
  const text = (raw ?? '').replace(/\r\n?/g, '\n').trim().replace(/^--req\b\s*/i, '')
  if (!text) return ''
  const parsed = parseRequirementInput(text)
  // 显式前缀是用户明确写的目标，交给发送前校验去核对是否存在。
  if (parsed.explicitPrefix) return parsed.businessName.trim()
  // 「按 requirement-docs/销售渠道 开发」这类句子：取句中显式路径。
  const dir = text.match(/requirement-docs\/[^\s，。！？；、]+/)?.[0]
  if (dir) return dir.replace(/\/+$/, '')
  const legacy = text.match(/(?:^|\s)docs\/[^\s，。！？；、]+_开发需求\.md/)?.[0]
  if (legacy) return legacy.trim()
  // 裸域名：只有一个词（没有空白与句读）才当作目标。
  const first = parsed.businessName.trim()
  if (first && !/[\s，。！？；、]/.test(first)) return first
  return ''
}

/** 还原成命令模板里的规范载荷。 */
export function serializeRequirementInput(input: Pick<RequirementInput, 'businessName' | 'requestText'>): string {
  const name = input.businessName.trim()
  const requestText = input.requestText.trim()
  const head = `业务名称：${name}`
  return requestText ? `${head}\n需求描述：\n${requestText}` : head
}
