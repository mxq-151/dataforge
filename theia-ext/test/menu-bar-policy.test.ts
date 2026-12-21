/**
 * 桌面端菜单栏隐藏策略单测（menu-bar-policy）。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  MENU_BAR_VISIBILITY_PREFERENCE,
  applyElectronMenuBarPolicy,
  shouldHideElectronMenuBar
} from '../src/browser/dataforge/shell/menu-bar-policy';

const WINDOWS_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DataForge/0.1.0 Chrome/144.0.0.0 Electron/44.9.1 Safari/537.36';
const LINUX_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) DataForge/0.1.0 Chrome/144.0.0.0 Electron/44.9.1 Safari/537.36';
const MAC_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) DataForge/0.1.0 Chrome/144.0.0.0 Electron/44.9.1 Safari/537.36';

describe('shouldHideElectronMenuBar', () => {
  test('Windows Electron 需要隐藏窗口内菜单栏', () => {
    assert.equal(shouldHideElectronMenuBar(true, WINDOWS_UA), true);
  });

  test('Linux Electron 需要隐藏窗口内菜单栏', () => {
    assert.equal(shouldHideElectronMenuBar(true, LINUX_UA), true);
  });

  test('macOS Electron 使用系统菜单栏，不隐藏', () => {
    assert.equal(shouldHideElectronMenuBar(true, MAC_UA), false);
  });

  test('浏览器端（无 Electron 桥）不改动偏好', () => {
    assert.equal(shouldHideElectronMenuBar(false, WINDOWS_UA), false);
    assert.equal(shouldHideElectronMenuBar(false, MAC_UA), false);
  });
});

describe('applyElectronMenuBarPolicy', () => {
  test('Windows Electron 以 hidden 写入 window.menuBarVisibility（会话级作用域）', async () => {
    const calls: Array<{ name: string; value: string; scope: string }> = [];
    const applied = await applyElectronMenuBarPolicy(
      {
        async set(name, value, scope) {
          calls.push({ name, value, scope });
        }
      },
      'session',
      true,
      WINDOWS_UA
    );
    assert.equal(applied, true);
    assert.deepEqual(calls, [
      { name: MENU_BAR_VISIBILITY_PREFERENCE, value: 'hidden', scope: 'session' }
    ]);
  });

  test('macOS Electron 不写入偏好', async () => {
    let called = false;
    const applied = await applyElectronMenuBarPolicy(
      {
        async set() {
          called = true;
        }
      },
      'session',
      true,
      MAC_UA
    );
    assert.equal(applied, false);
    assert.equal(called, false);
  });

  test('浏览器端即使 UA 为 Windows 也不写入偏好', async () => {
    let called = false;
    const applied = await applyElectronMenuBarPolicy(
      {
        async set() {
          called = true;
        }
      },
      'session',
      false,
      WINDOWS_UA
    );
    assert.equal(applied, false);
    assert.equal(called, false);
  });
});
