/**
 * LSP 模块入口（Theia 版）。
 *
 * dataforge 的原实现基于 monaco-languageclient 与 Electron 主进程拉起的 JDT.LS / Metals
 * 通信（services/lsp/languageClient.ts + bootstrapVscode.ts）。Theia 渲染进程没有这条链路，
 * 新项目也未安装 monaco-languageclient 相关依赖，因此这里只保留不依赖 LSP 客户端的纯工具
 * （路径 <-> file:// URI 互转），文件变更通知退化为「无客户端时跳过」——
 * 这正是原实现在没有可用客户端时的既有行为，不引入任何 mock 数据。
 */
export { pathToUri, uriToPath, uriKey, isFileUri } from './uri';

/** workspace/didChangeWatchedFiles 的变更类型（与 LSP FileChangeType 数值一致） */
export const WatchChangeType = {
  Created: 1,
  Changed: 2,
  Deleted: 3,
} as const;

export interface WatchedFileChange {
  uri: string;
  type: (typeof WatchChangeType)[keyof typeof WatchChangeType];
}

let warned = false;

/** Theia 版没有 JDT.LS / Metals 客户端，文件变更通知直接跳过（与原实现无客户端分支一致） */
export function notifyWatchedFilesChanges(changes: WatchedFileChange[]): void {
  if (!changes || changes.length === 0) return;
  if (!warned) {
    warned = true;
    console.warn('[LSP] Theia 版无可用语言客户端，跳过文件变更通知');
  }
}
