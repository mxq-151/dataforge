/**
 * 提交调度「文件闸门 / 命名 / 血缘参数」的纯逻辑单测。
 *
 * 覆盖：
 * - schedule/gate.ts classifyScheduleFile：扩展名、目录闸门、java/scala 包名规则、
 *   spark-app / flink-app → SPARK / FLINK 的判定；
 * - schedule/name-rules.ts 工作流名 / 任务名（中段、环境段、末段）的拼接规则；
 * - schedule/lineage.ts 在 jar-resource.test.ts 之外未覆盖的边界（缺省 transport / namespace、
 *   非法 taskParams、空参数）。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { SUPPORTED_EXT_REASON, classifyScheduleFile } from '../src/browser/dataforge/schedule/gate';
import {
  composeTaskName,
  composeWorkflowBaseName,
  dirNameOf,
  leafNameOf,
  scheduleScopeOf
} from '../src/browser/dataforge/schedule/name-rules';
import { applyLineageToOthers, buildOpenLineageArgs, extractLineageParams } from '../src/browser/dataforge/schedule/lineage';
import { GATE_REASON, PACKAGE_RULE_HINT } from '../src/browser/dataforge/services/projectLayout';

const file = (relativePath: string, ext?: string, code?: string) => ({
  path: `/repo/${relativePath}`,
  relativePath,
  name: relativePath.split('/').pop()!,
  ext: ext ?? relativePath.split('.').pop()!,
  size: 42,
  code
});

describe('classifyScheduleFile：扩展名闸门', () => {
  test('非支持扩展名给出统一提示，且无 taskType', () => {
    const result = classifyScheduleFile(file('docs/readme.md'));
    assert.equal(result.taskType, undefined);
    assert.equal(result.reason, SUPPORTED_EXT_REASON);
    assert.equal(result.path, '/repo/docs/readme.md');
    assert.equal(result.name, 'readme.md');
    assert.equal(result.size, 42);
  });

  test('空扩展名同样被拦截', () => {
    const result = classifyScheduleFile({ ...file('scripts/run'), ext: '' });
    assert.equal(result.taskType, undefined);
    assert.equal(result.reason, SUPPORTED_EXT_REASON);
  });

  test('支持 sql / py / sh / bash 映射到对应任务类型', () => {
    assert.equal(classifyScheduleFile(file('sqls/ods/a.sql')).taskType, 'SQL');
    assert.equal(classifyScheduleFile(file('python/olist/dwd/a.py')).taskType, 'PYTHON');
    assert.equal(classifyScheduleFile(file('sqls/ods/run.sh')).taskType, 'SHELL');
    assert.equal(classifyScheduleFile(file('sqls/ods/run.bash')).taskType, 'SHELL');
  });
});

describe('classifyScheduleFile：目录 / 分层闸门', () => {
  test('不在代码区（docs/、根目录）时原因说明可提交目录', () => {
    const docs = classifyScheduleFile(file('docs/a.sql'));
    assert.equal(docs.taskType, undefined);
    assert.equal(docs.reason, GATE_REASON.outsideArea);

    const root = classifyScheduleFile(file('a.sql'));
    assert.equal(root.reason, GATE_REASON.outsideArea);
  });

  test('代码区但缺数仓分层目录时被拦截', () => {
    const result = classifyScheduleFile(file('sqls/a.sql'));
    assert.equal(result.taskType, undefined);
    assert.equal(result.reason, GATE_REASON.noLayer);
  });

  test('python 虚拟环境目录被拦截，python/<env>/<layer>/ 放行', () => {
    const venv = classifyScheduleFile(file('python/olist/venv/lib/a.py'));
    assert.equal(venv.taskType, undefined);
    assert.equal(venv.reason, GATE_REASON.venv);

    const env = classifyScheduleFile(file('python/olist/a.py'));
    assert.equal(env.taskType, undefined);
    assert.equal(env.reason, GATE_REASON.venv);

    assert.equal(classifyScheduleFile(file('python/olist/ads/a.py')).taskType, 'PYTHON');
  });

  test('深层嵌套目录只要含分层目录即可提交', () => {
    assert.equal(classifyScheduleFile(file('sqls/ods/daily/x.sql')).taskType, 'SQL');
    assert.equal(classifyScheduleFile(file('python/test/dws/hourly/x.py')).taskType, 'PYTHON');
  });
});

describe('classifyScheduleFile：java / scala 框架与包名', () => {
  const sparkJava = 'spark-app/src/main/java/com/dataforge/ods/job/A.java';
  const flinkScala = 'flink-app/src/main/scala/com/dataforge/dws/job/B.scala';

  test('spark-app → SPARK；flink-app → FLINK', () => {
    const spark = classifyScheduleFile(file(sparkJava, 'java', 'package com.dataforge.ods.job;\nclass A {}'));
    assert.equal(spark.taskType, 'SPARK');
    assert.equal(spark.reason, undefined);

    const flink = classifyScheduleFile(file(flinkScala, 'scala', 'package com.dataforge.dws.job\nobject B {}'));
    assert.equal(flink.taskType, 'FLINK');
  });

  test('未提供源码正文时不做包名校验（由编译阶段兜底）', () => {
    const result = classifyScheduleFile(file(sparkJava, 'java'));
    assert.equal(result.taskType, 'SPARK');
  });

  test('包名不符合规则时被拦截并说明实际包名', () => {
    const result = classifyScheduleFile(file(sparkJava, 'java', 'package com.example.job;\nclass A {}'));
    assert.equal(result.taskType, undefined);
    assert.equal(result.reason, `包名不符合规则：com.example.job（${PACKAGE_RULE_HINT}）`);
  });

  test('缺少 package 声明时被拦截', () => {
    const result = classifyScheduleFile(file(sparkJava, 'java', 'public class A {}'));
    assert.equal(result.taskType, undefined);
    assert.equal(result.reason, `缺少 package 声明（${PACKAGE_RULE_HINT}）`);
  });

  test('包名第三段不是数仓分层（如 com.dataforge.job）被拦截', () => {
    const result = classifyScheduleFile(file(sparkJava, 'java', 'package com.dataforge.job;\nclass A {}'));
    assert.equal(result.taskType, undefined);
    assert.match(result.reason!, /^包名不符合规则：com\.dataforge\.job/);
  });
});

describe('名称中段：scheduleScopeOf', () => {
  test('Java/Scala 取 package 去掉 groupId，子包用下划线连接', () => {
    assert.equal(scheduleScopeOf({ packageName: 'com.dataforge.ods' }), 'ods');
    assert.equal(scheduleScopeOf({ packageName: 'com.dataforge.ods.spark' }), 'ods_spark');
  });

  test('SQL 取 sqls/ 之后的目录，Python 取 python/ 之后的包', () => {
    assert.equal(scheduleScopeOf({ dirPath: 'sqls/ods' }), 'ods');
    assert.equal(scheduleScopeOf({ dirPath: 'sqls/ods/daily' }), 'ods_daily');
    assert.equal(scheduleScopeOf({ dirPath: 'python/olist/ods' }), 'olist_ods');
  });

  test('spark-app / flink-app 目录去掉 src/main/{java,scala} 与 groupId 目录段', () => {
    assert.equal(scheduleScopeOf({ dirPath: 'spark-app/src/main/scala/com/dataforge/ods' }), 'ods');
    assert.equal(scheduleScopeOf({ dirPath: 'flink-app/src/main/java/com/dataforge/dws/job' }), 'dws_job');
    assert.equal(scheduleScopeOf({ dirPath: 'spark-app/src/main/scala/com/dataforge' }), '');
  });

  test('代码区之外的目录按项目相对目录连接，根目录为空', () => {
    assert.equal(scheduleScopeOf({ dirPath: 'jobs' }), 'jobs');
    assert.equal(scheduleScopeOf({ dirPath: 'a/b c' }), 'a_b_c');
    assert.equal(scheduleScopeOf({ dirPath: '' }), '');
  });
});

describe('工作流名 / 任务名拼接', () => {
  test('工作流名 = {项目编码}_{中段}，环境由调用方作为后缀拼上', () => {
    assert.equal(composeWorkflowBaseName({ projectCode: 'olist', scope: 'ods' }), 'olist_ods');
    assert.equal(composeWorkflowBaseName({ projectCode: 'olist', scope: 'ods_daily' }), 'olist_ods_daily');
    assert.equal(composeWorkflowBaseName({ scope: 'ods' }), 'ods');
    assert.equal(composeWorkflowBaseName({ projectCode: 'olist' }), 'olist');
  });

  test('任务名 = {项目编码}_{中段}_{环境}_{类名|sql 文件名}', () => {
    assert.equal(
      composeTaskName({ projectCode: 'olist', scope: 'ods', env: 'test', leaf: 'OrderLoad' }),
      'olist_ods_test_OrderLoad'
    );
    assert.equal(
      composeTaskName({ projectCode: 'olist', scope: 'ods_daily', env: 'prod', leaf: 'ods_trade_order_load_d' }),
      'olist_ods_daily_prod_ods_trade_order_load_d'
    );
  });

  test('缺项目编码时省略该段，不产生前导下划线', () => {
    assert.equal(composeTaskName({ scope: 'ods', env: 'gray', leaf: 'OrderLoad' }), 'ods_gray_OrderLoad');
  });

  test('各段单独清洗，不因末段点号被截断', () => {
    assert.equal(composeTaskName({ projectCode: 'my proj', scope: 'ods.v2', env: 'test', leaf: 'my job' }), 'my_proj_ods_v2_test_my_job');
  });

  test('文件名取末段：去扩展名并清洗非法字符', () => {
    assert.equal(leafNameOf('SimulateTest.scala'), 'SimulateTest');
    assert.equal(leafNameOf('my job.v2.py'), 'my_job_v2');
    assert.equal(leafNameOf('noext'), 'noext');
    assert.equal(leafNameOf('作业一.sql'), '作业一');
  });

  test('目录部分：文件路径取所在目录，无目录返回空串', () => {
    assert.equal(dirNameOf('sqls/ods/daily/a.sql'), 'sqls/ods/daily');
    assert.equal(dirNameOf('A.py'), '');
  });
});

describe('lineage 边界（补充 jar-resource.test.ts 未覆盖部分）', () => {
  test('缺省 transportUrl / namespace 时只返回 listener 与 transport.type', () => {
    assert.deepEqual(buildOpenLineageArgs({ env: 'prod' }), [
      '--conf spark.extraListeners=io.openlineage.spark.agent.OpenLineageSparkListener',
      '--conf spark.openlineage.transport.type=http'
    ]);
  });

  test('extractLineageParams 对 null / undefined / 空数组返回空对象', () => {
    assert.deepEqual(extractLineageParams(null), {});
    assert.deepEqual(extractLineageParams(undefined), {});
    assert.deepEqual(extractLineageParams([]), {});
  });

  test('extractLineageParams 忽略空 key 与非 lineage 前缀', () => {
    const params = extractLineageParams([
      { key: '', value: 'x' },
      { key: 'other', value: 'y' },
      { key: 'lineage.enabled', value: 'true' }
    ]);
    assert.deepEqual(params, { 'lineage.enabled': 'true' });
  });

  test('applyLineageToOthers 对非法 taskParams 回退为空对象', () => {
    assert.deepEqual(JSON.parse(applyLineageToOthers('not-json', [])), {});
    assert.deepEqual(JSON.parse(applyLineageToOthers(undefined, [])), {});
    assert.deepEqual(JSON.parse(applyLineageToOthers([1, 2], [])), {});
    assert.deepEqual(JSON.parse(applyLineageToOthers('{"a":1}', [])), { a: 1 });
  });

  test('applyLineageToOthers 把已有 others 的换行折叠为空格再追加', () => {
    const merged = JSON.parse(applyLineageToOthers(JSON.stringify({ others: '--jars /a.jar\r\n--name x' }), ['--conf a=1']));
    assert.equal(merged.others, '--jars /a.jar --name x --conf a=1');
  });

  test('applyLineageToOthers 无 others 时直接写入参数', () => {
    const merged = JSON.parse(applyLineageToOthers(JSON.stringify({ rawScript: 'x' }), ['--conf a=1', '--conf b=2']));
    assert.equal(merged.others, '--conf a=1 --conf b=2');
    assert.equal(merged.rawScript, 'x');
  });
});
