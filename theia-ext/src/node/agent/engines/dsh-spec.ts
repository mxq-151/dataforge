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
  const cliSuffix = path.join(
    'Resources',
    'app.asar',
    'dsh',
    'node_modules',
    '@deepseek-ai',
    'dsh-desktop-host',
    'lib',
    'cli.js'
  );

  const bin = override?.binPath?.trim() || process.env.DATAFORGE_DSH_BIN?.trim();
  if (bin && fs.existsSync(bin)) {
    if (bin.endsWith('.js') && app) {
      return {
        command: path.join(app, 'MacOS', 'DeepSeek Harness'),
        baseArgs: ['--expose-internals', bin],
        env: { ELECTRON_RUN_AS_NODE: '1' }
      };
    }
    return { command: bin, baseArgs: [], env: {} };
  }

  const repo = repoRoot();
  const roots = [
    process.env.DATAFORGE_RESOURCES_DIR,
    repo ? path.join(repo, 'scripts') : '',
    repo ? path.join(repo, 'resources', 'binaries') : '',
    path.join(process.resourcesPath ?? '', 'binaries')
  ].filter((dir): dir is string => !!dir);
  for (const root of roots) {
    for (const name of process.platform === 'win32' ? ['dsh.cmd', 'dsh.exe'] : ['dsh']) {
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
      command: path.join(app, 'MacOS', 'DeepSeek Harness'),
      baseArgs: ['--expose-internals', path.join(app, cliSuffix)],
      env: { ELECTRON_RUN_AS_NODE: '1' }
    };
  }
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
  'df-ontology-gateway',
  'df-protocol-compiler',
  'df-diff-watcher',
  'df-orchestrator',
  'df-analyzer',
  'df-docs-mode',
  'df-code-mode',
  'df-onto-mode',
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
