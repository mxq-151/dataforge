/**
 * 活动栏入口过滤的单测（纯逻辑）。
 *
 * 覆盖：Theia 内置视图被排除、Metals 的插件视图容器被排除、DataForge 自己的入口不受影响、
 * 前缀相似但不匹配的容器 id 不误伤。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  BUILTIN_ACTIVITY_VIEW_IDS,
  HIDDEN_PLUGIN_VIEW_CONTAINERS,
  PLUGIN_VIEW_CONTAINER_NAMESPACE,
  PLUGIN_VIEW_CONTAINER_PREFIX,
  shouldHideActivityView
} from '../src/browser/dataforge/shell/activity-views';

describe('活动栏入口过滤', () => {
  test('Theia 内置视图全部隐藏', () => {
    for (const id of ['explorer-view-container', 'search-view-container', 'scm-view-container', 'debug', 'vsx-extensions-view-container']) {
      assert.equal(shouldHideActivityView(id), true, `${id} 应该隐藏`);
    }
  });

  test('偏好设置相关的两个入口隐藏', () => {
    assert.equal(shouldHideActivityView('settings_widget'), true);
    assert.equal(shouldHideActivityView('preferences-view-container'), true);
  });

  test('Metals 贡献的两个视图容器隐藏（含 plugin-ext 的命名空间改写）', () => {
    // 真实 widget id 形如 plugin-view-container:workbench.view.extension.metals-explorer
    assert.equal(shouldHideActivityView(`${PLUGIN_VIEW_CONTAINER_PREFIX}${PLUGIN_VIEW_CONTAINER_NAMESPACE}metals-explorer`), true);
    assert.equal(shouldHideActivityView(`${PLUGIN_VIEW_CONTAINER_PREFIX}${PLUGIN_VIEW_CONTAINER_NAMESPACE}metals-find-in-files`), true);
    // 没有命名空间的形态也认（防御 plugin-ext 以后改写法）
    assert.equal(shouldHideActivityView(`${PLUGIN_VIEW_CONTAINER_PREFIX}metals-explorer`), true);
  });

  test('DataForge 自己的一级入口与其他插件容器不受影响', () => {
    for (const id of ['dataforge.widget.chat', 'dataforge.widget.files', `${PLUGIN_VIEW_CONTAINER_PREFIX}git`]) {
      assert.equal(shouldHideActivityView(id), false, `${id} 不应被隐藏`);
    }
  });

  test('容器 id 按完整匹配，不做前缀误伤', () => {
    assert.equal(shouldHideActivityView(`${PLUGIN_VIEW_CONTAINER_PREFIX}${PLUGIN_VIEW_CONTAINER_NAMESPACE}metals-explorer-extra`), false);
    assert.equal(shouldHideActivityView(`${PLUGIN_VIEW_CONTAINER_PREFIX}${PLUGIN_VIEW_CONTAINER_NAMESPACE}metals`), false);
    // 只匹配带前缀的 widget id，裸容器名不是活动栏 widget
    assert.equal(shouldHideActivityView('metals-explorer'), false);
  });

  test('两份名单内容固定，避免无意扩大范围', () => {
    assert.deepEqual([...BUILTIN_ACTIVITY_VIEW_IDS].sort(), [
      'debug',
      'explorer-view-container',
      'preferences-view-container',
      'scm-view-container',
      'search-view-container',
      'settings_widget',
      'test-view-container',
      'vsx-extensions-view-container'
    ]);
    assert.deepEqual([...HIDDEN_PLUGIN_VIEW_CONTAINERS].sort(), ['metals-explorer', 'metals-find-in-files']);
  });
});
