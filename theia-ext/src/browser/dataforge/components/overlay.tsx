import * as React from '@theia/core/shared/react';
import { createRoot, Root } from '@theia/core/shared/react-dom/client';
import { ToastProvider } from './Toast';

/**
 * 全屏覆盖层（与 login-overlay 同一做法）：
 * Theia 里没有全局 React root，编辑器命令等非 widget 场景需要一个挂到 document.body 的容器。
 *
 * 覆盖层是**独立的 React root**，主应用树上的 Context（尤其是 ToastProvider）穿不过来；
 * 而弹窗里复用调度模块的工作流编辑器（`WorkflowDefinitionEditor`）会在渲染期调用
 * `useToast()`，缺 Provider 会直接抛错导致整棵覆盖层被卸载（表现为「弹窗没弹出」）。
 * 因此这里统一套一层 ToastProvider，并关闭它的全局接口错误接管（避免卸载时把主应用的
 * 处理器置空）。
 */
interface OverlayHandle {
  root: Root;
  container: HTMLDivElement;
}

const handles = new Set<OverlayHandle>();

/**
 * 渲染兜底：覆盖层在自己的 root 里，渲染期异常原本会静默卸载整棵树（看起来就是
 * 「点了没反应」）。这里把错误显示出来，避免再出现「弹窗不弹出但没有任何提示」。
 */
class OverlayErrorBoundary extends React.Component<{ children: React.ReactNode }, { message?: string }> {
  state: { message?: string } = {};

  static getDerivedStateFromError(error: unknown): { message: string } {
    return { message: error instanceof Error ? error.message : String(error) };
  }

  componentDidCatch(error: unknown): void {
    console.error('[overlay] 弹窗渲染失败:', error);
  }

  render(): React.ReactNode {
    if (this.state.message) {
      return (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 90000,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: 'rgba(0,0,0,0.55)',
            color: '#f48771',
            fontSize: 13,
            padding: 24,
            whiteSpace: 'pre-wrap'
          }}
        >
          弹窗渲染失败：{this.state.message}
        </div>
      );
    }
    return this.props.children;
  }
}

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

  root.render(
    <ToastProvider registerApiErrorHandler={false}>
      <OverlayErrorBoundary>
        <React.Fragment>{render(close)}</React.Fragment>
      </OverlayErrorBoundary>
    </ToastProvider>
  );
  return close;
}
