/**
 * Git 版本管理面板的懒挂载入口：在 document.body 上创建一次独立 React root。
 * 由 DataforgeService 在打开面板前调用（ensureGitPanelMounted 幂等）。
 */
import * as React from '@theia/core/shared/react';
import { createRoot, type Root } from '@theia/core/shared/react-dom/client';
import { GitPanelHost } from '../views/git/GitPanelHost';

let container: HTMLDivElement | undefined;
let root: Root | undefined;

/** 挂载 GitPanelHost（只挂一次；重复调用直接返回） */
export function ensureGitPanelMounted(): void {
  if (container || typeof document === 'undefined') {
    return;
  }
  container = document.createElement('div');
  container.id = 'df-git-panel-root';
  container.className = 'df-git-root';
  document.body.appendChild(container);
  root = createRoot(container);
  root.render(<GitPanelHost />);
}

/** 卸载（测试或热更新场景使用；正常运行时面板常驻，仅内部显隐） */
export function unmountGitPanel(): void {
  if (!container) {
    return;
  }
  const currentRoot = root;
  const currentContainer = container;
  root = undefined;
  container = undefined;
  currentRoot?.unmount();
  currentContainer.remove();
}
