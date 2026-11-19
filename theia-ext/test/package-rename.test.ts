/**
 * Java / Scala 包改名联动的单测（纯逻辑）。
 *
 * 覆盖：包目录识别与新旧包名推导、非法包名拒绝、package / import 语句改写、
 * 前缀相似包「不误伤」、注释行不动。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  isSourceFilePath,
  packageLocationOf,
  packageRenameFieldError,
  planPackageMove,
  planPackageRename,
  rewritePackageReferences,
  siblingPackageDirs
} from '../src/browser/dataforge/explorer/package-rename';

describe('包位置识别', () => {
  test('源码根下的目录能还原包名与扫描根', () => {
    const location = packageLocationOf('/p/spark-app/src/main/java/com/dataforge/ods');
    assert.equal(location?.packageName, 'com.dataforge.ods');
    assert.deepEqual(location?.segments, ['com', 'dataforge', 'ods']);
    assert.equal(location?.sourceRoot, '/p/spark-app/src/main/java');
    assert.equal(location?.scanRoot, '/p/spark-app/src');
    assert.equal(location?.language, 'java');
  });

  test('非源码根目录不是包', () => {
    assert.equal(packageLocationOf('/p/spark-app/src/main/resources'), undefined);
    assert.equal(packageLocationOf('/p/spark-app/src/main'), undefined);
  });
});

describe('同模块其它源码根里的同名包目录', () => {
  test('java ⇄ scala、main ⇄ test 都列出来，排除自己', () => {
    const plan = planPackageRename('/p/spark-app/src/main/scala/com/dataforge/ods', 'dwd');
    assert.equal(plan.kind, 'ok');
    if (plan.kind !== 'ok') {
      return;
    }
    const pairs = siblingPackageDirs(plan.plan);
    assert.deepEqual(
      pairs.map(pair => pair.sourceRoot),
      ['/p/spark-app/src/main/java', '/p/spark-app/src/test/java', '/p/spark-app/src/test/scala']
    );
    assert.equal(pairs[0].from, '/p/spark-app/src/main/java/com/dataforge/ods');
    assert.equal(pairs[0].to, '/p/spark-app/src/main/java/com/dataforge/dwd');
  });
});

describe('包目录移动', () => {
  test('拖到另一个包下：包名跟着父路径变', () => {
    const plan = planPackageMove('/p/app/src/main/java/com/a/ods', '/p/app/src/main/java/com/b/ods');
    assert.equal(plan?.oldPackage, 'com.a.ods');
    assert.equal(plan?.newPackage, 'com.b.ods');
    assert.equal(plan?.scanRoot, '/p/app/src');
  });

  test('目标不在源码根内 / 包名没变化时不算包移动', () => {
    assert.equal(planPackageMove('/p/app/src/main/java/com/a', '/p/app/other/a'), undefined);
    assert.equal(planPackageMove('/p/app/src/main/java/com/a', '/p/app/src/main/java/com/a'), undefined);
    assert.equal(planPackageMove('/p/app/src/main/resources', '/p/app/src/main/java/x'), undefined);
  });
});

describe('包改名计划', () => {
  test('源码根下的目录按包处理，算出新旧包名与扫描根', () => {
    const result = planPackageRename('/p/spark-app/src/main/java/com/dataforge/ods', 'dwd');
    assert.equal(result.kind, 'ok');
    if (result.kind !== 'ok') {
      return;
    }
    assert.equal(result.plan.oldPackage, 'com.dataforge.ods');
    assert.equal(result.plan.newPackage, 'com.dataforge.dwd');
    assert.equal(result.plan.targetDir, '/p/spark-app/src/main/java/com/dataforge/dwd');
    assert.equal(result.plan.sourceRoot, '/p/spark-app/src/main/java');
    assert.equal(result.plan.scanRoot, '/p/spark-app/src');
    assert.equal(result.plan.language, 'java');
  });

  test('子包改名只换最后一段，父包保持不变', () => {
    const result = planPackageRename('/p/app/src/test/scala/com/a/b/job', 'task');
    assert.equal(result.kind, 'ok');
    if (result.kind !== 'ok') {
      return;
    }
    assert.equal(result.plan.oldPackage, 'com.a.b.job');
    assert.equal(result.plan.newPackage, 'com.a.b.task');
    assert.equal(result.plan.language, 'scala');
    assert.equal(result.plan.scanRoot, '/p/app/src');
  });

  test('非包目录 / 源码根本身不联动', () => {
    assert.equal(planPackageRename('/p/app/src/main/resources', 'res').kind, 'not-package');
    assert.equal(planPackageRename('/p/app/src/main/java', 'kotlin').kind, 'not-package');
    assert.equal(planPackageRename('/p/app/src', 'src2').kind, 'not-package');
  });

  test('名字没变化时什么也不做', () => {
    assert.equal(planPackageRename('/p/app/src/main/java/com/ods', 'ods').kind, 'unchanged');
    assert.equal(planPackageRename('/p/app/src/main/java/com/ods', '  ').kind, 'unchanged');
  });

  test('非法包名（带连字符 / 数字开头 / 关键字）拒绝改名', () => {
    const dash = planPackageRename('/p/app/src/main/java/com/ods', 'my-pkg');
    assert.equal(dash.kind, 'invalid');
    const digit = planPackageRename('/p/app/src/main/java/com/ods', '1ods');
    assert.equal(digit.kind, 'invalid');
    const keyword = planPackageRename('/p/app/src/main/java/com/ods', 'class');
    assert.equal(keyword.kind, 'invalid');
  });
});

describe('package / import 语句改写', () => {
  const rewrite = (source: string): string => rewritePackageReferences(source, 'com.a.b', 'com.a.c').content;

  test('package 声明（含子包）只替换包前缀', () => {
    assert.equal(rewrite('package com.a.b;\n'), 'package com.a.c;\n');
    assert.equal(rewrite('package com.a.b.sub;\n'), 'package com.a.c.sub;\n');
    assert.equal(rewrite('package com.a.b ;'), 'package com.a.c ;');
    assert.equal(rewrite('  package com.a.b\n'), '  package com.a.c\n');
  });

  test('Java import：普通 / static / 通配符', () => {
    assert.equal(rewrite('import com.a.b.Foo;'), 'import com.a.c.Foo;');
    assert.equal(rewrite('import com.a.b.sub.Bar;'), 'import com.a.c.sub.Bar;');
    assert.equal(rewrite('import static com.a.b.Foo.run;'), 'import static com.a.c.Foo.run;');
    assert.equal(rewrite('import com.a.b.*;'), 'import com.a.c.*;');
  });

  test('Scala import：下划线 / 花括号', () => {
    assert.equal(rewrite('import com.a.b._'), 'import com.a.c._');
    assert.equal(rewrite('import com.a.b.{Foo, Bar}'), 'import com.a.c.{Foo, Bar}');
  });

  test('前缀相似的包不会误伤', () => {
    const source = ['package com.a.bc;', 'import com.a.bc.Foo;', 'import com.a.b2.Bar;'].join('\n');
    const result = rewritePackageReferences(source, 'com.a.b', 'com.a.c');
    assert.equal(result.changed, false);
    assert.equal(result.content, source);
  });

  test('注释行里的 import 不动', () => {
    const source = '// import com.a.b.Foo;\n/* import com.a.b.Bar; */\n';
    assert.equal(rewritePackageReferences(source, 'com.a.b', 'com.a.c').changed, false);
  });

  test('Scala 包对象 package object <leaf> 跟着目录改名', () => {
    const source = 'package com.dataforge\npackage object ods {\n  val x = 1\n}\n';
    const result = rewritePackageReferences(source, 'com.dataforge.ods', 'com.dataforge.dwd', {
      packageObjectLeaf: { from: 'ods', to: 'dwd' }
    });
    assert.equal(result.changed, true);
    assert.equal(result.content, 'package com.dataforge\npackage object dwd {\n  val x = 1\n}\n');
    // 不传 leaf 时不碰 package object（子包文件里的同名对象不该被改）
    assert.equal(rewritePackageReferences(source, 'com.dataforge.ods', 'com.dataforge.dwd').changed, false);
  });

  test('没有匹配时原样返回并标记 changed=false', () => {
    const source = 'class Foo {}\n';
    const result = rewritePackageReferences(source, 'com.a.b', 'com.a.c');
    assert.equal(result.changed, false);
    assert.equal(result.content, source);
  });

  test('新旧包名相同 / 空值直接跳过', () => {
    assert.equal(rewritePackageReferences('package a.b;', 'a.b', 'a.b').changed, false);
    assert.equal(rewritePackageReferences('package a.b;', '', 'a.c').changed, false);
  });
});

describe('包名字段校验', () => {
  test('空值与同名不报错', () => {
    assert.equal(packageRenameFieldError('', 'ods'), undefined);
    assert.equal(packageRenameFieldError('ods', 'ods'), undefined);
  });

  test('改名时必须是合法包段', () => {
    assert.equal(packageRenameFieldError('dwd', 'ods'), undefined);
    assert.match(packageRenameFieldError('my-pkg', 'ods') ?? '', /合法标识符/);
  });
});

describe('源文件识别', () => {
  test('只有 .java / .scala 参与联动', () => {
    assert.equal(isSourceFilePath('/p/A.java'), true);
    assert.equal(isSourceFilePath('/p/A.scala'), true);
    assert.equal(isSourceFilePath('/p/A.JAVA'), true);
    assert.equal(isSourceFilePath('/p/a.sql'), false);
    assert.equal(isSourceFilePath('/p/pom.xml'), false);
  });
});
