/**
 * DSH 会话日志回滚基础设施测试：zstd 帧格式（header 独立首帧 + checksum）、
 * 轮次边界计算（不能保留待消费 inbox 用户输入）、截断重写与文件定位。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import {
  computePendingInbox,
  computeRollbackBoundary,
  DshLogError,
  encodeDshLog,
  locateDshSessionLog,
  parseDshLogBuffer,
  parseDshLogFile,
  projectionCachePath,
  removeProjectionCache,
  scanZstdFrames,
  truncateDshLogFile
} from '../src/node/agent/rollback/dsh-session-log.js';

const HEADER = JSON.stringify({
  type: 'session',
  version: 4,
  id: 'acp-session-1',
  createdAt: 1,
  cwd: '/tmp/workspace',
  isSeeded: false,
  delegationDepth: 0
});

function ev(type: string, seq: number, data: Record<string, unknown> = {}): Record<string, unknown> {
  return { type, seq, time: 1_700_000_000_000 + seq, data };
}

/** 两轮用户消息的完整事件序列（结构对齐真实 Harness v4 日志）。 */
function sampleEvents(): Array<Record<string, unknown>> {
  const userMessage = (id: string, text: string) => ({
    role: 'user',
    id,
    content: [{ type: 'text', text }],
    source: { kind: 'user' }
  });
  return [
    ev('permission/preset', 0, { preset: 'workspace-write' }),
    ev('sandbox/mode', 1, { mode: 'workspace-write' }),
    ev('approval/policy', 2, { policy: 'ask' }),
    // 第一轮用户输入在 turn/start 之前入队
    ev('agent/inbox/spliced', 3, { target: 'next-turn', start: 0, inserted: [userMessage('u1', '第一问')] }),
    ev('turn/start', 4, { turn: 1 }),
    ev('agent/inbox/spliced', 5, { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }),
    ev('step/start', 6, { turn: 1, step: 1 }),
    ev('user/message', 7, { ...userMessage('u1', '第一问') }),
    ev('step/end', 8, { turn: 1, step: 1 }),
    ev('turn/end', 9, { turn: 1, reason: { kind: 'completed' } }),
    ev('session/end-seed', 10, {}),
    // 第二轮用户输入同样先入队，再 turn/start
    ev('agent/inbox/spliced', 11, { target: 'next-turn', start: 0, inserted: [userMessage('u2', '第二问')] }),
    ev('turn/start', 12, { turn: 2 }),
    ev('agent/inbox/spliced', 13, { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }),
    ev('step/start', 14, { turn: 2, step: 1 }),
    ev('user/message', 15, { ...userMessage('u2', '第二问') }),
    ev('step/end', 16, { turn: 2, step: 1 }),
    ev('turn/end', 17, { turn: 2, reason: { kind: 'completed' } })
  ];
}

function rawLines(events: Array<Record<string, unknown>>): string[] {
  return events.map(event => JSON.stringify(event));
}

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('encodeDshLog：zstd header 独立首帧、事件帧带 checksum，解码与原文一致', () => {
  const events = sampleEvents();
  const lines = rawLines(events);
  const encoded = encodeDshLog(HEADER, lines, 'zstd');
  const { frames, tornStart } = scanZstdFrames(encoded);
  assert.equal(tornStart, undefined);
  assert.ok(frames.length >= 2, '至少应有 header 帧与事件帧');
  for (const frame of frames) {
    const descriptor = encoded.readUInt8(frame.start + 4);
    assert.notEqual(descriptor & 4, 0, '每个 zstd 帧必须带 checksum');
  }
  const headerText = zlib.zstdDecompressSync(encoded.subarray(frames[0].start, frames[0].end)).toString('utf8');
  assert.equal(headerText, `${HEADER}\n`, '首帧必须恰好只有一行 header');
  const plain = encoded.toString('binary');
  assert.ok(plain.length > 0);

  const parsed = parseDshLogBuffer(encoded, 'session.v4.jsonl.zstd', 'zstd');
  assert.equal(parsed.header.id, 'acp-session-1');
  assert.equal(parsed.header.version, 4);
  assert.equal(parsed.headerLine, HEADER);
  assert.deepEqual(parsed.rawEventLines, lines);
  assert.equal(parsed.events.length, events.length);
  assert.equal(parsed.events[12].type, 'turn/start');
  assert.deepEqual(computePendingInbox(parsed.events), { nextTurn: [], nextStep: [] });
});

test('encodeDshLog：明文模式与多事件大帧分片均能无损往返', () => {
  const events = sampleEvents();
  const lines = rawLines(events);
  const plainEncoded = encodeDshLog(HEADER, lines, 'plain');
  const plainParsed = parseDshLogBuffer(plainEncoded, 'session.v4.jsonl', 'plain');
  assert.deepEqual(plainParsed.rawEventLines, lines);

  const bigEvents = Array.from({ length: 80 }, (_, index) => ({
    type: 'tool/result',
    seq: index,
    time: 1,
    data: { payload: 'x'.repeat(8 * 1024) }
  }));
  const bigLines = rawLines(bigEvents);
  const bigEncoded = encodeDshLog(HEADER, bigLines, 'zstd');
  const { frames } = scanZstdFrames(bigEncoded);
  assert.ok(frames.length >= 3, '大内容应按帧大小上限切成多帧');
  const bigParsed = parseDshLogBuffer(bigEncoded, 'session.v4.jsonl.zstd', 'zstd');
  assert.deepEqual(bigParsed.rawEventLines, bigLines);
});

test('computeRollbackBoundary：目标轮次保留到前一个 turn/end，前缀不残留 inbox 输入', () => {
  const events = sampleEvents() as any[];
  const boundary = computeRollbackBoundary(events, { dshTurn: 2, startSeq: 12 });
  assert.equal(boundary.mode, 'prev-turn-end');
  assert.equal(boundary.throughSeq, 9, '应保留到第一轮 turn/end（seq 9）');
  assert.equal(boundary.targetTurn, 2);

  const kept = events.slice(0, boundary.throughSeq + 1);
  const pending = computePendingInbox(kept);
  assert.deepEqual(pending, { nextTurn: [], nextStep: [] }, '回滚前缀不得残留待消费用户输入');

  // 回归：如果按旧方案只删 seq >= startSeq，seq 11 的 inbox 入队事件会保留，
  // resume 后旧消息仍在 next-turn inbox，下一次 prompt 会先把旧消息发给模型。
  const oldPlanKept = events.slice(0, 12); // 保留 0..11
  const oldPending = computePendingInbox(oldPlanKept);
  assert.equal(oldPending.nextTurn.length, 1);
  assert.equal((oldPending.nextTurn[0] as any).id, 'u2');
});

test('computeRollbackBoundary：首轮保留到输入入队 splice 之前（保留会话初始化事件）', () => {
  const events = sampleEvents() as any[];
  const boundary = computeRollbackBoundary(events, { dshTurn: 1, startSeq: 4 });
  assert.equal(boundary.mode, 'before-inbox-splice');
  assert.equal(boundary.throughSeq, 2, '保留 permission/preset、sandbox/mode、approval/policy');
  assert.deepEqual(computePendingInbox(events.slice(0, boundary.throughSeq + 1)), {
    nextTurn: [],
    nextStep: []
  });
});

test('computeRollbackBoundary：无目标轮次时使用发送前边界，未知轮次拒绝', () => {
  const events = sampleEvents() as any[];
  const fallback = computeRollbackBoundary(events, { fallbackThroughSeq: 9 });
  assert.equal(fallback.mode, 'fallback');
  assert.equal(fallback.throughSeq, 9);

  const fallbackEmpty = computeRollbackBoundary(events, { fallbackThroughSeq: -1 });
  assert.equal(fallbackEmpty.throughSeq, 2, '空日志前应退化为保留初始化前缀');

  assert.throws(
    () => computeRollbackBoundary(events, { dshTurn: 9, startSeq: 999 }),
    (error: unknown) => error instanceof DshLogError && error.code === 'E_TURN_NOT_FOUND'
  );
});

test('truncateDshLogFile：zstd 与明文截断后重新解析一致且原子替换', () => {
  const dir = tmpDir('df-rollback-log-');
  try {
    for (const encoding of ['zstd', 'plain'] as const) {
      const suffix = encoding === 'zstd' ? '.zstd' : '';
      const file = path.join(dir, `session.v4.jsonl${suffix}`);
      fs.writeFileSync(file, encodeDshLog(HEADER, rawLines(sampleEvents()), encoding));
      const result = truncateDshLogFile(file, { dshTurn: 2, startSeq: 12 });
      assert.equal(result.throughSeq, 9);
      assert.equal(result.keptEvents, 10);
      assert.equal(result.removedEvents, 8);
      const parsed = parseDshLogFile(file);
      assert.equal(parsed.headerLine, HEADER);
      assert.equal(parsed.events.length, 10);
      assert.equal(parsed.events.at(-1)?.type, 'turn/end');
      assert.deepEqual(computePendingInbox(parsed.events), { nextTurn: [], nextStep: [] });
      // 再次截断首轮：只剩初始化事件
      const second = truncateDshLogFile(file, { dshTurn: 1, startSeq: 4 });
      assert.equal(second.throughSeq, 2);
      const parsedAgain = parseDshLogFile(file);
      assert.deepEqual(
        parsedAgain.events.map(event => event.type),
        ['permission/preset', 'sandbox/mode', 'approval/policy']
      );
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('解析健壮性：未知版本、撕裂尾帧、损坏帧均显式拒绝', () => {
  const events = sampleEvents();
  const v5Header = JSON.stringify({ ...JSON.parse(HEADER), version: 5 });
  const v5 = encodeDshLog(v5Header, rawLines(events), 'zstd');
  assert.throws(
    () => parseDshLogBuffer(v5, 'session.v5.jsonl.zstd', 'zstd'),
    (error: unknown) => error instanceof DshLogError && error.code === 'E_UNSUPPORTED_VERSION'
  );

  const valid = encodeDshLog(HEADER, rawLines(events), 'zstd');
  assert.throws(
    () => parseDshLogBuffer(valid.subarray(0, valid.length - 3), 'session.v4.jsonl.zstd', 'zstd'),
    (error: unknown) => error instanceof DshLogError && error.code === 'E_CORRUPT_LOG'
  );
  const badMagic = Buffer.from(valid);
  badMagic.writeUInt32LE(0x11223344, 0);
  assert.throws(
    () => parseDshLogBuffer(badMagic, 'session.v4.jsonl.zstd', 'zstd'),
    (error: unknown) => error instanceof DshLogError && error.code === 'E_CORRUPT_LOG'
  );
});

test('locateDshSessionLog：按目录扫描 + header.id 校验 + 版本白名单；投影缓存清理', () => {
  const home = tmpDir('df-rollback-home-');
  try {
    const sessionDir = path.join(home, 'sessions', '--tmp-workspace--', 'acp-session-1');
    fs.mkdirSync(sessionDir, { recursive: true });
    const logFile = path.join(sessionDir, 'session.v4.jsonl.zstd');
    fs.writeFileSync(logFile, encodeDshLog(HEADER, rawLines(sampleEvents()), 'zstd'));

    const located = locateDshSessionLog(home, 'acp-session-1');
    assert.ok(located);
    assert.equal(located.filePath, logFile);
    assert.equal(located.encoding, 'zstd');
    assert.equal(located.header.id, 'acp-session-1');
    assert.equal(locateDshSessionLog(home, 'acp-unknown'), null);

    // header 不匹配的目录跳过
    const wrongDir = path.join(home, 'sessions', '--other--', 'acp-session-1');
    fs.mkdirSync(wrongDir, { recursive: true });
    const otherHeader = JSON.stringify({ ...JSON.parse(HEADER), id: 'another-id' });
    fs.writeFileSync(path.join(wrongDir, 'session.v4.jsonl'), encodeDshLog(otherHeader, [], 'plain'));
    assert.equal(locateDshSessionLog(home, 'acp-session-1')?.filePath, logFile);

    // 未知版本显式抛错
    const futureDir = path.join(home, 'sessions', '--future--', 'acp-session-future');
    fs.mkdirSync(futureDir, { recursive: true });
    const futureHeader = JSON.stringify({ ...JSON.parse(HEADER), id: 'acp-session-future', version: 5 });
    fs.writeFileSync(
      path.join(futureDir, 'session.v5.jsonl.zstd'),
      encodeDshLog(futureHeader, [], 'zstd')
    );
    assert.throws(
      () => locateDshSessionLog(home, 'acp-session-future'),
      (error: unknown) => error instanceof DshLogError && error.code === 'E_UNSUPPORTED_VERSION'
    );

    // 投影缓存清理
    const cacheFile = projectionCachePath(home, 'acp-session-1');
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.writeFileSync(cacheFile, '{}');
    assert.equal(fs.existsSync(cacheFile), true);
    assert.equal(removeProjectionCache(home, 'acp-session-1'), true);
    assert.equal(fs.existsSync(cacheFile), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
