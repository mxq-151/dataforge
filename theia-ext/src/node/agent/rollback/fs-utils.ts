/**
 * 回滚子系统的基础文件工具：哈希、工作区路径安全、原子写入。
 *
 * 所有落盘操作都必须经过这里，保证回滚不会因为符号链接/越界路径写到工作区之外，
 * 也不会留下半写文件。
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

export function sha256Buffer(data: Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function sha256Text(text: string): string {
  return sha256Buffer(Buffer.from(text, 'utf8'));
}

export function sha256File(filePath: string): string {
  return sha256Buffer(fs.readFileSync(filePath));
}

/** 把任意字符串编码成单个安全路径段（保留 [A-Za-z0-9._-]，其余 ~XXXX）。 */
export function encodeSafeSegment(raw: string): string {
  if (!raw || raw === '.' || raw === '..') {
    throw new Error(`非法路径段: ${raw}`);
  }
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch;
    else out += `~${code.toString(16).toUpperCase().padStart(4, '0')}`;
  }
  return out;
}

/** 规范化工作区相对路径；拒绝绝对路径、`..`、NUL、反斜杠逃逸。 */
export function normalizeRelativePath(rel: string): string {
  if (typeof rel !== 'string' || !rel || rel.includes('\0')) {
    throw new Error('路径不能为空或包含 NUL');
  }
  const normalized = rel.replaceAll('\\', '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized)) {
    throw new Error(`只允许工作区相对路径: ${rel}`);
  }
  if (normalized.split('/').includes('..')) {
    throw new Error(`路径包含 ..: ${rel}`);
  }
  const collapsed = normalized.split('/').filter(part => part && part !== '.').join('/');
  if (!collapsed) {
    throw new Error(`路径无效: ${rel}`);
  }
  return collapsed;
}

/**
 * 解析工作区内部路径并校验不会经符号链接逃逸。
 * 已存在的每一级组件都必须是目录/普通文件（不能是符号链接），
 * 缺失的尾部组件按字面量拼接后再校验父目录真实路径仍在工作区内。
 */
export function resolveInsideWorkspace(root: string, relativePath: string): string {
  const rel = normalizeRelativePath(relativePath);
  const realRoot = fs.realpathSync(root);
  const absolute = path.resolve(root, rel);
  const relFromRoot = path.relative(path.resolve(root), absolute);
  if (!relFromRoot || relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
    throw new Error(`路径越过工作区: ${relativePath}`);
  }
  let cursor = absolute;
  const missing: string[] = [];
  while (true) {
    let stat: fs.Stats | undefined;
    try {
      stat = fs.lstatSync(cursor);
    } catch {
      stat = undefined;
    }
    if (stat?.isSymbolicLink()) {
      throw new Error(`路径包含符号链接（拒绝访问）: ${relativePath}`);
    }
    if (stat) break;
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    missing.unshift(path.basename(cursor));
    cursor = parent;
  }
  const realParent = fs.realpathSync(cursor);
  const realTarget = path.resolve(realParent, ...missing);
  const realRelative = path.relative(realRoot, realTarget);
  if (realRelative.startsWith('..') || path.isAbsolute(realRelative)) {
    throw new Error(`符号链接目标越过工作区: ${relativePath}`);
  }
  return absolute;
}

/** 递归创建目录（逐级校验已有组件不是符号链接）。返回最终绝对路径。 */
export function ensureDirInsideWorkspace(root: string, relativeDir: string): string {
  const normalized = normalizeRelativePath(relativeDir);
  const realRoot = fs.realpathSync(root);
  let cursor = realRoot;
  const parts = normalized.split('/').filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    cursor = path.join(cursor, parts[i]);
    let stat: fs.Stats | undefined;
    try {
      stat = fs.lstatSync(cursor);
    } catch {
      stat = undefined;
    }
    if (stat) {
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error(`目录组件不是普通目录: ${parts.slice(0, i + 1).join('/')}`);
      }
    } else {
      fs.mkdirSync(cursor, { mode: 0o755 });
    }
  }
  const real = fs.realpathSync(cursor);
  const rel = path.relative(realRoot, real);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`目录越过工作区: ${relativeDir}`);
  }
  return cursor;
}

/** 原子写入文件：同目录临时文件 + fsync + rename + 目录 fsync。 */
export function atomicWriteFile(filePath: string, data: Buffer | string, mode = 0o644): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  const buffer = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmp, 'wx', mode);
    fs.writeFileSync(fd, buffer);
    try {
      fs.fsyncSync(fd);
    } catch {
      // 某些文件系统不支持 fsync；忽略
    }
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
  try {
    fs.chmodSync(tmp, mode);
  } catch {
    // Windows 等平台忽略 chmod
  }
  fs.renameSync(tmp, filePath);
  try {
    const dfd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(dfd);
    } finally {
      fs.closeSync(dfd);
    }
  } catch {
    // 目录 fsync 在部分平台不可用
  }
}

export function fileExists(filePath: string): boolean {
  try {
    fs.lstatSync(filePath);
    return true;
  } catch {
    return false;
  }
}

export function readJsonFile<T>(filePath: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw error;
  }
}

export function writeJsonFile(filePath: string, value: unknown, mode = 0o600): void {
  atomicWriteFile(filePath, `${JSON.stringify(value, null, 2)}\n`, mode);
}

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
