/**
 * 本体建模智能体对话框（工作区左侧）。
 *
 * 只负责「对话」：展示建模过程消息、收集用户补充要求、触发工作台动作。
 * 真正的阶段规划、Agent 调用、模型合并由工作台和 services/ontologyModelingAgent 完成。
 */

import React from 'react';
import { Bot, CheckCircle2, Loader2, Plus, Send, Sparkles, Table2, TriangleAlert } from 'lucide-react';
import type { ModelingSession } from '../../api/ontologyModeling';

export interface ModelingChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  text: string;
  time: string;
  tone?: 'error' | 'ok';
}

export interface ModelingChatPanelProps {
  session: ModelingSession | null;
  messages: ModelingChatMessage[];
  busy: boolean;
  progress: string | null;
  ready: boolean;
  onCreateSession: () => void;
  onSend: (text: string) => void;
}

const SUGGESTIONS = ['按实体类 → 属性 → 关系生成业务模型，每阶段只加载必需上下文', '补全实体粒度，并给出低置信项', '检查关系基数与证据是否完整'];

const ModelingChatPanel: React.FC<ModelingChatPanelProps> = ({ session, messages, busy, progress, ready, onCreateSession, onSend }) => {
  const [text, setText] = React.useState('');
  const listRef = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    const node = listRef.current;
    if (node) {
      node.scrollTop = node.scrollHeight;
    }
  }, [messages.length, progress]);

  const submit = (): void => {
    const value = text.trim();
    if (!value || busy) {
      return;
    }
    setText('');
    onSend(value);
  };

  return (
    <aside className="om-chat">
      <div className="om-chat__head">
        <span className="om-chat__avatar">
          <Bot size={15} />
        </span>
        <div className="om-chat__identity">
          <span className="om-chat__title">本体建模智能体</span>
          <span className="om-chat__sub">onto-modeler · 只产出草稿，不写本体</span>
        </div>
        <span className={`om-chat__state ${ready ? 'om-chat__state--ok' : ''}`}>{ready ? '就绪' : '待生成'}</span>
      </div>

      {!session && (
        <div className="om-chat__launch">
          <Table2 size={22} />
          <div className="om-chat__launch-title">先选择要建模的表</div>
          <div className="om-chat__launch-desc">建模只使用平台已创建、元数据已同步的表，不接受 DDL 文本。</div>
          <button type="button" className="om-btn om-btn--primary" onClick={onCreateSession}>
            <Plus size={13} /> 选择表并新建会话
          </button>
        </div>
      )}

      <div className="om-chat__messages" ref={listRef}>
        {messages.map(message => (
          <div className={`om-msg om-msg--${message.role} ${message.tone ? `om-msg--${message.tone}` : ''}`} key={message.id}>
            <div className="om-msg__meta">
              {message.role === 'user' ? '你' : message.role === 'system' ? '系统' : '智能体'}
              <span className="om-msg__time">{message.time}</span>
            </div>
            <div className="om-msg__text">{message.text}</div>
          </div>
        ))}
        {busy && (
          <div className="om-msg om-msg--assistant">
            <div className="om-msg__meta">智能体</div>
            <div className="om-msg__progress">
              <Loader2 size={13} className="om-spin" />
              <span>{progress || '处理中…'}</span>
            </div>
          </div>
        )}
      </div>

      {session && messages.length <= 1 && (
        <div className="om-chat__suggestions">
          {SUGGESTIONS.map(item => (
            <button type="button" key={item} className="om-chat__suggestion" disabled={busy} onClick={() => onSend(item)}>
              <Sparkles size={11} /> {item}
            </button>
          ))}
        </div>
      )}

      <div className="om-chat__composer">
        <textarea
          className="om-chat__input"
          rows={3}
          placeholder={
            !session ? '请先选择表并新建会话' : busy ? '智能体正在处理，请稍候…' : '补充建模目标或约束，Enter 发送，Shift+Enter 换行'
          }
          value={text}
          disabled={!session || busy}
          onChange={event => setText(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              submit();
            }
          }}
        />
        <div className="om-chat__composer-bar">
          <span className="om-chat__hint">
            {busy ? <Loader2 size={11} className="om-spin" /> : <CheckCircle2 size={11} />}
            {busy ? '生成中，本阶段完成后由你确认' : '发送后按阶段生成，右侧可随时编辑'}
          </span>
          <button
            type="button"
            className="om-btn om-btn--primary om-btn--small"
            disabled={!session || busy || !text.trim()}
            onClick={submit}
          >
            <Send size={12} /> 发送
          </button>
        </div>
      </div>

      {!ready && session && !busy && (
        <div className="om-chat__foot">
          <TriangleAlert size={11} /> 首次生成会自动启动 opencode，可能需要等待
        </div>
      )}
    </aside>
  );
};

export default ModelingChatPanel;
