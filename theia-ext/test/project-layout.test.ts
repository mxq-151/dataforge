/**
 * 目录结构、提交闸门、包名规则、venv 排除、脚手架的单测。
 * 断言的是真实规则函数，不做界面模拟。
 */
import { test, describe } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  PROJECT_LAYOUT_DIRS,
  GATE_REASON,
  buildFrameworkOf,
  classifyCodePath,
  detectLayer,
  isValidDataForgePackage,
  layerOfPackage,
  firstPackageOf,
  normalizeRelativePath,
  packageOfSource,
  shouldSkipDirectory
} from '../src/browser/dataforge/services/projectLayout';
import { classifyScheduleFile } from '../src/browser/dataforge/schedule/gate';
import { buildAppPom, ensureProjectLayout, repairLegacyFlinkPom, ScaffoldFs } from '../src/browser/dataforge/services/projectScaffold';

describe('目录结构与分层识别', () => {
  test('新结构目录清单包含各代码区与环境区，且不再有旧的 src/main', () => {
    for (const dir of [
      'docs',
      'ddls/hive',
      'ddls/doris',
      'spark-app/src/main/java',
      'flink-app/src/main/scala',
      'sqls/ods',
      'sqls/dwd',
      'sqls/dws',
      'sqls/dim',
      'sqls/ads',
      'python/olist/dim',
      'python/olist/ads',
      'python/test'
    ]) {
      assert.ok((PROJECT_LAYOUT_DIRS as readonly string[]).includes(dir), `缺少目录 ${dir}`);
    }
    assert.ok(
      !(PROJECT_LAYOUT_DIRS as readonly string[]).some(dir => dir === 'src/main/java' || dir.startsWith('src/')),
      '不应再创建旧结构 src/'
    );
    // ddls 按引擎（hive/doris）组织，不按数仓分层
    assert.ok(!(PROJECT_LAYOUT_DIRS as readonly string[]).some(dir => dir.startsWith('ddls/ads')), 'ddls 不按分层建目录');
  });

  test('Windows 分隔符与大小写：sqls\\DWD\\x.sql 识别为 dwd', () => {
    assert.equal(normalizeRelativePath('sqls\\DWD\\x.sql'), 'sqls/DWD/x.sql');
    assert.equal(detectLayer('sqls\\DWD\\x.sql')?.layer, 'dwd');
  });

  test('分层目录嵌套更深仍能识别', () => {
    assert.deepEqual(detectLayer('sqls/ods/daily/2026/x.sql'), { layer: 'ods', index: 1 });
    assert.deepEqual(detectLayer('spark-app/src/main/java/com/dataforge/dws/job/Main.java'), { layer: 'dws', index: 6 });
    assert.deepEqual(detectLayer('sqls/ads/report/daily/kpi.sql'), { layer: 'ads', index: 1 });
    assert.deepEqual(detectLayer('spark-app\\src\\main\\scala\\com\\dataforge\\ADS\\job\\Rep.scala'), { layer: 'ads', index: 6 });
    assert.deepEqual(detectLayer('sqls/dim/customer/daily/dim_customer.sql'), { layer: 'dim', index: 1 });
    assert.deepEqual(detectLayer('spark-app\\src\\main\\java\\com\\dataforge\\DIM\\job\\DimJob.java'), { layer: 'dim', index: 6 });
  });

  test('分层拼写错误被拒绝（ad / adss / dimm）', () => {
    assert.equal(classifyCodePath('sqls/ad/x.sql').submittable, false);
    assert.equal(classifyCodePath('sqls/ad/x.sql').reason, GATE_REASON.noLayer);
    assert.equal(classifyCodePath('python/olist/adss/x.py').reason, GATE_REASON.venv);
    assert.equal(detectLayer('sqls/ad/x.sql'), undefined);
    assert.equal(classifyCodePath('sqls/dimm/x.sql').reason, GATE_REASON.noLayer);
    assert.equal(classifyCodePath('python/olist/dimm/x.py').reason, GATE_REASON.venv);
  });

  test('文件名含 ods 但不是分层目录时不算分层', () => {
    assert.equal(detectLayer('sqls/ods_backfill.sql'), undefined);
    assert.equal(detectLayer('sqls/dwd/ods_backfill.sql')?.layer, 'dwd');
  });

  test('代码区判定：sqls/python/spark-app/flink-app 之外一律不可提交', () => {
    assert.equal(classifyCodePath('docs/readme.sql').submittable, false);
    assert.equal(classifyCodePath('docs/readme.sql').reason, GATE_REASON.outsideArea);
    assert.equal(classifyCodePath('ddls/hive/ods_table.sql').reason, GATE_REASON.outsideArea);
    assert.equal(classifyCodePath('sqls/ods/orders.sql').submittable, true);
  });
});

describe('venv 环境区划分', () => {
  test('python/<env>/<layer>/ 是代码区', () => {
    assert.equal(classifyCodePath('python/olist/ods/dim_user.py').submittable, true);
    assert.equal(classifyCodePath('python/olist/dwd/dim_user.py').layer, 'dwd');
  });

  test('python/<env>/ 下非分层内容、python/test 是环境区', () => {
    assert.equal(classifyCodePath('python/olist/helpers/util.py').reason, GATE_REASON.venv);
    assert.equal(classifyCodePath('python/test/conftest.py').reason, GATE_REASON.venv);
    assert.equal(classifyCodePath('python/test/venv/lib/python3.11/site-packages/pkg/mod.py').reason, GATE_REASON.venv);
  });

  test('venv 特征目录在 python 下被跳过扫描', () => {
    assert.equal(shouldSkipDirectory('python/olist/lib'), true);
    assert.equal(shouldSkipDirectory('python/olist/venv/share'), true);
    assert.equal(shouldSkipDirectory('python/olist/ods'), false);
    assert.equal(shouldSkipDirectory('docs'), false);
  });
});

describe('包名规则（com.dataforge + 分层）', () => {
  test('最短合法包名与追加子包均通过', () => {
    for (const pkg of [
      'com.dataforge.ods',
      'com.dataforge.dwd',
      'com.dataforge.dws',
      'com.dataforge.dim',
      'com.dataforge.ads',
      'com.dataforge.ods.job',
      'com.dataforge.dws.dim.user',
      'com.dataforge.dim.report',
      'com.dataforge.ads.report'
    ]) {
      assert.equal(isValidDataForgePackage(pkg), true, pkg);
    }
    assert.equal(layerOfPackage('com.dataforge.ods.job'), 'ods');
    assert.equal(layerOfPackage('com.dataforge.dim.report'), 'dim');
    assert.equal(layerOfPackage('com.dataforge.ads.report'), 'ads');
  });

  test('package 声明：Scala 连续 package 子句按嵌套拼接', () => {
    const code = ['package com.dataforge.ods.send', '', 'package com.demo.producer', '', 'object Job {}'].join('\n');
    assert.equal(packageOfSource(code), 'com.dataforge.ods.send.com.demo.producer');
    assert.equal(packageOfSource('package com.dataforge.ods;\npublic class Job {}'), 'com.dataforge.ods');
    assert.equal(packageOfSource('public class Job {}'), '');
  });

  test('firstPackageOf 只取第一条 package（命名中段口径，不被后续 package 撑爆）', () => {
    const code = ['package com.dataforge.ods.send', '', 'package com.demo.producer', '', 'object Job {}'].join('\n');
    assert.equal(firstPackageOf(code), 'com.dataforge.ods.send');
    assert.equal(firstPackageOf('package com.dataforge.ods;\npublic class Job {}'), 'com.dataforge.ods');
    assert.equal(firstPackageOf('public class Job {}'), '');
  });

  test('groupId 或分层不合法时拒绝', () => {
    for (const pkg of [
      'com.other.ods',
      'com.dataforge.warehouse.ods',
      'com.dataforge',
      'dataforge.ods',
      'com.dataforge.ODS',
      'com.dataforge.ods.',
      'com.dataforge.ad',
      'com.dataforge.ad.report',
      'com.dataforge.dimm',
      'com.dataforge.dimm.report'
    ]) {
      assert.equal(isValidDataForgePackage(pkg), false, pkg);
    }
  });
});

describe('提交闸门（文件级）', () => {
  test('代码区 + 分层 → 可提交，并按 app 目录区分 Spark/Flink', () => {
    const sql = classifyScheduleFile({ path: '/p/sqls/ods/x.sql', relativePath: 'sqls/ods/x.sql', name: 'x.sql', ext: 'sql', size: 1 });
    assert.equal(sql.taskType, 'SQL');
    assert.equal(sql.reason, undefined);

    const spark = classifyScheduleFile({
      path: '/p/spark-app/src/main/java/com/dataforge/ods/job/Main.java',
      relativePath: 'spark-app/src/main/java/com/dataforge/ods/job/Main.java',
      name: 'Main.java',
      ext: 'java',
      size: 1,
      code: 'package com.dataforge.ods.job;\npublic class Main {}\n'
    });
    assert.equal(spark.taskType, 'SPARK');

    const flink = classifyScheduleFile({
      path: '/p/flink-app/src/main/java/com/dataforge/dwd/Job.java',
      relativePath: 'flink-app/src/main/java/com/dataforge/dwd/Job.java',
      name: 'Job.java',
      ext: 'java',
      size: 1,
      code: 'package com.dataforge.dwd;\npublic class Job {}\n'
    });
    assert.equal(flink.taskType, 'FLINK');
    assert.equal(buildFrameworkOf('flink-app/src/main/java/com/dataforge/dwd/Job.java'), 'flink');
  });

  test('ads 层放行：sql / python / java / scala', () => {
    const sql = classifyScheduleFile({
      path: '/p/sqls/ads/kpi.sql',
      relativePath: 'sqls/ads/kpi.sql',
      name: 'kpi.sql',
      ext: 'sql',
      size: 1
    });
    assert.equal(sql.taskType, 'SQL');

    const py = classifyScheduleFile({
      path: '/p/python/olist/ads/kpi.py',
      relativePath: 'python/olist/ads/kpi.py',
      name: 'kpi.py',
      ext: 'py',
      size: 1
    });
    assert.equal(py.taskType, 'PYTHON');

    const spark = classifyScheduleFile({
      path: '/p/spark-app/src/main/java/com/dataforge/ads/report/AdsReport.java',
      relativePath: 'spark-app/src/main/java/com/dataforge/ads/report/AdsReport.java',
      name: 'AdsReport.java',
      ext: 'java',
      size: 1,
      code: 'package com.dataforge.ads.report;\npublic class AdsReport {}\n'
    });
    assert.equal(spark.taskType, 'SPARK');

    const flink = classifyScheduleFile({
      path: '/p/flink-app/src/main/scala/com/dataforge/ads/AdsJob.scala',
      relativePath: 'flink-app/src/main/scala/com/dataforge/ads/AdsJob.scala',
      name: 'AdsJob.scala',
      ext: 'scala',
      size: 1,
      code: 'package com.dataforge.ads\nobject AdsJob {}\n'
    });
    assert.equal(flink.taskType, 'FLINK');
  });

  test('dim 层放行：sql / python / java / scala（含深层嵌套）', () => {
    const sql = classifyScheduleFile({
      path: '/p/sqls/dim/customer/dim_customer.sql',
      relativePath: 'sqls/dim/customer/dim_customer.sql',
      name: 'dim_customer.sql',
      ext: 'sql',
      size: 1
    });
    assert.equal(sql.taskType, 'SQL');

    const py = classifyScheduleFile({
      path: '/p/python/olist/dim/dim_shop.py',
      relativePath: 'python/olist/dim/dim_shop.py',
      name: 'dim_shop.py',
      ext: 'py',
      size: 1
    });
    assert.equal(py.taskType, 'PYTHON');

    const spark = classifyScheduleFile({
      path: '/p/spark-app/src/main/java/com/dataforge/dim/job/DimJob.java',
      relativePath: 'spark-app\\src\\main\\java\\com\\dataforge\\DIM\\job\\DimJob.java',
      name: 'DimJob.java',
      ext: 'java',
      size: 1,
      code: 'package com.dataforge.dim.job;\npublic class DimJob {}\n'
    });
    assert.equal(spark.taskType, 'SPARK');

    const flink = classifyScheduleFile({
      path: '/p/flink-app/src/main/scala/com/dataforge/dim/DimStream.scala',
      relativePath: 'flink-app/src/main/scala/com/dataforge/dim/DimStream.scala',
      name: 'DimStream.scala',
      ext: 'scala',
      size: 1,
      code: 'package com.dataforge.dim\nobject DimStream {}\n'
    });
    assert.equal(flink.taskType, 'FLINK');
  });

  test('包名不合法时逐项给出原因，不可提交', () => {
    const bad = classifyScheduleFile({
      path: '/p/spark-app/src/main/java/com/other/ods/Main.java',
      relativePath: 'spark-app/src/main/java/com/other/ods/Main.java',
      name: 'Main.java',
      ext: 'java',
      size: 1,
      code: 'package com.other.ods;\npublic class Main {}\n'
    });
    assert.equal(bad.taskType, undefined);
    assert.match(bad.reason ?? '', /包名不符合规则：com\.other\.ods/);
  });

  test('venv 内 .py 与 ddls 下 sql 不可提交且原因具体', () => {
    const venv = classifyScheduleFile({
      path: '/p/python/olist/helpers/u.py',
      relativePath: 'python/olist/helpers/u.py',
      name: 'u.py',
      ext: 'py',
      size: 1
    });
    assert.equal(venv.taskType, undefined);
    assert.equal(venv.reason, GATE_REASON.venv);

    const ddl = classifyScheduleFile({ path: '/p/ddls/hive/t.sql', relativePath: 'ddls/hive/t.sql', name: 't.sql', ext: 'sql', size: 1 });
    assert.equal(ddl.taskType, undefined);
    assert.equal(ddl.reason, GATE_REASON.outsideArea);

    const noLayer = classifyScheduleFile({
      path: '/p/sqls/scratch.sql',
      relativePath: 'sqls/scratch.sql',
      name: 'scratch.sql',
      ext: 'sql',
      size: 1
    });
    assert.equal(noLayer.reason, GATE_REASON.noLayer);
  });

  test('不支持的扩展名按扩展名原因拒绝', () => {
    const md = classifyScheduleFile({
      path: '/p/sqls/ods/readme.md',
      relativePath: 'sqls/ods/readme.md',
      name: 'readme.md',
      ext: 'md',
      size: 1
    });
    assert.equal(md.taskType, undefined);
    assert.match(md.reason ?? '', /仅支持/);
  });
});

describe('脚手架（内存文件系统）', () => {
  class MemFs implements ScaffoldFs {
    dirs = new Set<string>();
    files = new Map<string, string>();

    async exists(path: string): Promise<boolean> {
      return this.dirs.has(path) || this.files.has(path);
    }
    async mkdir(path: string): Promise<void> {
      const parts = path.split('/');
      for (let i = 1; i <= parts.length; i++) {
        this.dirs.add(parts.slice(0, i).join('/') || '/');
      }
    }
    async writeFile(path: string, data: Uint8Array): Promise<void> {
      this.files.set(path, new TextDecoder().decode(data));
    }
    async readFile(path: string): Promise<Uint8Array> {
      return new TextEncoder().encode(this.files.get(path) ?? '');
    }
    async readDir(path: string): Promise<{ name: string; isDirectory: boolean }[]> {
      const prefix = `${path}/`;
      const names = new Map<string, boolean>();
      for (const dir of this.dirs) {
        if (dir.startsWith(prefix) && !dir.slice(prefix.length).includes('/')) {
          names.set(dir.slice(prefix.length), true);
        }
      }
      for (const file of this.files.keys()) {
        if (file.startsWith(prefix) && !file.slice(prefix.length).includes('/')) {
          names.set(file.slice(prefix.length), false);
        }
      }
      return [...names.entries()].map(([name, isDirectory]) => ({ name, isDirectory }));
    }
    async remove(path: string): Promise<void> {
      this.dirs.delete(path);
    }
  }

  test('新项目：补齐新结构、生成两个 app pom，不产生旧 src/ 空壳与根 pom', async () => {
    const fsImpl = new MemFs();
    fsImpl.dirs.add('/proj');
    const result = await ensureProjectLayout('/proj', { code: 'olist' }, fsImpl);

    assert.ok(fsImpl.dirs.has('/proj/spark-app/src/main/java'));
    assert.ok(fsImpl.dirs.has('/proj/flink-app/src/main/scala'));
    assert.ok(fsImpl.dirs.has('/proj/sqls/ods'));
    assert.ok(fsImpl.dirs.has('/proj/sqls/dim'));
    assert.ok(fsImpl.dirs.has('/proj/sqls/ads'));
    assert.ok(fsImpl.dirs.has('/proj/python/olist/dws'));
    assert.ok(fsImpl.dirs.has('/proj/python/olist/dim'));
    assert.ok(fsImpl.dirs.has('/proj/python/olist/ads'));
    assert.ok(!fsImpl.dirs.has('/proj/src/main/java'), '不应创建旧结构目录');
    assert.ok(!fsImpl.files.has('/proj/pom.xml'), '不应再生成根 pom.xml');
    assert.deepEqual(result.pomsCreated.sort(), ['/proj/flink-app/pom.xml', '/proj/spark-app/pom.xml'].sort());
    assert.equal(result.legacyPomKept, false);
  });

  test('老项目：删除空的旧目录，保留有文件的旧目录与根 pom', async () => {
    const fsImpl = new MemFs();
    fsImpl.dirs.add('/proj');
    fsImpl.dirs.add('/proj/src');
    fsImpl.dirs.add('/proj/src/main');
    fsImpl.dirs.add('/proj/src/main/java');
    fsImpl.dirs.add('/proj/src/main/scala');
    fsImpl.files.set('/proj/src/main/java/Keep.java', 'class Keep {}');
    fsImpl.files.set('/proj/pom.xml', '<project/>');

    const result = await ensureProjectLayout('/proj', { code: 'olist' }, fsImpl);

    assert.ok(!fsImpl.dirs.has('/proj/src/main/scala'), '空目录应被清理');
    assert.ok(fsImpl.dirs.has('/proj/src/main/java'), '有文件的目录必须保留');
    assert.ok(fsImpl.files.has('/proj/pom.xml'), '根 pom 不自动删除');
    assert.equal(result.legacyPomKept, true);
    assert.ok(result.removedLegacyDirs.includes('/proj/src/main/scala'));
  });

  test('app pom 使用 provided 依赖且不含 shade/assembly', () => {
    const spark = buildAppPom({ code: 'olist' }, 'spark');
    assert.match(spark, /<artifactId>spark-core_2\.12<\/artifactId>[\s\S]*?<scope>provided<\/scope>/);
    assert.match(spark, /<groupId>com\.dataforge<\/groupId>/);
    assert.ok(!/shade|assembly/i.test(spark));

    const flink = buildAppPom({ code: 'olist' }, 'flink');
    assert.match(flink, /<artifactId>flink-streaming-java<\/artifactId>[\s\S]*?<scope>provided<\/scope>/);
    assert.ok(!/shade|assembly/i.test(flink));
  });

  test('旧版 Flink pom 的非法 Scala 后缀坐标被修复', async () => {
    const fsImpl = new MemFs();
    fsImpl.dirs.add('/proj');
    fsImpl.files.set(
      '/proj/flink-app/pom.xml',
      buildAppPom({ code: 'olist' }, 'flink')
        .replace(/<artifactId>flink-streaming-java<\/artifactId>/g, '<artifactId>flink-streaming-java_2.12</artifactId>')
        .replace(/<artifactId>flink-clients<\/artifactId>/g, '<artifactId>flink-clients_2.12</artifactId>')
    );

    const result = await ensureProjectLayout('/proj', { code: 'olist' }, fsImpl);

    const repaired = fsImpl.files.get('/proj/flink-app/pom.xml') ?? '';
    assert.match(repaired, /<artifactId>flink-streaming-java<\/artifactId>/);
    assert.match(repaired, /<artifactId>flink-clients<\/artifactId>/);
    assert.ok(!/_2\.12/.test(repaired), '不应残留 flink Java API 的 _2.12 坐标');
    assert.deepEqual(result.pomsRepaired, ['/proj/flink-app/pom.xml']);
    assert.deepEqual(result.pomsCreated, ['/proj/spark-app/pom.xml']);
  });

  test('非脚手架版本的用户 Flink 依赖不被改写', () => {
    const custom = `<project><dependencies>
  <dependency><groupId>org.apache.flink</groupId><artifactId>flink-streaming-java_2.11</artifactId><version>1.9.0</version></dependency>
  <dependency><groupId>org.apache.flink</groupId><artifactId>flink-streaming-java_2.12</artifactId><version>1.11.0</version></dependency>
</dependencies></project>`;
    assert.equal(repairLegacyFlinkPom(custom), undefined);
  });
});
