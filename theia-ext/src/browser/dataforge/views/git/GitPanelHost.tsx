/**
 * 版本管理面板的独立 React root 宿主：订阅 gitStore，
 * 仅在 panelOpen 且存在当前项目时渲染 GitPanel。
 */
import React from 'react';
import { AuthProvider } from '../../contexts/AuthContext';
import { useGitStore } from '../../git/use-git-store';
import { GitPanel } from './GitPanel';

const GitPanelHostInner: React.FC = () => {
  const snapshot = useGitStore();
  if (!snapshot.panelOpen || !snapshot.projectCode) {
    return null;
  }
  return <GitPanel />;
};

/**
 * 覆盖层是独立 React root，AuthContext 穿不过来（useAuth 会抛错），
 * 因此像 DataforgeModuleHost 一样在根部包一层 AuthProvider。
 */
export const GitPanelHost: React.FC = () => (
  <AuthProvider>
    <GitPanelHostInner />
  </AuthProvider>
);

export default GitPanelHost;
