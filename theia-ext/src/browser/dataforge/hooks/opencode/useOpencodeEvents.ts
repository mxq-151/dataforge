/**
 * useOpencodeEvents — SSE 事件订阅与状态路由
 */

import { useState, useCallback, useRef, useEffect, type MutableRefObject } from 'react';
import type { OpencodeClient, MessageEntry, Part, Todo, ModalRequest, LogEntry, RetryState } from '../../types/opencode-backend';
import { normalizePath, trimTrailingSlash } from '../../utils/pathUtils';
import { useSseConnection, RECOVERY_FALLBACK_MS } from './useSseConnection';
import { dispatchEvent } from './events/dispatch';
import type { EventContext } from './events/types';

/** 过滤掉不需要处理的噪音事件
 *
 * 注意：server.heartbeat 不在此列表中。心跳事件用于刷新「最后活动时间」，
 * 作为连接健康检测的依据（见 useSseConnection 中的心跳看护）。
 *
 * SDK 1.18.x 变化：原 session.next / session.agent / session.model.switched
 * 已拆分为 session.next.agent.switched / session.next.model.switched /
 * session.next.synthetic 等。
 */
const IGNORED_EVENTS = new Set([
  'plugin.added',
  'catalog.updated',
  'integration.updated',
  'reference.updated',
  // session.next.* 系列：V2 durable event 模型事件，当前使用 V1 兼容 API
  // （message.part.delta / message.part.updated），这些事件属于冗余噪音
  'session.next.agent.switched',
  'session.next.model.switched',
  'session.next.synthetic',
  'session.diff',
  'server.instance.disposed',
  'global.disposed',
  'installation.updated',
  // 事件名以连字符连接（SDK EventInstallationUpdateAvailable.type = 'installation.update-available'），
  // 旧写法 'installation.update.available' 从未匹配，此处已按 SDK 1.19.5 定义纠正
  'installation.update-available',
  'project.directories.updated',
  'project.updated',
  'pty.created',
  'pty.updated',
  'pty.exited',
  'pty.deleted',
  'mcp.tools.changed',
  'mcp.browser.open.failed',
  'lsp.updated',
  'vcs.branch.updated',
  'workspace.ready',
  'workspace.failed',
  'workspace.status',
  'worktree.ready',
  'worktree.failed'
]);

// 全局 unhandledrejection 监听器：过滤 Monaco loader 的 makeCancelable 取消信号
// （StrictMode 双挂载时 Monaco loader 调 .cancel()，会 reject {type:"cancelation"} 非真实错误）
if (typeof window !== 'undefined' && !(window as any).__unhandledRejectionHooked) {
  (window as any).__unhandledRejectionHooked = true;
  window.addEventListener('unhandledrejection', event => {
    const reason = event.reason;
    if (
      reason &&
      typeof reason === 'object' &&
      (reason as any).type === 'cancelation' &&
      (reason as any).msg === 'operation is manually canceled'
    ) {
      event.preventDefault?.();
    }
  });
}

export interface ContextUsage {
  /**
   * 当前实际上下文大小 = 原始 input + cache.read + cache.write。
   * 启用 prompt caching 后，SDK 的 tokens.input 只含未命中缓存的输入 token，
   * cache.read 是从缓存读取的输入 token —— 它们同样是 prompt 的一部分，
   * 占用 context 窗口，必须计入"当前上下文大小"才能正确反映使用率。
   */
  input: number;
  /** 最近一次 step 的输出 token */
  output: number;
  /** 最近一次 step 的推理 token */
  reasoning: number;
  /** 最近一次 step 的缓存读/写（原始值，已计入 input，此处仅供明细展示） */
  cache: { read: number; write: number };
  /** 累计总 token（所有 step-finish 之和，含缓存，反映整个会话累计开销） */
  total: number;
  /** 模型 context 限制（如 128000），用于计算使用率 */
  contextLimit: number;
  /** 使用率（0-1）= 当前实际上下文大小（含缓存） / contextLimit */
  ratio: number;
}

export interface UseOpencodeEventsReturn {
  messages: MessageEntry[];
  busy: boolean;
  busyLabel: string | undefined;
  /** retry 状态（session.status 事件 type==='retry' 时设置） */
  retry: RetryState | null;
  /** pending 权限/提问请求列表（支持并发权限+提问） */
  modals: ModalRequest[];
  todos: Todo[];
  lastFileChangeSeq: number;
  lastFileChangePaths: string[];
  /** 当前会话的 token 使用情况 */
  contextUsage: ContextUsage;
  /** 手动清除 busy 状态（用于 sendInterrupt 兜底） */
  clearBusy: () => void;
  subscribe: (client: OpencodeClient, directory: string | null) => () => void;
  resetState: () => void;
  /** 手动添加一条消息（用于立即显示用户发送的消息） */
  addMessage: (entry: MessageEntry) => void;
  /**
   * 删除指定消息之后的所有消息（用于回滚后即时清理 UI）。
   * 保留指定消息及其之前的所有消息。
   */
  removeMessagesAfter: (messageId: string) => void;
  /**
   * 批量设置消息列表（用于加载历史会话时回显）。
   * 会先清空内部过滤状态（confirmedUserMessageIds 等），
   * 然后直接替换 messages。
   */
  setMessagesDirect: (entries: MessageEntry[]) => void;
  /** 手动设置 todos（用于加载历史会话时恢复） */
  setTodos: React.Dispatch<React.SetStateAction<Todo[]>>;
  /**
   * 设置模型 context 限制（在加载 session 或启动时设置）。
   * 用于计算 contextUsage.ratio。
   */
  setContextLimit: (limit: number) => void;
  /** 流式 delta 累积缓冲（Map<partID, string>），供 TextPartDisplay 读取流式文本 */
  partTextAccumDelta: MutableRefObject<Map<string, string>>;
  /**
   * 读取 part 的流式文本（对齐桌面版 part_text_accum_delta）。
   * 流式过程中返回 delta 累积值，流式结束后返回 part.text 全量值。
   */
  readPartText: (partID: string, part: Part) => string;
  /**
   * 订阅指定 part 的流式文本变化（性能优化核心）。
   *
   * 背景：逐字增长的流式文本原先通过「改写 messages → 触发整棵时间线重渲染」
   * 来上屏。长回复下这会让时间线投影、查找表、视口内所有行每秒重算三十余次，
   * 是 CPU 占用的主要来源。
   *
   * 现在改为：逐字增长只在 partTextAccumDelta（ref）里累积，并通知订阅了
   * 该 partID 的组件（通常只有正在流式的那一个 TextPartDisplay /
   * ReasoningPartDisplay），把重渲染范围从「整棵时间线」收缩到「这一个 part」。
   * 通知按 ~32ms 合并，避免 delta 高频抖动。
   *
   * @returns 取消订阅函数
   */
  subscribePartText: (partID: string, listener: () => void) => () => void;
}

export interface UseOpencodeEventsOptions {
  /**
   * "已发送的真实用户输入"文本集合（由 useOpencodeBackend 维护）。
   * 用于过滤 sub-agent 注入到主 session 的内部 user 消息：
   * 当 message.part.updated 累积的 user text 与集合不匹配时，
   * 该 user 消息会被视为"内部消息"并从列表中移除。
   */
  sentUserInputsRef?: MutableRefObject<Set<string>>;
  /**
   * 当前展示会话 ID 的 ref（随会话切换保持最新）。
   *
   * 子代理子会话与主会话共享同一个工作目录，SSE 的目录过滤拦不住它们：
   * 子会话的 user/assistant 消息事件会进入当前会话的消息列表，
   * 表现为子代理的任务 prompt 被渲染成「用户」输入、子代理回复混进主对话。
   * 提供该 ref 后，会话级事件（消息 / todo / 状态 / 压缩）只处理属于当前会话的部分。
   *
   * 不传时不做会话过滤（性能基准页直接驱动合成事件流，没有真实会话）。
   */
  currentSessionIdRef?: MutableRefObject<string | null>;
}

export function useOpencodeEvents(addLog: (entry: LogEntry) => void, options: UseOpencodeEventsOptions = {}): UseOpencodeEventsReturn {
  const { sentUserInputsRef, currentSessionIdRef } = options;
  const [messages, setMessages] = useState<MessageEntry[]>([]);
  const [busy, setBusy] = useState(false);
  const [busyLabel, setBusyLabel] = useState<string | undefined>(undefined);
  const [retry, setRetry] = useState<RetryState | null>(null);

  // busyRef：subscribe 闭包中读取最新 busy 状态的桥梁。
  // subscribe 是 useCallback，闭包中的 busy 是创建时的快照，无法反映后续更新。
  // 通过 ref 同步，让 subscribe 在 SSE 流断开时能判断当前是否处于"思考中"。
  const busyRef = useRef(false);
  useEffect(() => {
    busyRef.current = busy;
  }, [busy]);
  const [modals, setModals] = useState<ModalRequest[]>([]);
  const [todos, setTodos] = useState<Todo[]>([]);
  const [lastFileChangeSeq, setLastFileChangeSeq] = useState(0);
  const [lastFileChangePaths, setLastFileChangePaths] = useState<string[]>([]);
  // ── 上下文使用量 ──
  // 从每个 step-finish part 累积 token：input/output/reasoning/cache.read/cache.write
  // total 用于显示累计消耗，ratio = total / contextLimit 用于显示使用率
  const [contextUsage, setContextUsage] = useState<ContextUsage>({
    input: 0,
    output: 0,
    reasoning: 0,
    cache: { read: 0, write: 0 },
    total: 0,
    contextLimit: 0,
    ratio: 0
  });

  const abortRef = useRef<AbortController | null>(null);

  // ── SSE 传输层（心跳健康检测、重连退避、恢复定时器）──
  // 这些是纯机械的定时器/标记位逻辑，与业务无关，已抽到 useSseConnection：
  // 记录最后一次收到事件的时间戳、超时置位、定时器的登记与批量清理。
  const sse = useSseConnection();

  // ── 内部 user 消息过滤 ──
  // OpenCode 的 sub-agent 工具会在主 session 推送 role:"user" 的消息，
  // 内容是子任务的 prompt（如 "Explore the project workspace..."），
  // 并非真实用户输入，需要从消息列表中过滤掉。
  //
  // 实现：
  // - userMessageTextMap: 累积 user message 的 text 内容（按 messageId 索引）
  // - internalCheckTimers: 延迟检查定时器（1 秒无新更新后判定）
  // - internalMessageIds: 已被标记为"内部消息"的 ID 集合（避免重复处理）
  // - confirmedUserMessageIds: 已被确认为真实用户消息的 ID 集合（锁定后不再重新检查）
  const userMessageTextMap = useRef<Map<string, string>>(new Map());
  const internalCheckTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const internalMessageIds = useRef<Set<string>>(new Set());
  const confirmedUserMessageIds = useRef<Set<string>>(new Set());
  const userMessageRoles = useRef<Map<string, 'user' | 'assistant'>>(new Map());

  // ── 流式 delta 累积缓冲 ──
  // v2 SDK 将流式文本拆分为 message.part.delta（增量）+ message.part.updated（全量）。
  // partTextAccumDelta 累积 delta 到 Map<partID, string>，供 TextPartDisplay 读取流式文本
  // （对齐桌面版 part_text_accum_delta）。同时同步更新 part.text 字段以保持向后兼容。
  const partTextAccumDelta = useRef<Map<string, string>>(new Map());

  /**
   * 读取 part 的流式文本（对齐桌面版 part_text_accum_delta 读取逻辑）。
   *
   * 优先返回 partTextAccumDelta 中累积的 delta 文本（流式过程中实时增长），
   * fallback 到 part.text（全量替换后的稳定文本）。
   *
   * TextPartDisplay 和 ReasoningPartDisplay 使用此函数获取渲染文本：
   * - 流式过程中（delta 事件持续到达）：返回 accumDelta 累积值（逐字增长）
   * - 流式结束后（part.updated 全量替换）：accumDelta 被清理，返回 part.text
   */
  const readPartText = useCallback((partID: string, part: Part): string => {
    const accum = partTextAccumDelta.current.get(partID);
    if (accum !== undefined) return accum;
    return (part as any).text || '';
  }, []);

  // ── delta 合并刷新（性能优化） ──
  // message.part.delta 事件频率可达 50-100+/秒，原先每个 delta 都调用 setMessages
  // 触发完整 React 渲染级联（AIPanel → MessageTimeline → 所有可见行）。
  //
  // 优化策略（两级）：
  // 1. accumDelta ref 始终立即更新（readPartText 读取它，保证文本不延迟）
  // 2. 新消息/新 part 首次到达时立即创建（保证 UI 即时显示）
  // 3. **首次上屏**：某个 part 从「无文本」变为「有文本」时，把当前文本写进
  //    messages —— 这一步是必要的，因为时间线投影需要知道该 part 已经可渲染。
  // 4. **后续增长**：只更新 accumDelta + 通知该 part 自己的订阅者
  //    （subscribePartText），不再触碰 messages。
  //    这是关键：逐字增长不再让整棵时间线（含投影、查找表、视口内所有行）
  //    每秒重算三十余次，只让「正在流式的那个 part」重渲染。
  const knownMessageIdsRef = useRef<Set<string>>(new Set());
  const knownPartIdsRef = useRef<Set<string>>(new Set());
  const dirtyDeltaMessagesRef = useRef<Set<string>>(new Set());
  const deltaFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const DELTA_FLUSH_MS = 33; // ~30fps，合并窗口内所有 delta

  // ── 流式文本订阅（见 UseOpencodeEventsReturn.subscribePartText）──
  const partTextListenersRef = useRef<Map<string, Set<() => void>>>(new Map());
  const partTextDirtyRef = useRef<Set<string>>(new Set());
  const partTextNotifyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const PART_TEXT_NOTIFY_MS = 32;

  /** 合并通知：把窗口内累积的 part 一次性通知其订阅者 */
  const notifyPartText = useCallback(() => {
    partTextNotifyTimerRef.current = null;
    const dirty = partTextDirtyRef.current;
    if (dirty.size === 0) return;
    partTextDirtyRef.current = new Set();
    for (const partID of dirty) {
      const listeners = partTextListenersRef.current.get(partID);
      if (!listeners) continue;
      for (const listener of listeners) {
        try {
          listener();
        } catch {
          // 单个订阅者抛错不影响其它订阅者与主流程
        }
      }
    }
  }, []);

  /** 标记某 part 文本已变化，安排一次合并通知 */
  const schedulePartTextNotify = useCallback(
    (partID: string) => {
      partTextDirtyRef.current.add(partID);
      if (partTextNotifyTimerRef.current !== null) return;
      partTextNotifyTimerRef.current = setTimeout(notifyPartText, PART_TEXT_NOTIFY_MS);
    },
    [notifyPartText]
  );

  /** 订阅某 part 的流式文本变化 */
  const subscribePartText = useCallback((partID: string, listener: () => void): (() => void) => {
    let listeners = partTextListenersRef.current.get(partID);
    if (!listeners) {
      listeners = new Set();
      partTextListenersRef.current.set(partID, listeners);
    }
    listeners.add(listener);
    return () => {
      const set = partTextListenersRef.current.get(partID);
      if (!set) return;
      set.delete(listener);
      if (set.size === 0) partTextListenersRef.current.delete(partID);
    };
  }, []);

  /**
   * 合并刷新：将 accumDelta 中的最新文本同步到 messages state。
   *
   * @param force true 时无条件把最新文本写入 messages（用于流式结束/重连兜底，
   *              保证即使服务端没有补发全量 part.updated，messages 里也是完整文本）；
   *              false 时只做「首次上屏」（part 从无文本变为有文本）。
   */
  const flushDeltas = useCallback((force = false) => {
    deltaFlushTimerRef.current = null;
    const dirty = dirtyDeltaMessagesRef.current;
    if (dirty.size === 0) return;
    dirtyDeltaMessagesRef.current = new Set();
    setMessages(prev => {
      let changed = false;
      const next = prev.map(m => {
        if (!dirty.has(m.info.id)) return m;
        // 用户消息的文本必须始终完整同步：回滚回显、用户气泡渲染都直接读 messages。
        // 助手消息逐字增长的文本由 subscribePartText 负责上屏，这里只做首次上屏。
        const incremental = m.info.role === 'assistant' && !force;
        let msgChanged = false;
        const newParts = m.parts.map(p => {
          const accum = partTextAccumDelta.current.get(p.id);
          if (accum === undefined) return p;
          const currentText = (p as any).text || '';
          if (currentText === accum) return p;
          if (incremental && currentText.length > 0) return p;
          msgChanged = true;
          return { ...p, text: accum };
        });
        if (!msgChanged) return m;
        changed = true;
        return { ...m, parts: newParts };
      });
      return changed ? next : prev;
    });
  }, []);

  /** 调度合并刷新（若已有定时器在排队则跳过） */
  const scheduleDeltaFlush = useCallback(() => {
    if (deltaFlushTimerRef.current !== null) return;
    deltaFlushTimerRef.current = setTimeout(flushDeltas, DELTA_FLUSH_MS);
  }, [flushDeltas]);

  // ── 压缩步骤的 step-finish 跳过标志 ──
  // session.summarize 服务端会运行一次"压缩" LLM 调用，其 step-finish.tokens.input
  // 是被压缩的"完整旧历史"大小，不是压缩后的新大小。如果直接采用，会让进度条短暂回到
  // 压缩前的数值，体验差。因此在收到 session.compacted 时设置本标志，
  // 下一个 step-finish 仍计入 total（保留累计开销），但**不更新** current step 指标。
  // 之后再下个 step-finish（即用户发送新消息后的 LLM 响应）即为压缩后的真实大小。
  const skipNextStepFinish = useRef(false);

  const resetState = useCallback(() => {
    setMessages([]);
    setBusy(false);
    setBusyLabel(undefined);
    setRetry(null);
    setModals([]);
    setTodos([]);
    setLastFileChangeSeq(0);
    setLastFileChangePaths([]);
    // 重置 context 使用量（保留 contextLimit，因为模型限制通常不变）
    setContextUsage(prev => ({
      input: 0,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
      total: 0,
      contextLimit: prev.contextLimit,
      ratio: 0
    }));
    // 清理内部消息过滤状态
    userMessageTextMap.current.clear();
    internalCheckTimers.current.forEach(t => clearTimeout(t));
    internalCheckTimers.current.clear();
    internalMessageIds.current.clear();
    confirmedUserMessageIds.current.clear();
    userMessageRoles.current.clear();
    // 清理流式 delta 累积缓冲
    partTextAccumDelta.current.clear();
    // 清理流式文本订阅的待通知队列（订阅者本身由组件生命周期管理，此处不动）
    if (partTextNotifyTimerRef.current !== null) {
      clearTimeout(partTextNotifyTimerRef.current);
      partTextNotifyTimerRef.current = null;
    }
    partTextDirtyRef.current.clear();
    // 注意：不清理 partTextListenersRef —— 订阅由组件生命周期（useEffect cleanup）
    // 负责注销。此处若强行清空，会话切换后仍挂载的组件会永久失去通知。
    // 清理 delta 合并刷新状态
    if (deltaFlushTimerRef.current !== null) {
      clearTimeout(deltaFlushTimerRef.current);
      deltaFlushTimerRef.current = null;
    }
    dirtyDeltaMessagesRef.current.clear();
    knownMessageIdsRef.current.clear();
    knownPartIdsRef.current.clear();
    // 清理重连恢复定时器
    sse.clearRecoveryTimers();
  }, [sse]);

  /** 清除 busy 状态（用于 sendInterrupt 兜底，SSE 流可能已断开收不到 idle 事件） */
  const clearBusy = useCallback(() => {
    setBusy(false);
    setBusyLabel(undefined);
    setRetry(null);
  }, []);

  /**
   * 设置模型 context 限制。
   * 通常在以下时机调用：
   * 1. 客户端启动时（从 config.model 推断）
   * 2. 用户切换模型时
   * 3. 从 session 信息中获取（OpenCode 的 session 中可能包含模型信息）
   */
  const setContextLimit = useCallback((limit: number) => {
    setContextUsage(prev => ({
      ...prev,
      contextLimit: limit,
      ratio: limit > 0 ? prev.input / limit : 0 // input 已含 cache（当前实际上下文大小）
    }));
  }, []);

  /** 手动追加一条消息到列表 */
  const addMessage = useCallback((entry: MessageEntry) => {
    knownMessageIdsRef.current.add(entry.info.id);
    for (const part of entry.parts) {
      knownPartIdsRef.current.add(part.id);
    }
    setMessages(prev => {
      // 去重：如果已有相同 id 的消息，不重复添加
      if (prev.some(m => m.info.id === entry.info.id)) return prev;
      return [...prev, entry];
    });
  }, []);

  /**
   * 删除指定消息之后的所有消息（用于回滚后清理 UI）。
   * 保留指定消息及其之前的所有消息。
   *
   * session.revert 成功后服务端会逐步推送 message.removed 事件，
   * 但可能存在延迟或丢失。此方法提供即时 UI 更新，确保回滚后
   * 对话区立即反映正确状态，不依赖事件推送的时序。
   */
  const removeMessagesAfter = useCallback((messageId: string) => {
    setMessages(prev => {
      const idx = prev.findIndex(m => m.info.id === messageId);
      if (idx < 0) return prev;
      return prev.slice(0, idx);
    });
  }, []);

  /**
   * 批量设置消息列表（用于加载历史会话时回显）。
   * 先清空内部过滤状态，然后直接替换 messages。
   * 从历史消息的 step-finish parts 计算：
   * - input/output/reasoning/cache：取**最后一次** step-finish 的值（代表当前实际上下文大小）
   * - total：所有 step-finish 之和（代表整个会话累计开销）
   * 重要：必须清空 busy 状态，否则加载历史会话后 UI 会误显示"正在执行"
   */
  const setMessagesDirect = useCallback((entries: MessageEntry[]) => {
    // 清空内部过滤状态，避免旧 session 的过滤规则影响新消息
    userMessageTextMap.current.clear();
    internalCheckTimers.current.forEach(t => clearTimeout(t));
    internalCheckTimers.current.clear();
    internalMessageIds.current.clear();
    confirmedUserMessageIds.current.clear();
    userMessageRoles.current.clear();
    // 清理流式 delta 累积缓冲
    partTextAccumDelta.current.clear();
    // 清理 delta 合并刷新状态，并从历史消息填充 known 集合
    if (deltaFlushTimerRef.current !== null) {
      clearTimeout(deltaFlushTimerRef.current);
      deltaFlushTimerRef.current = null;
    }
    dirtyDeltaMessagesRef.current.clear();
    knownMessageIdsRef.current.clear();
    knownPartIdsRef.current.clear();
    for (const entry of entries) {
      knownMessageIdsRef.current.add(entry.info.id);
      for (const part of entry.parts) {
        knownPartIdsRef.current.add(part.id);
      }
    }
    // 加载历史会话时必然不在执行中，重置 busy 状态避免 UI 显示"正在执行"
    setBusy(false);
    setBusyLabel(undefined);
    setMessages(entries);

    // 从历史消息中累计 token 使用量
    // 优先从 entry.info.tokens（assistant 消息级）提取，
    // 回退到 step-finish part 的 tokens（兼容旧格式）。
    // v2 SDK 的 session.messages() 返回 { info: AssistantMessage, parts: Part[] }，
    // AssistantMessage.tokens 是该消息的完整 token 统计，比 step-finish part 更可靠。
    let cumInput = 0;
    let cumOutput = 0;
    let cumReasoning = 0;
    let cumCacheRead = 0;
    let cumCacheWrite = 0;
    // 最后一次 assistant 消息的 tokens（用于反映"当前实际上下文大小"）
    let lastInput = 0;
    let lastOutput = 0;
    let lastReasoning = 0;
    let lastCacheRead = 0;
    let lastCacheWrite = 0;
    for (const entry of entries) {
      // 方式1：从 entry.info.tokens 提取（assistant 消息级，v2 SDK 可靠来源）
      const info = entry.info as any;
      if (info.role === 'assistant' && info.tokens) {
        const tokens = info.tokens as {
          input: number;
          output: number;
          reasoning: number;
          cache: { read: number; write: number };
        };
        console.log('[agent-events] loadHistory tokens from info.tokens:', {
          id: info.id?.slice(0, 8),
          input: tokens.input,
          output: tokens.output,
          reasoning: tokens.reasoning,
          cacheRead: tokens.cache?.read,
          cacheWrite: tokens.cache?.write,
          total: (tokens as any).total,
          raw: JSON.stringify(tokens)
        });
        const tInput = tokens.input || 0;
        const tOutput = tokens.output || 0;
        const tReasoning = tokens.reasoning || 0;
        const tCacheRead = tokens.cache?.read || 0;
        const tCacheWrite = tokens.cache?.write || 0;
        // 当前实际上下文大小 = input + cache.read + cache.write
        // （缓存命中的 token 仍是 prompt 的一部分，占用 context 窗口）
        const tContextSize = tInput + tCacheRead + tCacheWrite;
        cumInput += tContextSize;
        cumOutput += tOutput;
        cumReasoning += tReasoning;
        cumCacheRead += tCacheRead;
        cumCacheWrite += tCacheWrite;
        // 覆盖为最后一次 assistant 消息的值
        lastInput = tContextSize;
        lastOutput = tOutput;
        lastReasoning = tReasoning;
        lastCacheRead = tCacheRead;
        lastCacheWrite = tCacheWrite;
        continue; // 已从 info.tokens 提取，跳过 parts 遍历
      }
      // 方式2：从 step-finish part 提取（回退，兼容 info.tokens 缺失的情况）
      if (Array.isArray(entry.parts)) {
        for (const part of entry.parts) {
          if (part.type === 'step-finish') {
            const tokens = (part as any).tokens as
              | {
                  input: number;
                  output: number;
                  reasoning: number;
                  cache: { read: number; write: number };
                }
              | undefined;
            if (tokens) {
              console.log('[agent-events] loadHistory tokens from step-finish (fallback):', {
                id: (entry.info as any).id?.slice(0, 8),
                input: tokens.input,
                output: tokens.output,
                reasoning: tokens.reasoning,
                raw: JSON.stringify(tokens)
              });
              const sInput = tokens.input || 0;
              const sOutput = tokens.output || 0;
              const sReasoning = tokens.reasoning || 0;
              const sCacheRead = tokens.cache?.read || 0;
              const sCacheWrite = tokens.cache?.write || 0;
              const sContextSize = sInput + sCacheRead + sCacheWrite;
              cumInput += sContextSize;
              cumOutput += sOutput;
              cumReasoning += sReasoning;
              cumCacheRead += sCacheRead;
              cumCacheWrite += sCacheWrite;
              lastInput = sContextSize;
              lastOutput = sOutput;
              lastReasoning = sReasoning;
              lastCacheRead = sCacheRead;
              lastCacheWrite = sCacheWrite;
            }
          }
        }
      }
    }
    const total = cumInput + cumOutput + cumReasoning;
    console.log('[agent-events] loadHistory contextUsage result:', {
      lastInput,
      lastOutput,
      lastReasoning,
      cumInput,
      cumOutput,
      total,
      entryCount: entries.length
    });
    setContextUsage(prev => ({
      input: lastInput,
      output: lastOutput,
      reasoning: lastReasoning,
      cache: { read: lastCacheRead, write: lastCacheWrite },
      total,
      contextLimit: prev.contextLimit,
      ratio: prev.contextLimit > 0 ? lastInput / prev.contextLimit : 0
    }));
  }, []);

  /**
   * 订阅 SSE 事件流，返回取消订阅函数
   *
   * 包含自动重连机制：SSE 流正常结束或异常断开后，
   * 延迟 RECONNECT_DELAY_MS 后自动重新订阅，确保事件流不会永久中断。
   * 重连前兜底清除 busy 状态（流断开后大概率收不到 session.status:idle 事件）。
   */
  const subscribe = useCallback(
    (client: OpencodeClient, directory: string | null): (() => void) => {
      // 切换目录/重建订阅前先关闭旧连接，保证同一时刻只有一条 SSE 订阅，
      // 避免旧连接与新连接同时推送事件导致重复消费。
      abortRef.current?.abort();
      const abortController = new AbortController();
      abortRef.current = abortController;

      // 规范化目录路径用于比较：
      // 统一反斜杠为正斜杠（兼容 Windows）并去除尾部斜杠。
      // 前端 directory 经 joinPath 已为正斜杠，但 SSE 事件流中的
      // globalEvent.directory 在 Windows 下为反斜杠，若不统一分隔符，
      // 比较结果永远不相等，会导致本目录的事件被全部过滤 → 无回复。
      const normalizedDir = directory ? trimTrailingSlash(normalizePath(directory)) : null;

      // ── 事件流诊断（排查「能发送但收不到回复」用）──────────────
      // 典型故障：SSE 已连上、事件也在推，但每条事件的 directory 都和订阅目录
      // 对不上，于是被全部过滤 → 界面毫无反应。这里统计匹配/过滤数量并给出
      // 双方目录样本，便于一眼看出是否是目录比对不一致。
      /** 诊断输出：同时进控制台（DevTools）与应用内日志面板 */
      const emitDiag = (title: string, detail: string, level: 'info' | 'warn' | 'error' = 'info') => {
        const line = `[agent-events] ${title} — ${detail}`;
        if (level === 'warn') console.warn(line);
        else if (level === 'error') console.error(line);
        else console.log(line);
        try {
          addLog({ source: 'agent', text: `${title}：${detail}`, timestamp: new Date(), level });
        } catch {
          /* 日志不可用不影响主流程 */
        }
      };

      let filteredCount = 0;
      let matchedCount = 0;
      let sampleEventDir: string | null = null;
      let lastDiagAt = Date.now();
      const DIAG_INTERVAL_MS = 10_000;
      let everConnected = false;

      emitDiag('订阅 SSE 事件流', `directory=${directory ?? '(null)'} normalizedDir=${normalizedDir ?? '(null)'}`, 'info');

      const run = async () => {
        let reconnectDelay = sse.initialReconnectDelay;

        while (!abortController.signal.aborted) {
          // 每次（重）连接使用独立的 AbortController：退出该次连接前必须 abort，
          // 让 SDK 内部挂在 signal 上的监听触发 reader.cancel()，真正终止底层 HTTP 流。
          // 只 break 出 for await 时 SDK 只做 releaseLock 并移除监听，连接会一直挂着。
          const connectionController = new AbortController();
          const onOuterAbort = () => connectionController.abort();
          abortController.signal.addEventListener('abort', onOuterAbort, { once: true });

          // 心跳看护：定期检查最后活动时间，超时则置位标记，由 for await 主动跳出重连
          // （不能 abortController.abort()，否则会跳出整个重连循环）
          const stopHeartbeatWatch = sse.startHeartbeatWatch(() => !abortController.signal.aborted);

          try {
            // v2 SDK: client.global.event() 返回 ServerSentEventsResult<GlobalEvent>
            // 其中 GlobalEvent = { directory, payload: Event }
            const result = await client.global.event({ signal: connectionController.signal });
            // 连接成功，重置退避延迟
            reconnectDelay = sse.initialReconnectDelay;
            if (!everConnected) {
              everConnected = true;
              emitDiag('SSE 连接已建立', `正在消费事件流（订阅目录 ${normalizedDir ?? '(无)'}）`, 'info');
            }

            // ── 重连成功后的恢复处理 ──
            // 1. 立即 flushDeltas：将 accumDelta 中累积的文本同步到 part.text，
            //    避免重连期间 delta 丢失导致 reasoning/text 显示不完整
            // 2. 如果重连前 busy=true（思考被中断），设置 15s 超时兜底：
            //    重连后如果 session 实际已 idle 但未推送 session.status 事件，
            //    15s 后自动清除 busy 并提示用户"连接已恢复，但思考状态未同步"
            if (dirtyDeltaMessagesRef.current.size > 0) {
              flushDeltas(true);
            }
            if (busyRef.current) {
              addLog({
                source: 'agent',
                text: '事件流已重连，正在恢复思考状态...',
                timestamp: new Date(),
                level: 'info'
              });
              // 15s 超时兜底：重连后如果一直没收到 session.status:idle，
              // 说明服务端在断连期间已完成生成，主动清除 busy
              const recoveryTimer = setTimeout(() => {
                if (busyRef.current && !abortController.signal.aborted) {
                  addLog({
                    source: 'agent',
                    text: '重连后未收到会话状态更新，已清除执行状态（思考可能在断连时已结束）',
                    timestamp: new Date(),
                    level: 'warn'
                  });
                  setBusy(false);
                  setBusyLabel(undefined);
                  setRetry(null);
                  // 兜底 flush，确保最终文本完整显示
                  if (dirtyDeltaMessagesRef.current.size > 0) {
                    flushDeltas(true);
                  }
                }
              }, RECOVERY_FALLBACK_MS);
              // 退出当前作用域时清理定时器（finally 的停止心跳看护不会清理这个）
              sse.trackRecoveryTimer(recoveryTimer);
            }

            for await (const globalEvent of result.stream) {
              if (abortController.signal.aborted) {
                connectionController.abort();
                break;
              }
              // 心跳超时标记：主动跳出 for await，进入重连
              if (sse.consumeHeartbeatTimeout()) {
                console.warn('[agent-events] 心跳超时，主动中断当前 SSE 流');
                // 先 abort 当前连接触发 reader.cancel()，再跳出；否则底层流不会被真正关闭
                connectionController.abort();
                break;
              }
              // GlobalEvent = { directory, payload: Event }
              // 按工作目录过滤事件：两个 backend 共享同一个 OpenCode 服务进程，
              // 各自订阅全局事件流。只处理属于自己工作目录的事件，避免跨模块串扰。
              if (normalizedDir && globalEvent.directory) {
                const eventDir = trimTrailingSlash(normalizePath(String(globalEvent.directory)));
                if (eventDir !== normalizedDir) {
                  filteredCount++;
                  if (!sampleEventDir) sampleEventDir = eventDir;
                  // 只在「连上了却一条本目录事件都没收到」时告警：这几乎必是目录比对
                  // 不一致（分隔符/尾部斜杠/cwd 不同）。正常时保持安静，避免刷屏。
                  const now = Date.now();
                  if (matchedCount === 0 && now - lastDiagAt > DIAG_INTERVAL_MS) {
                    lastDiagAt = now;
                    emitDiag(
                      '未收到本目录事件',
                      `已过滤 ${filteredCount} 条。订阅目录="${normalizedDir}"，事件目录样本="${sampleEventDir ?? '未知'}"（两者不一致时界面将毫无反应）`,
                      'warn'
                    );
                  }
                  continue;
                }
              }
              if (matchedCount === 0) {
                emitDiag('开始收到本目录事件', `订阅目录=${normalizedDir ?? '(无)'}，此前过滤 ${filteredCount} 条`, 'info');
              }
              matchedCount++;
              handleEvent(globalEvent.payload);
            }

            // for await 正常退出（流结束，非 abort）
            if (abortController.signal.aborted) {
              connectionController.abort();
              stopHeartbeatWatch();
              break;
            }

            // ── 流断开处理 ──
            // 区分两种情况：
            // 1. 用户主动 abort（如切换目录/断开连接）→ 不处理，外层 break
            // 2. 流异常结束（服务端关闭/网络中断/心跳超时）→ 需要重连
            //
            // 关键修复：如果断开时 busy=true（智能体正在思考），
            // 不再立即清除 busy 状态，而是：
            // - 记录 error 级别日志（而非 warn），明确提示"思考过程意外中断"
            // - 保留 busy 状态短暂时间，等重连后由 session.status 事件纠正
            // - 重连成功后立即 flushDeltas，将 accumDelta 同步到 part.text
            //   避免重连期间 delta 丢失导致 reasoning 显示不完整
            const wasBusy = busyRef.current;
            if (wasBusy) {
              // 思考过程被意外中断：这是用户感知最强的问题
              addLog({
                source: 'agent',
                text: '思考过程意外中断（事件流断开），正在尝试重连以恢复...',
                timestamp: new Date(),
                level: 'error'
              });
              // 不清除 busy：保留"正在思考"状态，等重连成功后由 session.status 事件纠正
              // 如果重连失败（达到最大重试次数），下面的退避逻辑会清除 busy
            } else {
              // 非思考期间的断开：清除 busy 兜底（UI 不会卡在"执行中"）
              setBusy(false);
              setBusyLabel(undefined);
              setRetry(null);
              addLog({
                source: 'agent',
                text: '事件流断开，正在重连...',
                timestamp: new Date(),
                level: 'warn'
              });
            }
          } catch (err: any) {
            if (abortController.signal.aborted) {
              connectionController.abort();
              stopHeartbeatWatch();
              return;
            }

            console.error('[agent-events] SSE error:', err?.message || err);
            addLog({
              source: 'agent',
              text: `事件流错误: ${err?.message || String(err)}`,
              timestamp: new Date(),
              level: 'error'
            });

            // 异常断开也兜底清除 busy
            setBusy(false);
            setBusyLabel(undefined);
            setRetry(null);
          } finally {
            abortController.signal.removeEventListener('abort', onOuterAbort);
            // 兜底：任何退出路径都确保本次连接被取消，避免残留一条悬挂的 SSE 流
            connectionController.abort();
            stopHeartbeatWatch();
            // 清理重连恢复定时器（无论是否触发，都不再需要）
            sse.clearRecoveryTimers();
          }

          // 退避延迟后重连（指数退避，上限 30s）
          if (abortController.signal.aborted) break;
          await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, reconnectDelay);
            // 如果 abort 在等待期间触发，立即 resolve 跳出循环
            abortController.signal.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                resolve();
              },
              { once: true }
            );
          });
          reconnectDelay = sse.nextBackoffDelay(reconnectDelay);

          // 重连成功后会进入下一次 while 循环，在 client.global.event() 成功后
          // 立即 flushDeltas（见上方"重连成功后的恢复处理"），
          // 将 accumDelta 中累积的文本同步到 part.text，
          // 避免重连期间 delta 丢失导致显示不完整。
          // accumDelta ref 在重连期间不会被清理，readPartText 读取它保证文本不丢失。
        }
      };

      // run() 是 async fire-and-forget；用 .catch 兜底防止 Unhandled Promise Rejection
      run().catch(err => {
        if (abortController.signal.aborted) return;
        addLog({
          source: 'agent',
          text: `事件流未捕获异常: ${err instanceof Error ? err.message : String(err)}`,
          timestamp: new Date(),
          level: 'error'
        });
      });

      return () => {
        abortController.abort();
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    },
    [addLog, sse]
  );

  /**
   * 检查并过滤内部 user 消息
   *
   * 当 user message 的 text 累积稳定后（800ms 无新更新）触发：
   * 1. 累积的 text 已经在 sentUserInputsRef 中 → 真实用户消息，标记为已确认并锁定
   * 2. 累积的 text 不在 sentUserInputsRef 中 → sub-agent 内部消息，移除
   *
   * 注意：本地临时 user 消息（id 以 "user-" 开头）由 useOpencodeBackend.sendMessage
   * 通过 addMessage 直接添加，不走事件流，所以不会被此逻辑处理。
   *
   * 匹配策略：因为累积 text 可能包含用户输入后追加的 sub-agent 内容，
   * 用 startsWith 判断"以真实用户输入开头"以兼容这种情况。
   */
  function checkAndFilterInternalUserMessage(messageId: string): void {
    // 已确认为真实用户消息或已标记为内部消息 → 跳过
    if (confirmedUserMessageIds.current.has(messageId)) return;
    if (internalMessageIds.current.has(messageId)) return;

    const accumulatedText = (userMessageTextMap.current.get(messageId) || '').trim();
    if (!accumulatedText) {
      // 还没有 text，继续等待
      return;
    }

    const knownInputs = sentUserInputsRef?.current;
    let isKnown = false;
    if (knownInputs && knownInputs.size > 0) {
      for (const input of knownInputs) {
        const trimmedInput = input.trim();
        if (!trimmedInput) continue;
        // 匹配策略（按优先级）：
        // 1. 累积的 text 以真实用户输入开头（处理 sub-agent 在尾部追加内容的情况）
        // 2. 真实用户输入包含累积的 text（累积尚未完成，但已有部分匹配）
        if (accumulatedText.startsWith(trimmedInput) || trimmedInput.includes(accumulatedText)) {
          isKnown = true;
          break;
        }
      }
    }

    if (!isKnown) {
      // 不在已知用户输入中 → 视为 sub-agent 内部消息，从列表移除
      internalMessageIds.current.add(messageId);
      setMessages(prev => prev.filter(m => m.info.id !== messageId));
      addLog({
        source: 'agent',
        text: `已过滤 sub-agent 内部消息 (${messageId.slice(0, 8)}...)`,
        timestamp: new Date(),
        level: 'debug'
      });
    } else {
      // 是真实用户消息，标记为已确认并锁定（后续 part 更新不再重新检查）
      confirmedUserMessageIds.current.add(messageId);
      addLog({
        source: 'agent',
        text: `已确认真实用户消息 (${messageId.slice(0, 8)}...)`,
        timestamp: new Date(),
        level: 'debug'
      });
    }

    // 清理该消息的累积状态
    userMessageTextMap.current.delete(messageId);
    internalCheckTimers.current.delete(messageId);
  }

  /**
   * 事件是否属于当前展示的会话。
   *
   * 子代理子会话与主会话共享工作目录，目录过滤无法区分二者，
   * 这里按 sessionID 再收一道，避免子代理的消息被渲染进当前会话的时间线。
   *
   * - 未提供 currentSessionIdRef（性能基准页）：不过滤，保持原行为
   * - 当前未选定会话：丢弃（此时界面不展示任何会话，任何会话的事件都属于串扰）
   * - 事件不带 sessionID：无法判定，放行
   */
  function belongsToCurrentSession(sessionID: unknown): boolean {
    if (!currentSessionIdRef) return true;
    const current = currentSessionIdRef.current;
    if (!current) return false;
    if (typeof sessionID !== 'string' || !sessionID) return true;
    return sessionID === current;
  }

  /**
   * 处理单个 SSE 事件（event = GlobalEvent.payload = Event 联合类型）
   */
  function handleEvent(event: any) {
    const type = event?.type as string;
    if (!type) return;
    // 任何事件（含心跳）都更新最后活动时间，用于连接健康检测
    sse.noteActivity();
    // 心跳事件仅用于刷新活动时间，不需要进一步处理
    if (type === 'server.heartbeat') return;
    if (IGNORED_EVENTS.has(type)) return;
    const props = event.properties || {};

    const ctx: EventContext = {
      setMessages,
      setBusy,
      setBusyLabel,
      setRetry,
      setModals,
      setTodos,
      setContextUsage,
      setLastFileChangeSeq,
      setLastFileChangePaths,
      addLog,
      belongsToCurrentSession,
      // ── 流式 delta 合并 / part 文本订阅 ──
      flushDeltas,
      scheduleDeltaFlush,
      schedulePartTextNotify,
      deltaFlushTimerRef,
      dirtyDeltaMessagesRef,
      partTextAccumDelta,
      knownMessageIdsRef,
      knownPartIdsRef,
      // ── 内部 user 消息过滤 ──
      checkAndFilterInternalUserMessage,
      internalMessageIds,
      confirmedUserMessageIds,
      userMessageRoles,
      userMessageTextMap,
      internalCheckTimers,
      // ── 压缩步骤的 step-finish 跳过标志 ──
      skipNextStepFinish
    };

    dispatchEvent(type, props, ctx);
  }

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      // 清理所有延迟检查定时器，避免内存泄漏
      internalCheckTimers.current.forEach(t => clearTimeout(t));
      internalCheckTimers.current.clear();
      // 清理 delta 合并刷新定时器
      if (deltaFlushTimerRef.current !== null) {
        clearTimeout(deltaFlushTimerRef.current);
        deltaFlushTimerRef.current = null;
      }
      // 清理流式文本订阅的待通知定时器
      if (partTextNotifyTimerRef.current !== null) {
        clearTimeout(partTextNotifyTimerRef.current);
        partTextNotifyTimerRef.current = null;
      }
      partTextDirtyRef.current.clear();
      partTextListenersRef.current.clear();
      // 清理重连恢复定时器
      sse.clearRecoveryTimers();
    };
  }, [sse]);

  return {
    messages,
    busy,
    busyLabel,
    retry,
    modals,
    todos,
    setTodos,
    lastFileChangeSeq,
    lastFileChangePaths,
    contextUsage,
    clearBusy,
    subscribe,
    resetState,
    addMessage,
    removeMessagesAfter,
    setMessagesDirect,
    setContextLimit,
    partTextAccumDelta,
    readPartText,
    subscribePartText
  };
}
