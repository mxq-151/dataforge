/**
 * React 侧订阅 gitStore 的 hook（useSyncExternalStore）。
 */
import { useSyncExternalStore } from 'react';
import { gitStore, type GitSnapshot } from './git-store';

export function useGitStore(): GitSnapshot {
  return useSyncExternalStore(gitStore.subscribe, gitStore.getSnapshot, gitStore.getSnapshot);
}
