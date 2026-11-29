/**
 * opencode sidecar 管理（Theia 后端版）。
 *
 * 原实现位于 Electron 主进程的 electron/backend/opencode.ts：解析 opencode 可执行文件、
 * 注入 OPENCODE_CONFIG_CONTENT（含模型/权限/provider options）后 spawn `opencode serve`，
 * 再做就绪检测与健康检查。Theia 渲染进程不能 spawn 子进程，因此把这段逻辑整体搬到
 * Theia 后端扩展（运行在 Electron 主进程）里，前端只通过控制端口下发配置。
 *
 * 与桌面版的差异（如实保留，不做静默兜底）：
 * - 不移植 sandbox-exec 沙箱包装，以非沙箱方式启动（对应原实现 DATAFORGE_DISABLE_SANDBOX=1 的逃生阀）。
 * - AgentKit（req-doc / dw-dev / task-diag / data-analysis）在 spawn 前物化到用户级
 *   `~/.dataforge/agents`（幂等；失败只告警、不阻塞启动），不再要求用户手工准备 ~/.opencode。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_KITS, materializeUserKit } from './agent-kit.js';

export const SERVER_PORT = 4096;
export const SERVER_URL = `http://127.0.0.1:${SERVER_PORT}`;

/** 前端 OpenCodeConfig 的子集（与 theia-ext 的 types/opencode-backend 对齐） */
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
}

export interface AgentStatus {
  running: boolean;
  url: string;
  pid?: number;
  model?: string;
  cwd?: string;
  error?: string;
}

interface AgentState {
  process?: ChildProcess;
  model?: string;
  cwd?: string;
  lastError?: string;
  stderr: string[];
}

const state: AgentState = { stderr: [] };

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
      // 忽略不可访问的目录
    }
  }
  return null;
}

function binaryNames(): string[] {
  const triple: Record<string, string> = {
    'darwin-arm64': 'opencode-darwin-arm64',
    'darwin-x64': 'opencode-darwin-x64',
    'win32-x64': 'opencode-windows-x64.exe',
    'win32-arm64': 'opencode-windows-arm64.exe',
    'linux-x64': 'opencode-linux-x64',
    'linux-arm64': 'opencode-linux-arm64'
  };
  const base = process.platform === 'win32' ? 'opencode.exe' : 'opencode';
  const named = triple[`${process.platform}-${process.arch}`];
  return named ? [base, named] : [base];
}

/** 解析 opencode 可执行文件：环境变量 → 应用 resources/binaries → 仓库 resources/binaries → PATH */
export function resolveOpencodeBin(): string | null {
  const fromEnv = process.env.DATAFORGE_OPENCODE_BIN?.trim();
  if (fromEnv && fs.existsSync(fromEnv)) {
    return fromEnv;
  }
  // 编译产物位于 theia-ext/lib/node，向上三级即仓库根（npm workspace 下也可能是 node_modules 软链）
  const repoRoot = path.resolve(__dirname, '../../..');
  const dirs = [
    process.env.DATAFORGE_RESOURCES_DIR,
    path.join(repoRoot, 'electron-app', 'resources', 'binaries'),
    path.join(repoRoot, 'resources', 'binaries'),
    path.join(process.resourcesPath ?? '', 'binaries')
  ].filter((dir): dir is string => !!dir);
  for (const dir of dirs) {
    for (const name of binaryNames()) {
      const candidate = path.join(dir, name);
      try {
        if (fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {
        // 继续尝试下一个候选
      }
    }
  }
  const onPath = findOnPath(process.platform === 'win32' ? 'opencode.exe' : 'opencode');
  return onPath;
}

/**
 * 解析随包分发的 agentkit 套件目录：环境变量 → 仓库 resources/ → 打包后的 Resources/。
 * 目录内必须有 manifest.json 才算有效产物，避免把半成品写进用户级目录。
 */
export function resolveAgentKitDir(dirName: string): string | null {
  // 本模块是 ESM（theia-ext 为 type: module），用 import.meta.url 定位而不是 __dirname。
  // 编译产物位于 theia-ext/lib/node：向上三级是仓库根（node → lib → theia-ext → 根）。
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(here, '../../..');
  const roots = [
    process.env.DATAFORGE_RESOURCES_DIR,
    path.join(repoRoot, 'resources'),
    process.resourcesPath ?? ''
  ].filter((dir): dir is string => !!dir);
  for (const root of roots) {
    const candidate = path.join(root, dirName);
    if (fs.existsSync(path.join(candidate, 'manifest.json'))) {
      return candidate;
    }
  }
  return null;
}

let agentKitsEnsured = false;

/**
 * 启动前把四套 agentkit 物化到 ~/.dataforge/agents（幂等：未变化时 0 写入）。
 * 任何失败只告警、不阻塞启动——套件不可用时其余功能正常。
 */
export function ensureAgentKits(options: { force?: boolean } = {}): void {
  if (agentKitsEnsured && !options.force) {
    return;
  }
  const appVersion = process.env.DATAFORGE_APP_VERSION ?? '0.1.0';
  for (const kit of AGENT_KITS) {
    const sourceDir = resolveAgentKitDir(kit.dirName);
    if (!sourceDir) {
      console.warn(`[agentkit] ${kit.kit}: 未找到 resources/${kit.dirName}，跳过物化`);
      continue;
    }
    try {
      const { materialized, link } = materializeUserKit(sourceDir, os.homedir(), {
        appVersion,
        stateDir: kit.stateDir
      });
      if (!materialized.ok) {
        console.warn(`[agentkit] ${kit.kit}: 物化失败(${materialized.reason}) ${materialized.message ?? ''}`);
        continue;
      }
      const changed = materialized.updated.length + materialized.repaired.length + materialized.removed.length;
      console.log(
        `[agentkit] ${kit.kit}@${materialized.kitVersion}: ${
          changed > 0
            ? `写入 ${materialized.updated.length} / 修复 ${materialized.repaired.length} / 清理 ${materialized.removed.length}`
            : '已是最新'
        } (link=${link.method})`
      );
      for (const warning of materialized.warnings) {
        console.warn(`[agentkit] ${kit.kit}: ${warning}`);
      }
    } catch (error) {
      console.warn(`[agentkit] ${kit.kit}: 物化异常（已忽略，不阻塞启动）`, error);
    }
  }
  agentKitsEnsured = true;
}

function resolveModel(config: AgentConfig): string | undefined {
  if (config.modelProvider && config.model) {
    return `${config.modelProvider}/${config.model}`;
  }
  const first = config.llmModels?.[0];
  const provider = first?.providerID || first?.providerId;
  const model = first?.modelID || first?.modelId;
  return provider && model ? `${provider}/${model}` : undefined;
}

/**
 * 构造 OPENCODE_CONFIG_CONTENT。
 *
 * 应用内配置字段 → opencode 参数的映射：
 * - modelProvider + model（或 llmModels[0] 的 providerID/modelID）→ model: "<provider>/<model>"
 * - llmModels[].apiKey / baseUrl → provider.<id>.options.apiKey / provider.<id>.options.baseURL
 *   （桌面版只注入了 apiKey 环境变量、忽略 baseUrl；这里补上 baseURL，兼容自定义网关）
 * - llmModels[].useResponsesApi / reasoningEffort → models.<id>.options.apiType=responses / reasoningEffort
 * - permission 规则沿用桌面版（bash/git 危险命令 deny）；edit 放开为 allow（req-doc 3.0.0 的
 *   doc-writer 需要直接编辑需求文档，guard 插件也不再拦截；只读 agent 由 agent 级 edit:deny 约束）；
 *   external_directory 默认 deny，但放开应用自有数据根 ~/.dataforge（机器级 procs 证据所在），
 *   否则子代理读不到派发证据。
 */
function dataforgeEvidencePattern(): string {
  const home = (process.env.DATAFORGE_HOME?.trim() || path.join(os.homedir(), '.dataforge'))
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
  return `${home}/*`;
}

export function buildConfigContent(config: AgentConfig): Record<string, unknown> {
  const sdk: Record<string, unknown> = {};
  const model = resolveModel(config);
  if (model) {
    sdk.model = model;
  }
  sdk.permission = {
    external_directory: {
      // opencode 按声明顺序取最后一条命中的规则；* 可跨目录匹配，故 allow 放在 deny 之后。
      '*': 'deny',
      [dataforgeEvidencePattern()]: 'allow'
    },
    edit: {
      // req-doc 3.0.0：doc-writer 子代理需要在 requirement-docs/** 直接编辑文档，
      // guard 插件也不再拦截需求文档写入；这里放开工作区编辑权限。
      // 编排器/审查员等只读 agent 由 agent 级 permission.edit=deny 各自约束。
      '*': 'allow'
    },
    bash: {
      '*': 'allow',
      'mysql*': 'deny',
      'mysqldump*': 'deny',
      'mysqladmin*': 'deny',
      'mysqlimport*': 'deny',
      'mysqlsh*': 'deny',
      'spark*': 'deny',
      'spark-shell*': 'deny',
      'spark-submit*': 'deny',
      'spark-sql*': 'deny',
      'pyspark*': 'deny',
      'flink*': 'deny',
      'git reset*': 'deny',
      'git clean*': 'deny',
      'git checkout --*': 'deny',
      'git checkout .*': 'deny',
      'git restore*': 'deny',
      'git rm*': 'deny',
      'git stash*': 'deny',
      'git push --force*': 'deny',
      'git push -f*': 'deny',
      'git branch -D*': 'deny',
      'git branch --delete*': 'deny'
    }
  };

  const groups = new Map<
    string,
    { apiKey?: string; baseUrl?: string; models: Array<{ id: string; useResponses: boolean; effort?: string }> }
  >();
  for (const model of config.llmModels ?? []) {
    const provider = model.providerID || model.providerId;
    const id = model.modelID || model.modelId;
    if (!provider || !id) {
      continue;
    }
    let group = groups.get(provider);
    if (!group) {
      group = { models: [] };
      groups.set(provider, group);
    }
    if (!group.apiKey && model.apiKey) {
      group.apiKey = model.apiKey;
    }
    if (!group.baseUrl && model.baseUrl) {
      group.baseUrl = model.baseUrl;
    }
    group.models.push({
      id,
      useResponses: !!model.useResponsesApi,
      effort: model.reasoningEffort?.trim() || undefined
    });
  }
  // 顶层 apiKey/baseUrl 在缺少 llmModels 时作为当前 provider 的凭据
  const topProvider = (config.modelProvider || config.llmModels?.[0]?.providerID || '').trim();
  if (topProvider) {
    const existing = groups.get(topProvider) ?? { models: [] };
    if (!existing.apiKey && config.apiKey) {
      existing.apiKey = config.apiKey;
    }
    if (!existing.baseUrl && config.baseUrl) {
      existing.baseUrl = config.baseUrl;
    }
    groups.set(topProvider, existing);
  }

  const providers: Record<string, unknown> = {};
  for (const [provider, group] of groups) {
    const entry: Record<string, unknown> = {};
    const options: Record<string, unknown> = {};
    if (group.apiKey) {
      options.apiKey = group.apiKey;
    }
    if (group.baseUrl) {
      options.baseURL = group.baseUrl;
    }
    if (Object.keys(options).length > 0) {
      entry.options = options;
    }
    const models: Record<string, unknown> = {};
    for (const item of group.models) {
      const modelOptions: Record<string, unknown> = {};
      if (item.useResponses) {
        modelOptions.apiType = 'responses';
      }
      if (item.effort) {
        modelOptions.reasoningEffort = item.effort;
      }
      if (Object.keys(modelOptions).length > 0) {
        models[item.id] = { options: modelOptions };
      }
    }
    if (Object.keys(models).length > 0) {
      entry.models = models;
    }
    if (Object.keys(entry).length > 0) {
      providers[provider] = entry;
    }
  }
  if (Object.keys(providers).length > 0) {
    sdk.provider = providers;
  }
  return sdk;
}

export async function healthCheck(): Promise<boolean> {
  try {
    const res = await fetch(`${SERVER_URL}/health`, { signal: AbortSignal.timeout(3000) });
    return res.ok;
  } catch {
    return false;
  }
}

export function currentStatus(): AgentStatus {
  const child = state.process;
  const running = !!child && child.exitCode === null && !child.killed;
  return {
    running,
    url: SERVER_URL,
    pid: child?.pid,
    model: state.model,
    cwd: state.cwd,
    error: running ? undefined : state.lastError
  };
}

function recordStderr(chunk: Buffer): void {
  const lines = chunk.toString('utf8').split('\n').filter(Boolean);
  for (const line of lines) {
    console.log(`[opencode] ${line}`);
    state.stderr.push(line);
    if (state.stderr.length > 500) {
      state.stderr.shift();
    }
  }
}

function killSpawned(child: ChildProcess): void {
  if (child.exitCode === null && !child.killed) {
    try {
      child.kill('SIGKILL');
    } catch {
      // 进程可能已退出
    }
  }
}

/** 启动 opencode；已健康则复用。失败时抛出包含真实 stderr 的错误。 */
export async function startOpencode(config: AgentConfig): Promise<AgentStatus> {
  // 先物化随包 agentkit（幂等、失败降级）：保证本次 spawn 的 sidecar 至少能看到最新套件。
  ensureAgentKits();
  if (await healthCheck()) {
    const pid = state.process?.pid;
    state.lastError = undefined;
    console.log(`[opencode] 服务已在运行，复用现有实例 (pid=${pid ?? '外部进程'})`);
    return { running: true, url: SERVER_URL, pid, model: state.model, cwd: state.cwd };
  }
  if (state.process) {
    // 句柄还在但健康检查失败：清理后重启，避免对着死句柄操作
    killSpawned(state.process);
    state.process = undefined;
  }

  const bin = resolveOpencodeBin();
  if (!bin) {
    const message = '未找到 opencode 可执行文件（可用 DATAFORGE_OPENCODE_BIN 指定，或放到 electron-app/resources/binaries）';
    state.lastError = message;
    throw new Error(message);
  }

  const model = resolveModel(config);
  if (!model) {
    const message = '应用内 LLM 配置不完整：缺少 modelProvider+model 或 llmModels[0].providerID/modelID';
    state.lastError = message;
    throw new Error(message);
  }

  // 进程级基准目录固定为 ~/.dataforge（项目目录由每请求 x-opencode-directory 决定）。
  // 目录不存在时递归创建；创建失败再退回用户主目录。
  const baseCwd = path.join(os.homedir(), '.dataforge');
  const requestedCwd = config.cwd?.trim();
  let cwd = requestedCwd || baseCwd;
  try {
    fs.mkdirSync(cwd, { recursive: true });
  } catch (error) {
    console.warn(`[opencode] 工作目录不可用，回退到 ${baseCwd}:`, error);
    cwd = baseCwd;
    try {
      fs.mkdirSync(cwd, { recursive: true });
    } catch {
      cwd = os.homedir();
    }
  }

  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    OPENCODE_CONFIG_CONTENT: JSON.stringify(buildConfigContent(config)),
    OPENCODE_CONFIG_DIR: cwd,
    DATAFORGE_OPENCODE_URL: SERVER_URL
  };
  const providerName = model.split('/')[0];
  if (config.apiKey && providerName) {
    env[`${providerName.toUpperCase()}_API_KEY`] = config.apiKey;
  }
  for (const item of config.llmModels ?? []) {
    const provider = (item.providerID || item.providerId || '').trim();
    if (provider && item.apiKey) {
      env[`${provider.toUpperCase()}_API_KEY`] = item.apiKey;
    }
  }
  if (config.backendHost) {
    env.DATAFORGE_API_HOST = config.backendHost;
  }
  if (config.authToken) {
    env.DATAFORGE_AUTH_TOKEN = config.authToken;
  }
  if (config.marquezApiUrl) {
    env.MARQUEZ_API_URL = config.marquezApiUrl;
  }

  state.stderr = [];
  state.lastError = undefined;
  state.model = model;
  state.cwd = cwd;

  const args = ['serve', '--hostname=127.0.0.1', `--port=${SERVER_PORT}`, '--print-logs', '--log-level', 'DEBUG'];
  console.log(`[opencode] 启动: ${bin} ${args.join(' ')} (cwd=${cwd}, model=${model})`);

  const child = spawn(bin, args, {
    cwd,
    env,
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  state.process = child;
  child.stdout?.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString('utf8').split('\n').filter(Boolean)) {
      console.log(`[opencode-out] ${line}`);
    }
  });
  child.stderr?.on('data', recordStderr);
  child.on('exit', (code, signal) => {
    if (state.process === child) {
      state.process = undefined;
      const detail = `opencode 进程已退出 (code=${code ?? '?'}, signal=${signal ?? '?'})`;
      state.lastError = state.stderr.length > 0 ? `${detail}\n${state.stderr.slice(-20).join('\n')}` : detail;
      console.warn(`[opencode] ${detail}`);
    }
  });
  child.on('error', error => {
    state.lastError = `opencode 启动失败: ${error.message}`;
    console.error(`[opencode] ${state.lastError}`);
  });

  // 就绪窗口 90s：应用冷启动时 sidecar 的 init 会与宿主自身启动抢资源
  // （实测可拖到 ~28s），30s 窗口会在端口绑定前就 killSpawned，表现为
  // 前端「未连接到 AI 服务」。90s 覆盖冷启动；正常热启动 <2s 不受影响。
  const deadline = Date.now() + 90_000;
  let waited = 0;
  while (Date.now() < deadline) {
    if (await healthCheck()) {
      console.log(`[opencode] 健康检查通过，服务就绪: ${SERVER_URL} (pid=${child.pid})`);
      return { running: true, url: SERVER_URL, pid: child.pid, model, cwd };
    }
    if (child.exitCode !== null) {
      break;
    }
    await sleep(300);
    waited += 300;
    if (waited % 5000 === 0) {
      console.log(`[opencode] 等待就绪中… ${waited / 1000}s (pid=${child.pid})`);
    }
  }

  killSpawned(child);
  if (state.process === child) {
    state.process = undefined;
  }
  const stderr = state.stderr.slice(-40).join('\n');
  const message = `opencode 启动失败或就绪超时（90s）${stderr ? `\nstderr:\n${stderr}` : '（无 stderr 输出）'}`;
  state.lastError = message;
  throw new Error(message);
}

export async function stopOpencode(): Promise<void> {
  const child = state.process;
  if (!child) {
    if (await healthCheck()) {
      // 端口上仍有外部实例：不擅自 kill 未知进程，只报告状态
      console.warn(`[opencode] 端口 ${SERVER_PORT} 上仍有服务在运行，但非本进程拉起，未执行终止`);
    }
    return;
  }
  state.process = undefined;
  console.log(`[opencode] 正在停止进程 PID ${child.pid}`);
  try {
    child.kill('SIGTERM');
  } catch {
    // 进程可能已退出
  }
  for (let i = 0; i < 50; i++) {
    if (child.exitCode !== null) {
      console.log('[opencode] 进程已退出');
      return;
    }
    await sleep(100);
  }
  killSpawned(child);
  console.log('[opencode] 进程未在 5s 内退出，已强制终止');
}
