/**
 * 包改名联动源码的「真实文件系统」单测。
 *
 * 用 node:fs 搭出与真实项目一致的目录（spark-app/src/main/{java,scala}/com/dataforge/ods），
 * 跑完整流程：目录改名 → 扫描 → 改写 package / import → 跳过 target、脏文件与非 UTF-8。
 */
import { afterEach, beforeEach, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { planPackageMove, planPackageRename } from '../src/browser/dataforge/explorer/package-rename';
import { PackageRefactorFs, describeRefactorReport, refactorPackageSources } from '../src/browser/dataforge/explorer/package-refactor';

const SKIP_DIRS = new Set(['target', 'node_modules', '.git', '.metals', '.bloop']);

/** node:fs 版适配器：与 Theia 侧实现保持同一套行为（跳过构建目录、按 UTF-8 读写） */
function nodeAdapter(options: { unreadable?: Set<string> } = {}): PackageRefactorFs {
  return {
    async listSourceFiles(root) {
      const files: string[] = [];
      const walk = async (dir: string): Promise<void> => {
        let entries;
        try {
          entries = await fs.readdir(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            if (!SKIP_DIRS.has(entry.name)) {
              await walk(full);
            }
          } else if (entry.name.endsWith('.java') || entry.name.endsWith('.scala')) {
            files.push(full);
          }
        }
      };
      await walk(root);
      return { files, truncated: false };
    },
    async readText(target) {
      if (options.unreadable?.has(target)) {
        return undefined;
      }
      return fs.readFile(target, 'utf8');
    },
    async writeText(target, content) {
      await fs.writeFile(target, content, 'utf8');
    }
  };
}

let sandbox: string;
let projectRoot: string;

async function write(relative: string, content: string): Promise<string> {
  const target = path.join(projectRoot, relative);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, content, 'utf8');
  return target;
}

async function read(relative: string): Promise<string> {
  return fs.readFile(path.join(projectRoot, relative), 'utf8');
}

/** 与 test_project 一致的结构：两个 app、各自 src/main/{java,scala}/com/dataforge/ods */
beforeEach(async () => {
  sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'df-pkg-'));
  projectRoot = path.join(sandbox, 'test_project');

  await write('spark-app/src/main/java/com/dataforge/ods/Test.java', 'package com.dataforge.ods;\n\npublic class Test {}\n');
  await write(
    'spark-app/src/main/scala/com/dataforge/ods/oom/SimulateTest.scala',
    'package com.dataforge.ods\n\nobject SimulateTest {\n  val level = 1\n}\n'
  );
  await write(
    'spark-app/src/main/scala/com/dataforge/ods/read/HivePartitionChecker.scala',
    'package com.dataforge.ods.read\n\nimport com.dataforge.ods.SimulateTest\n\nobject HivePartitionChecker {}\n'
  );
  // 同模块、其它包里的引用方
  await write(
    'spark-app/src/main/scala/com/dataforge/dws/job/Report.scala',
    'package com.dataforge.dws.job\n\nimport com.dataforge.ods.read.HivePartitionChecker\nimport com.dataforge.ods2.Keep\n\nobject Report {}\n'
  );
  // 前缀相似的包，不能动
  await write('spark-app/src/main/scala/com/dataforge/ods2/Keep.scala', 'package com.dataforge.ods2\n\nobject Keep\n');
  // 构建产物，不能动
  await write('spark-app/target/generated/Broken.java', 'package com.dataforge.ods;\n\nclass Broken {}\n');
  // 另一个 app 里同名包：属于它自己的源码根，本次改名不应波及
  await write(
    'flink-app/src/main/java/com/dataforge/ods/OrderJob.java',
    'package com.dataforge.ods;\n\nimport com.dataforge.ods.model.Order;\n\nclass OrderJob {}\n'
  );
});

afterEach(async () => {
  await fs.rm(sandbox, { recursive: true, force: true });
});

describe('包改名：目录 + 源码联动', () => {
  test('改名后 package / import 全部跟着变，target 与相似包不受影响', async () => {
    const sourceDir = path.join(projectRoot, 'spark-app/src/main/scala/com/dataforge/ods');
    const plan = planPackageRename(sourceDir, 'dwd');
    assert.equal(plan.kind, 'ok');
    if (plan.kind !== 'ok') {
      return;
    }

    // 与真实流程一致：先改目录名，再改源码
    await fs.rename(sourceDir, plan.plan.targetDir);
    const report = await refactorPackageSources(nodeAdapter(), plan.plan);

    assert.equal(report.failed.length, 0, report.failed.join('；'));
    assert.equal(report.skipped.length, 0);
    // 包内 3 个文件（Test.java / SimulateTest / HivePartitionChecker）+ 外部引用方 1 个
    assert.equal(report.updated, 4);

    assert.match(await read('spark-app/src/main/java/com/dataforge/ods/Test.java'), /^package com\.dataforge\.dwd;/);
    assert.match(await read('spark-app/src/main/scala/com/dataforge/dwd/oom/SimulateTest.scala'), /^package com\.dataforge\.dwd\n/);
    const checker = await read('spark-app/src/main/scala/com/dataforge/dwd/read/HivePartitionChecker.scala');
    assert.match(checker, /^package com\.dataforge\.dwd\.read/);
    assert.match(checker, /import com\.dataforge\.dwd\.SimulateTest/);

    const report2 = await read('spark-app/src/main/scala/com/dataforge/dws/job/Report.scala');
    assert.match(report2, /import com\.dataforge\.dwd\.read\.HivePartitionChecker/);
    // 相似包不动
    assert.match(report2, /import com\.dataforge\.ods2\.Keep/);
    assert.match(await read('spark-app/src/main/scala/com/dataforge/ods2/Keep.scala'), /^package com\.dataforge\.ods2/);
    // target 不动
    assert.match(await read('spark-app/target/generated/Broken.java'), /^package com\.dataforge\.ods;/);
    // 另一个模块的同名包不动（本次只扫自己的 <module>/src）
    assert.match(await read('flink-app/src/main/java/com/dataforge/ods/OrderJob.java'), /^package com\.dataforge\.ods;/);
  });

  test('有未保存修改的文件跳过，内容保持原样', async () => {
    const sourceDir = path.join(projectRoot, 'spark-app/src/main/scala/com/dataforge/ods');
    const plan = planPackageRename(sourceDir, 'dwd');
    assert.equal(plan.kind, 'ok');
    if (plan.kind !== 'ok') {
      return;
    }
    await fs.rename(sourceDir, plan.plan.targetDir);

    const dirtyFile = path.join(plan.plan.targetDir, 'oom/SimulateTest.scala');
    const report = await refactorPackageSources(nodeAdapter(), plan.plan, new Set([dirtyFile]));

    assert.deepEqual(report.skipped, [dirtyFile]);
    assert.equal(report.updated, 3);
    assert.match(await read('spark-app/src/main/scala/com/dataforge/dwd/oom/SimulateTest.scala'), /^package com\.dataforge\.ods\n/);
  });

  test('非 UTF-8 文件由适配器返回 undefined，被跳过而不是写坏', async () => {
    const sourceDir = path.join(projectRoot, 'spark-app/src/main/scala/com/dataforge/ods');
    const plan = planPackageRename(sourceDir, 'dwd');
    assert.equal(plan.kind, 'ok');
    if (plan.kind !== 'ok') {
      return;
    }
    await fs.rename(sourceDir, plan.plan.targetDir);

    const unreadable = path.join(plan.plan.targetDir, 'oom/SimulateTest.scala');
    const report = await refactorPackageSources(nodeAdapter({ unreadable: new Set([unreadable]) }), plan.plan);

    assert.deepEqual(report.skipped, [unreadable]);
    assert.match(await read('spark-app/src/main/scala/com/dataforge/dwd/oom/SimulateTest.scala'), /^package com\.dataforge\.ods\n/);
  });

  test('包目录被拖到另一个包下：包名跟着父路径变', async () => {
    const from = path.join(projectRoot, 'spark-app/src/main/scala/com/dataforge/ods');
    const to = path.join(projectRoot, 'spark-app/src/main/scala/com/dataforge/dws/ods');
    await fs.mkdir(path.dirname(to), { recursive: true });
    await fs.rename(from, to);

    const plan = planPackageMove(from, to);
    assert.equal(plan?.oldPackage, 'com.dataforge.ods');
    assert.equal(plan?.newPackage, 'com.dataforge.dws.ods');
    if (!plan) {
      return;
    }
    const report = await refactorPackageSources(nodeAdapter(), plan);
    assert.equal(report.failed.length, 0);
    assert.match(await read('spark-app/src/main/java/com/dataforge/ods/Test.java'), /^package com\.dataforge\.dws\.ods;/);
    assert.match(
      await read('spark-app/src/main/scala/com/dataforge/dws/job/Report.scala'),
      /import com\.dataforge\.dws\.ods\.read\.HivePartitionChecker/
    );
  });
});

describe('联动结果文案', () => {
  test('分别说明更新数、跳过数与截断', () => {
    assert.equal(
      describeRefactorReport({ updated: 0, changed: [], skipped: [], failed: [], truncated: false }, 2000),
      '目录已改名（未找到需要同步的 package / import 声明）'
    );
    assert.match(
      describeRefactorReport({ updated: 3, changed: [], skipped: ['/a/B.java'], failed: [], truncated: false }, 2000),
      /更新 3 个源文件.*1 个文件未更新/
    );
    assert.match(describeRefactorReport({ updated: 1, changed: [], skipped: [], failed: [], truncated: true }, 2000), /仅处理了前 2000 个/);
  });
});
