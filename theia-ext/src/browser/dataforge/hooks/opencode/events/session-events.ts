/**
 * 会话级 SSE 事件处理（server.connected / session.*）
 */

import type { RetryState } from '../../../types/opencode-backend';
import type { EventContext } from './types';

export function handleSessionEvent(type: string, props: any, ctx: EventContext): void {
  switch (type) {
    // ── 服务端连接 ──
    case 'server.connected':
      ctx.setBusy(false);
      break;

    // ── 会话事件 ──
    // 注意：不在此处自动 setCurrentSessionId。
    // 两个模块（数据探索/开发助手）共享同一 OpenCode 服务进程的全局事件流，
    // 当一个模块创建/更新/删除 session 时，事件可能泄漏到另一个模块。
    // 若此处无条件 setCurrentSessionId，会导致另一个模块的 currentSessionId
    // 被污染为错误的 session，后续消息发到错误 session → 回复被目录过滤 → 无回复。
    // currentSessionId 的设置由本模块主动操作负责：
    //   - sendMessage 创建 session 后主动设置
    //   - newSession 创建后主动设置
    //   - loadSession 加载后主动设置
    //   - deleteSession 删除后主动清理
    case 'session.created':
    case 'session.updated':
      // EventSessionCreated/Updated.properties = { info: Session }
      break;

    case 'session.deleted':
      // EventSessionDeleted.properties = { info: Session }
      break;

    case 'session.status': {
      // EventSessionStatus.properties = { sessionID, status: SessionStatus }
      // v2 SessionStatus = { type: "idle" } | { type: "busy" } | { type: "retry", attempt, message, next, action? }
      // busy 状态无 label 字段，客户端固定显示"正在思考..."（对齐桌面版 ui.sessionTurn.status.thinking）
      // retry 期间保持 busy=true（对齐桌面版：retry 是 busy 的子态，避免 TodoDock 误判 idle）
      // 子代理会话的忙碌状态不代表当前会话，按 sessionID 过滤
      if (!ctx.belongsToCurrentSession(props.sessionID)) break;
      const st = props.status?.type;
      if (st === 'busy') {
        ctx.setBusy(true);
        ctx.setBusyLabel('正在思考...');
        ctx.setRetry(null);
      } else if (st === 'retry') {
        const status = props.status as { type: 'retry'; attempt: number; message: string; next: number; action?: RetryState['action'] };
        ctx.setBusy(true);
        ctx.setBusyLabel('正在重试...');
        ctx.setRetry({
          attempt: status.attempt,
          message: status.message,
          next: status.next,
          action: status.action
        });
      } else if (st === 'idle') {
        ctx.setBusy(false);
        ctx.setBusyLabel(undefined);
        ctx.setRetry(null);
        // 流式结束，立即刷新未合并的 delta，确保最终文本完整显示
        if (ctx.deltaFlushTimerRef.current !== null) {
          clearTimeout(ctx.deltaFlushTimerRef.current);
          ctx.deltaFlushTimerRef.current = null;
          ctx.flushDeltas(true);
        }
      }
      break;
    }

    case 'session.idle':
      // EventSessionIdle.properties = { sessionID }
      if (!ctx.belongsToCurrentSession(props.sessionID)) break;
      ctx.setBusy(false);
      ctx.setBusyLabel(undefined);
      ctx.setRetry(null);
      // 流式结束，立即刷新未合并的 delta
      if (ctx.deltaFlushTimerRef.current !== null) {
        clearTimeout(ctx.deltaFlushTimerRef.current);
        ctx.deltaFlushTimerRef.current = null;
        ctx.flushDeltas(true);
      }
      break;

    case 'session.error':
      // EventSessionError.properties = { sessionID?, error? }
      ctx.addLog({
        source: 'agent',
        text: `会话错误: ${props.error?.data?.message || props.error?.name || '未知错误'}`,
        timestamp: new Date(),
        level: 'error'
      });
      break;

    case 'session.compacted': {
      // EventSessionCompacted.properties = { sessionID }
      // 服务端已完成会话历史压缩（session.summarize 调用完成）。
      // 子代理会话的压缩不应重置当前会话的 token 进度条。
      if (!ctx.belongsToCurrentSession(props.sessionID)) break;
      //
      // 处理逻辑：
      // 1. 设置 skipNextStepFinish 标志，跳过压缩步骤自己的 step-finish（其 input
      //    是被压缩的"完整旧历史"大小，不是压缩后的新大小）。
      // 2. 重置 current step 指标（input/output/reasoning/cache/ratio），
      //    进度条暂时归零，等待用户发送新消息后由 LLM 响应 step-finish 设置新值。
      // 3. 累计 total 保留不变（仍反映整个会话累计开销）。

      ctx.skipNextStepFinish.current = true;
      ctx.setContextUsage(prev => ({
        input: 0,
        output: 0,
        reasoning: 0,
        cache: { read: 0, write: 0 },
        total: prev.total,
        contextLimit: prev.contextLimit,
        ratio: 0
      }));
      ctx.addLog({
        source: 'agent',
        text: '会话历史已压缩，进度条已重置',
        timestamp: new Date(),
        level: 'info'
      });
      break;
    }

    default:
      break;
  }
}
