import * as React from '@theia/core/shared/react';
import { createRoot, Root } from '@theia/core/shared/react-dom/client';
import { LoginView } from './dataforge/views/login/LoginView';

/**
 * 应用级登录覆盖层。
 *
 * Theia 的 shell 由多个独立 widget 组成，无法像原 App.tsx 那样在最外层
 * 用 `!authenticated ? <LoginPage/> : ...` 做条件渲染。这里在 document.body
 * 上挂一个全屏覆盖层，登录成功后再移除，行为上等价于原项目的登录门禁。
 */

let container: HTMLDivElement | undefined;
let root: Root | undefined;

export function isLoginOverlayVisible(): boolean {
    return !!container;
}

export function showLoginOverlay(onSuccess: () => void): void {
    if (container) {
        return;
    }
    container = document.createElement('div');
    container.id = 'df-login-overlay';
    container.className = 'df-login-overlay';
    document.body.appendChild(container);
    root = createRoot(container);
    root.render(
        <LoginView
            onSuccess={() => {
                hideLoginOverlay();
                onSuccess();
            }}
        />
    );
}

export function hideLoginOverlay(): void {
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
