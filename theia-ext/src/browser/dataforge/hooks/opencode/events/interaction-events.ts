/**
 * 交互类 SSE 事件处理（permission.* / question.*）
 */

import type { ModalRequest } from '../../../types/opencode-backend';
import type { EventContext } from './types';

export function handleInteractionEvent(type: string, props: any, ctx: EventContext): void {
  switch (type) {
    // ── 权限事件 ──
    // v2 将 permission.updated 拆分为 permission.asked（请求）+ permission.replied（响应）
    case 'permission.asked': {
      // v2 EventPermissionAsked.properties = { id, sessionID, permission, patterns, metadata, always, tool? }
      // external_directory 默认 deny，仅应用数据根 ~/.dataforge（procs 证据）放行：
      // 其余工作目录之外的外部路径直接拒绝，不产生 permission.asked；此处仅处理 bash 等权限弹窗。
      if (props.id) {
        const newModal: ModalRequest = {
          kind: 'permission',
          request_id: props.id,
          tool_name: props.permission,
          permission: props.permission,
          patterns: props.patterns
        };
        ctx.setModals(prev => (prev.some(m => m.request_id === props.id) ? prev : [...prev, newModal]));
      }
      break;
    }

    case 'permission.v2.asked': {
      // v2 EventPermissionV2Asked.properties = { id, sessionID, action, resources, save?, metadata?, source? }
      if (props.id) {
        const newModal: ModalRequest = {
          kind: 'permission',
          request_id: props.id,
          tool_name: props.action,
          permission: props.action,
          patterns: props.resources
        };
        ctx.setModals(prev => (prev.some(m => m.request_id === props.id) ? prev : [...prev, newModal]));
      }
      break;
    }

    case 'permission.replied':
    case 'permission.v2.replied': {
      // v2 EventPermissionReplied/V2Replied.properties = { sessionID; requestID; reply }
      const reqId = props.requestID as string | undefined;
      ctx.setModals(prev => (reqId ? prev.filter(m => m.request_id !== reqId) : []));
      break;
    }

    // ── 提问事件 ──
    // 对齐桌面版 session-question-dock：question.asked 推送提问请求，question.replied/rejected 清除
    case 'question.asked': {
      // EventQuestionAsked.properties = { id, sessionID, questions: QuestionInfo[], tool? }
      if (props.id) {
        const newModal: ModalRequest = {
          kind: 'question',
          request_id: props.id,
          questions: props.questions
        };
        ctx.setModals(prev => (prev.some(m => m.request_id === props.id) ? prev : [...prev, newModal]));
      }
      break;
    }

    case 'question.v2.asked': {
      // V2EventQuestionV2Asked.data = { id, sessionID, questions: QuestionV2Info[], tool? }
      // 注意：v2 事件用 data 而非 properties，但 props 兼容取值
      if (props.id) {
        const newModal: ModalRequest = {
          kind: 'question',
          request_id: props.id,
          questions: props.questions
        };
        ctx.setModals(prev => (prev.some(m => m.request_id === props.id) ? prev : [...prev, newModal]));
      }
      break;
    }

    case 'question.replied':
    case 'question.rejected':
    case 'question.v2.replied':
    case 'question.v2.rejected': {
      // EventQuestionReplied/Rejected.properties = { sessionID, requestID }
      const reqId = props.requestID as string | undefined;
      ctx.setModals(prev => (reqId ? prev.filter(m => m.request_id !== reqId) : []));
      break;
    }

    default:
      break;
  }
}
