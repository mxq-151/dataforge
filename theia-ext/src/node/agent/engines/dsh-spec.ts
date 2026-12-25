/**
 * dsh 引擎的唯一启动规格：命令解析、模型归一化、DSH_HOME、profile/patch 生成、
 * 插件挂载、环境注入与 handshake 就绪。DshAdapter 经 AgentService 使用这里的实现。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { EngineRuntimeConfig } from '../../../common/agent/engine.js';
import type { SidecarLaunch, SidecarSpec } from '../supervisor.js';
import { findRepoRoot, moduleDir } from '../../repo-root.js';

export const DSH_ENGINE_ID = 'dsh';
export const DEFAULT_DSH_PROFILE = 'dataforge';

export interface DshPluginMount {
  id: string;
  /** 插件源目录（含 index.mjs） */
  sourceDir: string;
}

export interface DshLaunchPlan {
  launch: SidecarLaunch;
  dshHome: string;
  profile: string;
  provider: string;
  uiProvider: string;
  model: string;
  apiKey?: string;
  baseUrl?: string;
  contextWindow: number;
}

function repoRoot(): string | null {
  // 模块目录向上找仓库根，bundle 与打包环境都安全。
  return findRepoRoot(moduleDir(import.meta.url) ?? process.cwd());
}

function electronAppContents(configured?: string): string | undefined {
  if (configured?.trim()) {
    return configured.trim();
  }
  if (process.env.DATAFORGE_DSH_APP?.trim()) {
    return process.env.DATAFORGE_DSH_APP.trim();
  }
  // Windows：安装包内置 Harness（<resources>/harness-runtime）即 app 根。
  if (process.platform === 'win32') {
    return windowsHarnessRoot(process.resourcesPath, repoRoot());
  }
  try {
    for (const entry of fs.readdirSync('/Volumes')) {
      if (!/^DeepSeek Harness/.test(entry)) {
        continue;
      }
      const contents = path.join('/Volumes', entry, 'DeepSeek Harness.app', 'Contents');
      if (fs.existsSync(path.join(contents, 'MacOS', 'DeepSeek Harness'))) {
        return contents;
      }
    }
  } catch {
    // 非 macOS 或未挂载 dmg
  }
  return undefined;
}

function findOnPath(name: string): string | null {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) {
      continue;
    }
    const candidate = path.join(dir, name);
    try {
      if (fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // 忽略不可访问目录
    }
  }
  return null;
}

/** Harness 桌面端可执行文件名（macOS 在 .app/Contents/MacOS，Windows 解包在根目录）。 */
const WINDOWS_HARNESS_EXE = 'DeepSeek Harness.exe';
/** cli.js 在 Harness 包内的相对路径（Windows 下 Resources 大小写不敏感）。 */
const HARNESS_CLI_SUFFIX = path.join(
  'Resources',
  'app.asar',
  'dsh',
  'node_modules',
  '@deepseek-ai',
  'dsh-desktop-host',
  'lib',
  'cli.js'
);

function harnessExePath(appDir: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? path.join(appDir, WINDOWS_HARNESS_EXE) : path.join(appDir, 'MacOS', 'DeepSeek Harness');
}

/** Windows 内置 Harness 根目录探测：安装布局 <resources>/harness-runtime，仓库开发布局 electron-app/harness-runtime。 */
export function windowsHarnessRoot(resourcesPath?: string, repo?: string | null): string | undefined {
  const candidates = [
    resourcesPath ? path.join(resourcesPath, 'harness-runtime') : '',
    repo ? path.join(repo, 'electron-app', 'harness-runtime') : ''
  ].filter((dir): dir is string => !!dir);
  for (const dir of candidates) {
    try {
      if (fs.existsSync(path.join(dir, WINDOWS_HARNESS_EXE)) && fs.existsSync(path.join(dir, 'Resources', 'app.asar'))) {
        return dir;
      }
    } catch {
      // 忽略不可访问目录
    }
  }
  return undefined;
}

/**
 * Windows 直接启动内置 Harness 的 launch（不经过任何 .cmd）。
 *
 * 为什么绕开 dsh.cmd：
 * 1) Node ≥ 20.12/18.20（CVE-2024-27980 修复）在 shell:false 下 spawn 批处理会同步抛 EINVAL；
 * 2) cmd.exe 按 OEM 代码页（中文系统 GBK）逐字节解析批处理，UTF-8 中文注释会被误读成命令。
 * 直接以 ELECTRON_RUN_AS_NODE=1 启动 Harness exe，与官方 dsh.cmd 语义同构，两个坑同时绕开。
 * cli.js 在 app.asar 内，RUN_AS_NODE 模式下 Electron 的 fs 补丁可读 asar（官方 dsh.cmd 即如此）。
 * 纯函数便于测试；app.asar 内路径在 asar 外部 fs.exists 不可见，故只校验 exe 与 app.asar 文件本体。
 */
export function windowsHarnessLaunch(options: {
  platform?: NodeJS.Platform;
  app?: string;
  resourcesPath?: string;
  repo?: string | null;
}): { command: string; baseArgs: string[]; env: Record<string, string> } | null {
  if ((options.platform ?? process.platform) !== 'win32') {
    return null;
  }
  const root =
    options.app?.trim() || windowsHarnessRoot(options.resourcesPath, options.repo ?? null);
  if (!root) {
    return null;
  }
  const exe = path.join(root, WINDOWS_HARNESS_EXE);
  try {
    if (!fs.existsSync(exe) || !fs.existsSync(path.join(root, 'Resources', 'app.asar'))) {
      return null;
    }
  } catch {
    return null;
  }
  return {
    command: exe,
    baseArgs: ['--expose-internals', path.join(root, HARNESS_CLI_SUFFIX)],
    env: { ELECTRON_RUN_AS_NODE: '1' }
  };
}

export function normalizeDshBaseUrl(raw: string | undefined): string | undefined {
  const value = raw?.trim();
  if (!value) {
    return undefined;
  }
  let url = value.replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(url)) {
    url = `https://${url}`;
  }
  url = url
    .replace(/\/v1\/chat\/completions$/i, '')
    .replace(/\/chat\/completions$/i, '')
    .replace(/\/v1\/messages$/i, '')
    .replace(/\/messages$/i, '');
  if (/^https?:\/\/api\.deepseek\.com(\/v1)?$/i.test(url)) {
    return 'https://api.deepseek.com/anthropic';
  }
  return url.replace(/\/v1$/i, '') || undefined;
}

export function modelContextWindow(model: string): number {
  const id = (model || '').toLowerCase();
  if (id.includes('deepseek-v4') || id.includes('deepseek-flash')) {
    return 1_000_000;
  }
  if (id.includes('claude')) {
    return 200_000;
  }
  if (id.includes('qwen')) {
    return 32_000;
  }
  return 128_000;
}

/**
 * 设置页的 provider 名 → dsh 注册的 provider 名。
 * `deepseek`（以及旧的 `deepseek-relay`）在 dsh 里统一是 `deepseek-official`。
 */
export function toDshProvider(provider: string): string {
  return provider === 'deepseek' || provider === 'deepseek-relay' ? 'deepseek-official' : provider;
}

function resolveModel(config: EngineRuntimeConfig): {
  provider: string;
  uiProvider: string;
  model: string;
  reasoningEffort: 'off' | 'low' | 'high' | 'max';
  apiKey?: string;
  baseUrl?: string;
} {
  const model = config.model.id?.trim() || 'deepseek-flash';
  const uiProvider = config.model.provider?.trim() || 'deepseek';
  const provider = toDshProvider(uiProvider);
  const reasoningEffort = config.model.reasoningEffort ?? 'high';
  return {
    provider,
    uiProvider,
    model,
    reasoningEffort,
    apiKey: config.model.apiKey,
    baseUrl: normalizeDshBaseUrl(config.model.baseUrl)
  };
}

function resolveDshHome(config: EngineRuntimeConfig): string {
  const candidate =
    config.engines?.dsh?.home?.trim() ||
    process.env.DATAFORGE_DSH_HOME?.trim() ||
    path.join(os.homedir(), '.dataforge', 'dsh-home');
  fs.mkdirSync(candidate, { recursive: true });
  return candidate;
}

const PERSONA = [
  'You are DataForge, an assistant embedded in the desktop IDE.',
  'Two modules use this agent: "开发助手" (warehouse development) and "数据探索" (natural-language SQL).',
  'Follow the user language. Prefer concrete table/column names from the current workspace.',
  'For data exploration, produce readable SQL and explain assumptions; never invent tables.',
  'For development tasks, inspect the workspace before editing and keep changes minimal.',
  'You run on {{model}} via DeepSeek Harness.'
].join(' ');

/**
 * 裁剪 DataForge 会话用不到的原生工具插件行：这些工具已被 DataForge guard 拒绝，
 * 但 schema 仍会在每次模型请求的 tools 中携带（实测约 20.6KB/请求），禁用可显著降低固定 token 开销。
 * DataForge 的读取/查找/列举统一由受管 workspace_list/workspace_read/workspace_search 提供。
 */
export const DATAFORGE_DISABLED_NATIVE_TOOL_PLUGINS = [
  'tool-working-directory',
  'tool-bash',
  'tool-pwsh',
  'tool-jobs',
  'tool-fs',
  'tool-fs-search',
  'tool-skill',
  'tool-todo',
  'tool-goal',
  'tool-subagent',
  'tool-subagent-fork',
  'tool-subagent-control',
  'tool-agent-team',
  'tool-workflow',
  'tool-web'
] as const;

/** 生成可写 profile；patch 的 config 是整体替换，必须重述字段。 */
export function ensureDshProfile(options: {
  dshHome: string;
  profile: string;
  provider: string;
  model: string;
  /** ACP 新建会话的默认思考强度；UI 配置缺省为 high。 */
  reasoningEffort?: 'off' | 'low' | 'high' | 'max';
  plugins?: DshPluginMount[];
}): { patchPath: string; profileDir: string } {
  const profileDir = path.join(options.dshHome, 'profiles', options.profile);
  const pluginsDir = path.join(profileDir, 'plugins');
  fs.mkdirSync(pluginsDir, { recursive: true });

  fs.writeFileSync(
    path.join(profileDir, 'package.json'),
    `${JSON.stringify(
      {
        name: `dsh-profile-${options.profile}`,
        private: true,
        dependencies: {},
        dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-acp-app'] } }
      },
      null,
      2
    )}\n`
  );
  fs.writeFileSync(path.join(profileDir, 'cordis.yml'), '[]\n');
  fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), '[]\n');

  const insert: string[] = [];
  for (const plugin of options.plugins ?? []) {
    const target = path.join(pluginsDir, plugin.id);
    fs.rmSync(target, { recursive: true, force: true });
    fs.cpSync(plugin.sourceDir, target, { recursive: true });
    insert.push('    - id: ' + plugin.id, '      name: ' + JSON.stringify(`file://${path.join(target, 'index.mjs')}`));
  }

  const disabledRows = DATAFORGE_DISABLED_NATIVE_TOOL_PLUGINS.flatMap(id => [`- id: ${id}`, '  disabled: true']);
  const patch = [
    '- id: system-prompt',
    '  config:',
    '    personaPrefix: >-',
    `      ${PERSONA}`,
    '- id: acp',
    '  config:',
    `    provider: ${options.provider}`,
    `    model: ${options.model}`,
    `    reasoningEffort: ${options.reasoningEffort ?? 'high'}`,
    '- id: session-title-llm',
    '  disabled: true',
    '- id: hmr',
    '  disabled: true',
    ...disabledRows,
    ...(insert.length > 0 ? ['- insert:', ...insert] : []),
    ''
  ].join('\n');
  const patchPath = path.join(profileDir, 'dataforge.patch.yml');
  fs.writeFileSync(patchPath, patch);
  return { patchPath, profileDir };
}

function resolveDshCommand(config: EngineRuntimeConfig): { command: string; baseArgs: string[]; env: Record<string, string> } | null {
  const override = config.engines?.dsh;
  const app = electronAppContents(override?.appPath);

  const bin = override?.binPath?.trim() || process.env.DATAFORGE_DSH_BIN?.trim();
  if (bin && fs.existsSync(bin)) {
    if (bin.endsWith('.js') && app) {
      return {
        command: harnessExePath(app),
        baseArgs: ['--expose-internals', bin],
        env: { ELECTRON_RUN_AS_NODE: '1' }
      };
    }
    // 直接指定 Node 脚本（.js/.cjs/.mjs）且无 Harness app：用当前 Node 执行，
    // 跨平台一致且 Windows 下不经过 cmd.exe 批处理通道（避免孙进程残留）。
    if (/\.(js|cjs|mjs)$/i.test(bin)) {
      return { command: process.execPath, baseArgs: [bin], env: {} };
    }
    return { command: bin, baseArgs: [], env: {} };
  }

  // Windows：优先直接启动内置 Harness exe，绝不返回 .cmd（EINVAL + GBK 两类故障，见 windowsHarnessLaunch）。
  const windowsDirect = windowsHarnessLaunch({ app });
  if (windowsDirect) {
    return windowsDirect;
  }

  const repo = repoRoot();
  const roots = [
    process.env.DATAFORGE_RESOURCES_DIR,
    repo ? path.join(repo, 'scripts') : '',
    repo ? path.join(repo, 'resources', 'binaries') : '',
    path.join(process.resourcesPath ?? '', 'binaries')
  ].filter((dir): dir is string => !!dir);
  // win32 只接受真正的 .exe：dsh.cmd 经 supervisor 的批处理通道也起得来，但直启 Harness 更稳（少一层 cmd.exe）。
  for (const root of roots) {
    for (const name of process.platform === 'win32' ? ['dsh.exe'] : ['dsh']) {
      const candidate = path.join(root, name);
      try {
        if (fs.statSync(candidate).isFile()) {
          return {
            command: candidate,
            baseArgs: [],
            // scripts/dsh 是 shell wrapper；显式 appPath 必须传给它，
            // 否则 wrapper 只看 DATAFORGE_DSH_APP/挂载卷，配置会被静默忽略。
            env: app ? { DATAFORGE_DSH_APP: app } : {},
          };
        }
      } catch {
        // 继续
      }
    }
  }

  if (app && fs.existsSync(path.join(app, 'Resources', 'app.asar'))) {
    return {
      command: harnessExePath(app),
      baseArgs: ['--expose-internals', path.join(app, HARNESS_CLI_SUFFIX)],
      env: { ELECTRON_RUN_AS_NODE: '1' }
    };
  }
  // PATH 兜底允许 dsh.cmd（独立安装的 Harness），由 supervisor 的批处理通道启动。
  const onPath = findOnPath(process.platform === 'win32' ? 'dsh.cmd' : 'dsh');
  return onPath ? { command: onPath, baseArgs: [], env: {} } : null;
}

export function buildDshPlan(
  config: EngineRuntimeConfig,
  plugins?: DshPluginMount[],
  runtimeEnv?: Record<string, string>,
): DshLaunchPlan | null {
  const resolved = resolveDshCommand(config);
  if (!resolved) {
    return null;
  }
  const model = resolveModel(config);
  const dshHome = resolveDshHome(config);
  const profile = config.engines?.dsh?.profile?.trim() || DEFAULT_DSH_PROFILE;
  const { patchPath } = ensureDshProfile({
    dshHome,
    profile,
    provider: model.provider,
    model: model.model,
    reasoningEffort: model.reasoningEffort,
    plugins
  });
  const cwd = config.cwd?.trim() || path.join(os.homedir(), '.dataforge');
  fs.mkdirSync(cwd, { recursive: true });

  return {
    launch: {
      command: resolved.command,
      args: [...resolved.baseArgs, '--profile', profile, '--patch', patchPath],
      cwd,
      env: {
        ...resolved.env,
        DSH_HOME: dshHome,
        ...(model.apiKey ? { DEEPSEEK_API_KEY: model.apiKey } : {}),
        ...(model.baseUrl ? { DEEPSEEK_BASE_URL: model.baseUrl } : {}),
        ...(config.backend?.host ? { DATAFORGE_API_HOST: config.backend.host } : {}),
        ...(config.backend?.marquezApiUrl ? { MARQUEZ_API_URL: config.backend.marquezApiUrl } : {}),
        ...runtimeEnv,
        DATAFORGE_DSH_SESSION_CONTEXT_DIR: path.join(dshHome, 'dataforge-session-contexts')
      }
    },
    dshHome,
    profile,
    provider: model.provider,
    uiProvider: model.uiProvider,
    model: model.model,
    apiKey: model.apiKey,
    baseUrl: model.baseUrl,
    contextWindow: modelContextWindow(model.model)
  };
}

/** 插件按服务依赖顺序挂载；preset 仅为独立 dsh UI 注册，不依赖 ACP preset 组合。 */
export const DATAFORGE_DSH_PLUGIN_IDS = [
  'df-vds',
  'df-semspec-gateway',
  'df-protocol-compiler',
  'df-diff-watcher',
  'df-orchestrator',
  'df-analyzer',
  'df-docs-mode',
  'df-code-mode',
  'df-data-mode',
  'df-presets'
] as const;

/** 查找随包/仓库内的 dsh 插件产物；找到资源根后必须齐全，避免静默以残缺能力启动。 */
export function resolveDshPlugins(): DshPluginMount[] {
  const repo = repoRoot();
  const roots = [
    process.env.DATAFORGE_RESOURCES_DIR,
    repo ? path.join(repo, 'resources') : '',
    process.resourcesPath ?? ''
  ].filter((dir): dir is string => !!dir);
  for (const root of roots) {
    const pluginRoot = path.join(root, 'dsh-plugins');
    if (!fs.existsSync(pluginRoot)) continue;
    const plugins: DshPluginMount[] = [];
    const missing: string[] = [];
    for (const id of DATAFORGE_DSH_PLUGIN_IDS) {
      const sourceDir = path.join(pluginRoot, id);
      if (fs.existsSync(path.join(sourceDir, 'index.mjs'))) plugins.push({ id, sourceDir });
      else missing.push(id);
    }
    if (plugins.length === 0) continue;
    if (missing.length > 0) {
      throw new Error(`E_DSH_PLUGINS_INCOMPLETE: ${pluginRoot} 缺少 ${missing.join(', ')}；请先运行 npm run build:dsh-plugins`);
    }
    return plugins;
  }
  throw new Error('E_DSH_PLUGINS_UNAVAILABLE: 未找到 resources/dsh-plugins；请先运行 npm run build:dsh-plugins');
}

export function createDshSpec(
  config: EngineRuntimeConfig,
  plugins?: DshPluginMount[],
  runtimeEnv?: Record<string, string>,
): SidecarSpec {
  return {
    id: DSH_ENGINE_ID,
    resolveLaunch: () => buildDshPlan(config, plugins, runtimeEnv)?.launch ?? null,
    readiness: { kind: 'handshake', timeoutMs: 60_000 },
    shutdown: { signal: 'SIGTERM', graceMs: 3000 },
    restart: { maxAttempts: 1, backoffMs: 1000 }
  };
}
