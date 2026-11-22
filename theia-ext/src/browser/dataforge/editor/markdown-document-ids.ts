/**
 * Markdown 文档标签的 widget id 约定。
 *
 * 主区（`shell-chrome.refreshEditorTabBars`）只让「编辑器分组」的原生 tab 条可见，
 * 其余模块页的 tab 条是隐藏的。Markdown 文档是文档类标签、与编辑器同组共存，
 * 因此 id 需要被识别为「文档标签」，否则打开它会把所在分组的 tab 条一起藏掉。
 */

export const MARKDOWN_DOCUMENT_WIDGET_ID = 'dataforge.widget.markdown.document';

/** 实例 id 形如 `dataforge.widget.markdown.document:3`（同一标签只认前缀） */
export function isMarkdownDocumentWidgetId(id: string | undefined): boolean {
  if (!id) {
    return false;
  }
  return id === MARKDOWN_DOCUMENT_WIDGET_ID || id.startsWith(`${MARKDOWN_DOCUMENT_WIDGET_ID}:`);
}
