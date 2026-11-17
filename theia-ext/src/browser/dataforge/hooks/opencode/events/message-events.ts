/**
 * 消息级 SSE 事件处理（message.updated / message.part.* / message.removed）
 */

import type { Part } from '../../../types/opencode-backend';
import type { EventContext } from './types';

export function handleMessageEvent(type: string, props: any, ctx: EventContext): void {
  switch (type) {
    // ── 消息事件 ──
    case 'message.updated': {
      // EventMessageUpdated.properties = { info: Message }
      const info = props.info as any;
      if (!info?.id) break;
      // 只处理当前展示会话的消息：子代理子会话共享工作目录，
      // 其 user 消息（任务 prompt）若不拦截会被渲染成「用户」输入
      if (!ctx.belongsToCurrentSession(info.sessionID ?? props.sessionID)) break;

      // ── AssistantMessage 的 tokens 更新上下文使用量 ──
      // AssistantMessage.tokens 包含该消息完整的 token 统计，
      // 在消息完成（finish 字段存在）时用其覆盖式更新 current step 指标，
      // 确保进度条反映最终准确值（比 step-finish 中的中间值更可靠）。
      if (info.role === 'assistant' && info.finish && info.tokens) {
        const msgTokens = info.tokens as {
          input: number;
          output: number;
          reasoning: number;
          cache: { read: number; write: number };
        };
        console.log('[agent-events] SSE message.updated tokens:', {
          id: info.id?.slice(0, 8),
          input: msgTokens.input,
          output: msgTokens.output,
          reasoning: msgTokens.reasoning,
          cacheRead: msgTokens.cache?.read,
          cacheWrite: msgTokens.cache?.write,
          total: (msgTokens as any).total,
          raw: JSON.stringify(msgTokens)
        });
        const msgInput = msgTokens.input || 0;
        const msgOutput = msgTokens.output || 0;
        const msgReasoning = msgTokens.reasoning || 0;
        const msgCacheRead = msgTokens.cache?.read || 0;
        const msgCacheWrite = msgTokens.cache?.write || 0;
        // 当前实际上下文大小 = input + cache.read + cache.write
        // （缓存命中的 token 仍是 prompt 的一部分，占用 context 窗口）
        const msgContextSize = msgInput + msgCacheRead + msgCacheWrite;
        const msgTotal = msgContextSize + msgOutput + msgReasoning;

        ctx.setContextUsage(prev => ({
          input: msgContextSize,
          output: msgOutput,
          reasoning: msgReasoning,
          cache: { read: msgCacheRead, write: msgCacheWrite },
          total: prev.total + msgTotal,
          contextLimit: prev.contextLimit,
          ratio: prev.contextLimit > 0 ? msgContextSize / prev.contextLimit : 0
        }));
      }

      // 记录消息 role（用于后续判断 user message 是否需要过滤）
      ctx.userMessageRoles.current.set(info.id, info.role);
      // 标记消息为已知（delta 合并刷新用）
      ctx.knownMessageIdsRef.current.add(info.id);

      ctx.setMessages(prev => {
        let cleaned = prev;
        if (info.role === 'user') {
          // 跳过已被标记为内部消息的 user 消息
          if (ctx.internalMessageIds.current.has(info.id)) {
            return prev;
          }
          // 过滤掉本地临时 user 消息（id 以 "user-" 开头）
          // 等待服务端回传的真实 user message 来替换
          cleaned = prev.filter(m => !m.info.id.startsWith('user-'));
        }
        const idx = cleaned.findIndex(m => m.info.id === info.id);
        if (idx >= 0) {
          const next = [...cleaned];
          next[idx] = { info, parts: next[idx].parts };
          return next;
        }
        return [...cleaned, { info, parts: [] }];
      });
      break;
    }

    case 'message.part.delta': {
      // v2 新增事件：流式增量 delta
      // EventMessagePartDelta.properties = { sessionID, messageID, partID, field, delta }
      // v2 将流式文本拆分：delta 事件推送增量，updated 事件推送全量状态。
      const deltaMessageId = props.messageID as string;
      const deltaPartId = props.partID as string;
      const deltaField = props.field as string;
      const deltaText = props.delta as string;
      if (!deltaMessageId || !deltaPartId || !deltaText) break;
      if (!ctx.belongsToCurrentSession(props.sessionID)) break;
      if (ctx.internalMessageIds.current.has(deltaMessageId)) break;

      // 累积到 partTextAccumDelta Map（供 TextPartDisplay 读取流式文本，对齐桌面版 part_text_accum_delta）
      // ref 立即更新，readPartText 读取它保证文本不延迟；
      // 同时通知该 part 的订阅者（合并到 ~32ms 一次），把重渲染范围
      // 限制在正在流式的那个 part 上。
      if (deltaField === 'text' || deltaField === 'reasoning') {
        const prev = ctx.partTextAccumDelta.current.get(deltaPartId) || '';
        ctx.partTextAccumDelta.current.set(deltaPartId, prev + deltaText);
        ctx.schedulePartTextNotify(deltaPartId);
      }

      // ── 同步 messages state（合并刷新优化） ──
      // 新消息/新 part 首次到达时立即创建；已有消息的后续 delta 合并刷新
      const messageKnown = ctx.knownMessageIdsRef.current.has(deltaMessageId);
      const partKnown = ctx.knownPartIdsRef.current.has(deltaPartId);

      if (!messageKnown) {
        // message.part.delta 可能先于 message.part.updated 到达，自动创建占位条目
        ctx.knownMessageIdsRef.current.add(deltaMessageId);
        ctx.knownPartIdsRef.current.add(deltaPartId);
        ctx.setMessages(prev => {
          if (prev.some(m => m.info.id === deltaMessageId)) return prev;
          return [
            ...prev,
            {
              info: {
                id: deltaMessageId,
                sessionID: props.sessionID || '',
                role: 'assistant',
                time: { created: Date.now() }
              } as any,
              parts: [
                {
                  id: deltaPartId,
                  type: deltaField === 'reasoning' ? 'reasoning' : 'text',
                  text: deltaText,
                  messageID: deltaMessageId,
                  sessionID: props.sessionID || ''
                } as any
              ]
            }
          ];
        });
      } else if (!partKnown) {
        // part 尚未通过 part.updated 创建，先插入占位 part
        ctx.knownPartIdsRef.current.add(deltaPartId);
        ctx.setMessages(prev =>
          prev.map(m => {
            if (m.info.id !== deltaMessageId) return m;
            if (m.parts.some(p => p.id === deltaPartId)) return m;
            return {
              ...m,
              parts: [
                ...m.parts,
                {
                  id: deltaPartId,
                  type: deltaField === 'reasoning' ? 'reasoning' : 'text',
                  text: deltaText,
                  messageID: deltaMessageId,
                  sessionID: props.sessionID || ''
                } as any
              ]
            };
          })
        );
      } else {
        // 已有消息 + 已有 part：标记 dirty，合并刷新
        // accumDelta 已更新，flushDeltas 会将 accumDelta 同步到 part.text
        ctx.dirtyDeltaMessagesRef.current.add(deltaMessageId);
        ctx.scheduleDeltaFlush();
      }

      // ── 内部 user 消息检测（从 delta 累积 text） ──
      // v2 中 user message 的流式 text 通过 message.part.delta 推送，
      // 在此累积后检查是否匹配真实用户输入。
      const deltaRole = ctx.userMessageRoles.current.get(deltaMessageId);
      if (deltaRole === 'user' && deltaField === 'text') {
        const prevText = ctx.userMessageTextMap.current.get(deltaMessageId) || '';
        const newText = prevText + deltaText;
        ctx.userMessageTextMap.current.set(deltaMessageId, newText);

        const oldTimer = ctx.internalCheckTimers.current.get(deltaMessageId);
        if (oldTimer) {
          clearTimeout(oldTimer);
          ctx.internalCheckTimers.current.delete(deltaMessageId);
        }
        ctx.checkAndFilterInternalUserMessage(deltaMessageId);
      }
      break;
    }

    case 'message.part.updated': {
      // v2 EventMessagePartUpdated.properties = { sessionID, part: Part, time }
      // 注意：v2 不再有 delta 字段！流式增量通过 message.part.delta 事件推送。
      // 此处做全量替换：用 part（完整状态）覆盖现有 part。
      const part = props.part as Part;
      const messageId = part?.messageID;
      if (!messageId || !part?.id) break;
      // 子代理子会话的 part 事件不进入当前会话时间线
      if (!ctx.belongsToCurrentSession((part as any).sessionID ?? props.sessionID)) break;

      // 如果该消息已被标记为内部消息或已确认为真实用户消息，跳过处理
      if (ctx.internalMessageIds.current.has(messageId)) break;
      if (ctx.confirmedUserMessageIds.current.has(messageId)) break;

      // text/reasoning part 全量替换时清理 accumDelta（part.text 已是完整文本），
      // 并通知订阅者改用新的全量文本
      if (part.type === 'text' || part.type === 'reasoning') {
        ctx.partTextAccumDelta.current.delete(part.id);
        ctx.schedulePartTextNotify(part.id);
      }
      // 标记消息和 part 为已知（delta 合并刷新用）
      ctx.knownMessageIdsRef.current.add(messageId);
      ctx.knownPartIdsRef.current.add(part.id);

      ctx.setMessages(prev => {
        const msgIdx = prev.findIndex(m => m.info.id === messageId);
        if (msgIdx < 0) {
          // message.updated 事件可能丢失或被目录过滤，自动创建消息条目
          const role = (part as any).role || 'assistant';
          return [
            ...prev,
            {
              info: {
                id: messageId,
                sessionID: (part as any).sessionID || '',
                role,
                time: { created: Date.now() }
              } as any,
              parts: [part]
            }
          ];
        }
        return prev.map(m => {
          if (m.info.id !== messageId) return m;
          const partIdx = m.parts.findIndex(p => p.id === part.id);
          if (partIdx >= 0) {
            // 全量替换：v2 的 part 是完整状态，合并覆盖现有 part
            const newParts = [...m.parts];
            newParts[partIdx] = { ...newParts[partIdx], ...part } as Part;
            return { ...m, parts: newParts };
          }
          return { ...m, parts: [...m.parts, part] };
        });
      });

      // ── todowrite 工具更新时提取 todos（回退机制） ──
      // 当 todo.updated SSE 事件未触发时，从工具 part 的 metadata 中提取 todos
      if (part.type === 'tool' && (part as any).tool === 'todowrite') {
        const toolState = (part as any).state;
        const metaTodos = toolState?.metadata?.todos;
        const inputTodos = toolState?.input?.todos;
        console.log('[DEBUG-TODO] todowrite part.updated:', {
          time: new Date().toISOString(),
          partState: toolState?.status,
          metaStatuses: (metaTodos || []).map((t: any) => t.status),
          inputStatuses: (inputTodos || []).map((t: any) => t.status)
        });
        const extractedTodos =
          Array.isArray(metaTodos) && metaTodos.length > 0
            ? metaTodos
            : Array.isArray(inputTodos) && inputTodos.length > 0
              ? inputTodos
              : null;
        if (extractedTodos) {
          ctx.setTodos(extractedTodos);
        }
      }

      // ── step-finish 事件：更新 token 使用量 ──
      // StepFinishPart 包含当次 LLM 调用的 token 统计：
      //   tokens: { input, output, reasoning, cache: { read, write } }
      //
      // 关键区分：
      // - input/output/reasoning/cache：取**当次**值（覆盖式），代表"当前实际上下文大小"，
      //   用于进度条展示。
      // - total：累加所有 step 的 token，反映"整个会话累计开销"（供趋势分析）。
      //
      // 压缩步骤特殊处理：被 skipNextStepFinish 标记时，仅累加到 total，
      // 不覆盖 current step 指标（避免进度条短暂回弹到压缩前的旧历史大小）。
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
          const stepInput = tokens.input || 0;
          const stepOutput = tokens.output || 0;
          const stepReasoning = tokens.reasoning || 0;
          const stepCacheRead = tokens.cache?.read || 0;
          const stepCacheWrite = tokens.cache?.write || 0;
          // 当前实际上下文大小 = input + cache.read + cache.write
          // （缓存命中的 token 仍是 prompt 的一部分，占用 context 窗口）
          const stepContextSize = stepInput + stepCacheRead + stepCacheWrite;
          const stepTotal = stepContextSize + stepOutput + stepReasoning;

          if (ctx.skipNextStepFinish.current) {
            // 压缩步骤：仅累加到 total，不更新 current step 指标
            ctx.skipNextStepFinish.current = false;
            ctx.setContextUsage(prev => ({
              input: prev.input,
              output: prev.output,
              reasoning: prev.reasoning,
              cache: { ...prev.cache },
              total: prev.total + stepTotal,
              contextLimit: prev.contextLimit,
              ratio: prev.contextLimit > 0 ? prev.input / prev.contextLimit : 0
            }));
          } else {
            // 正常步骤：覆盖式更新 current step 指标
            ctx.setContextUsage(prev => ({
              input: stepContextSize,
              output: stepOutput,
              reasoning: stepReasoning,
              cache: { read: stepCacheRead, write: stepCacheWrite },
              total: prev.total + stepTotal,
              contextLimit: prev.contextLimit,
              ratio: prev.contextLimit > 0 ? stepContextSize / prev.contextLimit : 0
            }));
          }
        }
      }
      break;
    }

    case 'message.part.removed': {
      // EventMessagePartRemoved.properties = { sessionID; messageID; partID }
      const rmMessageId = props.messageID;
      const rmPartId = props.partID;
      if (!rmMessageId || !rmPartId) break;
      if (!ctx.belongsToCurrentSession(props.sessionID)) break;
      ctx.setMessages(prev => prev.map(m => (m.info.id === rmMessageId ? { ...m, parts: m.parts.filter(p => p.id !== rmPartId) } : m)));
      break;
    }

    case 'message.removed': {
      // EventMessageRemoved.properties = { sessionID; messageID }
      const removedId = props.messageID;
      if (!removedId) break;
      if (!ctx.belongsToCurrentSession(props.sessionID)) break;
      ctx.setMessages(prev => prev.filter(m => m.info.id !== removedId));
      break;
    }

    default:
      break;
  }
}
