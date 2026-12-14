import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  DATAFORGE_DSH_PLUGIN_IDS,
  buildDshPlan,
  ensureDshProfile,
  modelContextWindow,
  normalizeDshBaseUrl,
  resolveDshPlugins
} from '../src/node/agent/engines/dsh-spec.js';

function temporaryRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `df-dsh-spec-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`));
}

test('resolveDshPlugins：按依赖顺序返回 9 个插件，残缺资源明确失败', () => {
  const root = temporaryRoot();
  const previous = process.env.DATAFORGE_RESOURCES_DIR;
  const pluginRoot = path.join(root, 'dsh-plugins');
  try {
    process.env.DATAFORGE_RESOURCES_DIR = root;
    for (const id of DATAFORGE_DSH_PLUGIN_IDS) {
      fs.mkdirSync(path.join(pluginRoot, id), { recursive: true });
      fs.writeFileSync(path.join(pluginRoot, id, 'index.mjs'), `export const name = ${JSON.stringify(id)};\n`);
    }
    const plugins = resolveDshPlugins();
    assert.deepEqual(plugins.map(plugin => plugin.id), [...DATAFORGE_DSH_PLUGIN_IDS]);

    fs.rmSync(path.join(pluginRoot, 'df-code-mode', 'index.mjs'));
    assert.throws(() => resolveDshPlugins(), /E_DSH_PLUGINS_INCOMPLETE.*df-code-mode/);
  } finally {
    if (previous === undefined) delete process.env.DATAFORGE_RESOURCES_DIR;
    else process.env.DATAFORGE_RESOURCES_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ensureDshProfile：复制全部插件并生成存在的 file:// 入口', () => {
  const root = temporaryRoot();
  try {
    const sourceRoot = path.join(root, 'resources', 'dsh-plugins');
    for (const id of DATAFORGE_DSH_PLUGIN_IDS) {
      fs.mkdirSync(path.join(sourceRoot, id), { recursive: true });
      fs.writeFileSync(path.join(sourceRoot, id, 'index.mjs'), 'export const name = "x";\n');
    }
    const plugins = [...DATAFORGE_DSH_PLUGIN_IDS].map(id => ({ id, sourceDir: path.join(sourceRoot, id) }));
    const dshHome = path.join(root, 'home');
    const { patchPath, profileDir } = ensureDshProfile({
      dshHome,
      profile: 'dataforge-test',
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      reasoningEffort: 'high',
      plugins
    });
    const patch = fs.readFileSync(patchPath, 'utf8');
    assert.match(patch, /id: acp[\s\S]*model: deepseek-flash[\s\S]*reasoningEffort: high/);
    for (const id of DATAFORGE_DSH_PLUGIN_IDS) {
      const mounted = path.join(profileDir, 'plugins', id, 'index.mjs');
      assert.ok(fs.existsSync(mounted), `${id} 应被复制`);
      assert.ok(patch.includes(`file://${mounted}`), `${id} 应出现在 patch`);
    }
    assert.ok(patch.indexOf('df-vds') < patch.indexOf('df-ontology-gateway'));
    assert.ok(patch.indexOf('df-ontology-gateway') < patch.indexOf('df-protocol-compiler'));
    assert.ok(!patch.includes('dataforge-tools'));
    assert.ok(!patch.includes('dataforge-docs'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('buildDshPlan：显式 appPath 传递给 scripts/dsh wrapper', () => {
  const root = temporaryRoot();
  const previousResources = process.env.DATAFORGE_RESOURCES_DIR;
  const previousBin = process.env.DATAFORGE_DSH_BIN;
  try {
    const appPath = path.join(root, 'DeepSeek Harness.app', 'Contents');
    fs.mkdirSync(path.join(appPath, 'MacOS'), { recursive: true });
    fs.writeFileSync(path.join(appPath, 'MacOS', 'DeepSeek Harness'), '');
    const dshHome = path.join(root, 'home');
    const plan = buildDshPlan({
      engine: 'dsh',
      model: { provider: 'deepseek', id: 'deepseek-flash' },
      cwd: root,
      permissionMode: 'auto',
      engines: { dsh: { home: dshHome, appPath } },
    });
    assert.ok(plan);
    assert.equal(plan.launch.env.DATAFORGE_DSH_APP, appPath);
  } finally {
    if (previousResources === undefined) delete process.env.DATAFORGE_RESOURCES_DIR;
    else process.env.DATAFORGE_RESOURCES_DIR = previousResources;
    if (previousBin === undefined) delete process.env.DATAFORGE_DSH_BIN;
    else process.env.DATAFORGE_DSH_BIN = previousBin;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('dsh 模型路由：Base URL 归一化与中国区模型窗口', () => {
  assert.equal(normalizeDshBaseUrl(''), undefined);
  assert.equal(normalizeDshBaseUrl('api.deepseek.com/v1'), 'https://api.deepseek.com/anthropic');
  assert.equal(normalizeDshBaseUrl('https://api.deepseek.com'), 'https://api.deepseek.com/anthropic');
  assert.equal(normalizeDshBaseUrl('https://api.deepseek.com/v1'), 'https://api.deepseek.com/anthropic');
  assert.equal(normalizeDshBaseUrl('https://api.deepseek.com/anthropic/v1'), 'https://api.deepseek.com/anthropic');
  assert.equal(normalizeDshBaseUrl('https://gateway.example.com/anthropic/v1/'), 'https://gateway.example.com/anthropic');
  assert.equal(normalizeDshBaseUrl('https://gateway.example.com/v1/chat/completions'), 'https://gateway.example.com');
  assert.equal(modelContextWindow('deepseek-flash'), 1_000_000);
  assert.equal(modelContextWindow('deepseek-v4-pro'), 1_000_000);
  assert.equal(modelContextWindow('deepseek-chat'), 128_000);
});
