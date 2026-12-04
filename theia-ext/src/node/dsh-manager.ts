/**
 * dsh sidecar 管理（取代原 opencode-manager）。
 *
 * - 在 127.0.0.1:4096 启动协议桥（opencode v2 REST + SSE），前端零改动。
 * - 以 ACP profile 启动 dsh 子进程，注入模型 / 凭据 / DataForge 后端环境变量。
 * - 在 $DSH_HOME/profiles/dataforge 下生成可写 profile 与 patch（覆盖 provider/model
 *   和 DataForge 人格前缀），不使用测试目录里的 headless 插件（headless 是一次性任务模式）。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AcpClient, type AcpLaunch } from './dsh/acp-client.js';
import { DshBridge } from './dsh/bridge.js';
import { findRepoRoot, moduleDir } from './repo-root.js';

export const SERVER_PORT = 4096;
export const SERVER_URL = `http://127.0.0.1:${SERVER_PORT}`;

/** 与前端 OpenCodeConfig 对齐（字段名保持不变，避免 UI 迁移）。 */
export interface AgentLLMModel {
  id?: string;
  name?: string;
  providerID?: string;
  providerId?: string;
  modelID?: string;
  modelId?: string;
  apiKey?: string;
  baseUrl?: string;
  useResponsesApi?: boolean;
  reasoningEffort?: string;
}

export interface AgentConfig {
  modelProvider?: string;
  model?: string;
  apiKey?: string;
  baseUrl?: string;
  llmModels?: AgentLLMModel[];
  cwd?: string;
  backendHost?: string;
  authToken?: string;
  marquezApiUrl?: string;
  username?: string;
  /** 工具审批策略（与前端 permissionMode 对齐） */
  permissionMode?: 'auto' | 'reject' | 'ask';
  /** dsh 专属：可写 DSH_HOME，默认 ~/.dataforge/dsh-home */
  dshHome?: string;
}

export interface AgentStatus {
  running: boolean;
  url: string;
  pid?: number;
  model?: string;
  cwd?: string;
  error?: string;
}

interface ManagerState {
  bridge?: DshBridge;
  client?: AcpClient;
  model?: string;
  cwd?: string;
  lastError?: string;
}

const state: ManagerState = {};
const PROFILE_NAME = 'dataforge';

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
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

/** 仓库根：bundle 与 tsc 布局通用（固定层数在 electron bundle 里会解析错）。 */
function repoRoot(): string | null {
  return findRepoRoot(moduleDir(import.meta.url) ?? process.cwd());
}

function electronAppContents(): string | undefined {
  const configured = process.env.DATAFORGE_DSH_APP?.trim();
  if (configured) {
    return configured;
  }
  try {
    const entries = fs.readdirSync('/Volumes');
    for (const entry of entries) {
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

/**
 * 解析 dsh 启动命令。
 *
 * 优先级：DATAFORGE_DSH_BIN（可执行 wrapper 或 packaged cli.js）→ 随包 wrapper →
 * dmg 内 packaged CLI（自动拼 Electron-as-Node）→ PATH 上的 dsh。
 */
export function resolveDshLaunch(): AcpLaunch | null {
  const fromEnv = process.env.DATAFORGE_DSH_BIN?.trim();
  const app = electronAppContents();
  const cliSuffix = path.join('Resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js');

  if (fromEnv && fs.existsSync(fromEnv)) {
    if (fromEnv.endsWith('.js') && app) {
      return {
        command: path.join(app, 'MacOS', 'DeepSeek Harness'),
        args: ['--expose-internals', fromEnv],
        env: { ELECTRON_RUN_AS_NODE: '1' }
      };
    }
    return { command: fromEnv, args: [], env: {} };
  }

  const repo = repoRoot();
  const roots = [
    process.env.DATAFORGE_RESOURCES_DIR,
    // 仓库内的 wrapper 是跟踪文件；resources/binaries 是构建产物目录。
    repo ? path.join(repo, 'scripts') : '',
    repo ? path.join(repo, 'electron-app', 'resources', 'binaries') : '',
    repo ? path.join(repo, 'resources', 'binaries') : '',
    path.join(process.resourcesPath ?? '', 'binaries')
  ].filter((dir): dir is string => !!dir);
  for (const root of roots) {
    for (const name of process.platform === 'win32' ? ['dsh.cmd', 'dsh.exe'] : ['dsh']) {
      const candidate = path.join(root, name);
      try {
        if (fs.statSync(candidate).isFile()) {
          return { command: candidate, args: [], env: {} };
        }
      } catch {
        // 继续尝试
      }
    }
  }

  // app.asar 是单个归档文件，cli.js 是归档内的虚拟路径，不能对虚拟路径做 existsSync。
  if (app && fs.existsSync(path.join(app, 'Resources', 'app.asar'))) {
    return {
      command: path.join(app, 'MacOS', 'DeepSeek Harness'),
      args: ['--expose-internals', path.join(app, cliSuffix)],
      env: { ELECTRON_RUN_AS_NODE: '1' }
    };
  }
  const onPath = findOnPath(process.platform === 'win32' ? 'dsh.cmd' : 'dsh');
  return onPath ? { command: onPath, args: [], env: {} } : null;
}

/** 保留旧函数名，便于其它代码/文档平滑迁移。 */
export const resolveOpencodeBin = (): string | null => resolveDshLaunch()?.command ?? null;

function resolveDshHome(config: AgentConfig): string {
  const candidate =
    config.dshHome?.trim() ||
    process.env.DATAFORGE_DSH_HOME?.trim() ||
    path.join(os.homedir(), '.dataforge', 'dsh-home');
  fs.mkdirSync(candidate, { recursive: true });
  return candidate;
}

/**
 * dsh 的 DeepSeek 适配器走 Anthropic Messages：请求路径是 `<base>/v1/messages`。
 * 设置页按 OpenAI 习惯填 `https://api.deepseek.com` 或 `.../v1` 时会得到 404，
 * 这里统一归一化到 `https://api.deepseek.com/anthropic`，并剥掉重复的 `/v1`。
 */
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
  // dsh 自己会拼 /v1/messages，base 再带 /v1 会变成 /v1/v1/messages。
  url = url.replace(/\/v1$/i, '');
  return url || undefined;
}

/** 模型窗口：前端进度条会取 API 值与硬编码值的较大者，这里给官方口径。 */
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
  if (id.includes('deepseek')) {
    return 128_000;
  }
  return 128_000;
}

function resolveModelInfo(config: AgentConfig): {
  provider: string;
  uiProvider: string;
  model: string;
  apiKey?: string;
  baseUrl?: string;
  contextWindow: number;
} {
  const model = config.model?.trim() || config.llmModels?.[0]?.modelID || config.llmModels?.[0]?.modelId || 'deepseek-v4-flash';
  const uiProvider =
    config.modelProvider?.trim() || config.llmModels?.[0]?.providerID || config.llmModels?.[0]?.providerId || 'deepseek';
  // opencode 的 deepseek / deepseek-relay 都对应 dsh 的 deepseek-official。
  const provider = uiProvider === 'deepseek' || uiProvider === 'deepseek-relay' ? 'deepseek-official' : uiProvider;
  const matched = config.llmModels?.find(item => (item.modelID || item.modelId) === model);
  return {
    provider,
    uiProvider,
    model,
    apiKey: config.apiKey || matched?.apiKey,
    baseUrl: normalizeDshBaseUrl(config.baseUrl || matched?.baseUrl),
    contextWindow: modelContextWindow(model)
  };
}

const PERSONA = [
  'You are DataForge, an assistant embedded in the desktop IDE.',
  'Two modules use this agent: "开发助手" (warehouse development) and "数据探索" (natural-language SQL).',
  'Follow the user language. Prefer concrete table/column names from the current workspace.',
  'For data exploration, produce readable SQL and explain assumptions; never invent tables.',
  'For development tasks, inspect the workspace before editing and keep changes minimal.',
  'You run on {{model}} via DeepSeek Harness.'
].join(' ');

/** 生成可写 profile 与覆盖 patch。patch 的 config 是整体替换，必须重述全部字段。 */
function ensureProfile(dshHome: string, provider: string, model: string): string {
  const profileDir = path.join(dshHome, 'profiles', PROFILE_NAME);
  fs.mkdirSync(path.join(profileDir, 'plugins'), { recursive: true });
  fs.writeFileSync(
    path.join(profileDir, 'package.json'),
    `${JSON.stringify(
      {
        name: 'dsh-profile-dataforge',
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
  const patchPath = path.join(profileDir, 'dataforge.patch.yml');
  const patch = [
    '- id: system-prompt',
    '  config:',
    '    personaPrefix: >-',
    `      ${PERSONA}`,
    '- id: acp',
    '  config:',
    `    provider: ${provider}`,
    `    model: ${model}`,
    '- id: session-title-llm',
    '  disabled: true',
    '- id: hmr',
    '  disabled: true',
    ''
  ].join('\n');
  fs.writeFileSync(patchPath, patch);
  return patchPath;
}

export async function healthCheck(): Promise<boolean> {
  if (!state.bridge || !state.client) {
    return false;
  }
  try {
    const res = await fetch(`${SERVER_URL}/health`, { signal: AbortSignal.timeout(3000) });
    return res.ok;
  } catch {
    return false;
  }
}

export function currentStatus(): AgentStatus {
  const child = state.client?.process;
  const running = !!state.bridge && !!child && child.exitCode === null && !child.killed;
  return {
    running,
    url: SERVER_URL,
    pid: child?.pid,
    model: state.model,
    cwd: state.cwd,
    error: running ? undefined : state.lastError
  };
}

/** 登录后启动与面板挂载可能同时触发；共享同一次启动，避免重复绑 4096。 */
let startInFlight: Promise<AgentStatus> | undefined;

/** 启动 dsh ACP 子进程与协议桥；已健康则复用。 */
export function startDsh(config: AgentConfig): Promise<AgentStatus> {
  if (startInFlight) {
    console.log('[dsh] 已有启动进行中，复用同一次启动');
    return startInFlight;
  }
  startInFlight = startDshInternal(config).finally(() => {
    startInFlight = undefined;
  });
  return startInFlight;
}

async function startDshInternal(config: AgentConfig): Promise<AgentStatus> {
  const startedAt = Date.now();
  const mark = (label: string): void => {
    console.log(`[dsh] ${label} (+${Date.now() - startedAt}ms)`);
  };
  if (await healthCheck()) {
    console.log(`[dsh] 服务已在运行，复用现有实例 (pid=${state.client?.process?.pid ?? '未知'})`);
    return currentStatus();
  }
  await stopDsh();

  const launch = resolveDshLaunch();
  if (!launch) {
    const message = '未找到 dsh 可执行文件（设置 DATAFORGE_DSH_BIN 或 DATAFORGE_DSH_APP，或把 dsh 放到 PATH）';
    state.lastError = message;
    throw new Error(message);
  }
  const info = resolveModelInfo(config);
  const dshHome = resolveDshHome(config);
  const patchPath = ensureProfile(dshHome, info.provider, info.model);
  mark('启动器与 profile 就绪');
  const cwd = config.cwd?.trim() || path.join(os.homedir(), '.dataforge');
  fs.mkdirSync(cwd, { recursive: true });

  const env: Record<string, string | undefined> = {
    DSH_HOME: dshHome,
    ...launch.env,
    ...(info.apiKey ? { DEEPSEEK_API_KEY: info.apiKey } : {}),
    ...(info.baseUrl ? { DEEPSEEK_BASE_URL: info.baseUrl } : {}),
    ...(config.backendHost ? { DATAFORGE_API_HOST: config.backendHost } : {}),
    ...(config.authToken ? { DATAFORGE_AUTH_TOKEN: config.authToken } : {}),
    ...(config.marquezApiUrl ? { MARQUEZ_API_URL: config.marquezApiUrl } : {})
  };

  const bridge = new DshBridge({
    port: SERVER_PORT,
    model: info.model,
    providerId: info.uiProvider,
    contextWindow: info.contextWindow,
    permissionMode: config.permissionMode ?? 'ask',
    storePath: path.join(dshHome, 'dataforge-bridge-sessions.json')
  });
  // 先把 gate 装上：界面可能在 ACP initialize 完成前就发来第一句。
  bridge.setReadyGate();
  await bridge.listen();
  state.bridge = bridge;
  mark('协议桥已监听 4096');

  const args = [...launch.args, '--profile', PROFILE_NAME, '--patch', patchPath];
  const route = `${info.uiProvider}/${info.model} → ${info.provider}/${info.model}`;
  const endpoint = info.baseUrl ?? 'https://api.deepseek.com/anthropic（默认）';
  console.log(`[dsh] 模型路由: ${route}`);
  console.log(`[dsh] 上游端点: ${endpoint}`);
  console.log(`[dsh] 启动: ${launch.command} ${args.join(' ')} (cwd=${cwd})`);
  const client = new AcpClient({ command: launch.command, args, env, cwd });
  state.client = client;
  state.model = `${info.provider}/${info.model}`;
  state.cwd = cwd;
  state.lastError = undefined;
  client.start();

  const init = client.request(
    'initialize',
    {
      protocolVersion: 1,
      clientInfo: { name: 'dataforge-dsh-bridge', version: '0.1.0' },
      clientCapabilities: {}
    },
    60_000
  );
  init
    .then(() => {
      if (state.client !== client) {
        return;
      }
      bridge.attachClient(client);
      bridge.markReady();
      mark('ACP initialize 完成');
      console.log(`[dsh] ACP 就绪，协议桥监听 ${SERVER_URL}`);
    })
    .catch(error => {
      const detail = error instanceof Error ? error.message : String(error);
      if (state.client !== client) {
        return;
      }
      state.lastError = `dsh 初始化失败: ${detail}\n${client.lastStderr}`.trim();
      console.error(`[dsh] ${state.lastError}`);
      bridge.failReady(new Error(state.lastError));
      void stopDsh();
    });

  // 热启动 ~0.7s：等一小会儿再返回，能直接进 ready；冷启动动辄数秒，
  // 不再让界面干等——协议桥已可用，ACP 在后台继续，首条消息会等 gate。
  const outcome = await Promise.race([
    init.then(() => 'ready' as const).catch(() => 'error' as const),
    sleep(800).then(() => 'pending' as const)
  ]);
  if (outcome === 'error') {
    throw new Error(state.lastError ?? 'dsh 初始化失败');
  }
  if (outcome === 'pending') {
    console.log('[dsh] ACP 仍在初始化，先放行界面（首次启动约 2-5 秒）');
  }
  return currentStatus();
}

export async function stopDsh(): Promise<void> {
  const client = state.client;
  const bridge = state.bridge;
  state.client = undefined;
  state.bridge = undefined;
  if (client) {
    await client.stop();
  }
  if (bridge) {
    await bridge.close();
  }
}

/** 兼容旧控制端口调用方。 */
export const startOpencode = startDsh;
export const stopOpencode = stopDsh;
