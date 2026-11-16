/**
 * OpenCode sidecar 生命周期（Theia 版空实现）。
 *
 * dataforge 的原实现通过 Electron 主进程 IPC 拉起 opencode sidecar 并把工作区配置写进
 * secure-store。Theia 渲染进程既没有该 IPC，也没有 sidecar 进程；Theia 版的智能体走后端
 * HTTP 接口。因此这里保留与原文件一致的导出签名，实现为空，
 * 让 contexts/AuthContext.tsx 可以原样 import（只做「登录后启动 / 登出时停止」的语义保留）。
 */

/** opencode 配置持久化文件（原实现对应主进程 userData/df-stores/opencode-config.json） */
export const OPENCODE_CONFIG_STORE = 'opencode-config.json';

export async function syncWorkspaceConfig(_backendHost: string, _username?: string): Promise<void> {
    // Theia 版不做工作区配置落盘
}

export async function startOpencodeAfterLogin(_backendHost: string, _username?: string): Promise<void> {
    // Theia 版没有 sidecar 进程，登录后无需启动
}

export function stopOpencode(): void {
    // Theia 版没有 sidecar 进程，登出时无需停止
}
