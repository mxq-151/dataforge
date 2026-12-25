/**
 * Markdown 预览内查找。
 *
 * 预览是 React 渲染出的 DOM，不能像源码那样直接交给 Monaco 查找：
 * - 先把渲染后的文本节点拼成一条可检索文本（同一块内的行内节点直接相连，
 *   块与块之间插入换行，避免跨段落/跨单元格误匹配），命中后映射回 DOM Range；
 * - 高亮用 CSS Custom Highlight API 绘制，不往 React 管理的 DOM 里插 <mark>，
 *   避免预览内容刷新时 React 对账失败，也无需手动还原高亮节点。
 */

/** 组成可检索文本的一个片段（对应一个文本节点，或纯文本单测里的一个块） */
export interface FindTextPart {
  text: string;
  /** 所属块级容器标识：不同块之间插入换行 */
  block: unknown;
  /** 对应的 DOM 文本节点；纯文本单测可不传 */
  node?: Text;
}

export interface FindTextSpan {
  start: number;
  end: number;
  node?: Text;
}

export interface FindTextIndex {
  text: string;
  spans: FindTextSpan[];
}

export interface FindMatch {
  start: number;
  end: number;
}

/** 正文里会被当成块级边界的标签（Markdown 渲染结果涉及的元素） */
const BLOCK_TAGS = new Set([
  'P',
  'DIV',
  'LI',
  'UL',
  'OL',
  'TD',
  'TH',
  'TR',
  'TABLE',
  'THEAD',
  'TBODY',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'BLOCKQUOTE',
  'PRE',
  'SECTION',
  'ARTICLE',
  'HR'
]);

const ALL_HIGHLIGHT = 'df-md-find';
const CURRENT_HIGHLIGHT = 'df-md-find-current';

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 拼接可检索文本。
 * 同一块内的相邻文本节点直接相连（例如 <strong>运费</strong>占比 能搜到「运费占比」），
 * 块边界插入 \n，查询串不含换行，因此不会跨段/跨单元格命中。
 */
export function buildFindText(parts: readonly FindTextPart[]): FindTextIndex {
  let text = '';
  const spans: FindTextSpan[] = [];
  let prevBlock: unknown;
  let hasPrev = false;
  for (const part of parts) {
    if (!part.text) {
      continue;
    }
    if (hasPrev && part.block !== prevBlock) {
      text += '\n';
    }
    const start = text.length;
    text += part.text;
    spans.push({ start, end: text.length, node: part.node });
    prevBlock = part.block;
    hasPrev = true;
  }
  return { text, spans };
}

/** 在拼接文本里找出查询串的全部命中（字面量匹配，非正则） */
export function findLiteralMatches(text: string, query: string, caseSensitive: boolean): FindMatch[] {
  if (!query) {
    return [];
  }
  const pattern = new RegExp(escapeRegExp(query), caseSensitive ? 'g' : 'gi');
  const matches: FindMatch[] = [];
  let hit: RegExpExecArray | null;
  while ((hit = pattern.exec(text)) !== null) {
    matches.push({ start: hit.index, end: hit.index + hit[0].length });
    if (hit[0].length === 0) {
      pattern.lastIndex += 1;
    }
  }
  return matches;
}

/** 把拼接文本中的命中映射成 DOM Range（一次命中可跨多个行内文本节点） */
export function spansToRanges(spans: readonly FindTextSpan[], matches: readonly FindMatch[]): Range[] {
  const ranges: Range[] = [];
  if (typeof document === 'undefined') {
    return ranges;
  }
  let spanCursor = 0;
  let rangeCursor = 0;
  for (const match of matches) {
    while (spanCursor < spans.length && spans[spanCursor].end <= match.start) {
      spanCursor += 1;
    }
    if (spanCursor >= spans.length) {
      break;
    }
    let endIndex = Math.max(spanCursor, rangeCursor);
    while (endIndex < spans.length && spans[endIndex].start < match.end) {
      endIndex += 1;
    }
    rangeCursor = Math.max(spanCursor, endIndex - 1);
    const startSpan = spans[spanCursor];
    const endSpan = spans[rangeCursor];
    if (!startSpan.node || !endSpan.node) {
      continue;
    }
    if (match.start < startSpan.start || match.end > endSpan.end) {
      continue;
    }
    const range = document.createRange();
    range.setStart(startSpan.node, match.start - startSpan.start);
    range.setEnd(endSpan.node, match.end - endSpan.start);
    ranges.push(range);
  }
  return ranges;
}

/** 找到文本节点所属的最近块级容器；找不到时落到根元素 */
function nearestBlock(node: Text, root: HTMLElement): Element {
  let element = node.parentElement;
  while (element && element !== root) {
    if (BLOCK_TAGS.has(element.tagName)) {
      return element;
    }
    element = element.parentElement;
  }
  return root;
}

/**
 * 收集预览正文里的文本节点（跳过代码块头部的语言标签与复制按钮文案），
 * 返回全部命中的 DOM Range，顺序与正文出现顺序一致。
 */
export function findPreviewRanges(root: HTMLElement, query: string, caseSensitive: boolean): Range[] {
  if (!query) {
    return [];
  }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const text = node.nodeValue ?? '';
      if (!text) {
        return NodeFilter.FILTER_REJECT;
      }
      const parent = (node as Text).parentElement;
      if (!parent || parent.closest('.df-md-doc__code-head')) {
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    }
  });
  const parts: FindTextPart[] = [];
  let current = walker.nextNode();
  while (current) {
    const textNode = current as Text;
    parts.push({ text: textNode.data, block: nearestBlock(textNode, root), node: textNode });
    current = walker.nextNode();
  }
  const index = buildFindText(parts);
  return spansToRanges(index.spans, findLiteralMatches(index.text, query, caseSensitive));
}

interface HighlightRegistryLike {
  set(name: string, highlight: unknown): void;
  delete(name: string): void;
}

interface HighlightLike {
  add(range: AbstractRange): void;
}

interface HighlightRuntime {
  Highlight?: new (...ranges: AbstractRange[]) => HighlightLike;
  CSS?: { highlights?: HighlightRegistryLike };
}

/** CSS Custom Highlight API 运行时能力探测（旧内核缺省时静默跳过上色，查找计数/滚动仍可用） */
function highlightRuntime(): { Highlight: new (...ranges: AbstractRange[]) => HighlightLike; registry: HighlightRegistryLike } | undefined {
  const runtime = globalThis as unknown as HighlightRuntime;
  const ctor = runtime.Highlight;
  const registry = runtime.CSS?.highlights;
  if (typeof ctor !== 'function' || !registry) {
    return undefined;
  }
  return { Highlight: ctor, registry };
}

/** 重绘高亮：全部命中一层，当前命中再叠一层（后注册的优先级更高） */
export function applyPreviewHighlights(ranges: readonly Range[], activeIndex: number): void {
  const runtime = highlightRuntime();
  if (!runtime) {
    return;
  }
  const all = new runtime.Highlight();
  for (const range of ranges) {
    all.add(range);
  }
  runtime.registry.set(ALL_HIGHLIGHT, all);
  const current = ranges[activeIndex];
  if (current) {
    const highlight = new runtime.Highlight();
    highlight.add(current);
    runtime.registry.set(CURRENT_HIGHLIGHT, highlight);
  } else {
    runtime.registry.delete(CURRENT_HIGHLIGHT);
  }
}

export function clearPreviewHighlights(): void {
  highlightRuntime()?.registry.delete(ALL_HIGHLIGHT);
  highlightRuntime()?.registry.delete(CURRENT_HIGHLIGHT);
}

/** 把当前命中滚到可视区中间；表格里被横向滚出视口的列也会带回视野 */
export function revealPreviewRange(range: Range, pane: HTMLElement | null): void {
  if (!pane) {
    return;
  }
  const rect = range.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) {
    return;
  }
  const startElement = range.startContainer.parentElement;
  const tableWrap = startElement?.closest<HTMLElement>('.df-md-doc__table-wrap');
  if (tableWrap) {
    const wrapRect = tableWrap.getBoundingClientRect();
    if (rect.left < wrapRect.left + 16 || rect.right > wrapRect.right - 16) {
      tableWrap.scrollTo({
        left: tableWrap.scrollLeft + (rect.left - wrapRect.left) - wrapRect.width * 0.3,
        behavior: 'smooth'
      });
    }
  }
  const paneRect = pane.getBoundingClientRect();
  if (rect.top < paneRect.top + 40 || rect.bottom > paneRect.bottom - 40) {
    pane.scrollTo({
      top: pane.scrollTop + (rect.top - paneRect.top) - paneRect.height * 0.35,
      behavior: 'smooth'
    });
  }
}
