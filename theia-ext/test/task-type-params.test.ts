/**
 * 任务参数配置与「校验」回填的单测（纯逻辑）。
 *
 * 覆盖：各类型默认值、未知类型无配置、编译产物（mainClass/mainJar）合并规则、
 * 非法 taskParams 不影响表单值。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  TASK_TYPE_PARAMS_CONFIG,
  defaultTaskTypeParams,
  mergeCompiledJarParams,
  taskTypeParamsConfigOf
} from '../src/browser/dataforge/schedule/task-type-params';

describe('任务类型参数配置', () => {
  test('SPARK / FLINK / SQL 都有配置，未知类型返回 undefined', () => {
    assert.equal(taskTypeParamsConfigOf('SPARK')?.label, 'Spark 配置');
    assert.equal(taskTypeParamsConfigOf('FLINK')?.label, 'Flink 配置');
    assert.equal(taskTypeParamsConfigOf('SQL')?.label, 'SQL 配置');
    assert.equal(taskTypeParamsConfigOf('HTTP'), undefined);
  });

  test('默认值按配置生成（SQL 数据源类型 / Spark 部署模式）', () => {
    assert.equal(defaultTaskTypeParams('SQL').type, 'MYSQL');
    assert.equal(defaultTaskTypeParams('SQL').displayRows, 10);
    assert.equal(defaultTaskTypeParams('SPARK').deployMode, 'cluster');
    assert.equal(defaultTaskTypeParams('SPARK').appName, undefined);
  });

  test('SPARK 配置里包含 主Class / 主Jar包 / 应用名称 三项', () => {
    const keys = (TASK_TYPE_PARAMS_CONFIG.SPARK?.params ?? []).map(param => param.key);
    assert.ok(keys.includes('mainClass'));
    assert.ok(keys.includes('mainJar'));
    assert.ok(keys.includes('appName'));
  });
});

describe('编译产物回填表单', () => {
  const base = { mainClass: '', mainJar: '', deployMode: 'cluster' };

  test('mainClass / mainJar 有值时覆盖表单值', () => {
    const taskParams = JSON.stringify({ mainClass: 'com.dataforge.ods.SimulateTest', mainJar: '/base/p/B_20260101.jar' });
    assert.deepEqual(mergeCompiledJarParams(base, taskParams), {
      mainClass: 'com.dataforge.ods.SimulateTest',
      mainJar: '/base/p/B_20260101.jar',
      deployMode: 'cluster'
    });
  });

  test('字段为空 / 非字符串时保留原值（不把表单清空）', () => {
    const taskParams = JSON.stringify({ mainClass: '', mainJar: null });
    assert.deepEqual(mergeCompiledJarParams(base, taskParams), base);
  });

  test('非法 taskParams 原样返回，不抛异常', () => {
    assert.deepEqual(mergeCompiledJarParams(base, 'not-json'), base);
    assert.deepEqual(mergeCompiledJarParams(base, null), base);
    assert.deepEqual(mergeCompiledJarParams(base, [1, 2]), base);
  });
});
