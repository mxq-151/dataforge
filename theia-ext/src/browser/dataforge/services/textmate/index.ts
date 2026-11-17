/**
 * TextMate 语法注册（Theia 版空实现）。
 *
 * dataforge 的原实现通过 @codingame/monaco-vscode-api 的「本地扩展」机制向真正的
 * VS Code 编辑器注册 java/scala 等 TextMate 语法（依赖 @codingame/monaco-vscode-editor-api
 * 与 @codingame/monaco-vscode-api/extensions）。Theia 版的 Monaco 由 @theia/monaco-editor-core
 * 提供，没有扩展宿主这条链路，新项目也改用 monaco-editor 的 Monarch 语言定义
 * （见 src/browser/basic-languages-contribution.ts，已覆盖 sql 等数据探索编辑器用到的语言）。
 *
 * 因此这里保留与原文件一致的导出签名，实现为空：
 * 原调用点（views/data-explore/DataExploreEditor.tsx）本就是 fire-and-forget 且会 catch 异常，
 * 编辑器的高亮由 Monaco 自身的语言注册负责。不引入任何 mock 数据。
 */

/** 原实现用于停止 grammar 预热的后台定时任务，Theia 版无线程可停 */
export function stopTextmateBackgroundTasks(): void {
    // Theia 版没有 grammar 预热任务
}

/** 注册 TextMate 语法：Theia 版由 basic-languages-contribution 负责，这里无需注册 */
export async function registerAllTextmateLanguages(_monaco?: unknown): Promise<void> {
    // Theia 版使用 Monaco 内置/Monarch 语言定义，不做 TextMate 扩展注册
}

/** 预热 grammar 缓存：Theia 版无缓存可预热 */
export function warmUpTextmate(): Promise<void> {
    return Promise.resolve();
}

/** 等待预热完成：Theia 版没有预热过程，立即完成 */
export function whenTextmateWarmedUp(): Promise<void> {
    return Promise.resolve();
}
