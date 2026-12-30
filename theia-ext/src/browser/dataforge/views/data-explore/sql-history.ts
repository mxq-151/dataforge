/**
 * 数据探索 SQL 执行历史状态管理。
 *
 * 历史按「后端 host + 用户」隔离持久化到统一历史库（features/execHistory），
 * 左侧历史面板与编辑器底部「执行历史」标签共用同一份状态。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAuth } from '../../contexts/AuthContext';
import {
  buildScopedStorageKey,
  ensureHistoryStore,
  readHistory,
  writeHistory
} from '../../features/execHistory';

/** 数据探索单条 SQL 执行历史 */
export interface ExecutionHistoryItem {
  id: string;
  executionId: string | null;
  timestamp: Date;
  duration: number;
  success: boolean;
  errorMessage: string | null;
  sqlSnippet: string;
  /** 完整 SQL 文本（用于从历史载入编辑器）；旧记录缺失时回退到 sqlSnippet */
  sql?: string;
  affectedRows: number | null;
  rowCount: number | null;
}

/** 供历史面板与编辑器共用的历史存储句柄 */
export interface SqlHistoryStore {
  history: ExecutionHistoryItem[];
  /** 执行中：展示实时任务 + 已累积历史（不落盘） */
  showLive: (items: ExecutionHistoryItem[]) => void;
  /** 执行结束：把本轮任务并入累积历史并落盘（同一 taskSet 只合并一次） */
  commit: (taskSetId: string, items: ExecutionHistoryItem[]) => void;
  /** 清空历史（内存与磁盘同步清空） */
  clear: () => void;
}

const HISTORY_STORAGE_KEY = 'dataforge_dataexplore_history';

interface SerializedHistoryItem {
  id: string;
  executionId: string | null;
  timestamp: string; // ISO
  duration: number;
  success: boolean;
  errorMessage: string | null;
  sqlSnippet: string;
  sql?: string;
  affectedRows: number | null;
  rowCount: number | null;
}

/** 把磁盘中的原始记录还原成领域对象（ISO 字符串 → Date） */
function reviveHistoryItem(raw: unknown): ExecutionHistoryItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as SerializedHistoryItem;
  if (typeof item.id !== 'string') return null;
  return {
    ...item,
    sql: typeof item.sql === 'string' ? item.sql : item.sqlSnippet,
    timestamp: new Date(item.timestamp)
  };
}

export function useSqlHistoryStore(): SqlHistoryStore {
  const { user } = useAuth();
  // 执行历史按「后端host + 用户」隔离存储（数据探索为平台级模块，无项目维度）
  const storageKey = useMemo(
    () => buildScopedStorageKey(HISTORY_STORAGE_KEY, user?.username || ''),
    [user?.username]
  );
  const [history, setHistory] = useState<ExecutionHistoryItem[]>([]);
  // 已完成执行的历史累积（服务每次 submitTaskSet 会替换当前任务集，旧记录需要在此保留）
  const accumulatedRef = useRef<ExecutionHistoryItem[]>([]);
  // 记录上次合并的任务集 ID，避免 stop() 触发两次 notify 导致重复追加
  const lastMergedTaskSetIdRef = useRef<string | null>(null);
  const storageKeyRef = useRef(storageKey);
  storageKeyRef.current = storageKey;

  // 首次加载 / 切换 host+用户时：从统一历史库恢复对应作用域的历史
  useEffect(() => {
    let cancelled = false;
    void ensureHistoryStore().then(() => {
      if (cancelled) return;
      const stored = readHistory(storageKey, reviveHistoryItem);
      // 按 id 去重：旧版本 generateId 用 Date.now()+Math.random()，同一毫秒内浮点精度
      // 丢失可能产生重复 id，导致 React 列表 key 重复告警（保留最新记录）
      const seen = new Set<string>();
      const deduped = stored.filter(item => {
        if (seen.has(item.id)) return false;
        seen.add(item.id);
        return true;
      });
      accumulatedRef.current = deduped;
      lastMergedTaskSetIdRef.current = null;
      setHistory(deduped);
    });
    return () => {
      cancelled = true;
    };
  }, [storageKey]);

  const showLive = useCallback((items: ExecutionHistoryItem[]) => {
    setHistory([...items, ...accumulatedRef.current]);
  }, []);

  const commit = useCallback((taskSetId: string, items: ExecutionHistoryItem[]) => {
    if (items.length > 0 && lastMergedTaskSetIdRef.current !== taskSetId) {
      lastMergedTaskSetIdRef.current = taskSetId;
      accumulatedRef.current = [...items, ...accumulatedRef.current];
      writeHistory(storageKeyRef.current, accumulatedRef.current);
    }
    setHistory([...accumulatedRef.current]);
  }, []);

  const clear = useCallback(() => {
    accumulatedRef.current = [];
    lastMergedTaskSetIdRef.current = null;
    writeHistory(storageKeyRef.current, []);
    setHistory([]);
  }, []);

  return useMemo(
    () => ({ history, showLive, commit, clear }),
    [history, showLive, commit, clear]
  );
}
