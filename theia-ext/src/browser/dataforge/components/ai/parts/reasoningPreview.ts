/**
 * 思考行折叠摘要：把 reasoning 正文压成一行可读文本。
 *
 * 要点：
 * - 只剥离成对出现的 Markdown 强调标记，保留下划线标识符（data_table_context 等）与算式里的 *；
 * - 行内代码保留原样，其中的符号不再被当成 Markdown；
 * - 过滤代码围栏、表格分隔线等噪声行；
 * - 按词/句边界截断并补省略号，避免把单词或字段名截成半截。
 */

export const REASONING_PREVIEW_MAX_LENGTH = 96;

const CODE_PLACEHOLDER = '\u0000';
const CODE_TOKEN = /(?:\u0000)(\d+)(?:\u0000)/g;

/** 代码围栏、水平分隔线、表格分隔行等不适合作为摘要的行 */
const NOISE_LINE = /^\s*(?:`{3,}.*|~{3,}.*|[-*_](\s*[-*_]){2,}|\|?[\s:|-]*-[\s:|-]*\|?)$/;

const BREAK_CHARS = new Set([' ', '\t', '，', '。', '、', '；', '：', ',', ';', ':', '.', '!', '?', '！', '？']);

export function cleanReasoningLine(value: string): string {
  const codeSpans: string[] = [];
  const text = value
    .replace(/`([^`]*)`/g, (_match, code: string) => {
      codeSpans.push(code);
      return `${CODE_PLACEHOLDER}${codeSpans.length - 1}${CODE_PLACEHOLDER}`;
    })
    // 行首标题 / 引用 / 列表标记
    .replace(/^\s{0,3}(?:#{1,6}[ \t]+|>\s*|[-*+][ \t]+|\d+[.)][ \t]+)/, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    // 仅剥离成对的强调标记；snake_case 标识符与算式中的 * 保留
    .replace(/(?<![\w*])\*\*(?=\S)([\s\S]*?\S)\*\*(?![\w*])/g, '$1')
    .replace(/(?<![\w_])__(?=\S)([\s\S]*?\S)__(?![\w_])/g, '$1')
    .replace(/(?<![\w*])\*(?=\S)([^*\n]*?\S)\*(?![\w*])/g, '$1')
    .replace(/(?<![\w_])_(?=\S)([^_\n]*?\S)_(?![\w_])/g, '$1')
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return text.replace(CODE_TOKEN, (_match, index: string) => codeSpans[Number(index)] ?? '');
}

export function truncateReasoningPreview(value: string, maxLength = REASONING_PREVIEW_MAX_LENGTH): string {
  if (value.length <= maxLength) return value;
  const head = value.slice(0, maxLength);
  let cut = head.length;
  const minCut = Math.floor(maxLength * 0.6);
  for (let i = head.length - 1; i >= minCut; i--) {
    if (BREAK_CHARS.has(head[i])) {
      cut = i;
      break;
    }
  }
  return `${head.slice(0, cut).replace(/[\s，、,；;:：]+$/, '')}…`;
}

export function reasoningPreview(text: string, streaming: boolean): string {
  const lines = text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter(line => !NOISE_LINE.test(line))
    .map(cleanReasoningLine)
    .filter(Boolean);
  if (lines.length === 0) return '';
  // 流式时优先展示最近完成的一行，避免半句话长时间停留在标题中。
  const candidate = streaming && lines.length > 1 ? lines[lines.length - 2] : lines[lines.length - 1];
  return truncateReasoningPreview(candidate ?? '');
}
