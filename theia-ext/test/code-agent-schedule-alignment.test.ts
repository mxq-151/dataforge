/**
 * code-agent 对齐：代码头生成（无 @数仓 / Python 行注释）与 sql/ 目录调度闸门。
 */
import { test, describe } from 'node:test';
import * as assert from 'node:assert/strict';
import { generateFileHeader, parseFileHeader } from '../src/browser/dataforge/utils/fileHeader';
import { classifyScheduleFile } from '../src/browser/dataforge/schedule/gate';
import { classifyCodePath } from '../src/browser/dataforge/services/projectLayout';
import { scheduleScopeOf } from '../src/browser/dataforge/schedule/name-rules';
import { detectSqlType, buildTaskNode, stripFileHeader } from '../src/browser/dataforge/schedule/task-node';
import { programArgsToLocalParams, programArgsToMainArgs, unresolvedProgramVariables } from '../src/browser/dataforge/utils/programArgs';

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

  test('代码头空值哨兵「无」解析归一为空串（@数据源 不当作真实数据源名）', () => {
    const parsed = parseFileHeader([
      '/*',
      ' * @备注: 目标表 dwd_olist_prod.dwd_order：明细',
      ' * @引擎: spark',
      ' * @依赖: 无',
      ' * @程序参数: 无',
      ' * @数据源: 无',
      ' */'
    ].join('\n'));
    assert.equal(parsed?.dataSource, '');
    assert.equal(parsed?.dependency, '');
    assert.equal(parsed?.programArgs, '');
    assert.equal(parsed?.engine, 'spark');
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
  test('sql/<engine>/<db>/ 可提交，命名中段取 engine + db', () => {
    const file = {
      path: '/p/sql/hive/olist_dwd/dwd_order.sql',
      relativePath: 'sql/hive/olist_dwd/dwd_order.sql',
      name: 'dwd_order.sql',
      ext: 'sql',
      size: 1
    };
    assert.equal(classifyScheduleFile(file).taskType, 'SQL');
    assert.equal(scheduleScopeOf({ dirPath: 'sql/hive/olist_dwd' }), 'hive_olist_dwd');
    // 旧式 sql/<engine>/<layer>/ 不再兼容，不可提交
    const legacy = { ...file, path: '/p/sql/hive/dwd/dwd_order.sql', relativePath: 'sql/hive/dwd/dwd_order.sql' };
    const rejected = classifyScheduleFile(legacy);
    assert.equal(rejected.taskType, undefined);
    assert.match(rejected.reason ?? '', /缺少数仓分层目录/);
  });

  test('sql/<engine>/<业务>_quality/<ruleCode>.sql 可提交（规则编码命名无分层前缀；带层前缀仍按前缀推导层）', () => {
    // 规范命名：质检 SQL 文件名=规则编码（无分层前缀），质检目录本身即合法代码区
    const ruleCodeNamed = {
      path: '/p/sql/spark/olist_quality/qol_order_row_count_mom.sql',
      relativePath: 'sql/spark/olist_quality/qol_order_row_count_mom.sql',
      name: 'qol_order_row_count_mom.sql',
      ext: 'sql',
      size: 1
    };
    const classified = classifyScheduleFile(ruleCodeNamed);
    assert.equal(classified.taskType, 'SQL');
    const decision = classifyCodePath(ruleCodeNamed.relativePath);
    assert.equal(decision.submittable, true);
    assert.equal(decision.layer, undefined);
    assert.equal(scheduleScopeOf({ dirPath: 'sql/hive/olist_quality' }), 'hive_olist_quality');
    // 文件名带分层前缀时仍按前缀推导分层
    const layered = {
      ...ruleCodeNamed,
      path: '/p/sql/hive/olist_quality/dwd_order.sql',
      relativePath: 'sql/hive/olist_quality/dwd_order.sql',
      name: 'dwd_order.sql'
    };
    assert.equal(classifyScheduleFile(layered).taskType, 'SQL');
    assert.equal(classifyCodePath(layered.relativePath).layer, 'dwd');
    // 旧式 quality 目录不再兼容
    const oldDir = { ...ruleCodeNamed, path: '/p/sql/hive/quality/dwd_order.sql', relativePath: 'sql/hive/quality/dwd_order.sql' };
    assert.equal(classifyScheduleFile(oldDir).taskType, undefined);
  });

  test('包名与源码目录不一致时拦截（同分层不同子包）', () => {
    const result = classifyScheduleFile({
      path: '/p/spark-app/src/main/java/com/dataforge/dwd/olist/job/Job.java',
      relativePath: 'spark-app/src/main/java/com/dataforge/dwd/olist/job/Job.java',
      name: 'Job.java',
      ext: 'java',
      size: 1,
      code: 'package com.dataforge.dwd.other.job;\npublic class Job {}\n'
    });
    assert.equal(result.taskType, undefined);
    assert.match(result.reason ?? '', /包名（com\.dataforge\.dwd\.other\.job）与源码目录（com\.dataforge\.dwd\.olist\.job）不一致/);
  });

  test('spark-app / flink-app 的 @引擎 必须与工程一致，非法枚举被拦截', () => {
    const header = (engine: string) => [
      '/*',
      ' * @备注: 目标表 dwd_olist_prod.dwd_order：明细',
      ` * @引擎: ${engine}`,
      ' * @依赖: 无',
      ' * @程序参数: --dt ${dt}',
      ' * @数据源: 无',
      ' */'
    ].join('\n');
    const spark = classifyScheduleFile({
      path: '/p/spark-app/src/main/java/com/dataforge/dwd/olist/job/Job.java',
      relativePath: 'spark-app/src/main/java/com/dataforge/dwd/olist/job/Job.java',
      name: 'Job.java',
      ext: 'java',
      size: 1,
      code: `${header('flink')}\npackage com.dataforge.dwd.olist.job;`
    });
    assert.equal(spark.taskType, undefined);
    assert.match(spark.reason ?? '', /@引擎=flink 与落位目录\/工程（期望 spark）不一致/);

    const flink = classifyScheduleFile({
      path: '/p/flink-app/src/main/scala/com/dataforge/dwd/olist/job/Job.scala',
      relativePath: 'flink-app/src/main/scala/com/dataforge/dwd/olist/job/Job.scala',
      name: 'Job.scala',
      ext: 'scala',
      size: 1,
      code: `${header('spark')}\npackage com.dataforge.dwd.olist.job`
    });
    assert.equal(flink.taskType, undefined);
    assert.match(flink.reason ?? '', /@引擎=spark 与落位目录\/工程（期望 flink）不一致/);

    const illegal = classifyScheduleFile({
      path: '/p/spark-app/src/main/scala/com/dataforge/dwd/olist/job/Job.scala',
      relativePath: 'spark-app/src/main/scala/com/dataforge/dwd/olist/job/Job.scala',
      name: 'Job.scala',
      ext: 'scala',
      size: 1,
      code: `${header('oracle')}\npackage com.dataforge.dwd.olist.job`
    });
    assert.equal(illegal.taskType, undefined);
    assert.match(illegal.reason ?? '', /@引擎=oracle 非法/);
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

  test('SQL 路径层、文件名层前缀、@entity 表名层前缀与 @layer 不一致时拦截', () => {
    const sql = (layer: string, entity: string) => [
      '-- @segment header',
      '-- @publish: 1',
      `-- @entity: ${entity}`,
      `-- @layer: ${layer}`,
      'SELECT 1;'
    ].join('\n');
    const base = {
      path: '/p/sql/hive/olist_dwd/dwd_order.sql',
      relativePath: 'sql/hive/olist_dwd/dwd_order.sql',
      name: 'dwd_order.sql',
      ext: 'sql',
      size: 1
    };
    assert.equal(classifyScheduleFile(base).taskType, 'SQL');
    assert.equal(classifyScheduleFile({ ...base, code: sql('dwd', 'olist_dwd.dwd_order') }).taskType, 'SQL');

    const pathDbMismatch = classifyScheduleFile({ ...base, path: '/p/sql/hive/olist_ods/dwd_order.sql', relativePath: 'sql/hive/olist_ods/dwd_order.sql', code: sql('dwd', 'olist_dwd.dwd_order') });
    assert.equal(pathDbMismatch.taskType, undefined);
    assert.match(pathDbMismatch.reason ?? '', /SQL 路径库目录（olist_ods）与 @entity 数据库（olist_dwd）不一致/);

    const layerMismatch = classifyScheduleFile({ ...base, code: sql('dws', 'olist_dwd.dwd_order') });
    assert.equal(layerMismatch.taskType, undefined);
    assert.match(layerMismatch.reason ?? '', /@layer（dws）与路径分层（dwd）不一致/);

    const entityMismatch = classifyScheduleFile({ ...base, code: sql('dwd', 'olist_dwd.dws_order') });
    assert.equal(entityMismatch.taskType, undefined);
    assert.match(entityMismatch.reason ?? '', /@entity 表名层前缀（dws）与路径分层（dwd）不一致/);

    const fileMismatch = classifyScheduleFile({
      ...base,
      path: '/p/sql/hive/olist_dwd/dws_order.sql',
      relativePath: 'sql/hive/olist_dwd/dws_order.sql',
      name: 'dws_order.sql',
      code: sql('dwd', 'olist_dwd.dwd_order')
    });
    assert.equal(fileMismatch.taskType, undefined);
    assert.match(fileMismatch.reason ?? '', /文件名层前缀（dws）与路径分层（dwd）不一致/);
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
      path: '/p/sql/hive/olist_dwd/dwd_order.sql',
      relativePath: 'sql/hive/olist_dwd/dwd_order.sql',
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
  test('@程序参数 映射为 localParams / mainArgs，并列出未映射变量', () => {
    assert.deepEqual(programArgsToLocalParams('--dt ${dt} --env prod'), [
      { prop: 'dt', direct: 'IN', type: 'VARCHAR', value: '$[yyyyMMdd]' }
    ]);
    assert.equal(programArgsToMainArgs('--dt ${dt} --env prod'), '--dt $[yyyyMMdd] --env prod');
    assert.deepEqual(unresolvedProgramVariables('--dt ${dt} --env ${env} --hr ${hr}'), ['env']);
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
      { path: '/p/sql/hive/olist_quality/dwd_order.sql', relativePath: 'sql/hive/olist_quality/dwd_order.sql', name: 'dwd_order.sql', ext: 'sql', size: 1, taskType: 'SQL' },
      content,
      0,
      { datasource: { id: 2, code: 400002, name: 'olist_hive_prod', type: 'HIVE' }, workerGroup: 'default', environmentCode: -1, description: '', name: 't' }
    );
    const params = JSON.parse(node.taskParams) as { sqlType?: string; localParams?: Array<{ prop: string; value: string }> };
    assert.equal(params.sqlType, '0');
    assert.deepEqual(params.localParams, [{ prop: 'dt', direct: 'IN', type: 'VARCHAR', value: '$[yyyyMMdd]' }]);
  });

  test('CTE（WITH）包装的 INSERT/UPDATE/DELETE 判定为非查询（sqlType=1）', () => {
    assert.equal(
      detectSqlType("WITH s AS (SELECT 1 AS a)\nINSERT OVERWRITE TABLE dwd_x PARTITION (dt = '20260101') SELECT a FROM s;"),
      '1'
    );
    assert.equal(detectSqlType('WITH s AS (SELECT 1) UPDATE dwd_x SET a = 1 WHERE b IN (SELECT 1)'), '1');
    assert.equal(detectSqlType('WITH s AS (SELECT 1) DELETE FROM dwd_x WHERE EXISTS (SELECT 1)'), '1');
    // 查询语句与注释/字符串内关键字不能误判
    assert.equal(detectSqlType("-- note\n/* block */\nWITH s AS (SELECT 1) SELECT * FROM s;"), '0');
    assert.equal(detectSqlType("INSERT INTO t SELECT 'WITH insert' AS note FROM x"), '1');
    assert.equal(detectSqlType('SELECT 1'), '0');
    assert.equal(detectSqlType('DESC dwd_x'), '0');
  });
});
