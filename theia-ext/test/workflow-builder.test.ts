/**
 * 批量提交调度的纯逻辑单元测试。
 *
 * 覆盖：任务节点生成（SQL / PYTHON / SHELL）、同名去重、代码头 @依赖 连边、
 * 跨项目 DEPENDENT 节点、未解析依赖、环检测、请求体组装、校验闸门与失败结果映射。
 * 所有断言都基于真实函数返回，不 mock 内部实现。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { DSDataSource, ExecutionType } from '../src/browser/dataforge/types/dolphinscheduler';
import { ScheduleFile } from '../src/browser/dataforge/schedule/task-node';
import {
  ValidationInput,
  buildScheduleGraph,
  buildSubmitResults,
  buildWorkflowPayload,
  collectValidationErrors,
  formatDsError
} from '../src/browser/dataforge/schedule/workflow-builder';

const header = (dependency: string): string => `/*\n * @备注: 测试\n * @依赖: ${dependency}\n * @引擎: PYTHON\n */\n`;

const file = (relativePath: string, taskType: ScheduleFile['taskType'] = 'PYTHON', ext = 'py'): ScheduleFile => ({
  path: `/repo/${relativePath}`,
  relativePath,
  name: relativePath.split('/').pop()!,
  ext,
  size: 100,
  taskType
});

const datasource: DSDataSource = {
  id: 7,
  name: 'dw',
  type: 'MYSQL',
  host: '127.0.0.1',
  port: 3306,
  database: 'dw',
  userName: 'root',
  connectionParams: '',
  note: '',
  other: {}
};

/** 默认测试环境 test：任务名里的环境段由它决定 */
const graphOptions = (files: ScheduleFile[], contents: Map<string, string>) => ({
  selectedFiles: files,
  contents,
  datasource,
  workerGroup: 'default',
  environmentCode: -1,
  description: '测试工作流',
  deployEnv: 'test' as const,
  codeBase: 1000
});

describe('任务节点与本地依赖', () => {
  test('每个文件生成一个节点，代码头 @依赖 在同文件夹内连边', async () => {
    const a = file('jobs/a.py');
    const b = file('jobs/b.py');
    const contents = new Map([
      [a.path, header('无') + 'print("a")'],
      [b.path, header('a') + 'print("b")']
    ]);
    const graph = await buildScheduleGraph(graphOptions([a, b], contents));

    assert.equal(graph.nodes.length, 2);
    // 任务名 = {项目编码}_{中段}_{环境}_{类名}；此处无项目编码，中段取代码区外目录 jobs
    assert.deepEqual(
      graph.nodes.map(node => node.name),
      ['jobs_test_a', 'jobs_test_b']
    );
    assert.equal(graph.edges.length, 1);
    assert.equal(graph.edges[0].sourceCode, graph.nodes[0].code);
    assert.equal(graph.edges[0].targetCode, graph.nodes[1].code);
    assert.deepEqual(graph.preview[1].dependencies, ['a']);
    assert.deepEqual(graph.preview[0].dependencies, []);
    assert.equal(graph.cycle, null);
  });

  test('同一目录下末段同名的文件自动去重为 name、name_2', async () => {
    const f1 = file('jobs/job.py');
    const f2 = file('jobs/job.sql', 'SQL', 'sql');
    const contents = new Map([
      [f1.path, header('无') + 'print(1)'],
      [f2.path, 'select 1']
    ]);
    const graph = await buildScheduleGraph(graphOptions([f1, f2], contents));
    assert.deepEqual(
      graph.nodes.map(node => node.name),
      ['jobs_test_job', 'jobs_test_job_2']
    );
    assert.equal(graph.taskNameByPath.get(f2.path), 'jobs_test_job_2');
    assert.equal(graph.taskNameByRelativePath.get('jobs/job.sql'), 'jobs_test_job_2');
  });

  test('任务名 = {项目编码}_{中段}_{环境}_{类名}（Java 取包名去 groupId，SQL 取所在目录）', async () => {
    const java = file('spark-app/src/main/scala/com/dataforge/ods/OrderLoad.scala', 'SPARK', 'scala');
    const sql = file('sqls/ods/daily/ods_trade_order_load_d.sql', 'SQL', 'sql');
    const contents = new Map([
      [java.path, 'package com.dataforge.ods\nobject OrderLoad {}\n'],
      [sql.path, 'select 1']
    ]);
    const graph = await buildScheduleGraph({ ...graphOptions([java, sql], contents), projectCode: 'olist' });
    assert.deepEqual(
      graph.nodes.map(node => node.name),
      ['olist_ods_test_OrderLoad', 'olist_ods_daily_test_ods_trade_order_load_d']
    );
  });

  test('@依赖 为 {项目编码}.{作业名}（环境无关）时按作业名匹配同批任务', async () => {
    const dwd = file('sql/hive/olist_dwd/dwd_order.sql', 'SQL', 'sql');
    const dws = file('sql/hive/olist_dws/dws_order.sql', 'SQL', 'sql');
    const contents = new Map([
      [dwd.path, header('无') + 'select 1'],
      [dws.path, header('olist.dwd_order') + 'select 1']
    ]);
    const graph = await buildScheduleGraph({ ...graphOptions([dwd, dws], contents), projectCode: 'olist' });
    assert.equal(graph.edges.length, 1);
    assert.equal(graph.edges[0].sourceCode, graph.nodes[0].code);
    assert.equal(graph.edges[0].targetCode, graph.nodes[1].code);
    assert.deepEqual(graph.preview[1].dependencies, ['dwd_order']);
    assert.equal(graph.unresolved.length, 0);
  });

  test('同文件夹内缺失的依赖进入未解析清单', async () => {
    const a = file('jobs/a.py');
    const contents = new Map([[a.path, header('not_exists') + 'print(1)']]);
    const graph = await buildScheduleGraph(graphOptions([a], contents));
    assert.equal(graph.edges.length, 0);
    assert.deepEqual(graph.preview[0].unresolved, ['not_exists']);
    assert.equal(graph.unresolved.length, 1);
    assert.match(graph.unresolved[0].reason, /同文件夹内没有同名任务文件/);
  });

  test('@程序参数 未映射变量输出提示（dt/hr 映射内置时间变量不提示）', async () => {
    const sql = file('sql/hive/olist_dwd/dwd_order.sql', 'SQL', 'sql');
    const content = [
      '/*',
      ' * @备注: 测试',
      ' * @引擎: hive',
      ' * @依赖: 无',
      ' * @程序参数: --dt ${dt} --env ${env}',
      ' * @数据源: 无',
      ' */',
      'SELECT 1;'
    ].join('\n');
    const graph = await buildScheduleGraph(graphOptions([sql], new Map([[sql.path, content]])));
    assert.equal(graph.programArgWarnings.length, 1);
    assert.equal(graph.programArgWarnings[0].from, graph.nodes[0].name);
    assert.equal(graph.programArgWarnings[0].label, '${env}');
    assert.match(graph.programArgWarnings[0].reason, /人工对齐/);
    assert.equal(graph.unresolved.length, 0);
  });

  test('双向依赖被检测为环，且不做分层布局', async () => {
    const a = file('jobs/a.py');
    const b = file('jobs/b.py');
    const contents = new Map([
      [a.path, header('b') + 'print(1)'],
      [b.path, header('a') + 'print(2)']
    ]);
    const graph = await buildScheduleGraph(graphOptions([a, b], contents));
    assert.equal(graph.edges.length, 2);
    assert.ok(graph.cycle && graph.cycle.length >= 2);
    assert.deepEqual(new Set(graph.cycle), new Set(['jobs_test_a', 'jobs_test_b']));
  });

  test('有依赖时按依赖分层：前置节点 x 小于后继节点 x', async () => {
    const a = file('jobs/a.py');
    const b = file('jobs/b.py');
    const contents = new Map([
      [a.path, header('无') + 'print(1)'],
      [b.path, header('a') + 'print(2)']
    ]);
    const graph = await buildScheduleGraph(graphOptions([a, b], contents));
    assert.ok(graph.nodes[0].x < graph.nodes[1].x, `期望 a.x < b.x，实际 ${graph.nodes[0].x} / ${graph.nodes[1].x}`);
  });
});

describe('跨项目依赖（DEPENDENT 节点）', () => {
  const resolved = {
    projectCode: 2,
    definitionCode: 200,
    taskCode: 300,
    taskName: 'upstream',
    label: 'other.wf.upstream'
  };

  test('解析成功时生成 前置依赖_ 节点并连边', async () => {
    const a = file('jobs/a.py');
    const contents = new Map([[a.path, header('other.upstream') + 'print(1)']]);
    const graph = await buildScheduleGraph({
      ...graphOptions([a], contents),
      projectName: 'current',
      projectCode: '1',
      externalResolver: { resolve: async dep => (dep.taskName === 'upstream' ? resolved : undefined) }
    });

    assert.equal(graph.nodes.length, 2);
    const depNode = graph.nodes.find(node => node.taskType === 'DEPENDENT');
    assert.ok(depNode);
    assert.equal(depNode!.name, '前置依赖_1_jobs_test_a');
    assert.equal(graph.edges.length, 1);
    assert.equal(graph.edges[0].sourceCode, depNode!.code);
    assert.equal(graph.edges[0].targetCode, graph.nodes[0].code);
    assert.deepEqual(graph.preview[0].dependencies, ['other.wf.upstream']);
    assert.equal(graph.unresolved.length, 0);

    const params = JSON.parse(depNode!.taskParams);
    assert.equal(params.dependence.relation, 'AND');
    assert.equal(params.dependence.dependTaskList[0].dependItemList[0].projectCode, 2);
    assert.equal(params.dependence.dependTaskList[0].dependItemList[0].definitionCode, 200);
    assert.equal(params.dependence.dependTaskList[0].dependItemList[0].depTaskCode, 300);
  });

  test('解析器返回空时按未解析处理', async () => {
    const a = file('jobs/a.py');
    const contents = new Map([[a.path, header('other.upstream') + 'print(1)']]);
    const graph = await buildScheduleGraph({
      ...graphOptions([a], contents),
      projectName: 'current',
      externalResolver: { resolve: async () => undefined }
    });
    assert.equal(graph.nodes.length, 1);
    assert.equal(graph.unresolved.length, 1);
    assert.match(graph.unresolved[0].reason, /未找到同名任务/);
    assert.deepEqual(graph.preview[0].unresolved, ['other.upstream']);
  });

  test('未提供解析器时不伪造节点，原因说明未配置 API', async () => {
    const a = file('jobs/a.py');
    const contents = new Map([[a.path, header('other.upstream') + 'print(1)']]);
    const graph = await buildScheduleGraph({
      ...graphOptions([a], contents),
      projectName: 'current'
    });
    assert.equal(graph.nodes.length, 1);
    assert.match(graph.unresolved[0].reason, /未配置调度 API/);
  });

  test('同项目跨工作流依赖（本地未命中）通过调度任务索引解析为 DEPENDENT 节点', async () => {
    const a = file('jobs/a.py');
    const contents = new Map([[a.path, header('current.upstream') + 'print(1)']]);
    const graph = await buildScheduleGraph({
      ...graphOptions([a], contents),
      projectName: 'current',
      projectCode: 'current',
      externalResolver: { resolve: async dep => (dep.taskName === 'upstream' ? resolved : undefined) }
    });
    assert.equal(graph.nodes.length, 2);
    assert.ok(graph.nodes.some(node => node.taskType === 'DEPENDENT'));
    assert.equal(graph.edges.length, 1);
    assert.equal(graph.unresolved.length, 0);
  });

  test('当前项目名一致时按本地依赖处理，不生成 DEPENDENT 节点', async () => {
    const a = file('jobs/a.py');
    const b = file('jobs/b.py');
    const contents = new Map([
      [a.path, header('无') + 'print(1)'],
      [b.path, header('current.a') + 'print(2)']
    ]);
    const graph = await buildScheduleGraph({
      ...graphOptions([a, b], contents),
      projectName: 'current',
      externalResolver: { resolve: async () => resolved }
    });
    assert.equal(graph.nodes.length, 2);
    assert.equal(graph.edges.length, 1);
  });
});

describe('任务类型与请求体', () => {
  test('PYTHON 节点使用 rawScript 且剥离代码头', async () => {
    const a = file('jobs/a.py');
    const contents = new Map([[a.path, header('无') + 'print(1)']]);
    const graph = await buildScheduleGraph(graphOptions([a], contents));
    const params = JSON.parse(graph.nodes[0].taskParams);
    assert.equal(graph.nodes[0].taskType, 'PYTHON');
    assert.equal(params.rawScript, 'print(1)');
    assert.equal(graph.nodes[0].description, '测试工作流');
  });

  test('SHELL 节点使用 rawScript', async () => {
    const a = file('jobs/a.sh', 'SHELL', 'sh');
    const contents = new Map([[a.path, '#!/bin/bash\necho hi\n']]);
    const graph = await buildScheduleGraph(graphOptions([a], contents));
    const params = JSON.parse(graph.nodes[0].taskParams);
    assert.equal(graph.nodes[0].taskType, 'SHELL');
    assert.match(params.rawScript, /echo hi/);
  });

  test('SQL 节点写入数据源、SQL 正文与 sqlType', async () => {
    const a = file('jobs/a.sql', 'SQL', 'sql');
    const contents = new Map([[a.path, 'insert overwrite table ods_x_prod.t select 1']]);
    const graph = await buildScheduleGraph(graphOptions([a], contents));
    const params = JSON.parse(graph.nodes[0].taskParams);
    assert.equal(graph.nodes[0].taskType, 'SQL');
    assert.equal(params.datasource, 7);
    assert.equal(params.type, 'MYSQL');
    assert.equal(params.sqlType, '1');
    assert.match(params.sql, /insert overwrite table ods_x_prod\.t/);
  });

  test('SQL 文件缺少数据源时明确报错', async () => {
    const a = file('jobs/a.sql', 'SQL', 'sql');
    const contents = new Map([[a.path, 'select 1']]);
    await assert.rejects(
      () => buildScheduleGraph({ ...graphOptions([a], contents), datasource: undefined }),
      /需要选择 DolphinScheduler 数据源/
    );
  });

  test('buildWorkflowPayload 组装 createWithTasks 字段', async () => {
    const a = file('jobs/a.py');
    const contents = new Map([[a.path, header('无') + 'print(1)']]);
    const graph = await buildScheduleGraph(graphOptions([a], contents));
    const payload = buildWorkflowPayload({
      name: 'wf_test',
      description: '描述',
      executionType: ExecutionType.SERIAL_WAIT,
      timeoutFlag: false,
      timeoutMinutes: 60,
      globalParams: [{ key: 'day', direct: 'IN', type: 'VARCHAR', value: '20260101' }],
      graph
    });
    assert.equal(payload.name, 'wf_test');
    assert.equal(payload.description, '描述');
    assert.equal(payload.executionType, ExecutionType.SERIAL_WAIT);
    assert.equal(payload.timeout, 0);
    assert.equal(payload.globalParams.length, 1);
    assert.equal(payload.nodes, graph.nodes);
    assert.equal(payload.edges, graph.edges);

    const timed = buildWorkflowPayload({
      name: 'wf',
      description: '',
      executionType: ExecutionType.PARALLEL,
      timeoutFlag: true,
      timeoutMinutes: 30,
      globalParams: [],
      graph
    });
    assert.equal(timed.timeout, 30);
  });
});

describe('提交前校验', () => {
  const py = file('jobs/a.py');
  const validContents = new Map([[py.path, header('无') + 'print(1)']]);

  const base = (): ValidationInput => ({
    canSubmitSchedule: true,
    canSubmitProd: true,
    deployEnv: 'test',
    configError: undefined,
    hasApi: true,
    submittableCount: 1,
    selectedFiles: [py],
    loading: false,
    selectedProjectCode: 1,
    baseWorkflowName: 'wf',
    workflowName: 'wf_test',
    timeoutFlag: false,
    timeoutMinutes: 60,
    globalParams: [],
    needDatasource: true,
    datasourceCount: 1,
    datasourceId: 5,
    contents: new Map(validContents)
  });

  test('合法输入无错误', () => {
    assert.deepEqual(collectValidationErrors(base()), []);
  });

  test('角色闸门：无提交权限 / 生产环境非运维', () => {
    const denied = collectValidationErrors({ ...base(), canSubmitSchedule: false });
    assert.equal(denied.length, 1);
    assert.match(denied[0], /当前角色无权提交调度/);

    const prodDenied = collectValidationErrors({ ...base(), deployEnv: 'prod', canSubmitProd: false });
    assert.match(prodDenied.join('\n'), /生产环境提交调度仅「运维工程师」可发起/);
  });

  test('配置、项目、名称、超时与全局参数校验', () => {
    const errors = collectValidationErrors({
      ...base(),
      configError: '未配置 Token',
      loading: true,
      selectedProjectCode: undefined,
      baseWorkflowName: '  ',
      workflowName: 'x'.repeat(201),
      timeoutFlag: true,
      timeoutMinutes: 0,
      globalParams: [{ key: '', direct: 'IN', type: 'VARCHAR', value: '' }]
    }).join('\n');
    assert.match(errors, /未配置 Token/);
    assert.match(errors, /正在加载 DolphinScheduler 项目信息/);
    assert.match(errors, /请选择目标调度项目/);
    assert.match(errors, /工作流名称不能为空/);
    assert.match(errors, /工作流名称不能超过 200 个字符/);
    assert.match(errors, /超时时间必须为正整数/);
    assert.match(errors, /全局参数的参数名不能为空/);
  });

  test('没有勾选文件 / 没有可提交文件', () => {
    const errors = collectValidationErrors({ ...base(), submittableCount: 0, selectedFiles: [] }).join('\n');
    assert.match(errors, /没有可提交调度的代码文件/);
    assert.match(errors, /\.java \/ \.scala/);
    assert.match(errors, /请至少勾选一个待提交文件/);
  });

  test('SQL 文件的数据源闸门（列表为空 / 未选择）', () => {
    const empty = collectValidationErrors({ ...base(), datasourceCount: 0, datasourceId: undefined }).join('\n');
    assert.match(empty, /调度系统中暂无数据源/);

    const missing = collectValidationErrors({ ...base(), datasourceId: undefined }).join('\n');
    assert.match(missing, /勾选的 SQL 文件需要选择数据源/);
  });

  test('内容为空 / 只有代码头 / 未读取到内容', () => {
    const emptyContent = collectValidationErrors({
      ...base(),
      contents: new Map([[py.path, '   ']])
    }).join('\n');
    assert.match(emptyContent, /内容为空/);

    const headerOnly = collectValidationErrors({
      ...base(),
      contents: new Map([[py.path, header('无')]])
    }).join('\n');
    assert.match(headerOnly, /没有可执行内容/);

    const missing = collectValidationErrors({ ...base(), contents: new Map() }).join('\n');
    assert.match(missing, /读取失败：没有读到文件内容/);
  });

  test('生产环境库闸门：非生产库被拦截，生产库放行', () => {
    const violation = collectValidationErrors({
      ...base(),
      deployEnv: 'prod',
      contents: new Map([[py.path, 'insert overwrite table ods_x_test.t select 1']])
    }).join('\n');
    assert.match(violation, /非生产库「ods_x_test」/);

    const allowed = collectValidationErrors({
      ...base(),
      deployEnv: 'prod',
      contents: new Map([[py.path, 'insert overwrite table ods_x_prod.t select 1']])
    });
    assert.deepEqual(allowed, []);
  });
});

describe('提交结果映射（真实失败响应）', () => {
  const files = [file('jobs/a.py'), file('jobs/b.py')];
  const taskNames = new Map([
    ['jobs/a.py', 'a'],
    ['jobs/b.py', 'b_2']
  ]);

  test('DS 10001 响应原样进入失败结果，不伪装成功', () => {
    const message = formatDsError({ code: 10001, msg: 'request parameter {0} is not valid' });
    assert.equal(message, 'code=10001，msg=request parameter {0} is not valid');

    const results = buildSubmitResults(files, 'failed', `工作流创建失败：${message}`, taskNames);
    assert.equal(results.length, 2);
    for (const result of results) {
      assert.equal(result.state, 'failed');
      assert.match(result.message, /code=10001/);
      assert.match(result.message, /request parameter \{0\} is not valid/);
    }
    assert.deepEqual(
      results.map(item => item.taskName),
      ['a', 'b_2']
    );
  });

  test('成功结果带工作流名与 code；缺任务名时退回文件名', () => {
    const results = buildSubmitResults(files, 'success', '已加入工作流 wf_test（code=123）');
    assert.deepEqual(
      results.map(item => item.taskName),
      ['a', 'b']
    );
    assert.ok(results.every(item => item.state === 'success'));
    assert.ok(results.every(item => item.message.includes('wf_test') && item.message.includes('123')));
  });

  test('msg 为空时明确显示 (空)', () => {
    assert.equal(formatDsError({ code: 500 }), 'code=500，msg=(空)');
  });
});
