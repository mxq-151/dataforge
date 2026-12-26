/**
 * 固定工作目录的归一化 Agent hook（P4 第二切：开发助手）。
 *
 * 与 `useAgentExploreClient` 的差别只在「工作空间策略」：
 * - 开发助手：一个项目 = 一个工作目录，会话不切目录、不建目录；
 * - 数据探索：会话 = 独立 individual/{ts} 目录，需要目录服务。
 *
 * 因此这里不做任何目录创建/映射，`directory` 由调用方给定并保持不变。
 * 输出仍是 AgentChatBackend 视图模型，AIPanel 及以下组件零改动。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AgentEvent, AgentSession } from '../../../common/agent/domain.js';
import type { TaskProfileId } from '../../../common/agent/tasks.js';
import type { AgentUiConfig } from '../types/agent-backend';
import type { ContextUsage, AgentChatBackend, TaskRecord } from './view-model';
import { normalizeTaskTypeForModule } from './view-model';
import { AgentClient, toEngineConfig } from './client';
import { getApiHost, getAuthToken } from '../api';

import { resolveAgentIdentity } from './identity';
import { taskProfileFor } from './taskRouting';
import { isMetaChat, resolveSupportedAgent } from './task-routing';
import { toViewMessage, toViewPart, attachParentTurns } from './projection';
import { formatRevertSummary, notifyFilesRestored } from './rollback-summary';
import type { LogEntry, MessageEntry, ModalRequest, Part, Session } from '../types/agent-backend';

const TASK_TYPE_STORAGE_PREFIX = 'dataforge_agent_tasktype_';
const MAX_LOGS = 200;

function normalizeDir(dir: string | null | undefined): string {
  if (!dir) return '';
  return dir.replace(/\\/g, '/').replace(/\/+$/, '');
}

function sameDir(a: string | null | undefined, b: string | null | undefined): boolean {
  return normalizeDir(a) === normalizeDir(b);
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

function loadTaskType(moduleId: string, fallback: string): string {
  const storageKey = `${TASK_TYPE_STORAGE_PREFIX}${moduleId}`;
  try {
    const stored = localStorage.getItem(storageKey);
    const normalized = normalizeTaskTypeForModule(moduleId, stored, fallback);
    if (stored !== normalized) {
      localStorage.setItem(storageKey, normalized);
    }
    return normalized;
  } catch {
    return normalizeTaskTypeForModule(moduleId, null, fallback);
  }
}

function saveTaskType(moduleId: string, taskType: string): void {
  try {
    localStorage.setItem(`${TASK_TYPE_STORAGE_PREFIX}${moduleId}`, taskType);
  } catch {
    // ignore
  }
}

export interface UseAgentChatClientOptions {
  config: AgentUiConfig;
  moduleId: string;
  projectId: string;
  /** 固定工作目录（项目根）。为 null 时仍能对话，但会话不归属任何目录。 */
  directory: string | null | undefined;
  /** 默认任务类型（AGENTKIT_TASK_IDS.*）；旧持久化 ID 会安全归一化。 */
  defaultTaskType: string;
  /** 目标引擎；docs/code 使用受支持的 DSH 专用模式。 */
  engine?: 'dsh';
  /** 调用方显式指定的 agent；仅 docs/code/data 受支持，其他值不会发送。 */
  agent?: string;
  /** code 模式部署环境（用于 @依赖 完整任务名）；未提供时不写上下文，由 scaffold 返回 warning。 */
  deployEnv?: 'prod' | 'test' | 'gray';
  /** 诊断等固定入口可使用引擎无关提示模板，但仍运行在 DSH code 模式。 */
  fixedTaskProfile?: TaskProfileId;
}

export function useAgentChatClient(options: UseAgentChatClientOptions): AgentChatBackend {
  const { config, moduleId, projectId, directory, defaultTaskType, engine = 'dsh', agent, fixedTaskProfile, deployEnv } = options;
  const gatewayUrl = config.agentGatewayUrl || 'http://127.0.0.1:4098';

  const client = useMemo(() => new AgentClient({ baseUrl: gatewayUrl }), [gatewayUrl]);

  const [messages, setMessages] = useState<MessageEntry[]>([]);
  const [busy, setBusy] = useState(false);
  const [connected, setConnected] = useState(false);
  const [starting, setStarting] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [sessions, setSessions] = useState<AgentSession[]>([]);
  const [currentSessionId, setCurrentSessionId] = useState<string | null>(null);
  const [modals, setModals] = useState<ModalRequest[]>([]);
  const [activeModel, setActiveModel] = useState<{ providerID: string; modelID: string } | null>(null);
  /**
   * 模型选择同步入口：引用必须稳定，且值相同不触发渲染。
   * AIPanel 用 setActiveLLMModel 作为 effect 依赖把选中模型同步给后端；
   * 若每次渲染都是新函数或每次都 set 新对象，effect → setState → 重渲染会无限循环
   * （React "Maximum update depth exceeded"）。
   */
  const setActiveLLMModel = useCallback((model: { providerID: string; modelID: string } | null) => {
    setActiveModel(prev => {
      if (!model) return prev === null ? prev : null;
      if (prev && prev.providerID === model.providerID && prev.modelID === model.modelID) return prev;
      return { providerID: model.providerID, modelID: model.modelID };
    });
  }, []);
  const [taskType, setTaskTypeState] = useState<string>(() =>
    // 固定入口（如诊断）不能被 localStorage 里的旧任务类型带偏。
    fixedTaskProfile
      ? normalizeTaskTypeForModule(moduleId, defaultTaskType, defaultTaskType)
      : loadTaskType(moduleId, defaultTaskType)
  );
  const [logs, setLogs] = useState<LogEntry[]>([]);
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
  const currentEngineRef = useRef<'dsh'>(engine);
  const currentDirRef = useRef<string | null>(directory ?? null);
  currentDirRef.current = directory ?? null;
  const taskTypeRef = useRef(taskType);
  taskTypeRef.current = taskType;
  const accumRef = useRef<Map<string, string>>(new Map());
  const partListenersRef = useRef<Map<string, Set<() => void>>>(new Map());
  const localUserIdsRef = useRef<Set<string>>(new Set());

  const addLog = useCallback((text: string, level: 'info' | 'warn' | 'error' = 'info') => {
    setLogs(prev => {
      const entry: LogEntry = { source: 'agent', text, timestamp: new Date(), level };
      const next = [...prev, entry];
      return next.length > MAX_LOGS ? next.slice(next.length - MAX_LOGS) : next;
    });
  }, []);

  const selectSession = useCallback((id: string | null) => {
    currentSessionRef.current = id;
    setCurrentSessionId(id);
  }, []);

  const notifyPart = useCallback((partId: string) => {
    for (const listener of partListenersRef.current.get(partId) ?? []) {
      listener();
    }
  }, []);

  const inDirectory = useCallback((session: AgentSession) => {
    const dir = currentDirRef.current;
    return !dir || sameDir(session.directory, dir);
  }, []);

  const refreshSessions = useCallback(async () => {
    try {
      const list = await client.listSessions(currentDirRef.current ?? undefined);
      setSessions(list.filter(session => inDirectory(session)));
    } catch (err) {
      console.warn('[useAgentChatClient] 刷新会话失败', err);
    }
  }, [client, inDirectory]);

  const start = useCallback(async () => {
    setStarting(true);
    setError(null);
    try {
      addLog(`[agent] 正在连接 Agent 网关 ${gatewayUrl}（engine=${engine}）`);
      const result = await client.switchEngine(await toEngineConfig(config, engine));
      const status = result.status;
      setConnected(true);
      addLog(`[agent] 引擎就绪：${status.kind} · model=${status.model?.id ?? '(服务端默认)'}`);
      await refreshSessions();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      setConnected(false);
      addLog(`[agent] 连接失败：${message}`, 'error');
    } finally {
      setStarting(false);
    }
  }, [addLog, client, config, engine, gatewayUrl, refreshSessions]);

  useEffect(() => {
    const handler = (event: AgentEvent): void => {
      switch (event.type) {
        case 'snapshot':
          setSessions(event.sessions.filter(inDirectory));
          return;
        case 'session.created':
        case 'session.updated':
          if (!inDirectory(event.session)) {
            return;
          }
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
              const current = copy[index] as { text?: string };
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
        case 'question.requested':
          setModals(prev => [
            ...prev.filter(modal => modal.request_id !== event.request.id),
            {
              kind: 'question',
              request_id: event.request.id,
              questions: event.request.questions.map(question => ({
                question: question.question,
                header: question.header,
                options: question.options,
                multiple: question.multiple,
                custom: question.custom
              }))
            }
          ]);
          return;
        case 'question.resolved':
          setModals(prev => prev.filter(modal => modal.request_id !== event.requestId));
          return;
        case 'engine.error':
          setError(event.error.message);
          addLog(`[agent] 引擎错误：${event.error.message}`, 'error');
          return;
        default:
          return;
      }
    };
    client.connect(handler);
    return () => client.disconnect();
  }, [addLog, client, inDirectory, notifyPart, refreshSessions]);

  /** 固定入口保留提示模板；普通入口按任务类型 + 输入性质解析。 */
  const resolveProfile = useCallback(
    (text: string): TaskProfileId => fixedTaskProfile ?? taskProfileFor(taskTypeRef.current, text),
    [fixedTaskProfile]
  );

  const sendMessage = useCallback(
    async (line: string): Promise<void> => {
      const text = line.trim();
      if (!text || busy) {
        return;
      }
      setError(null);
      try {
        const profile = resolveProfile(text);
        // 只发送受支持的 docs/code/data agent；元问题/诊断不带业务身份。
        const kitAgent = resolveSupportedAgent(taskTypeRef.current, agent);
        const chatMode = !fixedTaskProfile && (profile === 'generic' || isMetaChat(text));
        // 所有模式统一跑 DSH；diag/analysis 等提示模板由 code 模式的轮次提示承载。
        const targetEngine: 'dsh' = 'dsh';
        let sessionId = currentSessionRef.current;
        if (sessionId && currentEngineRef.current !== targetEngine) {
          // 会话属于另一引擎：新开一个会话，避免上下文混用。
          sessionId = null;
          selectSession(null);
          setMessages([]);
        }
        if (!sessionId) {
          const dir = currentDirRef.current;
          if (!dir && profile !== 'diag') {
            throw new Error('工作目录未就绪，无法创建会话');
          }
          const created = await client.createSession({
            title: text.slice(0, 80),
            directory: dir ?? '',
            taskProfile: profile,
            engine: targetEngine,
            agent: kitAgent
          });
          sessionId = created.id;
          currentEngineRef.current = created.engine ?? targetEngine;
          selectSession(sessionId);
          setMessages([]);
          addLog(`[agent] 新建会话 ${sessionId}（engine=${engine} task=${profile} agent=${kitAgent ?? '默认'}）`);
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
          } as never,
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

        // 身份每轮重新读取：登录/切换用户后不能继续沿用上一个用户的恢复边界。
        const [identity, authToken] = await Promise.all([
          resolveAgentIdentity({ projectId, directory: currentDirRef.current }),
          getAuthToken()
        ]);
        const result = await client.prompt(sessionId, {
          text,
          taskProfile: resolveProfile(text),
          ...(kitAgent ? { agent: kitAgent } : {}),
          ...(chatMode ? { chat: true } : {}),
          ...(deployEnv ? { deployEnv } : {}),
          ...(activeModel ? { model: { provider: activeModel.providerID, id: activeModel.modelID } } : {}),
          // token 可能在引擎启动后刷新；每轮带给后端，仅存内存，不进入会话记录。
          backend: { host: getApiHost() || undefined, authToken: authToken ?? undefined },
          identity
        });
        if (result.status === 'error') {
          const message = result.error?.message ?? '发送失败';
          setError(message);
          addLog(`[agent] 发送失败：${message}`, 'error');
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setError(message);
        addLog(`[agent] 发送失败：${message}`, 'error');
      } finally {
        setBusy(false);
      }
    },
    [activeModel, agent, addLog, busy, client, deployEnv, engine, fixedTaskProfile, projectId, refreshSessions, resolveProfile, selectSession, taskTypeRef]
  );

  const newSession = useCallback(async (): Promise<void> => {
    selectSession(null);
    currentEngineRef.current = engine;
    setMessages([]);
    setError(null);
    setNotice(null);
    setModals([]);
  }, [engine, selectSession]);

  const loadSession = useCallback(
    async (sessionId: string): Promise<void> => {
      selectSession(sessionId);
      currentEngineRef.current = sessions.find(item => item.id === sessionId)?.engine ?? engine;
      setNotice(null);
      try {
        const list = await client.getMessages(sessionId, { limit: 200 });
        setMessages(attachParentTurns(list.map(toViewMessage)));
        setBusy(false);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [client, engine, selectSession, sessions]
  );

  const deleteSession = useCallback(
    async (sessionId: string): Promise<void> => {
      try {
        await client.deleteSession(sessionId);
      } catch (err) {
        console.warn('[useAgentChatClient] 删除会话失败', err);
      }
      if (currentSessionRef.current === sessionId) {
        selectSession(null);
        setMessages([]);
      }
      await refreshSessions();
    },
    [client, refreshSessions, selectSession]
  );

  const setTaskType = useCallback(
    (next: string) => {
      const normalized = normalizeTaskTypeForModule(moduleId, next, defaultTaskType);
      setTaskTypeState(normalized);
      saveTaskType(moduleId, normalized);
    },
    [defaultTaskType, moduleId]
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
    logs,
    currentSessionId,
    // DSH 支持消息回滚（上下文 + 文件）；文件 diff / todo 仍未暴露。
    capabilities: { rollback: true, fileReview: false, todo: false, question: false },
    currentSessionIsSubagent: false,
    lastFileChangeSeq: 0,
    lastFileChangePaths: [],
    // dsh 不暴露 todo / 文件 diff / revert：能力为空时界面自动隐藏对应入口
    todos: [],
    fileChanges: [],
    approveFileChange: () => undefined,
    rejectFileChange: () => undefined,
    approveAllFileChanges: () => undefined,
    contextUsage,
    tasks,
    sendMessage,
    sendInterrupt: async () => {
      const sessionId = currentSessionRef.current;
      if (!sessionId) return;
      // 先让界面退出 busy：中断请求本身可能还在等引擎收尾，不能把按钮卡在“停止中”。
      setBusy(false);
      addLog('[agent] 已请求停止当前执行');
      try {
        await client.interrupt(sessionId);
      } catch (err) {
        addLog(`[agent] 停止失败：${err instanceof Error ? err.message : String(err)}`, 'warn');
      }
    },
    sendRollback: async messageId => {
      const sessionId = currentSessionRef.current;
      if (!sessionId) {
        addLog('[agent] 当前没有活动会话，无法回滚。', 'warn');
        return { success: false };
      }
      try {
        setError(null);
        setNotice(null);
        const response = await client.revertSession(sessionId, messageId);
        const result = response.result;
        if (result) {
          // SSE 事件已负责移除消息；这里再兜底同步一次（防止事件断线漏收）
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
          const summary = formatRevertSummary(result);
          setNotice(summary);
          addLog(`[agent] ${summary}`, result.warnings?.length ? 'warn' : 'info');
          notifyFilesRestored(result.restoredFiles.map(item => item.path));
        }
        await refreshSessions();
        return { success: true };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setError(`回滚失败：${message}`);
        addLog(`[agent] 回滚失败：${message}`, 'error');
        return { success: false };
      }
    },
    sendPermissionResponse: (requestId, response) => {
      void client.respondPermission(requestId, response, currentSessionRef.current ?? undefined);
      setModals(prev => prev.filter(modal => modal.request_id !== requestId));
    },
    sendQuestionReply: (requestId, answers) => {
      void client.respondQuestion(requestId, answers, currentSessionRef.current ?? undefined);
      setModals(prev => prev.filter(modal => modal.request_id !== requestId));
    },
    sendQuestionReject: requestId => {
      // 2.4.3 的 question 已统一为 form；取消表单等价于拒绝当前提问。
      void client.respondQuestion(requestId, [], currentSessionRef.current ?? undefined, true);
      setModals(prev => prev.filter(modal => modal.request_id !== requestId));
    },
    clearLogs: () => setLogs([]),
    newSession,
    loadSession,
    loadSessionMessages: async sessionId => {
      const list = await client.getMessages(sessionId, { limit: 200 });
      return attachParentTurns(list.map(toViewMessage));
    },
    listSessions: async () =>
      sessions.map(
        session =>
          ({
            id: session.id,
            title: session.title,
            time: { created: session.createdAt, updated: session.updatedAt },
            version: '1'
          }) as unknown as Session
      ),
    deleteSession,
    renameTask: async (sessionId, newTitle) => {
      await client.updateSession(sessionId, newTitle);
      await refreshSessions();
    },
    start,
    connect: start,
    disconnect: () => client.disconnect(),
    setWorkingDirectory: async () => {
      // 固定工作目录策略：忽略目录切换（项目切换时宿主会以新 key 重建）
    },
    currentDirectory: directory ?? null,
    starting,
    setActiveLLMModel,
    activeLLMModel: activeModel,
    taskType,
    setTaskType,
    client: null,
    readPartText: (partId, part) => accumRef.current.get(partId) ?? (part as { text?: string }).text ?? '',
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
