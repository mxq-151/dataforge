/**
 * DSH 会话日志（event-sourced JSONL，v4）读取、边界计算与截断重写。
 *
 * 物理格式（对齐随包 Harness）：
 * - `<DSH_HOME>/sessions/<projectKey>/<acpSessionId>/session.v4.jsonl(.zstd)`
 * - 首行为 header（含 `type`/`version`/`id`/`cwd` 等）
 * - 后续事件行 `{"type","seq","time","data"}`，seq 从 0 连续递增
 * - zstd 模式为拼接的 checksum 帧，且**第一帧必须恰好只有一行 header**
 *   （Harness 读取器 assertIndependentHeaderFrame）；事件可以分多帧。
 *
 * 回滚语义：保留到目标轮次之前最近一个 `turn/end`（首轮保留到输入入队 splice 之前）。
 * 不能只按 `seq < startSeq` 截断——`agent/inbox/spliced {target:"next-turn"}` 写在
 * `turn/start` 之前，保留它会让 resume 后的 inbox 仍持有被回滚的用户消息，
 * 下一次 prompt 会按 FIFO 先把旧消息当作新轮次发送。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { atomicWriteFile, encodeSafeSegment } from './fs-utils.js';

export const DSH_ZSTD_MAGIC = 0xfd2fb528;
export const SUPPORTED_DSH_SESSION_VERSION = 4;

export class DshLogError extends Error {
  constructor(
    readonly code:
      | 'E_UNSUPPORTED_VERSION'
      | 'E_CORRUPT_LOG'
      | 'E_TURN_NOT_FOUND'
      | 'E_INVALID_BOUNDARY',
    message: string
  ) {
    super(message);
    this.name = 'DshLogError';
  }
}

export interface DshLogHeader {
  type: 'session';
  version: number;
  id: string;
  createdAt?: number;
  cwd?: string;
  isSeeded?: boolean;
  inheritanceCount?: number;
  [key: string]: unknown;
}

export interface DshLogEvent {
  type: string;
  seq: number;
  time?: number;
  data?: Record<string, any>;
  [key: string]: unknown;
}

export interface ParsedDshLog {
  filePath: string;
  encoding: 'zstd' | 'plain';
  headerLine: string;
  header: DshLogHeader;
  events: DshLogEvent[];
  rawEventLines: string[];
}

interface FrameRange {
  start: number;
  end: number;
}

/** 按 zstd 帧结构切分（不依赖硬编码字节偏移；与 Harness scanZstdFrames 一致）。 */
export function scanZstdFrames(buffer: Buffer): { frames: FrameRange[]; tornStart?: number } {
  const frames: FrameRange[] = [];
  let offset = 0;
  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 4) return { frames, tornStart: start };
    if (buffer.readUInt32LE(offset) !== DSH_ZSTD_MAGIC) {
      throw new DshLogError('E_CORRUPT_LOG', `invalid Zstandard frame magic at byte ${offset}`);
    }
    offset += 4;
    if (offset === buffer.length) return { frames, tornStart: start };
    const descriptor = buffer.readUInt8(offset);
    offset += 1;
    if ((descriptor & 24) !== 0) {
      throw new DshLogError('E_CORRUPT_LOG', `reserved frame-header bit at byte ${offset - 1}`);
    }
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 32) !== 0;
    const checksum = (descriptor & 4) !== 0;
    const dictionaryFlag = descriptor & 3;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start };
    offset += remainingHeaderBytes;
    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start };
      const blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 3;
      const blockSize = blockHeader >>> 3;
      if (blockType === 3) {
        throw new DshLogError('E_CORRUPT_LOG', `reserved block type at byte ${offset - 3}`);
      }
      const payloadBytes = blockType === 1 ? 1 : blockSize;
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start };
      offset += payloadBytes;
      if (lastBlock) break;
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start };
      offset += 4;
    }
    frames.push({ start, end: offset });
  }
  return { frames };
}

function parseHeaderLine(headerLine: string): DshLogHeader {
  let parsed: unknown;
  try {
    parsed = JSON.parse(headerLine);
  } catch {
    throw new DshLogError('E_CORRUPT_LOG', 'header line is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new DshLogError('E_CORRUPT_LOG', 'header line is not a JSON object');
  }
  const record = parsed as Record<string, unknown>;
  if (record.type !== 'session' || typeof record.id !== 'string' || typeof record.version !== 'number') {
    throw new DshLogError('E_CORRUPT_LOG', 'first line is not a session header');
  }
  if (record.version !== SUPPORTED_DSH_SESSION_VERSION) {
    throw new DshLogError(
      'E_UNSUPPORTED_VERSION',
      `unsupported dsh session format version: ${String(record.version)}`
    );
  }
  return record as unknown as DshLogHeader;
}

function parseEventLines(lines: string[]): { events: DshLogEvent[]; rawEventLines: string[] } {
  const events: DshLogEvent[] = [];
  const rawEventLines: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new DshLogError('E_CORRUPT_LOG', `event line ${i + 1} is not valid JSON`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new DshLogError('E_CORRUPT_LOG', `event line ${i + 1} is not a JSON object`);
    }
    const event = parsed as DshLogEvent;
    if (typeof event.type !== 'string' || typeof event.seq !== 'number' || !Number.isSafeInteger(event.seq)) {
      throw new DshLogError('E_CORRUPT_LOG', `event line ${i + 1} lacks type/seq`);
    }
    if (event.seq !== events.length) {
      throw new DshLogError('E_CORRUPT_LOG', `event seq is not dense at line ${i + 1}: got ${event.seq}, expected ${events.length}`);
    }
    events.push(event);
    rawEventLines.push(line);
  }
  return { events, rawEventLines };
}

function splitCompleteLines(text: string): string[] {
  if (text.length === 0) return [];
  if (!text.endsWith('\n')) {
    throw new DshLogError('E_CORRUPT_LOG', 'session log has a torn physical tail (missing trailing newline)');
  }
  const lines = text.split('\n');
  lines.pop();
  return lines;
}

export function parseDshLogBuffer(buffer: Buffer, filePath: string, encoding: 'zstd' | 'plain'): ParsedDshLog {
  if (encoding === 'plain') {
    const lines = splitCompleteLines(buffer.toString('utf8'));
    if (lines.length === 0) throw new DshLogError('E_CORRUPT_LOG', 'empty session log');
    const headerLine = lines[0];
    const header = parseHeaderLine(headerLine);
    const { events, rawEventLines } = parseEventLines(lines.slice(1));
    return { filePath, encoding, headerLine, header, events, rawEventLines };
  }
  const { frames, tornStart } = scanZstdFrames(buffer);
  if (tornStart !== undefined) {
    throw new DshLogError('E_CORRUPT_LOG', 'current session log has a torn physical tail');
  }
  if (frames.length === 0) throw new DshLogError('E_CORRUPT_LOG', 'empty Zstandard session log');
  const plaintexts: string[] = [];
  for (const frame of frames) {
    const chunk = buffer.subarray(frame.start, frame.end);
    try {
      plaintexts.push(zlib.zstdDecompressSync(chunk).toString('utf8'));
    } catch (error) {
      throw new DshLogError(
        'E_CORRUPT_LOG',
        `failed to decompress zstd frame at ${frame.start}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
  const headerText = plaintexts[0];
  if (!headerText.endsWith('\n') || headerText.indexOf('\n') !== headerText.length - 1) {
    throw new DshLogError('E_CORRUPT_LOG', 'first zstd frame is not exactly one header line');
  }
  const headerLine = headerText.slice(0, -1);
  const header = parseHeaderLine(headerLine);
  const eventText = plaintexts.slice(1).join('');
  const { events, rawEventLines } = parseEventLines(splitCompleteLines(eventText));
  return { filePath, encoding, headerLine, header, events, rawEventLines };
}

/** 编码为 DSH 可读格式：header 独立首帧 + 事件按大小分帧（每帧带 checksum）。 */
export function encodeDshLog(
  headerLine: string,
  rawEventLines: string[],
  encoding: 'zstd' | 'plain'
): Buffer {
  if (encoding === 'plain') {
    const text = `${headerLine}\n${rawEventLines.length > 0 ? `${rawEventLines.join('\n')}\n` : ''}`;
    return Buffer.from(text, 'utf8');
  }
  const checksumOptions = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } };
  const frames: Buffer[] = [zlib.zstdCompressSync(Buffer.from(`${headerLine}\n`, 'utf8'), checksumOptions)];
  const MAX_FRAME_BYTES = 256 * 1024;
  let batch: string[] = [];
  let batchBytes = 0;
  const flush = (): void => {
    if (batch.length === 0) return;
    const text = `${batch.join('\n')}\n`;
    frames.push(zlib.zstdCompressSync(Buffer.from(text, 'utf8'), checksumOptions));
    batch = [];
    batchBytes = 0;
  };
  for (const line of rawEventLines) {
    const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
    if (batch.length > 0 && batchBytes + lineBytes > MAX_FRAME_BYTES) flush();
    batch.push(line);
    batchBytes += lineBytes;
  }
  flush();
  return Buffer.concat(frames);
}

interface CachedParsedLog {
  mtimeMs: number;
  size: number;
  parsed: ParsedDshLog;
}

const parsedLogCache = new Map<string, CachedParsedLog>();
const PARSED_CACHE_LIMIT = 8;

export function encodingForLogFile(filePath: string): 'zstd' | 'plain' {
  return filePath.toLowerCase().endsWith('.zstd') ? 'zstd' : 'plain';
}

/** 读取并解析 DSH 会话日志（带 mtime/size 缓存）。 */
export function parseDshLogFile(filePath: string): ParsedDshLog {
  const stat = fs.statSync(filePath);
  const cached = parsedLogCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.parsed;
  }
  const parsed = parseDshLogBuffer(fs.readFileSync(filePath), filePath, encodingForLogFile(filePath));
  if (parsedLogCache.size >= PARSED_CACHE_LIMIT) {
    const oldest = parsedLogCache.keys().next().value;
    if (oldest !== undefined) parsedLogCache.delete(oldest);
  }
  parsedLogCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, parsed });
  return parsed;
}

export function clearParsedDshLogCache(): void {
  parsedLogCache.clear();
}

export interface LocatedDshSessionLog {
  filePath: string;
  version: number;
  encoding: 'zstd' | 'plain';
  header: DshLogHeader;
}

interface LogFileCandidate {
  filePath: string;
  version: number;
  encoding: 'zstd' | 'plain';
}

function listLogCandidates(sessionDir: string): LogFileCandidate[] {
  if (!fs.existsSync(sessionDir)) return [];
  const candidates: LogFileCandidate[] = [];
  for (const entry of fs.readdirSync(sessionDir)) {
    const match = /^session\.v(\d+)\.jsonl(\.zstd)?$/.exec(entry);
    if (!match) continue;
    candidates.push({
      filePath: path.join(sessionDir, entry),
      version: Number(match[1]),
      encoding: match[2] ? 'zstd' : 'plain'
    });
  }
  return candidates;
}

/**
 * 定位某个 ACP 会话的当前代日志文件：扫描 `<dshHome>/sessions/*`，
 * 找到 `<acpSessionId>` 目录并校验 header.id 一致，取最高版本文件名。
 */
export function locateDshSessionLog(dshHome: string, acpSessionId: string): LocatedDshSessionLog | null {
  const sessionsRoot = path.join(dshHome, 'sessions');
  let projectDirs: string[];
  try {
    projectDirs = fs.readdirSync(sessionsRoot, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name);
  } catch {
    return null;
  }
  const encodedId = encodeSafeSegment(acpSessionId);
  for (const projectDir of projectDirs) {
    const sessionDir = path.join(sessionsRoot, projectDir, encodedId);
    const candidates = listLogCandidates(sessionDir).sort((a, b) => {
      if (b.version !== a.version) return b.version - a.version;
      // 同版本同时存在时优先 zstd（当前随包默认）
      return (b.encoding === 'zstd' ? 1 : 0) - (a.encoding === 'zstd' ? 1 : 0);
    });
    for (const candidate of candidates) {
      let parsed: ParsedDshLog;
      try {
        parsed = parseDshLogFile(candidate.filePath);
      } catch (error) {
        // 版本不支持要显式向上抛，其余损坏继续找下一位候选
        if (error instanceof DshLogError && error.code === 'E_UNSUPPORTED_VERSION') throw error;
        continue;
      }
      if (parsed.header.id !== acpSessionId) continue;
      return {
        filePath: candidate.filePath,
        version: candidate.version,
        encoding: candidate.encoding,
        header: parsed.header
      };
    }
  }
  return null;
}

export function projectionCachePath(dshHome: string, acpSessionId: string): string {
  return path.join(dshHome, 'storages', 'session_projcache', 'sessions', `${acpSessionId}.json`);
}

/** 删除投影缓存；存在性不敏感（缓存是派生数据，缺失会在 resume 时重建）。 */
export function removeProjectionCache(dshHome: string, acpSessionId: string): boolean {
  const file = projectionCachePath(dshHome, acpSessionId);
  try {
    fs.rmSync(file, { force: true });
    return true;
  } catch {
    return false;
  }
}

export interface RollbackBoundaryTarget {
  /** DSH 日志里的 turn 编号（对应 turn/start.data.turn）。 */
  dshTurn?: number;
  /** 该轮 turn/start 事件的 seq。 */
  startSeq?: number;
  /** 无 dshTurn 时（prompt 未在日志产生轮次）使用的保守边界（发送前日志最后 seq）。 */
  fallbackThroughSeq?: number;
}

export interface RollbackBoundary {
  /** 保留 seq <= throughSeq 的事件；-1 表示保留零条事件。 */
  throughSeq: number;
  mode: 'prev-turn-end' | 'before-inbox-splice' | 'before-turn-start' | 'fallback';
  targetTurn?: number;
}

function findTurnStartIndex(events: DshLogEvent[], target: RollbackBoundaryTarget): number {
  const { dshTurn, startSeq } = target;
  if (startSeq !== undefined) {
    const bySeq = events.findIndex(
      event => event.seq === startSeq && event.type === 'turn/start'
    );
    if (bySeq >= 0) {
      const turn = events[bySeq].data?.turn;
      if (dshTurn === undefined || turn === dshTurn) return bySeq;
    }
  }
  if (dshTurn !== undefined) {
    const byTurn = events.findIndex(
      event => event.type === 'turn/start' && event.data?.turn === dshTurn
    );
    if (byTurn >= 0) return byTurn;
  }
  throw new DshLogError(
    'E_TURN_NOT_FOUND',
    `未在 DSH 会话日志中找到目标轮次（turn=${String(dshTurn)}, startSeq=${String(startSeq)}）`
  );
}

/** 校验前缀是已闭合状态：不能留下未结束的 turn。 */
function assertBalancedPrefix(events: DshLogEvent[], throughSeq: number): void {
  let openTurn: number | null = null;
  for (const event of events) {
    if (event.seq > throughSeq) break;
    if (event.type === 'turn/start') {
      if (openTurn !== null) {
        throw new DshLogError('E_INVALID_BOUNDARY', `截断前缀在 seq=${event.seq} 处出现未闭合轮次`);
      }
      openTurn = typeof event.data?.turn === 'number' ? event.data.turn : -1;
    } else if (event.type === 'turn/end') {
      openTurn = null;
    }
  }
  if (openTurn !== null) {
    throw new DshLogError('E_INVALID_BOUNDARY', `截断前缀存在未闭合轮次（turn=${openTurn}）`);
  }
}

/**
 * 计算回滚应保留到的最大 seq。
 *
 * - 有目标轮次：保留到该轮 `turn/start` 之前最近一个 `turn/end`；
 *   首轮没有前序 `turn/end` 时，保留到本轮用户输入入队 splice 之前；
 *   再退化为 `turn/start` 之前。
 * - 无目标轮次：使用 fallbackThroughSeq（发送前日志末端），不截断后续未知内容。
 */
export function computeRollbackBoundary(
  events: DshLogEvent[],
  target: RollbackBoundaryTarget
): RollbackBoundary {
  for (let i = 0; i < events.length; i++) {
    if (events[i].seq !== i) {
      throw new DshLogError('E_CORRUPT_LOG', `事件 seq 不连续：索引 ${i} 处为 ${events[i].seq}`);
    }
  }
  if (target.dshTurn === undefined && target.startSeq === undefined) {
    if (target.fallbackThroughSeq === undefined) {
      throw new DshLogError('E_TURN_NOT_FOUND', '缺少目标轮次与回退边界');
    }
    let throughSeq = Math.max(-1, Math.min(target.fallbackThroughSeq, events.length - 1));
    // prompt 前日志为空但当前已有后续事件：保留到首个入境输入/轮次之前（会话初始化前缀）
    if (throughSeq < 0 && events.length > 0) {
      const firstInput = events.findIndex(
        event =>
          event.type === 'turn/start' ||
          (event.type === 'agent/inbox/spliced' &&
            event.data?.target === 'next-turn' &&
            Array.isArray(event.data?.inserted) &&
            event.data.inserted.length > 0)
      );
      throughSeq = firstInput >= 0 ? firstInput - 1 : -1;
    }
    assertBalancedPrefix(events, throughSeq);
    return { throughSeq, mode: 'fallback' };
  }
  const idx = findTurnStartIndex(events, target);
  const targetTurn = typeof events[idx].data?.turn === 'number' ? events[idx].data.turn : undefined;
  // 1) 前一个 turn/end
  for (let j = idx - 1; j >= 0; j--) {
    if (events[j].type === 'turn/end') {
      const throughSeq = events[j].seq;
      assertBalancedPrefix(events, throughSeq);
      return { throughSeq, mode: 'prev-turn-end', targetTurn };
    }
  }
  // 2) 首轮：本轮用户输入入队 splice 之前
  for (let j = idx - 1; j >= 0; j--) {
    const event = events[j];
    if (
      event.type === 'agent/inbox/spliced' &&
      event.data?.target === 'next-turn' &&
      Array.isArray(event.data?.inserted) &&
      event.data.inserted.length > 0
    ) {
      const throughSeq = event.seq - 1;
      assertBalancedPrefix(events, throughSeq);
      return { throughSeq, mode: 'before-inbox-splice', targetTurn };
    }
  }
  // 3) 兜底：turn/start 之前
  const throughSeq = idx - 1;
  assertBalancedPrefix(events, throughSeq);
  return { throughSeq, mode: 'before-turn-start', targetTurn };
}

/** 折叠出前缀日志中残留的 inbox 待消费输入（仅用于诊断/测试）。 */
export function computePendingInbox(events: DshLogEvent[]): {
  nextTurn: unknown[];
  nextStep: unknown[];
} {
  const state: { nextTurn: unknown[]; nextStep: unknown[] } = { nextTurn: [], nextStep: [] };
  for (const event of events) {
    if (event.type !== 'agent/inbox/spliced') continue;
    const splice = event.data ?? {};
    const key = splice.target === 'next-step' ? 'nextStep' : 'nextTurn';
    const list = state[key];
    const start = Number.isSafeInteger(splice.start) ? Math.max(0, Math.min(splice.start, list.length)) : 0;
    const removeCount = Number.isSafeInteger(splice.removedCount) ? splice.removedCount : 0;
    const inserted = Array.isArray(splice.inserted) ? splice.inserted : [];
    list.splice(start, Math.min(removeCount, list.length - start), ...inserted);
  }
  return state;
}

export interface TruncateDshLogResult {
  filePath: string;
  encoding: 'zstd' | 'plain';
  keptEvents: number;
  removedEvents: number;
  throughSeq: number;
  mode: RollbackBoundary['mode'];
  targetTurn?: number;
}

/**
 * 将日志文件截断到目标轮次边界并原子替换。
 * 截断后立即重新解析校验 header 与事件行完全一致，才允许 rename 落盘。
 */
export function truncateDshLogFile(
  filePath: string,
  target: RollbackBoundaryTarget
): TruncateDshLogResult {
  const stat = fs.statSync(filePath);
  const parsed = parseDshLogFile(filePath);
  const boundary = computeRollbackBoundary(parsed.events, target);
  const keepCount = boundary.throughSeq + 1;
  const keptEventLines = parsed.rawEventLines.slice(0, keepCount);
  const encoded = encodeDshLog(parsed.headerLine, keptEventLines, parsed.encoding);
  // 落盘前自检：重新解析编码结果，保证 DSH 能读且内容完全一致
  const roundTrip = parseDshLogBuffer(encoded, filePath, parsed.encoding);
  if (roundTrip.headerLine !== parsed.headerLine) {
    throw new DshLogError('E_CORRUPT_LOG', '重编码后 header 不一致');
  }
  if (roundTrip.rawEventLines.length !== keptEventLines.length) {
    throw new DshLogError('E_CORRUPT_LOG', '重编码后事件数量不一致');
  }
  for (let i = 0; i < keptEventLines.length; i++) {
    if (roundTrip.rawEventLines[i] !== keptEventLines[i]) {
      throw new DshLogError('E_CORRUPT_LOG', `重编码后事件行 ${i} 不一致`);
    }
  }
  atomicWriteFile(filePath, encoded, stat.mode & 0o777 || 0o600);
  clearParsedDshLogCache();
  return {
    filePath,
    encoding: parsed.encoding,
    keptEvents: keptEventLines.length,
    removedEvents: parsed.events.length - keptEventLines.length,
    throughSeq: boundary.throughSeq,
    mode: boundary.mode,
    targetTurn: boundary.targetTurn
  };
}
