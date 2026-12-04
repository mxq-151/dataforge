/**
 * opencode 2.4 启动规格：二进制解析、config 注入、随机鉴权与 /api/info 就绪。
 *
 * 使用独立端口（默认 4099），避免与旧桥冲突。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { EngineRuntimeConfig } from '../../../common/agent/engine.js';
import type { SidecarLaunch, SidecarSpec } from '../supervisor.js';
import { findRepoRoot, moduleDir } from '../../repo-root.js';
import { getOpencodeHeaders, rememberOpencodePassword } from './opencode-connection.js';

export const OPENCODE_ENGINE_ID = 'opencode';
export const DEFAULT_OPENCODE_PORT = 4099;

function repoRoot(): string | null {
  // 模块目录（tsc 布局与 electron bundle 布局通用）向上找仓库根；
  // 打包后找不到仓库根返回 null，由 roots 回落到 resourcesPath。
  return findRepoRoot(moduleDir(import.meta.url) ?? process.cwd());
}

function findOnPath(name: string): string | null {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) {
      continue;
    }
    try {
      const candidate = path.join(dir, name);
      if (fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // 忽略
    }
  }
  return null;
}

export function resolveOpencodeBin(config: EngineRuntimeConfig): string | null {
  const override = config.engines?.opencode?.binPath?.trim();
  if (override && fs.existsSync(override)) {
    return override;
  }
  const fromEnv = process.env.DATAFORGE_OPENCODE_BIN?.trim();
  if (fromEnv && fs.existsSync(fromEnv)) {
    return fromEnv;
  }
  const triple: Record<string, string> = {
    'darwin-arm64': 'opencode-darwin-arm64',
    'darwin-x64': 'opencode-darwin-x64',
    'win32-x64': 'opencode-windows-x64.exe',
    'win32-arm64': 'opencode-windows-arm64.exe',
    'linux-x64': 'opencode-linux-x64',
    'linux-arm64': 'opencode-linux-arm64'
  };
  const names = [triple[`${process.platform}-${process.arch}`], process.platform === 'win32' ? 'opencode.exe' : 'opencode'].filter(
    (name): name is string => !!name
  );
  const root = repoRoot();
  const roots = [
    process.env.DATAFORGE_RESOURCES_DIR,
    root ? path.join(root, 'electron-app', 'resources', 'binaries') : '',
    root ? path.join(root, 'resources', 'binaries') : '',
    path.join(process.resourcesPath ?? '', 'binaries')
  ].filter((dir): dir is string => !!dir);
  for (const root of roots) {
    for (const name of names) {
      const candidate = path.join(root, name);
      try {
        if (fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {
        // 继续
      }
    }
  }
  return findOnPath(process.platform === 'win32' ? 'opencode.exe' : 'opencode');
}

export function opencodePermissions(config: EngineRuntimeConfig): Array<{ action: string; resource: string; effect: 'allow' | 'ask' | 'deny' }> {
  // 2.4 使用 action/resource/effect 规则。Code Mode execute 可能绕过普通
  // 工具审批，始终拒绝；其余工具按应用 permissionMode 映射。
  const defaultEffect = config.permissionMode === 'reject' ? 'deny' : config.permissionMode === 'ask' ? 'ask' : 'allow';
  return [
    { action: '*', resource: '*', effect: defaultEffect },
    { action: 'execute', resource: '*', effect: 'deny' },
    { action: 'external_directory', resource: '*', effect: 'deny' }
  ];
}

export function opencodeConfigContent(config: EngineRuntimeConfig): Record<string, unknown> {
  const provider = config.model.provider || 'deepseek';
  const model = `${provider}/${config.model.id}`;
  const entry: Record<string, unknown> = {};
  const options: Record<string, unknown> = {};
  if (config.model.apiKey) {
    options.apiKey = config.model.apiKey;
  }
  if (config.model.baseUrl) {
    options.baseURL = config.model.baseUrl;
  }
  if (Object.keys(options).length > 0) {
    entry.settings = options;
  }
  // 2.4.3 自定义 provider 必须显式给 AI SDK package；内置 provider（deepseek/openai 等）
  // 有官方实现，不覆盖其包名。其他 OpenAI 兼容端点默认走 chat completions。
  const builtinProviders = new Set(['openai', 'anthropic', 'deepseek', 'google', 'google-vertex', 'azure', 'openrouter', 'xai', 'mistral', 'groq']);
  if (!builtinProviders.has(provider.toLowerCase())) {
    entry.package = '@ai-sdk/openai-compatible';
  }
  // 2.4.3 只暴露 providers.<id>.models 中声明的模型；仅写顶层 model 会得到
  // Model unavailable。这里显式声明当前选择的模型，能力由 provider 探测/默认值决定。
  entry.models = {
    [config.model.id]: { name: config.model.id }
  };
  return {
    model,
    ...(Object.keys(entry).length > 0 ? { providers: { [provider]: entry } } : {}),
    permissions: opencodePermissions(config)
  };
}

export function opencodeBaseUrl(config: EngineRuntimeConfig): string {
  const port = config.engines?.opencode?.port ?? DEFAULT_OPENCODE_PORT;
  return `http://127.0.0.1:${port}`;
}

export function buildOpencodeLaunch(config: EngineRuntimeConfig): SidecarLaunch | null {
  const bin = resolveOpencodeBin(config);
  if (!bin) {
    return null;
  }
  const port = config.engines?.opencode?.port ?? DEFAULT_OPENCODE_PORT;
  const cwd = config.cwd?.trim() || path.join(os.homedir(), '.dataforge');
  fs.mkdirSync(cwd, { recursive: true });
  // 2.4.3 不再扫描 ~/.opencode 软链；用户级 AgentKit 必须通过显式 config dir
  // 加载。项目级 <cwd>/.opencode 仍由 opencode 自动扫描。
  const userKitDir = path.join(os.homedir(), '.dataforge', 'agents');
  const provider = config.model.provider || 'deepseek';
  const baseUrl = opencodeBaseUrl(config);
  // 必须在 supervisor 发起 readiness 前注册；默认每次启动使用新密码。
  const explicitPassword = config.engines?.opencode?.extraEnv?.OPENCODE_SERVER_PASSWORD;
  const password = explicitPassword ?? rememberOpencodePassword(baseUrl);
  if (explicitPassword !== undefined) {
    rememberOpencodePassword(baseUrl, explicitPassword);
  }
  return {
    command: bin,
    // 2.4.3 的 serve 只接受 hostname/port/cors/service/stdio；
    // --print-logs/--log-level 已成为全局参数，放在 serve 后会打印帮助并退出。
    args: ['serve', '--hostname=127.0.0.1', `--port=${port}`],
    cwd,
    env: {
      OPENCODE_SERVER_PASSWORD: password,
      OPENCODE_CONFIG_CONTENT: JSON.stringify(opencodeConfigContent(config)),
      OPENCODE_CONFIG_DIR: userKitDir,
      ...(config.model.apiKey ? { [`${provider.toUpperCase()}_API_KEY`]: config.model.apiKey } : {}),
      ...(config.backend?.host ? { DATAFORGE_API_HOST: config.backend.host } : {}),
      ...(config.backend?.authToken ? { DATAFORGE_AUTH_TOKEN: config.backend.authToken } : {}),
      ...(config.backend?.marquezApiUrl ? { MARQUEZ_API_URL: config.backend.marquezApiUrl } : {}),
      ...(config.engines?.opencode?.extraEnv ?? {})
    }
  };
}

export function createOpencodeSpec(config: EngineRuntimeConfig): SidecarSpec {
  return {
    id: OPENCODE_ENGINE_ID,
    resolveLaunch: () => buildOpencodeLaunch(config),
    readiness: {
      kind: 'http',
      url: `${opencodeBaseUrl(config)}/api/info`,
      timeoutMs: 60_000,
      intervalMs: 300,
      headers: () => getOpencodeHeaders(opencodeBaseUrl(config)),
      validate: async response => {
        try {
          const info = await response.json() as { version?: unknown };
          return info.version === '2.4.3';
        } catch {
          // 旧 /health 或 Web 页面即使返回 200，也绝不能被当成就绪。
          return false;
        }
      }
    },
    shutdown: { signal: 'SIGTERM', graceMs: 5000 },
    restart: { maxAttempts: 1, backoffMs: 1000 }
  };
}
