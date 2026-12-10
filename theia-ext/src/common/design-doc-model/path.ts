/** 设计文档模型路径规则（纯字符串，无 Node API）。 */
import type { DesignDocPathInfo } from './types';

export function normalizeModelRelativePath(value: string): string {
  return String(value ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
}

export function isSafeRelativePath(value: string): boolean {
  const normalized = normalizeModelRelativePath(value);
  return Boolean(normalized) &&
    !normalized.startsWith('/') &&
    !/^[A-Za-z]:\//.test(normalized) &&
    !normalized.split('/').includes('..') &&
    !normalized.includes('\0');
}

/** 面向用户的数仓设计文档默认目录。 */
export const DESIGN_DOC_DIRECTORY = 'docs';
/** 结构化模型是内部中间产物，不出现在用户的 docs 文档树中。 */
export const DESIGN_DOC_MODEL_DIRECTORY = '.vds/design-docs';

/** 单文档统一命名：{域}_数仓设计.md（内容 = 分析需求 + 数仓设计两部分）。 */
export function designDocRelativePath(domain: string): string {
  return `${DESIGN_DOC_DIRECTORY}/${domain}/${domain}_数仓设计.md`;
}

export function designDocModelRelativePath(domain: string): string {
  return `${DESIGN_DOC_MODEL_DIRECTORY}/${domain}.json`;
}

const DESIGN_DOC_NAME_PATTERN = /^docs\/[^/]+\/[^/]+_数仓设计\.md$/;

export function isDesignDocRelativePath(value: string): boolean {
  const normalized = normalizeModelRelativePath(value);
  return DESIGN_DOC_NAME_PATTERN.test(normalized) && isSafeRelativePath(normalized);
}

/** 编辑器可能传入绝对路径；只识别末尾符合 docs/<域>/<域>_数仓设计.md 的位置。 */
export function isDesignDocLocation(value: string): boolean {
  const normalized = normalizeModelRelativePath(value);
  const match = /(?:^|\/)(docs\/[^/]+\/[^/]+_数仓设计\.md)$/.exec(normalized);
  return Boolean(match && isSafeRelativePath(match[1]));
}

/** docs/{domain}/{domain}_数仓设计.md → 结构化模型路径推导。 */
export function designDocModelPathForDoc(docPath: string): DesignDocPathInfo | null {
  const normalized = normalizeModelRelativePath(docPath);
  const match = /^docs\/([^/]+)\/[^/]+_数仓设计\.md$/.exec(normalized);
  if (!match || !isSafeRelativePath(normalized)) return null;
  const [, domain] = match;
  return {
    docPath: normalized,
    domain,
    modelPath: designDocModelRelativePath(domain),
  };
}

export function isDesignDocModelPath(value: string): boolean {
  const normalized = normalizeModelRelativePath(value);
  return /^\.vds\/design-docs\/[^/]+\.json$/.test(normalized) && isSafeRelativePath(normalized);
}
