/**
 * SSE 事件统一分派入口：按事件类别委托给对应处理器。
 *
 * 事件集合必须与拆分前的 handleEvent switch 完全一致；
 * 未列入的事件（含已被 IGNORED_EVENTS / 心跳早退过滤者）走 default 空操作。
 */

import type { EventContext } from './types';
import { handleSessionEvent } from './session-events';
import { handleMessageEvent } from './message-events';
import { handleInteractionEvent } from './interaction-events';
import { handleFileEvent } from './file-events';

export function dispatchEvent(type: string, props: any, ctx: EventContext): void {
  switch (type) {
    // ── 服务端连接 / 会话事件 ──
    case 'server.connected':
    case 'session.created':
    case 'session.updated':
    case 'session.deleted':
    case 'session.status':
    case 'session.idle':
    case 'session.error':
    case 'session.compacted':
      handleSessionEvent(type, props, ctx);
      break;

    // ── 消息事件 ──
    case 'message.updated':
    case 'message.part.delta':
    case 'message.part.updated':
    case 'message.part.removed':
    case 'message.removed':
      handleMessageEvent(type, props, ctx);
      break;

    // ── 交互事件（权限 / 提问） ──
    case 'permission.asked':
    case 'permission.v2.asked':
    case 'permission.replied':
    case 'permission.v2.replied':
    case 'question.asked':
    case 'question.v2.asked':
    case 'question.replied':
    case 'question.rejected':
    case 'question.v2.replied':
    case 'question.v2.rejected':
      handleInteractionEvent(type, props, ctx);
      break;

    // ── 文件 / 待办 / 命令事件 ──
    case 'file.edited':
    case 'file.watcher.updated':
    case 'todo.updated':
    case 'command.executed':
      handleFileEvent(type, props, ctx);
      break;

    default:
      break;
  }
}
