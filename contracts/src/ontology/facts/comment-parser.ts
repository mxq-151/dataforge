/**
 * DDL 注释结构化解析：从自由文本注释中提取标题、定义、枚举值、范围、单位、注意事项、
 * 身份提示、公式片段、时间语义。只做确定性候选抽取，保留原始 comment 供证据回查。
 */
import type { CommentFacts, CommentRangeFact, CommentValueFact } from '../types'

const TERMINAL_RE = /(取消|不可用|不可售|作废|失败|终态|已关闭|已终止|cancel|unavailable|invalid|failed|closed|terminal)/i
const CAVEAT_RE = /(不能用于|不可|不能|不是|并非|不代表|不要|勿|需注意|注意|偏差|为空|为\s*NULL|常为\s*NULL|混淆|切勿|区分|单行|拆分到|一单多|非自然人|一单一号)/i
const IDENTITY_RE = /(唯一标识|稳定唯一|自然ID|正确口径|每次下单都会生成|非自然人|一单一号|跨订单识别|唯一识别)/i
const FORMULA_RE = /(SUM\s*\(|AVG\s*\(|COUNT\s*\(|公式|口径)/i
const TIME_RE = /(时间|时刻|日期|送达|下单|支付|提交|发送|签收|预计)/i
const UNIT_TOKEN_RE = /^(元|万元|亿元|角|分|%|百分比|天|小时|分钟|秒|件|个|单|次|人|公斤|kg|克|g|米|m|公里|km|BRL|USD|CNY|RMB|EUR|GBP)$/i

const UNIT_HINT = /(单位\s*[:：]?\s*(?:[^，。；,;]*?)([A-Za-z]{2,8}|[\u4e00-\u9fa5%]{1,8}))/i

function splitClauses(text: string): string[] {
  return text
    .split(/[；;。\n]/)
    .map(item => item.trim())
    .filter(Boolean)
}

function isRangeText(text: string): boolean {
  if (/^(?:范围|区间|介于)/.test(text)) return true
  return /^[-+]?\d+(?:\.\d+)?\s*(?:~|～|至|到|-{1,2})\s*[-+]?\d+(?:\.\d+)?/.test(text.trim())
}

function parseRange(text: string): CommentRangeFact | null {
  const match = /(?:取值(?:范围|区间)?|范围|区间|介于)?\s*([-+]?\d+(?:\.\d+)?)\s*(?:~|～|至|到|-{1,2})\s*([-+]?\d+(?:\.\d+)?)/.exec(text)
  if (!match) return null
  const min = match[1]
  const max = match[2]
  if (Number(min) > Number(max)) return null
  const declared = /(范围|允许|区间|介于|不得)/.test(text) && /(取值\s*[:：])/.test(text)
  return { min, max, kind: declared ? 'declared' : 'comment_mentioned' }
}

function parseEnumSegment(segment: string): CommentValueFact[] {
  const values: CommentValueFact[] = []
  const seen = new Set<string>()
  const push = (codeRaw: string, labelRaw?: string): void => {
    const code = codeRaw.trim()
    if (!code) return
    const key = code.toLowerCase()
    if (seen.has(key)) return
    if (/^(the|and|or|for|value|values|unknown|null|n\/a)$/.test(key)) return
    seen.add(key)
    const label = (labelRaw ?? '').trim().replace(/[。.]$/, '')
    values.push({
      code,
      ...(label ? { label } : {}),
      ...(label && TERMINAL_RE.test(label) ? { terminal: true } : {})
    })
  }

  // a（标签）、b（标签）
  const pairedRe = /([A-Za-z0-9_.:-]+)\s*[（(]([^）)]{1,40})[）)]/g
  let matchedPaired = false
  for (const match of segment.matchAll(pairedRe)) {
    matchedPaired = true
    push(match[1], match[2])
  }
  if (matchedPaired && values.length >= 2) return values

  // 1=已创建,2=已支付 / a: 中文
  const assignRe = /(?:^|[、,，;；\s])([A-Za-z0-9_.-]{1,40})\s*(?:=|[:：])\s*([^、,，;；]{1,40})/g
  for (const match of segment.matchAll(assignRe)) {
    push(match[1], match[2])
  }
  if (values.length >= 2) return values

  // 仅成组编码：a、b、c（无标签）
  values.length = 0
  seen.clear()
  const tokens = segment.match(/(?<![A-Za-z0-9_])[A-Za-z0-9][A-Za-z0-9_]{0,39}(?=\s*(?:、|,|，|\/|\s|$))/g) ?? []
  for (const token of tokens) push(token)
  return values.length >= 2 ? values : []
}

function parseUnit(text: string): string | null {
  const explicit = /单位\s*[:：]?\s*([^，。；;]{1,30})/.exec(text)
  if (explicit) {
    const chunk = explicit[1].replace(/^(币种|为|是)\s*/, '')
    const latin = /[A-Za-z]{2,8}/.exec(chunk)
    if (latin) return latin[0].toUpperCase()
    const cn = /[\u4e00-\u9fa5]{1,6}/.exec(chunk)
    if (cn) return cn[0]
  }
  const hint = UNIT_HINT.exec(text)
  if (hint) {
    const token = hint[1].replace(/[，。；,;]/g, '').trim()
    if (token && token !== '单位') return token
  }
  for (const match of text.matchAll(/[（(]([^）)]{1,12})[）)]/g)) {
    const token = match[1].trim()
    if (UNIT_TOKEN_RE.test(token)) return token
  }
  return null
}

export function parseCommentFacts(comment: string | null | undefined): CommentFacts | null {
  const raw = String(comment ?? '').trim()
  if (!raw) return null
  const firstSentenceEnd = raw.indexOf('。')
  const firstSentence = firstSentenceEnd >= 0 ? raw.slice(0, firstSentenceEnd).trim() : raw.trim()
  const rest = firstSentenceEnd >= 0 ? raw.slice(firstSentenceEnd + 1).trim() : ''
  const title = firstSentence.slice(0, 40) || undefined
  const definition = (rest || firstSentence).slice(0, 500)

  let values: CommentValueFact[] | undefined
  let range: CommentRangeFact | null = null

  // 枚举/范围标记
  const marker = /(取值|可选值|枚举值)(?:为|包括|如下)?\s*[:：]?/i.exec(raw)
  if (marker) {
    const tail = raw.slice((marker.index ?? 0) + marker[0].length)
    const stop = tail.search(/[；;。]/)
    const segment = (stop >= 0 ? tail.slice(0, stop) : tail).trim()
    if (isRangeText(segment) || /^[-+]?\d+(?:\.\d+)?\s*(?:~|～|至|到|-{1,2})\s*[-+]?\d/.test(segment)) {
      range = parseRange(segment)
    } else {
      values = parseEnumSegment(segment)
      if (values.length < 2) values = undefined
    }
  }
  if (!values && !range) {
    // 兜底：无“取值”标记但存在成组赋值或成对枚举
    const colon = /[:：]/.exec(raw)
    if (colon) {
      const tail = raw.slice((colon.index ?? 0) + 1)
      const stop = tail.search(/[；;。]/)
      const segment = (stop >= 0 ? tail.slice(0, stop) : tail).trim()
      if (/[-+]?\d+(?:\.\d+)?\s*(?:~|～|至|到)\s*[-+]?\d/.test(segment)) {
        range = parseRange(segment)
      } else {
        const parsed = parseEnumSegment(segment)
        if (parsed.length >= 2) values = parsed
      }
    }
  }
  if (!range) {
    const rangeMatch = /(?:取值范围|范围|取值)\s*[:：]?\s*([-+]?\d+(?:\.\d+)?\s*(?:~|～|至|到|-{1,2})\s*[-+]?\d+(?:\.\d+)?)/.exec(raw)
    if (rangeMatch) range = parseRange(rangeMatch[1])
  }

  const clauses = splitClauses(raw)
  const caveats = clauses.filter(clause => CAVEAT_RE.test(clause)).slice(0, 8)
  const identityHints = clauses.filter(clause => IDENTITY_RE.test(clause)).slice(0, 6)
  const formulaHints = clauses.filter(clause => FORMULA_RE.test(clause)).slice(0, 6)
  const timeHints = clauses.filter(clause => TIME_RE.test(clause)).slice(0, 6)

  const unit = parseUnit(raw)

  return {
    ...(title ? { title } : {}),
    ...(definition ? { definition } : {}),
    ...(values && values.length >= 2 ? { values } : {}),
    ...(range ? { range } : {}),
    ...(unit ? { unit } : {}),
    caveats,
    identityHints,
    formulaHints,
    timeHints
  }
}

export function parseTableCommentFacts(comment: string | null | undefined): {
  facts: CommentFacts | null
  rowGrainHint: string | null
  tableTypeHint: string | null
} {
  const raw = String(comment ?? '').trim()
  if (!raw) return { facts: null, rowGrainHint: null, tableTypeHint: null }
  const facts = parseCommentFacts(raw)
  const grainMatch = /(每[^，。；;]{0,24}(?:一行|一条|一个|一[单笔份件人]|记录|明细))/.exec(raw)
  const rowGrainHint = grainMatch?.[1]?.trim() ?? null
  const typeMatch = /(事实表|维度表|维表|明细表|汇总表|宽表|字典表|码表|日志表|临时表)/.exec(raw)
  return {
    facts,
    rowGrainHint,
    tableTypeHint: typeMatch?.[1] ?? null
  }
}
