import * as React from '@theia/core/shared/react';
import { createRoot, Root } from '@theia/core/shared/react-dom/client';

/**
 * 全屏覆盖层（与 login-overlay 同一做法）：
 * Theia 里没有全局 React root，编辑器命令等非 widget 场景需要一个挂到 document.body 的容器。
 */
interface OverlayHandle {
    root: Root;
    container: HTMLDivElement;
}

const handles = new Set<OverlayHandle>();

export function showOverlay(render: (close: () => void) => React.ReactNode): () => void {
    const container = document.createElement('div');
    container.className = 'df-overlay-layer';
    document.body.appendChild(container);
    const root = createRoot(container);
    const handle: OverlayHandle = { root, container };
    handles.add(handle);

    let closed = false;
    const close = (): void => {
        if (closed) {
            return;
        }
        closed = true;
        handles.delete(handle);
        root.unmount();
        container.remove();
    };

    root.render(<React.Fragment>{render(close)}</React.Fragment>);
    return close;
}
