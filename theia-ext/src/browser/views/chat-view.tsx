import * as React from '@theia/core/shared/react';
import { ChatMessage, fakeReply, initialMessages, LogEntry, ProjectInfo } from '../mock-data';
import { IconChat, IconDot, IconSend, IconSparkles } from '../icons';

export interface ChatViewProps {
    project: ProjectInfo;
    onLog: (entry: LogEntry) => void;
}

const QUICK_PROMPTS = ['核对 GMV 口径', '帮我提交调度', '看下这张表的血缘', '跑一次本地校验'];

export const ChatView: React.FC<ChatViewProps> = ({ project, onLog }) => {
    const [messages, setMessages] = React.useState<ChatMessage[]>(() => initialMessages(project));
    const [input, setInput] = React.useState('');
    const [typing, setTyping] = React.useState(false);
    const listRef = React.useRef<HTMLDivElement>(null);
    const timerRef = React.useRef<number | undefined>(undefined);

    React.useEffect(() => () => window.clearTimeout(timerRef.current), []);

    React.useEffect(() => {
        const el = listRef.current;
        if (el) {
            el.scrollTop = el.scrollHeight;
        }
    }, [messages, typing]);

    const send = (text: string): void => {
        const content = text.trim();
        if (!content || typing) {
            return;
        }
        const now = new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
        setMessages(prev => [...prev, { id: `u-${Date.now()}`, role: 'user', text: content, time: now }]);
        setInput('');
        setTyping(true);
        onLog({
            time: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
            level: 'INFO',
            text: `[agent] 收到指令：${content}`
        });

        timerRef.current = window.setTimeout(() => {
            const reply = fakeReply(content, project);
            setMessages(prev => [...prev, reply]);
            setTyping(false);
            if (reply.tool) {
                onLog({
                    time: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
                    level: 'OK',
                    text: `[tool] ${reply.tool.name}(${reply.tool.target}) → ${reply.tool.result}`
                });
            }
        }, 900);
    };

    return (
        <div className='df-chat'>
            <div className='df-chat__context' title='已连接 · 模拟会话'>
                <IconDot size={6} className='df-dot--ok' />
                <IconChat size={12} />
                <span className='df-chat__context-label'>上下文：{project.code}</span>
                <span className='df-chat__context-sep'>·</span>
                <span>{project.branch}</span>
                <span className='df-chat__meta'>glm-4.6</span>
            </div>

            <div className='df-chat__messages' ref={listRef}>
                {messages.map(message => (
                    <div key={message.id} className={`df-msg df-msg--${message.role}`}>
                        <div className='df-msg__avatar'>
                            {message.role === 'assistant' ? <IconSparkles size={14} /> : <span>我</span>}
                        </div>
                        <div className='df-msg__body'>
                            <div className='df-msg__bubble'>
                                {message.text.split('\n').map((line, idx) => (
                                    <div key={idx} className='df-msg__line'>{line || '\u00a0'}</div>
                                ))}
                                {message.tool && (
                                    <div className='df-tool'>
                                        <div className='df-tool__head'>
                                            <span className='df-tool__name'>{message.tool.name}</span>
                                            <span className='df-tool__target'>{message.tool.target}</span>
                                        </div>
                                        <div className='df-tool__result'>{message.tool.result}</div>
                                    </div>
                                )}
                            </div>
                            <div className='df-msg__time'>{message.time}</div>
                        </div>
                    </div>
                ))}

                {typing && (
                    <div className='df-msg df-msg--assistant'>
                        <div className='df-msg__avatar'><IconSparkles size={14} /></div>
                        <div className='df-msg__body'>
                            <div className='df-msg__bubble df-msg__bubble--typing'>
                                <span className='df-typing-dot' /><span className='df-typing-dot' /><span className='df-typing-dot' />
                            </div>
                        </div>
                    </div>
                )}
            </div>

            <div className='df-chat__quick'>
                {QUICK_PROMPTS.map(prompt => (
                    <button key={prompt} className='df-chip df-chip--action' onClick={() => send(prompt)}>{prompt}</button>
                ))}
            </div>

            <div className='df-chat__composer'>
                <textarea
                    className='df-chat__input'
                    placeholder='描述你要改的脚本 / 要查的口径…（Enter 发送，Shift+Enter 换行）'
                    value={input}
                    rows={3}
                    onChange={e => setInput(e.target.value)}
                    onKeyDown={e => {
                        if (e.key === 'Enter' && !e.shiftKey) {
                            e.preventDefault();
                            send(input);
                        }
                    }}
                />
                <div className='df-chat__composer-bar'>
                    <span className='df-chat__hint'>模拟后端 · 不会真的修改文件</span>
                    <button
                        className='df-btn df-btn--primary df-btn--send'
                        disabled={!input.trim() || typing}
                        onClick={() => send(input)}
                    >
                        <IconSend size={14} />发送
                    </button>
                </div>
            </div>
        </div>
    );
};
