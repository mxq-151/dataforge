/** 需求模型路径规则（纯字符串，无 Node API）。 */
import type { RequirementModelPathInfo } from './types';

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

/** 面向用户的需求文档默认目录；requirement-docs 仅作为历史路径兼容。 */
export const REQUIREMENT_DOC_DIRECTORY = 'docs';
/** 结构化模型是内部中间产物，不出现在用户的 docs 文档树中。 */
export const REQUIREMENT_MODEL_DIRECTORY = '.vds/requirement-models';

/**
 * 单文档统一命名：{域}_数仓设计.md（内容 = 分析需求 + 数仓设计两部分）。
 * 历史文档名 {域}_开发需求.md 继续可读可写，模型路径推导两种后缀都接受。
 */
export function requirementDocRelativePath(domain: string): string {
  return `${REQUIREMENT_DOC_DIRECTORY}/${domain}/${domain}_数仓设计.md`;
}

export function requirementModelRelativePath(domain: string): string {
  return `${REQUIREMENT_MODEL_DIRECTORY}/${domain}.json`;
}

export function legacyRequirementModelRelativePath(domain: string): string {
  return `docs/${domain}/${domain}_需求模型.json`;
}

const REQUIREMENT_DOC_NAME_PATTERN = /^(?:docs|requirement-docs)\/[^/]+\/[^/]+(?:_数仓设计|_开发需求)\.md$/;

export function isRequirementDocRelativePath(value: string): boolean {
  const normalized = normalizeModelRelativePath(value);
  return REQUIREMENT_DOC_NAME_PATTERN.test(normalized) && isSafeRelativePath(normalized);
}

/** docs/{domain}/{domain}_数仓设计.md（历史 _开发需求.md、requirement-docs 路径同样可解析）。 */
export function requirementModelPathForDoc(docPath: string): RequirementModelPathInfo | null {
  const normalized = normalizeModelRelativePath(docPath);
  const match = /^(?:docs|requirement-docs)\/([^/]+)\/([^/]+)(?:_数仓设计|_开发需求)\.md$/.exec(normalized);
  if (!match || !isSafeRelativePath(normalized)) return null;
  const [, domain] = match;
  return {
    docPath: normalized,
    domain,
    modelPath: requirementModelRelativePath(domain),
  };
}

export function isRequirementModelPath(value: string): boolean {
  const normalized = normalizeModelRelativePath(value);
  return (
    /^\.vds\/requirement-models\/[^/]+\.json$/.test(normalized) ||
    /^(?:docs|requirement-docs)\/[^/]+\/[^/]+_需求模型\.json$/.test(normalized)
  ) && isSafeRelativePath(normalized);
}
