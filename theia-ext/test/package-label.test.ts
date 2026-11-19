/**
 * Java / Scala 包「点号展示」的单测（纯逻辑）。
 *
 * 覆盖：源码根 / 包目录判定、点号包的拼接位置、非包目录保持原样、Windows 分隔符。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { chainLabelParts, chainLabelSegments, isPackageDir, isSourceRootDir } from '../src/browser/dataforge/explorer/package-label';

interface Node {
  name: string;
  path: string;
}

const node = (path: string, name = path.split('/').pop() ?? path): Node => ({ path, name });

describe('源码根与包目录判定', () => {
  test('src/main/java|scala 与 src/test/java|scala 都是源码根', () => {
    assert.equal(isSourceRootDir('/p/spark-app/src/main/java'), true);
    assert.equal(isSourceRootDir('/p/spark-app/src/main/scala'), true);
    assert.equal(isSourceRootDir('/p/spark-app/src/test/java'), true);
    assert.equal(isSourceRootDir('/p/spark-app/src/main/scala/'), true);
  });

  test('源码根之下的目录才是包；资源目录 / 相似前缀都不算', () => {
    assert.equal(isPackageDir('/p/spark-app/src/main/java/com'), true);
    assert.equal(isPackageDir('/p/spark-app/src/main/java/com/dataforge/ods'), true);
    assert.equal(isPackageDir('/p/spark-app/src/main/java/com/'), true);
    // 源码根本身不是包
    assert.equal(isPackageDir('/p/spark-app/src/main/java'), false);
    // resources 不在源码根下
    assert.equal(isPackageDir('/p/spark-app/src/main/resources/com'), false);
    // javax 不是 java 包
    assert.equal(isPackageDir('/p/spark-app/src/main/javax/com'), false);
  });

  test('Windows 反斜杠路径同样识别', () => {
    assert.equal(isPackageDir('C:\\p\\spark-app\\src\\main\\java\\com'), true);
    assert.equal(isSourceRootDir('C:\\p\\spark-app\\src\\main\\java'), true);
  });
});

describe('目录链 → 前缀目录 + 点号包名', () => {
  test('源码根以上的目录保留 / 分隔，包段用点号拼接', () => {
    const chain = [
      node('/p/spark-app/src'),
      node('/p/spark-app/src/main'),
      node('/p/spark-app/src/main/scala'),
      node('/p/spark-app/src/main/scala/com'),
      node('/p/spark-app/src/main/scala/com/dataforge'),
      node('/p/spark-app/src/main/scala/com/dataforge/ecommerce_dw')
    ];
    const parts = chainLabelParts(chain);
    assert.deepEqual(parts.dirs, ['src', 'main', 'scala']);
    assert.equal(parts.packageName, 'com.dataforge.ecommerce_dw');
  });

  test('整条链都在源码根之下时没有前缀目录', () => {
    const chain = [
      node('/p/app/src/main/java/com'),
      node('/p/app/src/main/java/com/dataforge'),
      node('/p/app/src/main/java/com/dataforge/job')
    ];
    const parts = chainLabelParts(chain);
    assert.deepEqual(parts.dirs, []);
    assert.equal(parts.packageName, 'com.dataforge.job');
  });

  test('不含包段的链原样返回，不加点号', () => {
    const chain = [node('/p/app/src'), node('/p/app/src/main'), node('/p/app/src/main/resources')];
    const parts = chainLabelParts(chain);
    assert.deepEqual(parts.dirs, ['src', 'main', 'resources']);
    assert.equal(parts.packageName, undefined);
  });

  test('单级目录与空链不会抛错', () => {
    assert.deepEqual(chainLabelParts([node('/p/app/src')]), { dirs: ['src'] });
    assert.deepEqual(chainLabelParts([]), { dirs: [] });
    // 单级包目录：只有包名
    assert.equal(chainLabelParts([node('/p/app/src/main/java/com')]).packageName, 'com');
  });

  test('渲染分段：包段只有一个 segment 且带 package 标记', () => {
    const segments = chainLabelSegments([
      node('/p/app/src'),
      node('/p/app/src/main'),
      node('/p/app/src/main/java'),
      node('/p/app/src/main/java/com'),
      node('/p/app/src/main/java/com/dataforge')
    ]);
    assert.deepEqual(segments, [
      { text: 'src', package: false },
      { text: 'main', package: false },
      { text: 'java', package: false },
      { text: 'com.dataforge', package: true }
    ]);
  });
});
