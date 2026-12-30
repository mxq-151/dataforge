/**
 * 设计文档与代码变更检测的纯逻辑：MD5 计算、快照对比与提示文案（不依赖 Theia / Node）。
 *
 * 记录最近一次「提交调度」成功时的设计文档 MD5 与代码 MD5；之后再次提交调度前对比，
 * 只要设计文档发生变化就提示用户先校验代码是否需要同步修改（不依赖语义解析/校验结果）。
 */

export interface DesignCodeSnapshot {
  version: 1;
  /** 设计文档相对路径 → 内容 MD5 */
  designDocs: Record<string, string>;
  /** 代码文件相对路径 → 内容 MD5 */
  codeFiles: Record<string, string>;
  /** 全部代码文件按路径排序聚合后的 MD5 */
  codeMd5: string;
  recordedAt: string;
}

export interface DesignCodeChangeResult {
  hasBaseline: boolean;
  designChanged: boolean;
  codeChanged: boolean;
  changedDesignDocs: string[];
}

const SHIFT = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21
];

const TABLE = new Uint32Array(64);
for (let i = 0; i < 64; i += 1) {
  TABLE[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;
}

/** 计算 UTF-8 文本的 MD5（32 位小写十六进制）。 */
export function md5Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const length = bytes.length;
  const paddedLength = (((length + 8) >> 6) + 1) << 6;
  const buffer = new Uint8Array(paddedLength);
  buffer.set(bytes);
  buffer[length] = 0x80;
  const view = new DataView(buffer.buffer);
  const bitLength = length * 8;
  view.setUint32(paddedLength - 8, bitLength >>> 0, true);
  view.setUint32(paddedLength - 4, Math.floor(bitLength / 0x100000000), true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;
  const words = new Uint32Array(16);

  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      words[i] = view.getUint32(offset + i * 4, true);
    }
    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;
    for (let i = 0; i < 64; i += 1) {
      let f: number;
      let g: number;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) % 16;
      }
      const sum = (a + f + TABLE[i]! + words[g]!) >>> 0;
      const shift = SHIFT[i]!;
      const rotated = ((sum << shift) | (sum >>> (32 - shift))) >>> 0;
      const previousD = d;
      d = c;
      c = b;
      b = (b + rotated) >>> 0;
      a = previousD;
    }
    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }

  const digest = new Uint8Array(16);
  const digestView = new DataView(digest.buffer);
  digestView.setUint32(0, a0, true);
  digestView.setUint32(4, b0, true);
  digestView.setUint32(8, c0, true);
  digestView.setUint32(12, d0, true);
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

function sortedEntries(record: Record<string, string>): Array<[string, string]> {
  return Object.entries(record).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
}

/** 由设计文档与代码文件的 MD5 映射生成快照（codeMd5 为按路径排序后的聚合 MD5）。 */
export function buildDesignCodeSnapshot(
  designDocs: Record<string, string>,
  codeFiles: Record<string, string>,
  recordedAt = new Date().toISOString()
): DesignCodeSnapshot {
  const normalizedDesignDocs: Record<string, string> = {};
  for (const [path, hash] of sortedEntries(designDocs)) normalizedDesignDocs[path] = hash;
  const normalizedCodeFiles: Record<string, string> = {};
  for (const [path, hash] of sortedEntries(codeFiles)) normalizedCodeFiles[path] = hash;
  const aggregate = sortedEntries(normalizedCodeFiles).map(([path, hash]) => `${path}:${hash}`).join('\n');
  return {
    version: 1,
    designDocs: normalizedDesignDocs,
    codeFiles: normalizedCodeFiles,
    codeMd5: md5Hex(aggregate),
    recordedAt
  };
}

function changedKeys(previous: Record<string, string>, current: Record<string, string>): string[] {
  const keys = new Set([...Object.keys(previous), ...Object.keys(current)]);
  const changed: string[] = [];
  for (const key of [...keys].sort()) {
    if (previous[key] !== current[key]) changed.push(key);
  }
  return changed;
}

/** 对比上次记录快照与当前快照：设计文档 MD5 或代码 MD5 任一变化即视为发生变更。 */
export function compareDesignCodeSnapshot(
  previous: DesignCodeSnapshot | undefined,
  current: DesignCodeSnapshot
): DesignCodeChangeResult {
  if (!previous) {
    return { hasBaseline: false, designChanged: false, codeChanged: false, changedDesignDocs: [] };
  }
  const changedDesignDocs = changedKeys(previous.designDocs, current.designDocs);
  return {
    hasBaseline: true,
    designChanged: changedDesignDocs.length > 0,
    codeChanged: previous.codeMd5 !== current.codeMd5,
    changedDesignDocs
  };
}

/** 生成提交调度前的提示文案；无需提示时返回 undefined。 */
export function designCodeChangeMessage(result: DesignCodeChangeResult): string | undefined {
  if (!result.hasBaseline || !result.designChanged) return undefined;
  const docs = result.changedDesignDocs.join('、');
  if (result.codeChanged) {
    return `检测到设计文档与代码均已变更（设计文档：${docs}）。请确认代码已按最新设计文档同步修改；是否继续提交调度？`;
  }
  return `检测到设计文档已变更（${docs}），代码尚未变更。请校验 ETL SQL/DDL 是否需要同步修改；是否继续提交调度？`;
}
