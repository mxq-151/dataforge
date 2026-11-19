// @vitest-environment node
/**
 * task-diag 的结构性用例。
 *
 * 覆盖的是「确定性部分」：引擎画像完整性、路由表、作用域票据、channelKey 幂等、
 * 结论钳制、command 预设的取证顺序。
 *
 * 不覆盖、也不应被当成已验证的：真实 Spark / Flink / 各引擎日志源联调。
 * 环境齐了要单独跑一次「真实通道可用性」验证，本文件不能替代它。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  ALL_ENGINES,
  ENGINE_AGENT,
  ENGINE_PROFILES,
  SHARED_CHANNELS,
  SHARED_CHANNEL_IDS,
  channelById,
  channelKeyOf,
  channelRefStatus,
  channelsOf,
  clampVerdict,
  hasEngineAgent,
  isSharedChannel,
  levelAtMost,
  ownerEngineOfChannel,
  profileOf,
  reportDir,
  reportPath,
} from './constants';
import { assertChannel, assertEngine, buildScope, saveEvidencePack } from './scope';
import { decideRate, familyOfMetric, resolveMetricComponent, supportsQueryMode } from './metrics';
import { dropTaskDefinitionEcho, fingerprint, normalizeLine } from './signature';
import { buildAgentCapability, mergeReportGaps, sanitizeAgentText } from './capability';
import { FindingSchema } from './schema';
import type { CapabilityReport, EvidencePack, Signal } from './schema';

const HERE = path.dirname(new URL(import.meta.url).pathname);
const KIT_ROOT = path.resolve(HERE, '..');

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-test-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function readFile(relative: string): string {
  return fs.readFileSync(path.join(KIT_ROOT, relative), 'utf8');
}

function sparkScope(available: string[]) {
  return buildScope({
    runId: '20261115T100000-spark-abcd',
    engine: 'spark',
    mode: 'FAILED',
    target: {
      engine: 'spark',
      cluster: 'default',
      deployMode: 'cluster',
      ref: { applicationId: 'application_1_1', appId: 'application_1_1' },
    },
    availableChannelIds: available,
    unavailable: [{ id: 'spark-executor-log', reason: '日志源未配置' }],
    calls: 10,
  });
}

describe('引擎画像', () => {
  it('九个引擎全部登记，且与 ALL_ENGINES 一一对应', () => {
    expect(Object.keys(ENGINE_PROFILES).sort()).toEqual([...ALL_ENGINES].sort());
    expect(Object.keys(ENGINE_AGENT)).toHaveLength(9);
  });

  it('每个引擎都有 agent 文件与两个 command 预设', () => {
    for (const engine of ALL_ENGINES) {
      const profile = ENGINE_PROFILES[engine];
      expect(fs.existsSync(path.join(KIT_ROOT, 'agent', `${profile.agent}.md`))).toBe(true);
      for (const mode of ['failed', 'slow']) {
        const file = path.join(KIT_ROOT, 'command', `diag-${engine}-${mode}.md`);
        expect(fs.existsSync(file), `缺少 ${file}`).toBe(true);
      }
    }
  });

  it('每个 command 都落到编排器，不能直连引擎 subagent', () => {
    const files = fs.readdirSync(path.join(KIT_ROOT, 'command'));
    expect(files).toHaveLength(19);
    for (const file of files) {
      const text = readFile(path.join('command', file));
      expect(text, file).toMatch(/^agent:\s*diag-orchestrator$/m);
    }
  });

  it('降级链只能引用本引擎通道、共享通道或已知的 metrics/handoff 步骤', () => {
    const shared = new Set(SHARED_CHANNEL_IDS);
    for (const engine of ALL_ENGINES) {
      const profile = ENGINE_PROFILES[engine];
      const ids = new Set(profile.channels.map(c => c.id));
      for (const step of profile.degradeChain) {
        const ok = ids.has(step)
          || shared.has(step)
          || /^metrics:(runtime|compare)$/.test(step)
          || /^handoff:/.test(step)
          || step === 'exceptions:query';
        expect(ok, `${engine} 的降级链出现未知步骤 ${step}`).toBe(true);
      }
    }
  });

  it('每条缺口都给出 neededInterface，不能只写「缺少能力」', () => {
    for (const engine of ALL_ENGINES) {
      for (const gap of ENGINE_PROFILES[engine].gaps) {
        expect(gap.neededInterface.length, `${engine}/${gap.signal}`).toBeGreaterThan(8);
        expect(gap.neededInterface).not.toBe('（未给出）');
      }
    }
  });

  it('没有指标的引擎不得声称 job/executor 级证据', () => {
    for (const engine of ALL_ENGINES) {
      const profile = ENGINE_PROFILES[engine];
      expect(profile.families.length > 0).toBe(profile.evidenceTier === 'job-executor' || profile.evidenceTier === 'job-vertex-tm');
    }
    expect(ENGINE_PROFILES.doris.evidenceTier).toBe('process-log');
    expect(ENGINE_PROFILES.kafka.evidenceTier).toBe('process-log');
    expect(ENGINE_PROFILES.pulsar.evidenceTier).toBe('process-log');
  });

  it('Hudi 无自有通道，只靠 spark 交接', () => {
    expect(ENGINE_PROFILES.hudi.channels).toHaveLength(0);
    expect(ENGINE_PROFILES.hudi.handoffFrom).toBe('spark');
    expect(ENGINE_PROFILES.hudi.degradeChain).toContain('handoff:spark');
  });

  it('StarRocks 只保留配置层路径，上限 L4', () => {
    expect(ENGINE_PROFILES.starrocks.configOnly).toBe(true);
    expect(ENGINE_PROFILES.starrocks.ceiling).toBe('L4');
    expect(ENGINE_PROFILES.starrocks.channels.length).toBeGreaterThan(0);
  });

  it('未登记类型不路由', () => {
    expect(hasEngineAgent('presto')).toBe(false);
    expect(profileOf('trino')).toBeNull();
    expect(channelsOf('trino')).toEqual([]);
  });

  it('编排器路由表覆盖全部九个引擎', () => {
    const text = readFile('agent/diag-orchestrator.md');
    for (const engine of ALL_ENGINES) {
      expect(text).toContain(`diag-${engine}`);
    }
  });
});

describe('作用域票据', () => {
  it('只授权能力表里可用的通道', () => {
    const scope = sparkScope(['yarn-am']);
    expect(scope.allowedChannels).toHaveLength(1);
    expect(scope.allowedChannels[0].componentId).toBe('spark.driver');
    expect(scope.allowedChannels[0].dataTypeId).toBe('log.task');
    expect(scope.allowedChannels[0].stream).toBe('stdout');
    expect(scope.forbiddenChannels.map(f => f.channelKey)).toContain(
      'spark|spark.executor|cluster|log.service|stderr',
    );
  });

  it('已授权通道放行', () => {
    const scope = sparkScope(['yarn-am']);
    expect(() =>
      assertChannel(scope, {
        serviceType: 'spark',
        componentId: 'spark.driver',
        hostId: 'cluster',
        dataTypeId: 'log.task',
        stream: 'stdout',
      }),
    ).not.toThrow();
  });

  it('跨引擎通道被拒绝（D04），不是「不可用」', () => {
    const scope = sparkScope(['yarn-am']);
    expect(() =>
      assertChannel(scope, {
        serviceType: 'flink',
        componentId: 'flink.jobmanager',
        hostId: 'cluster',
        dataTypeId: 'log.service',
        stream: 'stdout',
      }),
    ).toThrow(/D04_SCOPE_DENIED/);
  });

  it('本引擎但未授权的通道被拒绝（D10）', () => {
    const scope = sparkScope(['yarn-am']);
    expect(() =>
      assertChannel(scope, {
        serviceType: 'spark',
        componentId: 'spark.executor',
        hostId: 'cluster',
        dataTypeId: 'log.service',
        stream: 'stderr',
      }),
    ).toThrow(/D10_CHANNEL_UNAVAILABLE/);
  });

  it('引擎不匹配直接拒绝', () => {
    const scope = sparkScope(['yarn-am']);
    expect(() => assertEngine(scope, 'flink')).toThrow(/D04_SCOPE_DENIED/);
    expect(() => assertEngine(scope, 'spark')).not.toThrow();
  });

  it('DS 任务日志是共享通道：不属于任何引擎，也不触发 D04', () => {
    const channel = channelById('spark', 'ds-task-stdout');
    expect(channel?.serviceType).toBe('ds');
    expect(isSharedChannel(channel!)).toBe(true);
    expect(ownerEngineOfChannel('ds|ds.worker|cluster|log.task|stdout')).toBeNull();
  });

  it('共享通道只有探测通过后才进入 scope', () => {
    const scope = buildScope({
      runId: '20261115T100000-spark-abcd',
      engine: 'spark',
      mode: 'FAILED',
      target: {
        engine: 'spark',
        cluster: 'default',
        deployMode: 'cluster',
        taskInstanceId: '1001',
        ref: { taskInstanceId: '1001' },
      },
      availableChannelIds: [],
      availableSharedChannelIds: ['ds-task-stdout'],
      unavailable: [],
      calls: 10,
    });
    expect(scope.allowedChannels.map(item => item.serviceType)).toContain('ds');
    expect(() =>
      assertChannel(scope, {
        serviceType: 'ds',
        componentId: 'ds.worker',
        hostId: 'cluster',
        dataTypeId: 'log.task',
        stream: 'stdout',
      }),
    ).not.toThrow();
    expect(() =>
      assertChannel(scope, {
        serviceType: 'ds',
        componentId: 'ds.worker',
        hostId: 'cluster',
        dataTypeId: 'log.task',
        stream: 'stderr',
      }),
    ).toThrow(/D10_CHANNEL_UNAVAILABLE/);
  });

  it('共享通道定义完整：DS 用 taskInstanceId 作为 refKey', () => {
    expect(SHARED_CHANNELS).toHaveLength(2);
    for (const channel of SHARED_CHANNELS) {
      expect(channel.serviceType).toBe('ds');
      expect(channel.componentId).toBe('ds.worker');
      expect(channel.refKey).toBe('taskInstanceId');
      expect(channel.requiredAnyRefs).toContain('taskInstanceId');
    }
  });
});

describe('channelKey 与幂等落盘', () => {
  function pack(step: string): EvidencePack {
    return {
      runId: '20261115T100000-spark-abcd',
      engine: 'spark',
      step,
      fingerprintVersion: 'sig-1',
      scan: { bytes: 100, lines: 10, pages: 1, truncated: false, degraded: false },
      signatures: [],
      metrics: [],
      exceptions: [],
      facts: [],
      gaps: [],
      createdAt: '2026-11-15T10:00:00.000Z',
    };
  }

  it('channelKey 对 ref 键顺序不敏感，对 ref 值与 stream 敏感', () => {
    const base = {
      serviceType: 'spark',
      componentId: 'spark.driver',
      hostId: 'cluster',
      dataTypeId: 'log.task',
      stream: 'stdout',
    };
    const a = channelKeyOf({ ...base, ref: { applicationId: 'x', taskId: 'application_1_2' } });
    const b = channelKeyOf({ ...base, ref: { taskId: 'application_1_2', applicationId: 'x' } });
    const c = channelKeyOf({ ...base, ref: { applicationId: 'y', taskId: 'application_1_2' } });
    const d = channelKeyOf({ ...base, stream: 'stderr', ref: { applicationId: 'x', taskId: 'application_1_2' } });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).not.toBe(d);
  });

  it('log.task 要求 taskId/jobName，log.service 只要求 refKey', () => {
    const task = { dataTypeId: 'log.task', requiredAnyRefs: ['taskId', 'jobName'] };
    expect(channelRefStatus(task, {}).ok).toBe(false);
    expect(channelRefStatus(task, { taskId: 'application_1_2' }).ok).toBe(true);
    expect(channelRefStatus(task, { applicationId: 'application_1_2' }).ok).toBe(true);
    expect(channelRefStatus(task, { jobId: 'a4f1a1a028310ef81f8f912eff920595' }).ok).toBe(false);
    expect(channelRefStatus(task, {}, 'task-name').ok).toBe(true);

    const service = { dataTypeId: 'log.service', refKey: 'jobId' };
    expect(channelRefStatus(service, {}).ok).toBe(false);
    expect(channelRefStatus(service, { jobId: 'x' }).ok).toBe(true);
  });

  it('同一 dedupeKey 第二次落盘复用原文件，不再写新文件', () => {
    const first = saveEvidencePack(root, '20261115T100000-spark-abcd', 's2-yarn-am', pack('s2-yarn-am'), 'yarn|aggregate|application_master');
    const second = saveEvidencePack(root, '20261115T100000-spark-abcd', 's2-yarn-am', pack('s2-yarn-am'), 'yarn|aggregate|application_master');
    expect(first.reused).toBe(false);
    expect(second.reused).toBe(true);
    expect(second.path).toBe(first.path);

    const dir = path.join(root, '.diag', 'runs', '20261115T100000-spark-abcd', 'evidence');
    expect(fs.readdirSync(dir)).toHaveLength(1);
  });

  it('不同 dedupeKey 落成不同文件', () => {
    const a = saveEvidencePack(root, '20261115T100000-spark-abcd', 's2-yarn-am', pack('s2-yarn-am'), 'key-a');
    const b = saveEvidencePack(root, '20261115T100000-spark-abcd', 's2-yarn-am', pack('s2-yarn-am'), 'key-b');
    expect(a.path).not.toBe(b.path);
  });
});

describe('指标语义解析', () => {
  const semantics = [
    {
      serviceType: 'spark',
      componentId: 'spark.shs',
      name: 'jvm_gc_collection_seconds_count',
      type: null,
      rateApplicable: false,
      available: true,
      typeKnown: false,
    },
    {
      serviceType: 'spark',
      componentId: 'spark.driver',
      name: 'spark_stage_shuffle_read_bytes_total',
      type: 'counter',
      rateApplicable: true,
      available: true,
      typeKnown: true,
    },
    {
      serviceType: 'spark',
      componentId: 'spark.shs',
      name: 'jvm_classes_loaded_total',
      type: 'counter',
      rateApplicable: true,
      available: true,
      typeKnown: true,
    },
  ];

  it('Spark JVM 指标解析到 spark.shs，而不是默认 spark.driver', () => {
    expect(resolveMetricComponent({
      engine: 'spark',
      metric: 'jvm_gc_collection_seconds_count',
      semantics,
      fallback: 'spark.driver',
    })).toBe('spark.shs');
  });

  it('目录没有指标时回退默认组件', () => {
    expect(resolveMetricComponent({
      engine: 'spark',
      metric: 'unknown_metric',
      semantics,
      fallback: 'spark.driver',
    })).toBe('spark.driver');
  });

  it('gauge / 类型未知时 rate 自动降级，并给出原因', () => {
    const unknown = decideRate({
      metric: 'jvm_gc_collection_seconds_count',
      requested: true,
      semantics,
    });
    expect(unknown.rate).toBe(false);
    expect(unknown.typeKnown).toBe(false);
    expect(unknown.note).toContain('类型未知');

    const counter = decideRate({
      metric: 'jvm_classes_loaded_total',
      requested: true,
      semantics,
    });
    expect(counter.rate).toBe(true);
    expect(counter.rateApplicable).toBe(true);
    expect(counter.note).toBeNull();
  });

  it('指标族归类覆盖 Spark JVM 与 shuffle/spill', () => {
    expect(familyOfMetric('jvm_gc_collection_seconds_count')).toBe('jvm_gc');
    expect(familyOfMetric('spark_executor_jvm_heap_peak_bytes')).toBe('jvm_gc');
    expect(familyOfMetric('spark_stage_shuffle_read_bytes_total')).toBe('shuffle');
    expect(familyOfMetric('flink_checkpoint_completed_total')).toBe('checkpoint');
  });

  it('目录只声明 instant 的指标不支持 range', () => {
    const components = [{
      serviceType: 'spark',
      componentId: 'spark.driver',
      metrics: [{
        name: 'spark_stage_tasks_active',
        supportedBackends: [{ queryModes: ['instant'] }],
      }],
    }];
    expect(supportsQueryMode(components as never, 'spark', 'spark_stage_tasks_active', 'range')).toBe(false);
    expect(supportsQueryMode(components as never, 'spark', 'spark_stage_tasks_active', 'instant')).toBe(true);
    expect(supportsQueryMode([], 'spark', 'jvm_classes_loaded_total', 'range')).toBeNull();
  });
});

describe('结论钳制', () => {
  it('UNRESOLVED 一律 L4', () => {
    expect(clampVerdict({ category: 'UNRESOLVED', level: 'L1', confidence: 0.9, ceiling: 'L1' }).level).toBe('L4');
  });

  it('超过引擎上限时下调', () => {
    const result = clampVerdict({ category: 'CODE', level: 'L1', confidence: 0.9, ceiling: 'L3' });
    expect(result.level).toBe('L3');
    expect(result.notes.join()).toContain('上限');
  });

  it('置信度不足时不得停在 L1/L2', () => {
    expect(clampVerdict({ category: 'CODE', level: 'L1', confidence: 0.3, ceiling: 'L1' }).level).toBe('L3');
    expect(clampVerdict({ category: 'CODE', level: 'L2', confidence: 0.49, ceiling: 'L1' }).level).toBe('L3');
  });

  it('在上限内且置信度足够时不动', () => {
    expect(clampVerdict({ category: 'CODE', level: 'L3', confidence: 0.8, ceiling: 'L3' }).level).toBe('L3');
    expect(clampVerdict({ category: 'CODE', level: 'L2', confidence: 0.6, ceiling: 'L1' }).level).toBe('L2');
  });

  it('levelAtMost 语义：数值越小越确定', () => {
    expect(levelAtMost('L3', 'L1')).toBe(true);
    expect(levelAtMost('L2', 'L3')).toBe(false);
  });
});

describe('日志指纹', () => {
  it('时间戳/线程/路径/长数字被归一化，异常类名保留', () => {
    const a = normalizeLine('2026-11-15 09:12:03,123 [main] ERROR c.b.Foo - failed at /data/app/x.jar id=123456789');
    const b = normalizeLine('2026-11-15 09:27:44,999 [pool-2] ERROR c.b.Foo - failed at /opt/app/y.jar id=987654321');
    expect(a).toBe(b);
    expect(a).toContain('ERROR');
    expect(normalizeLine('java.lang.OutOfMemoryError: Java heap space')).toContain('OutOfMemoryError');
  });

  it('剔除 DS 任务定义回显，避免 rawScript 注释里的异常类名被当成运行期异常', () => {
    const lines = [
      '2026-11-16 15:48:55.666 INFO  - Initialize spark task params {',
      '  "mainClass" : "x.SimulateTest",',
      '  "rawScript" : "// java.lang.OutOfMemoryError: Java heap space"',
      '}',
      '2026-11-16 15:48:55.668 INFO  - Final Script Content:',
      '====================',
      '#!/bin/bash',
      'export TEST_DATASOURCE_PASSWORD="123456"',
      '====================',
      '2026-11-16 15:49:35 ERROR TaskSetManager: Task 0 in stage 0.0 failed 4 times',
    ];

    const kept = dropTaskDefinitionEcho(lines);

    expect(kept).toHaveLength(1);
    expect(kept[0]).toContain('failed 4 times');
  });

  it('同类错误合并计数，并按次数降序', () => {
    const lines = [
      '2026-11-15 09:00:00 INFO start',
      '2026-11-15 09:01:00 ERROR java.lang.NullPointerException at a.b.C',
      '2026-11-15 09:02:00 ERROR java.lang.NullPointerException at a.b.C',
      '2026-11-15 09:03:00 ERROR java.sql.SQLException: timeout',
    ];
    const result = fingerprint(lines, { maxSignatures: 10, samplesPerSignature: 2 });
    expect(result.signatures[0].count).toBe(2);
    expect(result.signatures[0].exceptionClass).toBe('java.lang.NullPointerException');
    expect(result.version).toBe('sig-5');
  });
});

describe('command 预设的取证顺序', () => {
  it('严重级别优先：无级别前缀的异常头不会被高频 INFO 或几十条栈帧挤掉', () => {
    const noise = Array.from({ length: 50 }, (_, i) => `2026-11-15 09:00:00 INFO filler-${i % 3}`);
    const frames = Array.from({ length: 40 }, (_, i) => `\tat a.b.C.method${i}(C.java:${i + 1})`);
    const result = fingerprint([
      ...noise,
      ...frames,
      'java.lang.OutOfMemoryError: Java heap space',
      '26/11/16 07:49:15 ERROR CoarseGrainedExecutorBackend: RECEIVED SIGNAL TERM',
    ], { maxSignatures: 5 });

    expect(result.signatures[0].exceptionClass).toBe('java.lang.OutOfMemoryError');
    expect(result.signatures[0].level).toBe('ERROR');
    expect(result.signatures.some((item) => item.signature.startsWith('at '))).toBe(false);
  });

  it('异常指纹保留中部栈帧，能定位到 DirectTaskResult 结果序列化', () => {
    const stack = [
      'java.lang.OutOfMemoryError: Java heap space',
      '\tat java.base/java.nio.HeapByteBuffer.<init>(HeapByteBuffer.java:64)',
      '\tat java.base/java.nio.ByteBuffer.allocate(ByteBuffer.java:363)',
      '\tat org.apache.spark.serializer.SerializerHelper$.serializeToChunkedBuffer(SerializerHelper.scala:40)',
      '\tat org.apache.spark.util.io.ChunkedByteBufferOutputStream.write(ChunkedByteBufferOutputStream.scala:75)',
      '\tat org.apache.spark.util.io.ChunkedByteBuffer.writeExternal(ChunkedByteBuffer.scala:103)',
      '\tat org.apache.spark.scheduler.DirectTaskResult.writeExternal(TaskResult.scala:59)',
      '\tat java.base/java.io.ObjectOutputStream.writeObject0(ObjectOutputStream.java:1181)',
    ];
    const result = fingerprint(stack, { maxSignatures: 5, exceptionContextLines: 12 });

    const oom = result.signatures.find((item) => item.exceptionClass === 'java.lang.OutOfMemoryError')!;
    expect(oom.samples[0].context.join('\n')).toContain('DirectTaskResult.writeExternal');
  });

  it('tailLines 强制保留末尾原文，失败收尾行不会因 maxSignatures 被丢掉', () => {
    const noise = Array.from({ length: 80 }, (_, i) => `2026-11-15 09:00:00 INFO noise-${i}`);
    const tail = [
      '2026-11-16 15:49:35.703 INFO  -  -> ❌ [SparkException] Job aborted due to stage failure',
      '2026-11-16 15:49:36.785 INFO  - process has exited. exitStatusCode:0 ,processExitValue:0',
    ];
    const result = fingerprint([...noise, ...tail], { maxSignatures: 3, tailLines: 15 });

    expect(result.signatures[0].id).toBe('SIG-TAIL');
    expect(result.signatures[0].lastLine).toBe(82);
    expect(result.signatures[0].samples.map((item) => item.text).join('\n')).toContain('Job aborted');
    expect(result.signatures[0].samples.map((item) => item.text).join('\n')).toContain('exitStatusCode:0');
  });

  it('失败类命令要求日志优先', () => {
    for (const engine of ALL_ENGINES) {
      const text = readFile(path.join('command', `diag-${engine}-failed.md`));
      expect(text).toContain('日志优先');
      expect(text).toContain(`mode:"FAILED"`);
    }
  });

  it('变慢类命令要求指标优先', () => {
    for (const engine of ALL_ENGINES) {
      const text = readFile(path.join('command', `diag-${engine}-slow.md`));
      expect(text).toContain('指标优先');
      expect(text).toContain(`mode:"SLOW"`);
    }
  });
});

describe('能力视图分层', () => {
  const profile = ENGINE_PROFILES.spark;
  const channel = profile.channels.find((item) => item.id === 'spark-driver-log')!;
  const unavailable: Signal = {
    signal: channel.id,
    status: 'unavailable',
    code: 'NOT_CONFIGURED',
    reason: 'NOT_CONFIGURED: 未配置 local-disk 实例（配置键 telemetry.backends.local-disk[]）',
    requirements: ['配置 telemetry.backends.local-disk[].sources'],
  };
  const forbidden = /local-disk|local_disk|elasticsearch|telemetry\.backends|node-log-root|\bSHS\b|vm-local|PRIMARY_BACKEND|事件日志 zip|YARN 聚合|NM 本地|JMX|MetricCatalog|AdminClient|system\.(query_log|parts|errors)|audit_log|__internal_schema/i;

  it('agent 能力视图只有逻辑通道，不泄漏存储后端/配置键', () => {
    const brief = buildAgentCapability({
      runId: 'run-1',
      generatedAt: '2026-11-16T00:00:00Z',
      engine: 'spark',
      cluster: 'default',
      mode: 'FAILED',
      deployMode: 'client',
      profile,
      diagnosable: 'partial',
      metricsAvailable: true,
      availableEvidence: [],
      channels: [{ channel, signal: unavailable }],
      sharedChannels: [],
      catalogOk: true,
    });

    expect(JSON.stringify(brief)).not.toMatch(forbidden);
    expect(brief.channels[0].note).toBe('该证据通道当前不可用，按缺口处理');
    expect(brief.gaps.some((gap) => gap.signal === 'spark-driver-log')).toBe(true);
  });

  it('报告层从完整能力表补齐运维细节，agent 不需要看到配置键', () => {
    const full: CapabilityReport = {
      runId: 'run-1',
      generatedAt: '2026-11-16T00:00:00Z',
      degraded: false,
      engines: [{
        engine: 'spark',
        cluster: 'default',
        diagnosable: 'partial',
        signals: [unavailable],
        diagnosisTypes: [],
        limits: {},
        evidence: [],
        metricSemantics: [],
        sharedChannelIds: [],
      }],
    };
    const merged = mergeReportGaps(
      [{ signal: 'spark-driver-log', reason: '日志通道不可用', requirements: [], neededInterface: '需要 driver 文本日志通道' }],
      full,
      profile.gaps,
    );

    const gap = merged.find((item) => item.signal === 'spark-driver-log')!;
    expect(gap.reason).toBe('日志通道不可用');
    expect(gap.neededInterface).toBe('配置 telemetry.backends.local-disk[].sources');
    expect(gap.requirements).toContain('配置 telemetry.backends.local-disk[].sources');
    expect(merged.some((item) => item.signal === 'Spark UI SQL 执行计划')).toBe(true);

    const fallback = mergeReportGaps(
      [{ signal: 'metrics.shuffle', reason: '未采集', requirements: ['需要显式传 shuffle 族指标'] }],
      null,
      [],
    );
    expect(fallback[0].neededInterface).toBe('需要显式传 shuffle 族指标');
  });

  it('sanitizeAgentText 收敛后端措辞', () => {
    const text = sanitizeAgentText(
      '用 local-disk / ES 采集；配置 telemetry.backends.yarn[].node-log-root；SHS 的 /logs 返回事件日志 zip',
    );
    expect(text).not.toMatch(forbidden);
    expect(text).toContain('外部日志采集通道');
  });

  it('RESOURCE/CODE 结论缺少 recommendations 时 schema 拒绝', () => {
    const base = {
      runId: 'run-1',
      engine: 'spark',
      mode: 'FAILED',
      phase: '运行期',
      evidence: [],
      rejected: [],
      gaps: [],
      unknowns: [],
      createdAt: '2026-11-16T00:00:00Z',
    };
    const resource = {
      ...base,
      verdict: { category: 'RESOURCE', rootCause: 'OOM', confidence: 0.9, level: 'L1' },
      recommendations: [],
    };
    const resourceWithFix = {
      ...resource,
      recommendations: [{ action: '避免 collect' }],
    };
    const code = {
      ...base,
      verdict: { category: 'CODE', rootCause: 'NPE', confidence: 0.9, level: 'L1' },
      recommendations: [],
    };

    expect(FindingSchema.safeParse(resource).success).toBe(false);
    expect(FindingSchema.safeParse(code).success).toBe(false);
    expect(FindingSchema.safeParse(resourceWithFix).success).toBe(true);
  });

  it('报告目录按服务类型与作业标识分层', () => {
    expect(reportDir(root, { engine: 'spark', mode: 'FAILED', jobId: 'application_1_1' }))
      .toBe(path.join(root, 'spark', 'application_1_1'));
    expect(reportDir(root, { engine: 'flink', mode: 'SLOW', jobId: 'job-abc' }))
      .toBe(path.join(root, 'flink', 'job-abc'));
    expect(reportDir(root, { engine: 'doris', mode: 'FAILED', applicationId: 'application_2_2' }))
      .toBe(path.join(root, 'doris', 'application_2_2'));
    expect(reportDir(root, { engine: 'spark', mode: 'FAILED', taskName: 'SimulateTest' }))
      .toBe(path.join(root, 'spark', 'SimulateTest'));
    expect(reportDir(root, { engine: 'spark', mode: 'FAILED' }))
      .toBe(path.join(root, 'spark', '未命名任务'));
    expect(reportPath(root, { engine: 'spark', mode: 'FAILED', jobId: 'app/1' }))
      .toContain(path.join('spark', 'app_1'));
  });

  it('所有 agent/command prompt 不包含存储后端与配置键', () => {
    const files = [
      ...fs.readdirSync(path.join(KIT_ROOT, 'agent'))
        .filter((file) => file.endsWith('.md'))
        .map((file) => path.join('agent', file)),
      ...fs.readdirSync(path.join(KIT_ROOT, 'command'))
        .filter((file) => file.endsWith('.md'))
        .map((file) => path.join('command', file)),
    ];

    for (const file of files) {
      expect(readFile(file), file).not.toMatch(forbidden);
    }
  });

  it('所有引擎 agent 都声明通用归因方法与 recommendations 要求', () => {
    // 只校验引擎 agent；diag-upstream / diag-review 是流程型 subagent，
    // 不负责单引擎归因，因此不要求「归因方法 / 机制方案表」。
    const engineAgents = new Set(Object.values(ENGINE_AGENT).map((name) => `${name}.md`));
    const files = fs.readdirSync(path.join(KIT_ROOT, 'agent'))
      .filter((file) => engineAgents.has(file));

    expect(files.length).toBeGreaterThanOrEqual(8);
    for (const file of files) {
      const text = readFile(path.join('agent', file));
      expect(text, `${file} 缺少归因方法`).toContain('## 归因方法');
      expect(text, `${file} 缺少 recommendations 要求`).toContain('recommendations[]');
      expect(text, `${file} 缺少机制方案表`).toMatch(/### .*机制.*方案/);
    }
  });
});
