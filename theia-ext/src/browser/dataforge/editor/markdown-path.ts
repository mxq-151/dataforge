/**
 * Markdown 文档判定。
 *
 * 单独放在纯函数模块里：文件浏览器、编辑器菜单、文档视图、单元测试都只依赖这段判断，
 * 不必把 React / Monaco 那一坨拖进各自的依赖图。
 */

const MARKDOWN_EXTENSIONS = ['md', 'markdown'];

/** 扩展名判定：忽略 query/hash，大小写不敏感 */
export function isMarkdownDocument(path: string): boolean {
  const clean = path.split(/[?#]/)[0];
  const dot = clean.lastIndexOf('.');
  if (dot <= 0 || dot < clean.lastIndexOf('/')) {
    return false;
  }
  return MARKDOWN_EXTENSIONS.includes(clean.slice(dot + 1).toLowerCase());
}
