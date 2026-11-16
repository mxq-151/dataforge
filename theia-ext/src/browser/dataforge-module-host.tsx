import * as React from '@theia/core/shared/react';
import { AuthProvider } from './dataforge/contexts/AuthContext';
import { ToastProvider } from './dataforge/components/Toast';

/**
 * dataforge 业务模块的宿主根部。
 *
 * 原 App.tsx 的 Provider 顺序是 AuthProvider → ToastProvider → (业务 Provider)；
 * 这里保持前两层，供所有真实业务模块共用同一份「挂载方式」。
 *
 * 说明：Theia 里每个 widget 是独立的 React root，Context 不能跨 widget 传递，
 * 所以「只挂一次」落地为「只有这一处 host 定义，真实模块在 widget 根部包一次」，
 * 而不是每个模块各写一套 Provider。当前只有指标管理消费 AuthContext。
 */
export const DataforgeModuleHost: React.FC<{ children?: React.ReactNode }> = ({ children }) => (
    <AuthProvider>
        <ToastProvider>
            {children}
        </ToastProvider>
    </AuthProvider>
);
