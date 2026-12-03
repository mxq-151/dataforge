/**
 * opencode 引擎的启动规格：二进制解析、config 注入、/health 就绪。
 *
 * P2 使用独立端口（默认 4099），避免与现有 4096 桥冲突；P6 收敛后再切 4096。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EngineRuntimeConfig } from '../../../common/agent/engine.js';
import type { SidecarLaunch, SidecarSpec } from '../supervisor.js';

export const OPENCODE_ENGINE_ID = 'opencode';
export const DEFAULT_OPENCODE_PORT = 4099;

function repoRoot(): string {
  // 编译后是 ESM（import.meta.url 可用）；测试用 esbuild 打成 CJS 时没有
  // import.meta，退回 cwd 的上一级（测试从 theia-ext 目录启动）。
  try {
    const url = import.meta.url;
    if (url) {
      return path.resolve(path.dirname(fileURLToPath(url)), '../../../../..');
    }
  } catch {
    // CJS 环境
  }
  return path.resolve(process.cwd(), '..');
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
  const roots = [
    process.env.DATAFORGE_RESOURCES_DIR,
    path.join(repoRoot(), 'electron-app', 'resources', 'binaries'),
    path.join(repoRoot(), 'resources', 'binaries'),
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
    entry.options = options;
  }
  return {
    model,
    ...(Object.keys(entry).length > 0 ? { provider: { [provider]: entry } } : {}),
    permission: {
      external_directory: { '*': 'deny' },
      edit: { '*': 'allow' },
      bash: { '*': 'allow' }
    }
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
  const provider = config.model.provider || 'deepseek';
  return {
    command: bin,
    args: ['serve', '--hostname=127.0.0.1', `--port=${port}`, '--print-logs', '--log-level', 'INFO'],
    cwd,
    env: {
      OPENCODE_CONFIG_CONTENT: JSON.stringify(opencodeConfigContent(config)),
      OPENCODE_CONFIG_DIR: cwd,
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
    readiness: { kind: 'http', url: `${opencodeBaseUrl(config)}/health`, timeoutMs: 60_000, intervalMs: 300 },
    shutdown: { signal: 'SIGTERM', graceMs: 5000 },
    restart: { maxAttempts: 1, backoffMs: 1000 }
  };
}
