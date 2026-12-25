import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  DATAFORGE_DISABLED_NATIVE_TOOL_PLUGINS,
  DATAFORGE_DSH_PLUGIN_IDS,
  buildDshPlan,
  ensureDshProfile,
  modelContextWindow,
  normalizeDshBaseUrl,
  resolveDshPlugins,
  windowsHarnessLaunch,
  windowsHarnessRoot
} from '../src/node/agent/engines/dsh-spec.js';
import { buildWindowsBatchSpawn } from '../src/node/agent/supervisor.js';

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

test('ensureDshProfile：复制全部插件并生成存在的 file:// 入口', (ctx) => {
  // file:// 插件入口的断言基于 POSIX 路径；Windows 盘符/反斜杠编码不同，跳过该平台断言。
  if (process.platform === 'win32') ctx.skip('file:// 插件入口断言为 POSIX 路径语义');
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
    // 原生工具目录裁剪：所有无用原生工具插件行被禁用（降低每步 tools schema 固定 token）。
    for (const rowId of DATAFORGE_DISABLED_NATIVE_TOOL_PLUGINS) {
      assert.match(patch, new RegExp(`- id: ${rowId}\\n  disabled: true`), `${rowId} 应被禁用`);
    }
    for (const rowId of ['tool-bash', 'tool-pwsh', 'tool-jobs', 'tool-fs', 'tool-fs-search', 'tool-workflow', 'tool-web', 'tool-subagent', 'tool-subagent-fork']) {
      assert.ok((DATAFORGE_DISABLED_NATIVE_TOOL_PLUGINS as readonly string[]).includes(rowId), `${rowId} 应在裁剪清单中`);
    }
    for (const id of DATAFORGE_DSH_PLUGIN_IDS) {
      const mounted = path.join(profileDir, 'plugins', id, 'index.mjs');
      assert.ok(fs.existsSync(mounted), `${id} 应被复制`);
      assert.ok(patch.includes(`file://${mounted}`), `${id} 应出现在 patch`);
    }
    assert.ok(patch.indexOf('df-vds') < patch.indexOf('df-semspec-gateway'));
    assert.ok(patch.indexOf('df-semspec-gateway') < patch.indexOf('df-protocol-compiler'));
    assert.ok(!patch.includes('dataforge-tools'));
    assert.ok(!patch.includes('dataforge-docs'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('buildDshPlan：显式 appPath 传递给 scripts/dsh wrapper', (ctx) => {
  // 该用例构造 macOS .app/Contents 布局（MacOS/DeepSeek Harness），Windows 上
  // 引擎走 .exe 直启路径，不认该布局；此断言仅对 macOS 有意义。
  if (process.platform === 'win32') ctx.skip('macOS .app 布局断言');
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

test('windowsHarnessLaunch：安装布局直接返回 Harness exe，不经任何 .cmd', () => {
  const root = temporaryRoot();
  try {
    fs.writeFileSync(path.join(root, 'DeepSeek Harness.exe'), 'exe');
    fs.mkdirSync(path.join(root, 'resources'), { recursive: true });
    fs.writeFileSync(path.join(root, 'resources', 'app.asar'), 'asar');

    // 显式 app 根
    const launch = windowsHarnessLaunch({ platform: 'win32', app: root });
    assert.ok(launch);
    assert.equal(launch.command, path.join(root, 'DeepSeek Harness.exe'));
    assert.equal(launch.baseArgs[0], '--expose-internals');
    assert.match(launch.baseArgs[1], /app\.asar[\\/]dsh[\\/]node_modules[\\/]@deepseek-ai[\\/]dsh-desktop-host[\\/]lib[\\/]cli\.js$/);
    assert.equal(launch.env.ELECTRON_RUN_AS_NODE, '1');

    // resourcesPath 自动探测（安装布局：<安装>/resources/harness-runtime）
    const installRes = path.join(root, 'install-resources');
    fs.mkdirSync(path.join(installRes, 'harness-runtime', 'resources'), { recursive: true });
    fs.writeFileSync(path.join(installRes, 'harness-runtime', 'DeepSeek Harness.exe'), 'exe');
    fs.writeFileSync(path.join(installRes, 'harness-runtime', 'resources', 'app.asar'), 'asar');
    const detected = windowsHarnessLaunch({ platform: 'win32', resourcesPath: installRes, repo: null });
    assert.ok(detected);
    assert.equal(detected.command, path.join(installRes, 'harness-runtime', 'DeepSeek Harness.exe'));

    // windowsHarnessRoot 同步验证开发布局
    const repo = temporaryRoot();
    try {
      const devRoot = path.join(repo, 'electron-app', 'harness-runtime');
      fs.mkdirSync(path.join(devRoot, 'resources'), { recursive: true });
      fs.writeFileSync(path.join(devRoot, 'DeepSeek Harness.exe'), 'exe');
      fs.writeFileSync(path.join(devRoot, 'resources', 'app.asar'), 'asar');
      assert.equal(windowsHarnessRoot(undefined, repo), devRoot);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }

    // exe 缺失 → null
    fs.rmSync(path.join(root, 'DeepSeek Harness.exe'));
    assert.equal(windowsHarnessLaunch({ platform: 'win32', app: root }), null);

    // 非 Windows 平台 → null
    assert.equal(windowsHarnessLaunch({ platform: 'darwin', app: root }), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('buildWindowsBatchSpawn：.cmd 经 cmd.exe /s /c 且参数逐个加引号', () => {
  const batch = buildWindowsBatchSpawn('C:\\app\\d sh.cmd', ['--patch', 'C:\\data dir\\a b.patch.yml'], 'win32');
  assert.ok(batch);
  assert.equal(batch.file, process.env.comspec || 'cmd.exe');
  assert.deepEqual(batch.args.slice(0, 3), ['/d', '/s', '/c']);
  const line = batch.args[3] ?? '';
  assert.match(line, /^".*"$/);
  assert.match(line, /"C:\\app\\d sh\.cmd" --patch "C:\\data dir\\a b\.patch\.yml""$/);

  // 普通 exe 不走批处理通道；非 Windows 平台同样返回 null
  assert.equal(buildWindowsBatchSpawn('C:\\app\\dsh.exe', [], 'win32'), null);
  assert.equal(buildWindowsBatchSpawn('C:\\app\\dsh.cmd', [], 'darwin'), null);
});
