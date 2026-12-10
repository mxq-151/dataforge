/**
 * 需求文档判定、标题解析与需求状态文案（纯逻辑，零 React / 零网络）。
 *
 * 默认路径：docs/{域}/{域}_数仓设计.md（单文档 = 分析需求 + 数仓设计）；
 * 历史 {域}_开发需求.md 与 requirement-docs 路径继续兼容。
 * 文件浏览器右键「需求提案」对两种后缀都开放；提交时的默认标题取正文一级标题，
 * 没有一级标题时退回文件名。
 *
 * 单独成模块的原因：菜单判定（React 视图）、提交服务（注入 FileService / 网络层）与单测
 * 都只依赖这段判断，不必把 Monaco / fetch 拖进各自的依赖图。
 */

/** 需求文档文件名主干后缀（首个为当前规范，其余为历史兼容） */
const REQUIREMENT_DOC_STEM_SUFFIXES = [
  { suffix: '_数仓设计', label: '数仓设计' },
  { suffix: '_开发需求', label: '开发需求' }
] as const;
/** 需求标题长度上限：与后端列宽/输入校验保持一致 */
export const MAX_REQUIREMENT_TITLE_LENGTH = 200;

/** 取路径的文件名部分（忽略 query/hash，兼容 / 与反斜杠） */
export function baseNameOf(path: string): string {
  const clean = path.split(/[?#]/)[0];
  const index = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
  return index >= 0 ? clean.slice(index + 1) : clean;
}

/** 是否为需求文档：`{域}_数仓设计.md` 或历史 `{域}_开发需求.md`（大小写不敏感） */
export function isRequirementDocPath(path: string): boolean {
  return matchedSuffix(baseNameOf(path)) !== undefined;
}

function matchedSuffix(name: string): typeof REQUIREMENT_DOC_STEM_SUFFIXES[number] | undefined {
  const lower = name.toLowerCase();
  return REQUIREMENT_DOC_STEM_SUFFIXES.find(item => lower.endsWith(`${item.suffix}.md`.toLowerCase()));
}

/** 文件名退回的默认标题：`客户域_数仓设计.md` → `客户域 数仓设计` */
export function fallbackRequirementTitle(path: string): string {
  const name = baseNameOf(path);
  const stem = name.replace(/\.md$/i, '');
  const matched = matchedSuffix(name);
  if (matched && stem.endsWith(matched.suffix)) {
    return `${stem.slice(0, stem.length - matched.suffix.length)} ${matched.label}`.trim();
  }
  return stem || name;
}

/**
 * 从 Markdown 正文取默认标题：跳过 YAML frontmatter 与空行后，
 * 首行若是一级标题就采用，否则退回文件名。
 *
 * 刻意只看首行——正文中后出现的 `# 附录` 之类小节标题不该被当成需求标题。
 * 超长标题按上限截断，避免服务端列宽拒绝。
 */
export function parseRequirementTitle(markdown: string, path: string): string {
  const fallback = fallbackRequirementTitle(path);
  const lines = markdown.split(/\r?\n/);
  let index = 0;
  while (index < lines.length && !lines[index].trim()) {
    index += 1;
  }
  // frontmatter：首行 --- 起，到下一行 --- / ... 结束
  if (index < lines.length && lines[index].trim() === '---') {
    index += 1;
    while (index < lines.length && lines[index].trim() !== '---' && lines[index].trim() !== '...') {
      index += 1;
    }
    index += 1;
    while (index < lines.length && !lines[index].trim()) {
      index += 1;
    }
  }
  const first = index < lines.length ? lines[index].trim() : '';
  const match = /^#\s+(.+)$/.exec(first);
  const heading = match?.[1]?.trim().replace(/\s+#+\s*$/, '');
  if (!heading) {
    return fallback;
  }
  return heading.length > MAX_REQUIREMENT_TITLE_LENGTH ? heading.slice(0, MAX_REQUIREMENT_TITLE_LENGTH) : heading;
}

/** 提交前的标题校验（返回 undefined 表示合法） */
export function requirementTitleError(title: string): string | undefined {
  const trimmed = title.trim();
  if (!trimmed) {
    return '需求标题不能为空';
  }
  if (trimmed.length > MAX_REQUIREMENT_TITLE_LENGTH) {
    return `需求标题不能超过 ${MAX_REQUIREMENT_TITLE_LENGTH} 个字符`;
  }
  return undefined;
}

/** 需求流程状态 → 界面文案（未知状态原样展示，避免后端新增状态时显示空白） */
export function requirementStatusLabel(status: string | undefined | null): string {
  switch (status) {
    case 'generating':
      return '生成中';
    case 'generated':
      return '已生成待签核提案';
    case 'applied':
      return '已生效';
    case 'failed':
      return '生成失败';
    case 'closed':
      return '已关闭';
    default:
      return status?.trim() ? status : '未知状态';
  }
}
