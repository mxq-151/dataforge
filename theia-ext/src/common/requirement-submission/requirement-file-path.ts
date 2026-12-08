/**
 * 需求记录 filePath 是工作区相对稳定身份。
 * 浏览器与 Node 共用同一规范化规则；绝对路径、盘符和越出根目录的 `..` 一律拒绝。
 */
export function canonicalRequirementFilePath(value: unknown): string {
  const raw = String(value ?? '').trim().replace(/\\/g, '/');
  if (!raw || raw.startsWith('/') || /^[A-Za-z]:/.test(raw) || raw.includes('\0')) return '';
  const segments: string[] = [];
  for (const part of raw.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (segments.length === 0) return '';
      segments.pop();
      continue;
    }
    segments.push(part);
  }
  return segments.join('/');
}
