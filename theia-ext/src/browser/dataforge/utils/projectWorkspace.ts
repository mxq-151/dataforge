/**
 * 项目工作区路径解析。
 *
 * 目标：`~/.dataforge/{backend_host}/{仓库地址}/{project_code}/`
 * - backend_host：getApiHost()（登录/探测写入 localStorage.dataforge_api_host），
 *   经 hostToDirName 规范化（http://localhost:8082 → localhost_8082，字面量含 ':' 在 Windows 非法）。
 * - 仓库地址：设置页 gitRepoUrl；为空时用 gitRepoDirName，再为空用 warehouse
 *   （设置页 hint：留空时在本地初始化名为 warehouse 的仓库）。
 * - project_code：项目列表接口返回的 projectCode。
 *
 * 仓库地址规范化：去协议/userinfo/host 与 `.git`，path 段用 `__` 连接，
 * 例：https://git.x.com/a/b.git → a__b；git@git.x.com:a/b.git → a__b。
 */
import { getApiHost } from '../api';
import { hostToDirName, joinPath, normalizePath } from './pathUtils';
import { getPlatformDefaultWorkspace } from './workspacePath';

/** 未配置仓库地址时的目录名（与设置页说明一致） */
export const DEFAULT_REPO_DIR_NAME = 'warehouse';

function safeSegment(value: string): string {
    return value.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^_+|_+$/g, '');
}

/** 把仓库地址规范化为单层目录名；无法解析时返回 warehouse */
export function repoDirName(repoUrl?: string, configuredName?: string): string {
    const explicit = safeSegment((configuredName ?? '').trim());
    if (explicit) {
        return explicit;
    }
    let raw = (repoUrl ?? '').trim();
    if (!raw) {
        return DEFAULT_REPO_DIR_NAME;
    }
    // 去 userinfo（git@、https://user:pass@）与协议前缀
    raw = raw.replace(/^[^@/]+@/, '').replace(/^[a-z]+:\/\//i, '');
    // scp 形式 host:path；URL 形式 host/path
    const scp = /^([^/:]+):(.+)$/.exec(raw);
    let pathPart: string;
    if (scp) {
        pathPart = scp[2];
    } else {
        const segments = raw.split('/').filter(Boolean);
        // 首段含 '.' 视为域名（git.x.com/repo），去掉 host
        const hasHost = segments.length > 1 && segments[0].includes('.');
        pathPart = (hasHost ? segments.slice(1) : segments).join('/');
    }
    pathPart = pathPart.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
    const segments = pathPart.split('/').map(safeSegment).filter(Boolean);
    return segments.length > 0 ? segments.join('__') : DEFAULT_REPO_DIR_NAME;
}

/** 组装项目根目录（绝对路径，`/` 分隔） */
export async function buildProjectWorkspaceRoot(
    projectCode: string,
    repoUrl?: string,
    configuredRepoName?: string,
    backendHost?: string
): Promise<string> {
    const base = await getPlatformDefaultWorkspace();
    const host = hostToDirName(backendHost || getApiHost() || '');
    const repo = repoDirName(repoUrl, configuredRepoName);
    const code = safeSegment((projectCode ?? '').trim()) || 'default-project';
    return joinPath(base, host, repo, code);
}

/** target 是否位于 ~/.dataforge 之下（含自身） */
export function isUnderDataforgeRoot(target: string, base: string): boolean {
    const t = normalizePath(target).replace(/\/+$/, '');
    const b = normalizePath(base).replace(/\/+$/, '');
    return !!t && !!b && (t === b || t.startsWith(`${b}/`));
}
