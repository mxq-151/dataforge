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

/** 与 docs-write 一致：docs|requirement-docs/{domain}/{domain}_开发需求.md。 */
export function requirementModelPathForDoc(docPath: string): RequirementModelPathInfo | null {
  const normalized = normalizeModelRelativePath(docPath);
  const match = /^(?:docs|requirement-docs)\/([^/]+)\/([^/]+)_开发需求\.md$/.exec(normalized);
  if (!match || !isSafeRelativePath(normalized)) return null;
  const [, domain] = match;
  return {
    docPath: normalized,
    domain,
    modelPath: `docs/${domain}/${domain}_需求模型.json`,
  };
}

export function isRequirementModelPath(value: string): boolean {
  const normalized = normalizeModelRelativePath(value);
  return /^(?:docs|requirement-docs)\/[^/]+\/[^/]+_需求模型\.json$/.test(normalized) &&
    isSafeRelativePath(normalized);
}
