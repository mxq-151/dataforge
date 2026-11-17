/**
 * 文件 / 待办 / 命令类 SSE 事件处理
 */

import type { EventContext } from './types';

export function handleFileEvent(type: string, props: any, ctx: EventContext): void {
  switch (type) {
    // ── 文件变更事件 ──
    case 'file.edited':
      // EventFileEdited.properties = { file: string }
      ctx.setLastFileChangeSeq(prev => prev + 1);
      if (props.file) {
        ctx.setLastFileChangePaths([props.file]);
      }
      break;

    case 'file.watcher.updated':
      // EventFileWatcherUpdated.properties = { file: string; event: "add"|"change"|"unlink" }
      ctx.setLastFileChangeSeq(prev => prev + 1);
      if (props.file) {
        ctx.setLastFileChangePaths([props.file]);
      }
      break;

    // ── Todo 事件 ──
    case 'todo.updated':
      // EventTodoUpdated.properties = { sessionID; todos: Todo[] }
      // 执行计划属于会话级状态：子代理的 todo 不应覆盖当前会话的计划面板
      if (!ctx.belongsToCurrentSession(props.sessionID)) break;
      console.log('[DEBUG-TODO] todo.updated arrived:', {
        time: new Date().toISOString(),
        count: props.todos?.length,
        statuses: (props.todos || []).map((t: any) => t.status)
      });
      if (props.todos) {
        ctx.setTodos(props.todos);
      }
      break;

    // ── 命令执行事件 ──
    case 'command.executed':
      // EventCommandExecuted.properties = { name; sessionID; arguments; messageID }
      if (props.name) {
        ctx.addLog({
          source: 'stdout',
          text: `执行: ${props.name}${props.arguments ? ' ' + props.arguments : ''}`,
          timestamp: new Date(),
          level: 'info'
        });
      }
      break;

    default:
      break;
  }
}
