/**
 * 调度提交里「需要 JAR 的任务 / 资源路径 / 参数回填 / 编译流水线」的单测（纯逻辑 + fetch 桩）。
 *
 * 覆盖：
 * - SPARK / FLINK 与 SQL / SHELL / PYTHON 的 jar 分支判定（其余任务不被误当作需要 jar）；
 * - 资源中心目录、上传文件名、mainJar 完整路径；
 * - 编译参数里的框架分支（spark-app → spark、flink-app → flink）；
 * - prepareJarNode 的短路分支与完整链路（真实 controlFetch + 桩编译服务 + 桩 DS API）；
 * - OpenLineage 血缘注入（SPARK 专有，不随本次调整改变）。
 */
import { afterEach, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  applyAppName,
  applyJarParams,
  buildResourceDir,
  buildResourceFullName,
  buildUploadFileName,
  dirPathOf,
  dsProgramType,
  isJarTaskType,
  needsCompiledJar,
  parseTaskParams
} from '../src/browser/dataforge/schedule/jar-resource';
import { extractSourcePackage } from '../src/browser/dataforge/schedule/compile-client';
import { jarCompilePlan, prepareJarNode } from '../src/browser/dataforge/schedule/jar-pipeline';
import {
  applyLineageToOthers,
  buildOpenLineageArgs,
  extractLineageParams,
  shouldInjectLineage
} from '../src/browser/dataforge/schedule/lineage';
import { ScheduleFile, buildTaskNode } from '../src/browser/dataforge/schedule/task-node';
import { DolphinSchedulerApi } from '../src/browser/dataforge/types/dolphinscheduler';

const file = (relativePath: string, taskType: ScheduleFile['taskType'], ext: string): ScheduleFile => ({
  path: `/repo/${relativePath}`,
  relativePath,
  name: relativePath.split('/').pop()!,
  ext,
  size: 100,
  taskType
});

describe('哪些任务需要编译上传 JAR', () => {
  test('只有 SPARK / FLINK 属于 jar 任务类型', () => {
    assert.equal(isJarTaskType('SPARK'), true);
    assert.equal(isJarTaskType('FLINK'), true);
    assert.equal(isJarTaskType('SQL'), false);
    assert.equal(isJarTaskType('SHELL'), false);
    assert.equal(isJarTaskType('PYTHON'), false);
    assert.equal(isJarTaskType(undefined), false);
  });

  test('SPARK / FLINK 只编译 java/scala，其余任务类型一律不编译', () => {
    assert.equal(needsCompiledJar('SPARK', 'a.scala'), true);
    assert.equal(needsCompiledJar('SPARK', 'A.Java'), true);
    assert.equal(needsCompiledJar('SPARK', 'a.sql'), false);
    assert.equal(needsCompiledJar('SPARK', 'a.py'), false);
    assert.equal(needsCompiledJar('FLINK', 'a.java'), true);
    assert.equal(needsCompiledJar('FLINK', 'a.scala'), true);
    assert.equal(needsCompiledJar('FLINK', 'a.py'), false);
    assert.equal(needsCompiledJar('SQL', 'a.sql'), false);
    assert.equal(needsCompiledJar('SHELL', 'a.java'), false);
    assert.equal(needsCompiledJar('PYTHON', 'a.scala'), false);
    assert.equal(needsCompiledJar(undefined, 'a.scala'), false);
  });

  test('源码 package 提取（Java 分号与 Scala 无分号均支持）', () => {
    assert.equal(extractSourcePackage('package a.b.c;\npublic class X {}'), 'a.b.c');
    assert.equal(extractSourcePackage('package a.b\nobject X'), 'a.b');
    assert.equal(extractSourcePackage('public class X {}'), '');
  });
});

describe('资源中心目录 / 文件名 / mainJar 路径', () => {
  test('目录层级与上传文件名与原项目一致', () => {
    assert.equal(dirPathOf('/repo/test_project/olist/code/ods/SimulateTest.scala', '/repo'), 'test_project/olist/code/ods');
    assert.equal(dirPathOf('/repo/A.java', '/repo'), '');
    const date = new Date(2026, 10, 17, 9, 8, 7);
    assert.equal(buildUploadFileName('SimulateTest.scala', date), 'SimulateTest_20261117090807.jar');
    assert.equal(buildUploadFileName('noext', date), 'noext_20261117090807.jar');
  });

  test('mainJar 回填为 {baseDir}/{项目}/{目录}/{文件}', () => {
    const base = '/tmp/dolphinscheduler/default/resources';
    assert.equal(buildResourceDir('olist', 'test_project/olist/code/ods'), '/olist/test_project/olist/code/ods');
    assert.equal(buildResourceDir(undefined, 'a/b'), '/a/b');
    assert.equal(
      buildResourceFullName(base, 'olist', 'test_project/olist/code/ods', 'SimulateTest_1.jar'),
      '/tmp/dolphinscheduler/default/resources/olist/test_project/olist/code/ods/SimulateTest_1.jar'
    );
    assert.equal(buildResourceFullName('/base/', undefined, '', 'a.jar'), '/base/a.jar');
  });

  test('扩展名 → DS 程序类型', () => {
    assert.equal(dsProgramType('java'), 'JAVA');
    assert.equal(dsProgramType('scala'), 'SCALA');
    assert.equal(dsProgramType('py'), 'PYTHON');
    assert.equal(dsProgramType('sql'), 'SQL');
    assert.equal(dsProgramType('unknown'), 'SCALA');
  });
});

describe('编译参数：框架由所在 app 目录决定', () => {
  test('spark-app 源码走 spark 框架，flink-app 源码走 flink 框架', () => {
    const spark = jarCompilePlan(
      file('spark-app/src/main/scala/com/dataforge/ods/Job.scala', 'SPARK', 'scala'),
      'package com.dataforge.ods\nobject Job {}'
    );
    assert.equal(spark.codeType, 'scala');
    assert.equal(spark.packageName, 'com.dataforge.ods');
    assert.equal(spark.framework, 'spark');

    const flinkJava = jarCompilePlan(
      file('flink-app/src/main/java/com/dataforge/dwd/Job.java', 'FLINK', 'java'),
      'package com.dataforge.dwd;\npublic class Job {}'
    );
    assert.equal(flinkJava.codeType, 'java');
    assert.equal(flinkJava.packageName, 'com.dataforge.dwd');
    assert.equal(flinkJava.framework, 'flink');
  });

  test('不在 spark-app / flink-app 下时不强绑框架（交给编译服务按源码判断）', () => {
    const plan = jarCompilePlan(file('sqls/ods/Job.scala', 'SPARK', 'scala'), 'object Job {}');
    assert.equal(plan.framework, undefined);
    assert.equal(plan.codeType, 'scala');
  });
});

describe('节点参数回填', () => {
  test('buildTaskNode 生成 SPARK 节点：rawScript、programType、client 模式', () => {
    const node = buildTaskNode(
      {
        path: '/repo/test_project/olist/code/ods/SimulateTest.scala',
        relativePath: 'test_project/olist/code/ods/SimulateTest.scala',
        name: 'SimulateTest.scala',
        ext: 'scala',
        size: 100,
        taskType: 'SPARK'
      },
      '/*\n * @引擎: SPARK\n */\nobject SimulateTest {}\n',
      0,
      {
        workerGroup: 'default',
        environmentCode: -1,
        description: 'd'
      }
    );
    const params = JSON.parse(node.taskParams);
    assert.equal(node.taskType, 'SPARK');
    assert.equal(params.programType, 'SCALA');
    assert.equal(params.deployMode, 'client');
    assert.equal(params.master, '');
    assert.equal(params.namespace, undefined);
    assert.equal(params.yarnQueue, 'default');
    assert.equal(params.driverMemory, '512M');
    assert.match(params.rawScript, /object SimulateTest/);
    assert.ok(!params.rawScript.includes('@引擎'), '代码头不应进入脚本正文');
  });

  test('buildTaskNode 生成 FLINK 节点：沿用 FLINK 默认参数，等待 jar 回填', () => {
    const node = buildTaskNode(
      file('flink-app/src/main/java/com/dataforge/dwd/Job.java', 'FLINK', 'java'),
      'package com.dataforge.dwd;\npublic class Job {}',
      0,
      { workerGroup: 'default', environmentCode: -1, description: 'd' }
    );
    const params = JSON.parse(node.taskParams);
    assert.equal(node.taskType, 'FLINK');
    assert.equal(params.programType, 'JAVA');
    assert.equal(params.deployMode, 'cluster');
    assert.equal(params.mainJar, '');
    assert.match(params.rawScript, /public class Job/);
  });

  test('applyJarParams 写入 mainJar / mainClass / programType', () => {
    const json = applyJarParams(JSON.stringify({ rawScript: 'x' }), {
      resourcePath: '/tmp/dolphinscheduler/default/resources/olist/a/Hi_1.jar',
      ext: 'java',
      mainClass: 'demo.Hi'
    });
    const params = JSON.parse(json);
    assert.equal(params.mainJar, '/tmp/dolphinscheduler/default/resources/olist/a/Hi_1.jar');
    assert.equal(params.mainClass, 'demo.Hi');
    assert.equal(params.programType, 'JAVA');
    assert.equal(params.rawScript, 'x');
  });

  test('appName = 开发项目编码.最终工作流名.任务名', () => {
    const json = applyAppName(JSON.stringify({ mainJar: '/x.jar' }), {
      projectCode: 'test_project',
      workflowName: 'olist_code_ods_test',
      taskName: 'SimulateTest'
    });
    assert.equal(JSON.parse(json).appName, 'test_project.olist_code_ods_test.SimulateTest');
  });

  test('非法 taskParams 字符串回退为空对象后仍能回填', () => {
    assert.deepEqual(parseTaskParams('not-json'), {});
    assert.deepEqual(parseTaskParams(null), {});
    const parsed = JSON.parse(applyAppName('not-json', { workflowName: 'w', taskName: 't' }));
    assert.equal(parsed.appName, 'w.t');
  });
});

/**
 * 本地桩：替换 global fetch，模拟控制令牌下发与固定端口的编译服务，
 * 记录编译请求里的框架选择（compileJavaScala 的地址是固定的 127.0.0.1:4097）。
 */
const testWindow = { location: { protocol: 'http:', origin: 'http://127.0.0.1:4097', search: '' } };
(globalThis as unknown as { window: unknown }).window = testWindow;

const realFetch = globalThis.fetch;
const seenCompileRequests: Array<{ codeType?: string; framework?: string }> = [];

const installCompileFetchStub = (): void => {
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : String((input as { url?: string }).url ?? input);
    if (url.includes('/dataforge/control-token')) {
      return new Response(JSON.stringify({ token: 'test-token' }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    if (url.includes('/compile/java-scala')) {
      seenCompileRequests.push(JSON.parse(String(init?.body ?? '{}')));
      return new Response(
        JSON.stringify({
          ok: true,
          result: {
            success: true,
            jarPath: '/tmp/build/target/app.jar',
            output: 'BUILD SUCCESS',
            error: '',
            packageName: 'com.dataforge.ods',
            className: 'Job',
            mainClass: 'com.dataforge.ods.Job',
            buildDir: '/tmp/build',
            command: 'mvn package',
            sourceFiles: [],
            missing: []
          }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
};

afterEach(() => {
  globalThis.fetch = realFetch;
  seenCompileRequests.length = 0;
});

/** 记录资源中心调用的 DS API 桩 */
const dsApiStub = (calls: { dirs: string[]; uploads: Array<{ name: string; currentDir: string }> }) =>
  ({
    resource: {
      queryBaseDir: async () => ({ code: 0, msg: 'ok', data: '/base' }),
      createDir: async (input: { name: string }) => {
        calls.dirs.push(input.name);
        return { code: 0, msg: 'ok' };
      },
      upload: async (input: { name: string; currentDir: string }) => {
        calls.uploads.push({ name: input.name, currentDir: input.currentDir });
        return { code: 0, msg: 'ok' };
      }
    }
  }) as unknown as DolphinSchedulerApi;

const node = (taskType: ScheduleFile['taskType']) => ({
  code: 1,
  name: 'Job',
  taskType,
  taskParams: JSON.stringify({ rawScript: 'x' })
});

describe('prepareJarNode：框架分支与路径拼装', () => {
  test('非 jar 任务（SQL / SHELL / PYTHON）原样返回，不读 jar 也不调 DS API', async () => {
    const untouched = node('SQL');
    const result = await prepareJarNode({
      api: {} as DolphinSchedulerApi,
      readJarBytes: async () => {
        throw new Error('不应读取 jar');
      },
      node: untouched as never,
      file: file('sqls/ods/job.sql', 'SQL', 'sql'),
      content: 'select 1',
      projectRoot: '/repo',
      workflowName: 'wf'
    });
    assert.equal(result.node, untouched);
    assert.deepEqual(result.logs, []);
    assert.deepEqual(result.errors, []);
  });

  test('SPARK 任务但不是 java/scala 文件时同样短路', async () => {
    const untouched = node('SPARK');
    const result = await prepareJarNode({
      api: {} as DolphinSchedulerApi,
      readJarBytes: async () => {
        throw new Error('不应读取 jar');
      },
      node: untouched as never,
      file: file('spark-app/src/main/resources/job.sql', 'SPARK', 'sql'),
      content: 'select 1',
      projectRoot: '/repo',
      workflowName: 'wf'
    });
    assert.equal(result.node, untouched);
    assert.deepEqual(result.errors, []);
  });

  test('SPARK：编译 → 上传 → 回填 mainJar / programType / appName', async () => {
    installCompileFetchStub();
    const calls = { dirs: [] as string[], uploads: [] as Array<{ name: string; currentDir: string }> };
    const target = file('spark-app/src/main/scala/com/dataforge/ods/Job.scala', 'SPARK', 'scala');
    const result = await prepareJarNode({
      api: dsApiStub(calls),
      readJarBytes: async () => new Uint8Array([1, 2, 3]),
      node: node('SPARK') as never,
      file: target,
      content: 'package com.dataforge.ods\nobject Job {}',
      projectCode: 'olist',
      projectRoot: '/repo',
      workflowName: 'spark_wf_test'
    });

    assert.deepEqual(result.errors, []);
    assert.equal(seenCompileRequests.length, 1);
    assert.equal(seenCompileRequests[0].codeType, 'scala');
    assert.equal(seenCompileRequests[0].framework, 'spark');

    const dir = 'spark-app/src/main/scala/com/dataforge/ods';
    assert.deepEqual(calls.dirs, [`/olist/${dir}`]);
    assert.equal(calls.uploads.length, 1);
    assert.match(calls.uploads[0].name, /^Job_\d{14}\.jar$/);
    assert.equal(calls.uploads[0].currentDir, `/base/olist/${dir}`);

    const params = JSON.parse(result.node.taskParams);
    assert.match(params.mainJar, new RegExp(`^/base/olist/${dir}/Job_\\d{14}\\.jar$`));
    assert.equal(params.mainClass, 'com.dataforge.ods.Job');
    assert.equal(params.programType, 'SCALA');
    assert.equal(params.appName, 'olist.spark_wf_test.Job');
    assert.ok(result.logs.some(line => line.includes('JAR 已上传：/base/olist/')));
  });

  test('FLINK：同一链路，编译框架为 flink、程序类型按源码语言', async () => {
    installCompileFetchStub();
    const calls = { dirs: [] as string[], uploads: [] as Array<{ name: string; currentDir: string }> };
    const target = file('flink-app/src/main/java/com/dataforge/dwd/Job.java', 'FLINK', 'java');
    const result = await prepareJarNode({
      api: dsApiStub(calls),
      readJarBytes: async () => new Uint8Array([1]),
      node: node('FLINK') as never,
      file: target,
      content: 'package com.dataforge.dwd;\npublic class Job {}',
      projectCode: 'olist',
      projectRoot: '/repo',
      workflowName: 'flink_wf_test'
    });

    assert.deepEqual(result.errors, []);
    assert.equal(seenCompileRequests[0].codeType, 'java');
    assert.equal(seenCompileRequests[0].framework, 'flink');
    const params = JSON.parse(result.node.taskParams);
    assert.equal(params.programType, 'JAVA');
    assert.equal(params.appName, 'olist.flink_wf_test.Job');
    assert.match(params.mainJar, /^\/base\/olist\/flink-app\/src\/main\/java\/com\/dataforge\/dwd\/Job_\d{14}\.jar$/);
  });
});

describe('OpenLineage 血缘注入（SPARK 专有）', () => {
  test('仅生产环境注入（硬闸门）', () => {
    assert.equal(shouldInjectLineage('prod'), true);
    assert.equal(shouldInjectLineage('gray'), false);
    assert.equal(shouldInjectLineage('test'), false);
    assert.deepEqual(buildOpenLineageArgs({ env: 'test', projectCode: 'p' }), []);
    assert.deepEqual(buildOpenLineageArgs({ env: 'gray', projectCode: 'p' }), []);
  });

  test('生产环境参数包含 listener / transport / namespace', () => {
    const args = buildOpenLineageArgs({
      env: 'prod',
      projectCode: 'test_project',
      globalTransportUrl: 'http://marquez:5000'
    });
    assert.ok(args.includes('--conf spark.extraListeners=io.openlineage.spark.agent.OpenLineageSparkListener'));
    assert.ok(args.includes('--conf spark.openlineage.transport.type=http'));
    assert.ok(args.includes('--conf spark.openlineage.transport.url=http://marquez:5000'));
    assert.ok(args.includes('--conf spark.openlineage.namespace=test_project'));
  });

  test('文件级关闭 / 非 SPARK 任务不注入', () => {
    assert.deepEqual(
      buildOpenLineageArgs({
        env: 'prod',
        projectCode: 'p',
        fileLineage: { 'lineage.enabled': 'false' }
      }),
      []
    );
    assert.deepEqual(
      buildOpenLineageArgs({
        env: 'prod',
        projectCode: 'p',
        taskTypeSupportsLineage: false
      }),
      []
    );
  });

  test('文件级 transport/namespace 覆盖全局值', () => {
    const params = extractLineageParams([
      { key: 'lineage.transportUrl', value: 'http://file:5000' },
      { key: 'lineage.namespace', value: 'file-ns' },
      { key: 'other', value: 'x' }
    ]);
    const args = buildOpenLineageArgs({
      env: 'prod',
      projectCode: 'proj',
      globalTransportUrl: 'http://global:5000',
      fileLineage: params
    });
    assert.ok(args.includes('--conf spark.openlineage.transport.url=http://file:5000'));
    assert.ok(args.includes('--conf spark.openlineage.namespace=file-ns'));
  });

  test('others 追加不覆盖已有内容；空参数不改写', () => {
    const appended = JSON.parse(applyLineageToOthers(JSON.stringify({ others: '--jars /a.jar' }), ['--conf a=1', '--conf b=2']));
    assert.equal(appended.others, '--jars /a.jar --conf a=1 --conf b=2');

    const untouched = JSON.parse(applyLineageToOthers(JSON.stringify({ others: '' }), []));
    assert.equal(untouched.others, '');
  });
});
