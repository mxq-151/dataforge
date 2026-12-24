/**
 * code-agent 对齐：代码头生成（无 @数仓 / Python 行注释）与 sql/ 目录调度闸门。
 */
import { test, describe } from 'node:test';
import * as assert from 'node:assert/strict';
import { generateFileHeader, parseFileHeader } from '../src/browser/dataforge/utils/fileHeader';
import { classifyScheduleFile } from '../src/browser/dataforge/schedule/gate';
import { scheduleScopeOf } from '../src/browser/dataforge/schedule/name-rules';
import { detectSqlType, buildTaskNode, stripFileHeader } from '../src/browser/dataforge/schedule/task-node';
import { programArgsToLocalParams, programArgsToMainArgs } from '../src/browser/dataforge/utils/programArgs';

describe('代码头生成 v2（去除 @数仓）', () => {
  test('SQL 块注释头 5 字段且顺序固定，无 @数仓', () => {
    const header = generateFileHeader('sql/hive/dwd/dwd_order.sql');
    assert.ok(header.startsWith('/*'));
    assert.ok(header.endsWith('*/'));
    const fields = ['@备注', '@引擎', '@依赖', '@程序参数', '@数据源'].map((field) => header.indexOf(field));
    assert.ok(fields.every((index) => index >= 0));
    assert.deepEqual([...fields].sort((a, b) => a - b), fields);
    assert.equal(header.includes('@数仓'), false);
  });

  test('Python 使用 # 行注释头，不生成非法块注释', () => {
    const header = generateFileHeader('python/olist/dwd/job.py');
    assert.ok(header.startsWith('# @备注:'));
    assert.equal(header.includes('/*'), false);
    assert.equal(header.includes('@数仓'), false);
    const parsed = parseFileHeader(header);
    assert.equal(parsed?.style, 'line');
  });

  test('旧文件 @数仓 字段解析时被忽略', () => {
    const parsed = parseFileHeader('/*\n * @备注: x\n * @数仓: old\n * @引擎: hive\n */');
    assert.equal(parsed?.style, 'block');
    assert.equal(parsed?.remark, 'x');
    assert.equal(parsed?.engine, 'hive');
    assert.equal(Object.hasOwn(parsed ?? {}, 'warehouse'), false);
  });
});

describe('sql/ 目录调度闸门与命名', () => {
  test('sql/<engine>/<layer>/ 可提交，命名中段取 engine + layer', () => {
    const file = {
      path: '/p/sql/hive/dwd/dwd_order.sql',
      relativePath: 'sql/hive/dwd/dwd_order.sql',
      name: 'dwd_order.sql',
      ext: 'sql',
      size: 1
    };
    assert.equal(classifyScheduleFile(file).taskType, 'SQL');
    assert.equal(scheduleScopeOf({ dirPath: 'sql/hive/dwd' }), 'hive_dwd');
  });

  test('sql/<engine>/quality/<layer>_*.sql 可提交（按文件名推导层）', () => {
    const file = {
      path: '/p/sql/hive/quality/dwd_order.sql',
      relativePath: 'sql/hive/quality/dwd_order.sql',
      name: 'dwd_order.sql',
      ext: 'sql',
      size: 1
    };
    assert.equal(classifyScheduleFile(file).taskType, 'SQL');
    assert.equal(scheduleScopeOf({ dirPath: 'sql/hive/quality' }), 'hive_quality');
    const bad = { ...file, name: 'order.sql', path: '/p/sql/hive/quality/order.sql', relativePath: 'sql/hive/quality/order.sql' };
    assert.equal(classifyScheduleFile(bad).taskType, undefined);
  });

  test('包名分层与路径分层不一致时拦截', () => {
    const result = classifyScheduleFile({
      path: '/p/spark-app/src/main/java/com/dataforge/ods/job/Job.java',
      relativePath: 'spark-app/src/main/java/com/dataforge/dwd/job/Job.java',
      name: 'Job.java',
      ext: 'java',
      size: 1,
      code: 'package com.dataforge.ods.job;\npublic class Job {}\n'
    });
    assert.equal(result.taskType, undefined);
    assert.match(result.reason ?? '', /包名分层（ods）与路径分层目录（dwd）不一致/);
  });

  test('代码头 @引擎 与落位目录不一致时拦截', () => {
    const code = [
      '/*',
      ' * @备注: 目标表 dwd_olist_prod.dwd_order：明细',
      ' * @引擎: spark',
      ' * @依赖: 无',
      ' * @程序参数: --dt ${dt}',
      ' * @数据源: olist_hive_prod',
      ' */',
      'SELECT 1;'
    ].join('\n');
    const sql = classifyScheduleFile({
      path: '/p/sql/hive/dwd/dwd_order.sql',
      relativePath: 'sql/hive/dwd/dwd_order.sql',
      name: 'dwd_order.sql',
      ext: 'sql',
      size: 1,
      code
    });
    assert.equal(sql.taskType, undefined);
    assert.match(sql.reason ?? '', /@引擎=spark 与落位目录\/工程（期望 hive）不一致/);
  });
});

describe('@程序参数 消费与代码头剥离', () => {
  test('@程序参数 映射为 localParams / mainArgs', () => {
    assert.deepEqual(programArgsToLocalParams('--dt ${dt} --env prod'), [
      { prop: 'dt', direct: 'IN', type: 'VARCHAR', value: '$[yyyyMMdd]' }
    ]);
    assert.equal(programArgsToMainArgs('--dt ${dt} --env prod'), '--dt $[yyyyMMdd] --env prod');
  });

  test('Spark 任务 @程序参数 写入 mainArgs（内置时间变量映射）', () => {
    const content = [
      '/*',
      ' * @备注: 目标表 dws_olist_prod.dws_order：汇总',
      ' * @引擎: spark',
      ' * @依赖: 无',
      ' * @程序参数: --dt ${dt}',
      ' * @数据源: 无',
      ' */',
      'package com.dataforge.dws.olist.job',
      'object OrderJob { def main(args: Array[String]): Unit = {} }'
    ].join('\n');
    const node = buildTaskNode(
      { path: '/p/spark-app/src/main/scala/com/dataforge/dws/olist/job/OrderJob.scala', relativePath: 'spark-app/src/main/scala/com/dataforge/dws/olist/job/OrderJob.scala', name: 'OrderJob.scala', ext: 'scala', size: 1, taskType: 'SPARK' },
      content,
      0,
      { workerGroup: 'default', environmentCode: -1, description: '', name: 't' }
    );
    const params = JSON.parse(node.taskParams) as { mainArgs?: string };
    assert.equal(params.mainArgs, '--dt $[yyyyMMdd]');
  });

  test('剥离块代码头与 VDS 锚点后，质检 SELECT 判定为查询（sqlType=0）', () => {
    const content = [
      '/*',
      ' * @备注: 目标表 dwd_olist_prod.dwd_order：质检',
      ' * @引擎: hive',
      ' * @依赖: 无',
      ' * @程序参数: --dt ${dt}',
      ' * @数据源: olist_hive_prod',
      ' */',
      '-- @segment header',
      '-- @publish: 12',
      '-- @note: 质检',
      '-- @segment params',
      '-- 参数区：与代码头 @程序参数 对齐',
      '-- @segment main',
      '-- @quality: qr_amt_nn type=NOT_NULL',
      "SELECT COUNT(*) AS abnormal_cnt FROM dwd_order WHERE dt = '${dt}' AND (pay_amt IS NULL OR TRIM(pay_amt) = '');"
    ].join('\n');
    const body = stripFileHeader(content);
    assert.ok(body.startsWith('SELECT COUNT(*)'));
    assert.equal(detectSqlType(body), '0');

    const node = buildTaskNode(
      { path: '/p/sql/hive/quality/dwd_order.sql', relativePath: 'sql/hive/quality/dwd_order.sql', name: 'dwd_order.sql', ext: 'sql', size: 1, taskType: 'SQL' },
      content,
      0,
      { datasource: { id: 2, code: 400002, name: 'olist_hive_prod', type: 'HIVE' }, workerGroup: 'default', environmentCode: -1, description: '', name: 't' }
    );
    const params = JSON.parse(node.taskParams) as { sqlType?: string; localParams?: Array<{ prop: string; value: string }> };
    assert.equal(params.sqlType, '0');
    assert.deepEqual(params.localParams, [{ prop: 'dt', direct: 'IN', type: 'VARCHAR', value: '$[yyyyMMdd]' }]);
  });
});
