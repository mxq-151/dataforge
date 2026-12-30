/**
 * 数据探索的归一化 Agent hook（P4 首切）。
 *
 * 输出仍然是 AgentChatBackend 视图模型，组件层零改动；
 * 内部改为 4098 AgentClient，不依赖任何第三方 opencode SDK。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AgentEvent,
  AgentMessage,
  AgentSession
} from '../../../common/agent/domain.js';
import type { AgentUiConfig } from '../types/agent-backend';
import type { ContextUsage, AgentChatBackend, TaskRecord } from './view-model';
import type { DataExploreSessionService, DeSessionDir } from './data-explore-session';
import type { DshDatasourceContext } from '@dataforge/contracts/agent/dsh-session-context';
import { AgentClient, toEngineConfig } from './client';
import { AGENTKIT_TASK_IDS } from './task-routing';
import { toViewMessage, toViewPart, attachParentTurns } from './projection';
import { formatRevertSummary, notifyFilesRestored } from './rollback-summary';
import type { MessageEntry, ModalRequest, Part } from '../types/agent-backend';
import { joinPath } from '../utils/pathUtils';

const TASK_TYPE = AGENTKIT_TASK_IDS.DATA;
const TASK_PROFILE = 'analysis';
// 数据探索固定跑 data 模式的 analysis profile：显式声明 data-agent（智能问数），
// 由 df-data-mode 提供 data_resolve_metrics / data_get_table_context / data_run_sql（内置校验门禁）。
const TASK_AGENT = 'data-agent';
const ENGINE = 'dsh' as const;
const DIR_MAP_KEY = 'dataforge_agentexplore_sessiondirs';
/** 智能问数模块独立的会话→目录映射，避免与数据探索（individual/）串用 */
const ASK_DATA_DIR_MAP_KEY = 'dataforge_askdata_sessiondirs';

function loadDirMap(key: string): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(key) ?? '{}') as Record<string, string>;
  } catch {
    return {};
  }
}

function saveDirMap(key: string, map: Record<string, string>): void {
  try {
    localStorage.setItem(key, JSON.stringify(map));
  } catch {
    // ignore
  }
}

function upsertViewPart(parts: Part[], next: Part): Part[] {
  const index = parts.findIndex(part => part.id === next.id);
  if (index < 0) {
    return [...parts, next];
  }
  const copy = [...parts];
  copy[index] = next;
  return copy;
}

export interface UseAgentExploreClientOptions {
  config: AgentUiConfig;
  deBaseDir: string | null;
  username?: string;
  service?: DataExploreSessionService | null;
  /**
   * 数据源选择框当前选中项（名称 + engineType）。
   * 每次 prompt 透传到 dsh 会话上下文，data-agent 工具只认这份值。
   */
  datasource?: DshDatasourceContext;
  /**
   * 使用场景：'explore'（默认，数据探索，附带 individual 会话目录/SQL 文件）或
   * 'ask-data'（智能问数：独立的 ask-data 工作目录，不暴露数据探索 SQL 文件语义）。
   */
  surface?: 'explore' | 'ask-data';
}

export function useAgentExploreClient(options: UseAgentExploreClientOptions): AgentChatBackend {
  const { config, deBaseDir, username, service, datasource, surface = 'explore' } = options;
  const isAskData = surface === 'ask-data';
  const dirMapKey = isAskData ? ASK_DATA_DIR_MAP_KEY : DIR_MAP_KEY;

  const client = useMemo(
    () => new AgentClient({ baseUrl: config.agentGatewayUrl || 'http://127.0.0.1:4098' }),
    [config.agentGatewayUrl]
  );

  const [messages, setMessages] = useState<MessageEntry[]>([]);
  const [busy, setBusy] = useState(false);
  const [connected, setConnected] = useState(false);
  const [starting, setStarting] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [sessions, setSessions] = useState<AgentSession[]>([]);
  const [currentSessionId, setCurrentSessionId] = useState<string | null>(null);
  const [currentDirectory, setCurrentDirectory] = useState<string | null>(deBaseDir);
  const [dirs, setDirs] = useState<DeSessionDir[]>([]);
  const [dirsVersion, setDirsVersion] = useState(0);
  const [modals, setModals] = useState<ModalRequest[]>([]);
  const [activeModel, setActiveModel] = useState<{ providerID: string; modelID: string } | null>(null);
  /** 与 useAgentChatClient 一致：引用稳定 + 值相同不渲染，避免 AIPanel 同步 effect 死循环。 */
  const setActiveLLMModel = useCallback((model: { providerID: string; modelID: string } | null) => {
    setActiveModel(prev => {
      if (!model) return prev === null ? prev : null;
      if (prev && prev.providerID === model.providerID && prev.modelID === model.modelID) return prev;
      return { providerID: model.providerID, modelID: model.modelID };
    });
  }, []);
  const [contextUsage, setContextUsage] = useState<ContextUsage>({
    input: 0,
    output: 0,
    reasoning: 0,
    cache: { read: 0, write: 0 },
    total: 0,
    contextLimit: 1_000_000,
    ratio: 0
  });

  const currentSessionRef = useRef<string | null>(null);
  currentSessionRef.current = currentSessionId;
  const currentDirRef = useRef<string | null>(currentDirectory);
  currentDirRef.current = currentDirectory;
  const dirMapRef = useRef<Record<string, string>>(loadDirMap(dirMapKey));
  const pendingDirRef = useRef<string | null>(null);
  const accumRef = useRef<Map<string, string>>(new Map());
  const partListenersRef = useRef<Map<string, Set<() => void>>>(new Map());
  const localUserIdsRef = useRef<Set<string>>(new Set());
  // prompt 时读取最新选中项：避免 datasource 变化重建 sendMessage，也避免闭包读到旧值。
  const datasourceRef = useRef<DshDatasourceContext | undefined>(datasource);
  datasourceRef.current = datasource;

  const selectSession = useCallback((id: string | null) => {
    currentSessionRef.current = id;
    setCurrentSessionId(id);
  }, []);

  const notifyPart = useCallback((partId: string) => {
    for (const listener of partListenersRef.current.get(partId) ?? []) {
      listener();
    }
  }, []);

  // 智能问数只展示 ask-data 工作目录下的会话，避免把数据探索 individual/ 的会话混入列表。
  const surfaceBase = (deBaseDir ?? '').replace(/[\\/]+$/, '');
  const includeSession = useCallback(
    (session: AgentSession): boolean => {
      if (session.engine !== ENGINE) return false;
      if (!isAskData || !surfaceBase) return true;
      const dir = (session.directory ?? '').replace(/[\\/]+$/, '');
      return dir === surfaceBase || dir.startsWith(`${surfaceBase}/`) || dir.startsWith(`${surfaceBase}\\`);
    },
    [isAskData, surfaceBase]
  );

  const refreshSessions = useCallback(async () => {
    try {
      const list = await client.listSessions(undefined, ENGINE);
      setSessions(list.filter(includeSession));
    } catch (err) {
      console.warn('[useAgentExploreClient] 刷新会话失败', err);
    }
  }, [client, includeSession]);

  const refreshDirs = useCallback(async () => {
    if (!service) {
      setDirs([]);
      return;
    }
    setDirs(await service.listDirs());
    setDirsVersion(value => value + 1);
  }, [service]);

  const start = useCallback(async () => {
    setStarting(true);
    setError(null);
    try {
      await client.switchEngine(await toEngineConfig(config, ENGINE));
      setConnected(true);
      await refreshSessions();
      await refreshDirs();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setConnected(false);
    } finally {
      setStarting(false);
    }
  }, [client, config, refreshSessions, refreshDirs]);

  useEffect(() => {
    const handler = (event: AgentEvent): void => {
      switch (event.type) {
        case 'snapshot':
          setSessions(event.sessions.filter(includeSession));
          return;
        case 'session.created':
        case 'session.updated':
          if (!includeSession(event.session)) return;
          setSessions(prev => {
            const rest = prev.filter(item => item.id !== event.session.id);
            return [...rest, event.session].sort((a, b) => b.updatedAt - a.updatedAt);
          });
          return;
        case 'session.deleted':
          setSessions(prev => prev.filter(item => item.id !== event.sessionId));
          if (currentSessionRef.current === event.sessionId) {
            currentSessionRef.current = null;
            setCurrentSessionId(null);
            setMessages([]);
          }
          return;
        case 'session.status':
          if (event.sessionId === currentSessionRef.current) {
            setBusy(event.status === 'busy' || event.status === 'retrying');
          }
          return;
        case 'session.reverted': {
          if (event.sessionId !== currentSessionRef.current) {
            return;
          }
          const removed = new Set(event.removedMessageIds);
          setMessages(prev => {
            const next = prev.filter(entry => {
              if (!removed.has(entry.info.id)) return true;
              for (const part of entry.parts) accumRef.current.delete(part.id);
              return false;
            });
            return attachParentTurns(next);
          });
          void refreshSessions();
          return;
        }
        case 'message.created':
        case 'message.updated': {
          if (event.message.sessionId !== currentSessionRef.current) {
            return;
          }
          const incoming = toViewMessage(event.message);
          setMessages(prev => {
            let next = prev;
            if (event.message.role === 'user') {
              next = next.filter(item => !localUserIdsRef.current.has(item.info.id));
            }
            const index = next.findIndex(item => item.info.id === incoming.info.id);
            if (index < 0) {
              return attachParentTurns([...next, incoming]);
            }
            const copy = [...next];
            copy[index] = { ...incoming, parts: incoming.parts.length ? incoming.parts : copy[index].parts };
            return attachParentTurns(copy);
          });
          return;
        }
        case 'part.delta': {
          if (event.sessionId !== currentSessionRef.current) {
            return;
          }
          accumRef.current.set(event.partId, (accumRef.current.get(event.partId) ?? '') + event.delta);
          notifyPart(event.partId);
          setMessages(prev =>
            prev.map(entry => {
              if (entry.info.id !== event.messageId) return entry;
              const index = entry.parts.findIndex(part => part.id === event.partId);
              if (index < 0) {
                return {
                  ...entry,
                  parts: [
                    ...entry.parts,
                    {
                      id: event.partId,
                      type: event.channel === 'reasoning' ? 'reasoning' : 'text',
                      text: event.delta,
                      messageID: event.messageId,
                      sessionID: event.sessionId
                    } as unknown as Part
                  ]
                };
              }
              const copy = [...entry.parts];
              const current = copy[index] as any;
              copy[index] = { ...current, text: (current.text ?? '') + event.delta } as Part;
              return { ...entry, parts: copy };
            })
          );
          return;
        }
        case 'part.updated': {
          const part = event.part;
          if (part.sessionId !== currentSessionRef.current) {
            return;
          }
          accumRef.current.delete(part.id);
          notifyPart(part.id);
          const view = toViewPart(part);
          setMessages(prev =>
            prev.map(entry =>
              entry.info.id === part.messageId ? { ...entry, parts: upsertViewPart(entry.parts, view) } : entry
            )
          );
          if (part.type === 'step' && part.tokens) {
            const tokens = part.tokens;
            setContextUsage(prev => ({
              input: tokens.input,
              output: tokens.output,
              reasoning: tokens.reasoning,
              cache: { read: tokens.cacheRead, write: tokens.cacheWrite },
              total: prev.total + tokens.input + tokens.output + tokens.reasoning,
              contextLimit: prev.contextLimit,
              ratio: prev.contextLimit > 0 ? tokens.input / prev.contextLimit : 0
            }));
          }
          return;
        }
        case 'permission.requested':
          setModals(prev => [
            ...prev.filter(modal => modal.request_id !== event.request.id),
            {
              kind: 'permission',
              request_id: event.request.id,
              tool_name: event.request.toolName,
              permission: event.request.permission,
              patterns: event.request.patterns
            }
          ]);
          return;
        case 'permission.resolved':
          setModals(prev => prev.filter(modal => modal.request_id !== event.requestId));
          return;
        case 'engine.error':
          setError(event.error.message);
          return;
        default:
          return;
      }
    };
    client.connect(handler);
    return () => client.disconnect();
  }, [client, notifyPart, refreshSessions, includeSession]);

  const registerDir = useCallback((created: DeSessionDir) => {
    setDirs(prev => {
      const rest = prev.filter(item => item.dir !== created.dir);
      return [created, ...rest];
    });
    setDirsVersion(value => value + 1);
  }, []);

  const ensureDirectory = useCallback(async (): Promise<string | null> => {
    let dir = pendingDirRef.current ?? currentDirRef.current ?? deBaseDir;
    if (!dir && service) {
      const created = await service.createDir();
      if (created) {
        dir = created.dir;
        registerDir(created);
      }
    }
    if (dir) {
      pendingDirRef.current = dir;
      setCurrentDirectory(dir);
    }
    return dir ?? null;
  }, [deBaseDir, service, registerDir]);

  const sendMessage = useCallback(
    async (line: string): Promise<void> => {
      const text = line.trim();
      if (!text || busy) {
        return;
      }
      setError(null);
      try {
        let sessionId = currentSessionRef.current;
        if (!sessionId) {
          const directory = await ensureDirectory();
          if (!directory) {
            throw new Error('无法创建会话工作目录');
          }
          const created = await client.createSession({
            title: text.slice(0, 80),
            directory,
            taskProfile: TASK_PROFILE,
            agent: TASK_AGENT,
            engine: ENGINE
          });
          sessionId = created.id;
          dirMapRef.current[sessionId] = directory;
          saveDirMap(dirMapKey, dirMapRef.current);
          pendingDirRef.current = null;
          selectSession(sessionId);
          setMessages([]);
          await refreshSessions();
        }
        const optimisticId = `user-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        localUserIdsRef.current.add(optimisticId);
        const optimistic: MessageEntry = {
          info: {
            id: optimisticId,
            sessionID: sessionId,
            role: 'user',
            time: { created: Date.now() }
          } as any,
          parts: [
            {
              id: `${optimisticId}-part`,
              type: 'text',
              text,
              messageID: optimisticId,
              sessionID: sessionId
            } as unknown as Part
          ]
        };
        setMessages(prev => [...prev, optimistic]);
        setBusy(true);
        const result = await client.prompt(sessionId, {
          text,
          taskProfile: TASK_PROFILE,
          agent: TASK_AGENT,
          ...(datasourceRef.current ? { datasource: datasourceRef.current } : {}),
          ...(activeModel ? { model: { provider: activeModel.providerID, id: activeModel.modelID } } : {})
        });
        if (result.status === 'error') {
          setError(result.error?.message ?? '发送失败');
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [activeModel, busy, client, dirMapKey, ensureDirectory, refreshSessions, selectSession]
  );

  const newSession = useCallback(async (): Promise<void> => {
    if (!service) {
      return;
    }
    const created = await service.createDir();
    if (!created) {
      return;
    }
    pendingDirRef.current = created.dir;
    setCurrentDirectory(created.dir);
    selectSession(null);
    setMessages([]);
    registerDir(created);
  }, [service, registerDir, selectSession]);

  const loadSession = useCallback(
    async (sessionId: string): Promise<void> => {
      selectSession(sessionId);
      const dir = dirMapRef.current[sessionId];
      if (dir) {
        setCurrentDirectory(dir);
      }
      try {
        const list = await client.getMessages(sessionId, { limit: 200 });
        setMessages(attachParentTurns(list.map(toViewMessage)));
        setBusy(false);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [client, selectSession]
  );

  const deleteSession = useCallback(
    async (sessionId: string): Promise<void> => {
      const dir = dirMapRef.current[sessionId];
      try {
        await client.deleteSession(sessionId);
      } catch (err) {
        console.warn('[useAgentExploreClient] 删除会话失败', err);
      }
      delete dirMapRef.current[sessionId];
      saveDirMap(dirMapKey, dirMapRef.current);
      if (dir) {
        setDirs(prev => prev.filter(item => item.dir !== dir));
        setDirsVersion(value => value + 1);
        await service?.removeDir(dir);
      }
      if (currentSessionRef.current === sessionId) {
        selectSession(null);
        setMessages([]);
      }
      await refreshSessions();
    },
    [client, dirMapKey, refreshSessions, service, selectSession]
  );

  const deleteSessionByDir = useCallback(
    async (dir: string): Promise<void> => {
      const sessionId = Object.entries(dirMapRef.current).find(([, value]) => value === dir)?.[0];
      if (sessionId) {
        await deleteSession(sessionId);
      } else {
        setDirs(prev => prev.filter(item => item.dir !== dir));
        setDirsVersion(value => value + 1);
        await service?.removeDir(dir);
      }
    },
    [deleteSession, service]
  );

  useEffect(() => {
    void start();
  }, [start]);

  const tasks: TaskRecord[] = useMemo(
    () =>
      sessions.map(session => ({
        sessionId: session.id,
        title: session.title || '新对话',
        createdAt: session.createdAt,
        updatedAt: session.updatedAt
      })),
    [sessions]
  );

  const dataExploreTaskFiles = useMemo(
    () =>
      sessions
        .map(session => {
          const dir = dirMapRef.current[session.id];
          if (!dir) return null;
          return {
            sessionId: session.id,
            dir,
            filePath: joinPath(dir, `user_${username || 'user'}.sql`),
            title: session.title || '新对话'
          };
        })
        .filter((item): item is NonNullable<typeof item> => !!item),
    [sessions, username]
  );

  const clientBackend: AgentChatBackend = {
    messages,
    busy,
    busyLabel: busy ? '正在思考...' : undefined,
    retry: null,
    ready: connected,
    connected,
    error,
    notice,
    dismissNotice: () => setNotice(null),
    modals,
    logs: [],
    currentSessionId,
    capabilities: { rollback: true, fileReview: false, todo: false, question: false },
    currentSessionIsSubagent: false,
    lastFileChangeSeq: 0,
    lastFileChangePaths: [],
    todos: [],
    fileChanges: [],
    approveFileChange: () => undefined,
    rejectFileChange: () => undefined,
    approveAllFileChanges: () => undefined,
    contextUsage,
    tasks,
    ...(isAskData
      ? {}
      : {
          dataExploreDirs: dirs,
          dataExploreDirsVersion: dirsVersion,
          dataExploreDeleteSession: deleteSessionByDir,
          dataExploreTaskFiles,
          dataExploreToggleSession: (sessionId: string) => {
            const dir = dirMapRef.current[sessionId];
            if (!dir) return;
            setDirs(prev =>
              prev.some(item => item.dir === dir)
                ? prev.filter(item => item.dir !== dir)
                : [{ dir, filePath: joinPath(dir, `user_${username || 'user'}.sql`) }, ...prev]
            );
            setDirsVersion(value => value + 1);
          },
          dataExploreCloseFile: (dir: string) => {
            setDirs(prev => prev.filter(item => item.dir !== dir));
            setDirsVersion(value => value + 1);
          }
        }),
    sendMessage,
    sendInterrupt: async () => {
      if (currentSessionRef.current) {
        await client.interrupt(currentSessionRef.current);
      }
    },
    sendRollback: async messageId => {
      const sessionId = currentSessionRef.current;
      if (!sessionId) {
        return { success: false };
      }
      try {
        setError(null);
        setNotice(null);
        const response = await client.revertSession(sessionId, messageId);
        const result = response.result;
        if (result) {
          const removed = new Set(result.removedMessageIds);
          if (removed.size > 0) {
            setMessages(prev =>
              attachParentTurns(
                prev.filter(entry => {
                  if (!removed.has(entry.info.id)) return true;
                  for (const part of entry.parts) accumRef.current.delete(part.id);
                  return false;
                })
              )
            );
          }
          setNotice(formatRevertSummary(result));
          notifyFilesRestored(result.restoredFiles.map(item => item.path));
        }
        await refreshSessions();
        return { success: true };
      } catch (err) {
        setError(`回滚失败：${err instanceof Error ? err.message : String(err)}`);
        return { success: false };
      }
    },
    sendPermissionResponse: (requestId, response) => {
      void client.respondPermission(requestId, response, currentSessionRef.current ?? undefined);
      setModals(prev => prev.filter(modal => modal.request_id !== requestId));
    },
    sendQuestionReply: () => undefined,
    sendQuestionReject: () => undefined,
    clearLogs: () => undefined,
    newSession,
    loadSession,
    loadSessionMessages: async sessionId => {
      const list = await client.getMessages(sessionId, { limit: 200 });
      return attachParentTurns(list.map(toViewMessage));
    },
    listSessions: async () => sessions as any,
    deleteSession,
    renameTask: async (sessionId, newTitle) => {
      await client.updateSession(sessionId, newTitle);
      await refreshSessions();
    },
    start,
    connect: start,
    disconnect: () => client.disconnect(),
    setWorkingDirectory: async dir => {
      if (dir) {
        setCurrentDirectory(dir);
        pendingDirRef.current = dir;
      }
    },
    currentDirectory,
    starting,
    setActiveLLMModel,
    activeLLMModel: activeModel,
    taskType: TASK_TYPE,
    setTaskType: () => undefined,
    client: null,
    readPartText: (partId, part) => accumRef.current.get(partId) ?? (part as any).text ?? '',
    subscribePartText: (partId, listener) => {
      let set = partListenersRef.current.get(partId);
      if (!set) {
        set = new Set();
        partListenersRef.current.set(partId, set);
      }
      set.add(listener);
      return () => set?.delete(listener);
    }
  };

  return clientBackend;
}
