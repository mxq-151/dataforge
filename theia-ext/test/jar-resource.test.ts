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
  dsProgramType,
  isJarTaskType,
  needsCompiledJar,
  parseTaskParams
} from '../src/browser/dataforge/schedule/jar-resource';
import { extractSourcePackage } from '../src/browser/dataforge/schedule/compile-client';
import { jarCompilePlan, prepareJarNode, prepareJarNodes } from '../src/browser/dataforge/schedule/jar-pipeline';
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
  test('上传文件名为 {项目编码}_{中段}_{环境}_{时间}.jar', () => {
    const date = new Date(2026, 10, 17, 9, 8, 7);
    assert.equal(
      buildUploadFileName({ projectCode: 'olist', scope: 'ods', env: 'test', date }),
      'olist_ods_test_20261117090807.jar'
    );
    // 中段为空（根目录代码）时不留空段
    assert.equal(buildUploadFileName({ projectCode: 'olist', scope: '', env: 'prod', date }), 'olist_prod_20261117090807.jar');
    assert.equal(buildUploadFileName({ scope: 'ods_daily', env: 'gray', date }), 'ods_daily_gray_20261117090807.jar');
    // 跨框架拆成多个 jar 时才加区分段
    assert.equal(
      buildUploadFileName({ projectCode: 'olist', scope: 'ods', env: 'test', date, suffix: 'spark' }),
      'olist_ods_spark_test_20261117090807.jar'
    );
  });

  test('mainJar 回填为 {baseDir}/{项目编码}/{中段}/{环境}/{文件}', () => {
    const base = '/tmp/dolphinscheduler/default/resources';
    assert.equal(buildResourceDir('olist', 'ods', 'test'), '/olist/ods/test');
    assert.equal(buildResourceDir(undefined, 'ods', 'prod'), '/ods/prod');
    // 中段为空（根目录代码）时只保留项目编码与环境，不产生空目录段
    assert.equal(buildResourceDir('olist', '', 'gray'), '/olist/gray');
    assert.equal(
      buildResourceFullName(base, 'olist', 'ods', 'test', 'SimulateTest_1.jar'),
      '/tmp/dolphinscheduler/default/resources/olist/ods/test/SimulateTest_1.jar'
    );
    assert.equal(buildResourceFullName('/base/', undefined, '', 'prod', 'a.jar'), '/base/prod/a.jar');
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

  test('连续 package：主类用拼接包名，命名中段只用第一条', () => {
    const plan = jarCompilePlan(
      file('spark-app/src/main/scala/com/dataforge/ods/send/Order.scala', 'SPARK', 'scala'),
      ['package com.dataforge.ods.send', '', 'package com.demo.producer', '', 'object Order {}'].join('\n')
    );
    assert.equal(plan.packageName, 'com.dataforge.ods.send.com.demo.producer');
    assert.equal(plan.firstPackageName, 'com.dataforge.ods.send');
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

  test('appName 与调度任务名完全一致（YARN 应用名 = 任务名）', () => {
    const json = applyAppName(JSON.stringify({ mainJar: '/x.jar' }), 'olist_ods_test_SimulateTest');
    assert.equal(JSON.parse(json).appName, 'olist_ods_test_SimulateTest');
  });

  test('非法 taskParams 字符串回退为空对象后仍能回填', () => {
    assert.deepEqual(parseTaskParams('not-json'), {});
    assert.deepEqual(parseTaskParams(null), {});
    const parsed = JSON.parse(applyAppName('not-json', 'olist_ods_test_t'));
    assert.equal(parsed.appName, 'olist_ods_test_t');
  });
});

/**
 * 本地桩：替换 global fetch，模拟控制令牌下发与固定端口的编译服务，
 * 记录编译请求里的框架选择（compileJavaScala 的地址是固定的 127.0.0.1:4097）。
 */
const testWindow = { location: { protocol: 'http:', origin: 'http://127.0.0.1:4097', search: '' } };
(globalThis as unknown as { window: unknown }).window = testWindow;

const realFetch = globalThis.fetch;
const seenCompileRequests: Array<{ codeType?: string; framework?: string; entryPaths?: string[]; packageType?: string }> = [];

/** 按请求里的入口返回 entries（与真实编译服务一致：每个入口一个 mainClass） */
const compileEntriesOf = (body: { entryPaths?: string[]; entryPath?: string; codeType?: string }) => {
  const paths = [...(body.entryPaths ?? []), ...(body.entryPath ? [body.entryPath] : [])];
  const codeType = body.codeType === 'java' ? 'java' : 'scala';
  return paths.map(entryPath => {
    const fileName = entryPath.split('/').pop() ?? `App.${codeType}`;
    const className = fileName.replace(/\.[^.]+$/, '');
    return {
      entryPath,
      fileName,
      codeType,
      packageName: 'com.dataforge.ods',
      className,
      mainClass: `com.dataforge.ods.${className}`
    };
  });
};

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
      const body = JSON.parse(String(init?.body ?? '{}'));
      seenCompileRequests.push(body);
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
            missing: [],
            entries: compileEntriesOf(body)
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

/** 节点桩：任务名用新口径（{项目编码}_{中段}_{环境}_{类名}），appName 应与之完全一致 */
const node = (taskType: ScheduleFile['taskType'], name = 'olist_ods_test_Job') => ({
  code: 1,
  name,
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
      deployEnv: 'test'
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
      deployEnv: 'test'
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
      deployEnv: 'test'
    });

    assert.deepEqual(result.errors, []);
    assert.equal(seenCompileRequests.length, 1);
    assert.equal(seenCompileRequests[0].codeType, 'scala');

    // 资源目录 = {项目编码}/{包名去 groupId}/{环境}，逐级创建
    const dir = 'olist/ods/test';
    assert.deepEqual(calls.dirs, ['olist', 'ods', 'test']);
    assert.equal(calls.uploads.length, 1);
    assert.match(calls.uploads[0].name, /^olist_ods_test_\d{14}\.jar$/);
    assert.equal(calls.uploads[0].currentDir, `/base/${dir}`);

    const params = JSON.parse(result.node.taskParams);
    assert.match(params.mainJar, new RegExp(`^/base/${dir}/olist_ods_test_\\d{14}\\.jar$`));
    assert.equal(params.mainClass, 'com.dataforge.ods.Job');
    assert.equal(params.programType, 'SCALA');
    assert.equal(params.appName, 'olist_ods_test_Job');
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
      deployEnv: 'prod'
    });

    assert.deepEqual(result.errors, []);
    assert.equal(seenCompileRequests[0].codeType, 'java');
    const params = JSON.parse(result.node.taskParams);
    assert.equal(params.programType, 'JAVA');
    assert.equal(params.appName, 'olist_ods_test_Job');
    // 包名 com.dataforge.dwd → 中段 dwd；环境 prod 进目录（逐级创建）
    assert.deepEqual(calls.dirs, ['olist', 'dwd', 'prod']);
    assert.equal(calls.uploads[0].currentDir, '/base/olist/dwd/prod');
    assert.match(params.mainJar, /^\/base\/olist\/dwd\/prod\/olist_dwd_prod_\d{14}\.jar$/);
  });

  test('批量：多个程序只编译一次、只上传一次，各节点共用 mainJar 但主类各自不同', async () => {
    installCompileFetchStub();
    const calls = { dirs: [] as string[], uploads: [] as Array<{ name: string; currentDir: string }> };
    const files = [
      file('spark-app/src/main/scala/com/dataforge/ods/JobA.scala', 'SPARK', 'scala'),
      file('spark-app/src/main/scala/com/dataforge/ods/JobB.scala', 'SPARK', 'scala'),
      file('spark-app/src/main/scala/com/dataforge/ods/JobC.scala', 'SPARK', 'scala')
    ];
    const nodes = [
      node('SPARK', 'olist_ods_test_JobA'),
      node('SPARK', 'olist_ods_test_JobB'),
      node('SPARK', 'olist_ods_test_JobC')
    ];

    const result = await prepareJarNodes({
      api: dsApiStub(calls),
      readJarBytes: async () => new Uint8Array([1, 2, 3]),
      nodes: files.map((entry, index) => ({
        node: nodes[index] as never,
        file: entry,
        content: `package com.dataforge.ods\nobject Job${String.fromCharCode(65 + index)} {}`
      })),
      projectCode: 'olist',
      projectRoot: '/repo',
      deployEnv: 'test'
    });

    assert.deepEqual(result.errors, []);
    // 一次编译请求带全部入口；一次上传；文件名按 {项目编码}_{中段}_{环境}_{时间}
    assert.equal(seenCompileRequests.length, 1);
    assert.deepEqual(seenCompileRequests[0].entryPaths, files.map(entry => entry.path));
    assert.equal(calls.uploads.length, 1);
    assert.match(calls.uploads[0].name, /^olist_ods_test_\d{14}\.jar$/);
    assert.equal(calls.uploads[0].currentDir, '/base/olist/ods/test');

    const params = result.nodes.map(item => JSON.parse(item.taskParams));
    assert.equal(params[0].mainJar, params[1].mainJar);
    assert.equal(params[1].mainJar, params[2].mainJar);
    assert.deepEqual(
      params.map(item => item.mainClass),
      ['com.dataforge.ods.JobA', 'com.dataforge.ods.JobB', 'com.dataforge.ods.JobC']
    );
    assert.deepEqual(
      params.map(item => item.appName),
      ['olist_ods_test_JobA', 'olist_ods_test_JobB', 'olist_ods_test_JobC']
    );
  });

  test('误留两条 package 时：命名中段取第一条（ods_send），不受第二条影响', async () => {
    installCompileFetchStub();
    const calls = { dirs: [] as string[], uploads: [] as Array<{ name: string; currentDir: string }> };
    const result = await prepareJarNode({
      api: dsApiStub(calls),
      readJarBytes: async () => new Uint8Array([1]),
      node: node('SPARK', 'olist_ods_send_test_Order') as never,
      file: file('spark-app/src/main/scala/com/dataforge/ods/send/Order.scala', 'SPARK', 'scala'),
      content: ['package com.dataforge.ods.send', '', 'package com.demo.producer', '', 'object Order {}'].join('\n'),
      projectCode: 'olist',
      projectRoot: '/repo',
      deployEnv: 'test'
    });

    assert.deepEqual(result.errors, []);
    // 资源目录 = {项目编码}/{第一条 package 去 groupId}/{环境}
    assert.deepEqual(calls.dirs, ['olist', 'ods_send', 'test']);
    assert.match(calls.uploads[0].name, /^olist_ods_send_test_\d{14}\.jar$/);
    assert.equal(calls.uploads[0].currentDir, '/base/olist/ods_send/test');
  });

  test('批量里不需要 jar 的节点保持原样且不参与编译', async () => {
    installCompileFetchStub();
    const calls = { dirs: [] as string[], uploads: [] as Array<{ name: string; currentDir: string }> };
    const sqlNode = node('SQL', 'olist_ods_test_Job');
    const result = await prepareJarNodes({
      api: dsApiStub(calls),
      readJarBytes: async () => new Uint8Array([1]),
      nodes: [
        { node: sqlNode as never, file: file('sqls/ods/job.sql', 'SQL', 'sql'), content: 'select 1' },
        {
          node: node('SPARK', 'olist_ods_test_JobA') as never,
          file: file('spark-app/src/main/scala/com/dataforge/ods/JobA.scala', 'SPARK', 'scala'),
          content: 'package com.dataforge.ods\nobject JobA {}'
        }
      ],
      projectCode: 'olist',
      projectRoot: '/repo',
      deployEnv: 'test'
    });

    assert.deepEqual(result.errors, []);
    assert.equal(result.nodes[0].taskParams, sqlNode.taskParams);
    assert.equal(seenCompileRequests.length, 1);
    assert.deepEqual(seenCompileRequests[0].entryPaths, ['/repo/spark-app/src/main/scala/com/dataforge/ods/JobA.scala']);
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
