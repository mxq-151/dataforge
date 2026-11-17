import * as React from '@theia/core/shared/react';
import { LogEntry, ProjectInfo } from '../mock-data';
import { OutputTaskState } from '../dataforge-service';
import { IconCheck, IconClose, IconDot, IconTerminal } from '../icons';

export interface OutputViewProps {
    project: ProjectInfo | undefined;
    logs: LogEntry[];
    /** 当前（或最近一次）运行的任务：编译等长耗时动作的实时输出 */
    task?: OutputTaskState;
    onClear: () => void;
}

const LEVEL_CLASS: Record<LogEntry['level'], string> = {
    INFO: 'df-log__level--info',
    WARN: 'df-log__level--warn',
    ERROR: 'df-log__level--error',
    OK: 'df-log__level--ok'
};

const statusText = (task: OutputTaskState | undefined): string => {
    if (!task) {
        return '就绪';
    }
    if (task.status === 'running') {
        return '编译中…';
    }
    return task.status === 'success' ? '编译成功' : '编译失败';
};

/** 输出滚动条是否贴底（贴底时才跟随新输出，用户上翻查看时不抢位置） */
const isNearBottom = (el: HTMLElement): boolean => el.scrollHeight - el.scrollTop - el.clientHeight < 40;

export const OutputView: React.FC<OutputViewProps> = ({ project, logs, task, onClear }) => {
    const bodyRef = React.useRef<HTMLDivElement>(null);
    const stickBody = React.useRef(true);
    const [now, setNow] = React.useState(() => Date.now());

    // 运行中：每秒刷新耗时
    React.useEffect(() => {
        if (task?.status !== 'running') {
            return;
        }
        const timer = window.setInterval(() => setNow(Date.now()), 1000);
        return () => window.clearInterval(timer);
    }, [task?.status]);

    // 日志 / 编译输出增长时贴底滚动；用户上翻查看时不再抢滚动位置
    React.useEffect(() => {
        const body = bodyRef.current;
        if (body && stickBody.current) {
            body.scrollTop = body.scrollHeight;
        }
    }, [logs, task?.output]);

    const elapsed = task ? Math.max(0, Math.round(((task.finishedAt ?? now) - task.startedAt) / 1000)) : 0;
    const dotClass = !task || task.status === 'success'
        ? 'df-dot--ok'
        : task.status === 'running' ? 'df-dot--warn' : 'df-dot--error';
    const outputLines = task?.output ? task.output.split('\n').length : 0;

    return (
        <div className='df-output'>
            <div className='df-output__toolbar'>
                <span className='df-output__title'><IconTerminal size={13} />执行结果</span>
                <span className='df-output__status'>
                    <IconDot size={6} className={dotClass} />
                    {task ? `${task.title} · ${statusText(task)}` : project ? `${project.code} · 任务已完成` : '等待任务'}
                </span>
                <span className='df-output__spacer' />
                <button className='df-icon-btn' title='清空输出' onClick={onClear}><IconClose size={13} /></button>
            </div>

            <div
                className='df-output__body'
                ref={bodyRef}
                onScroll={() => {
                    const body = bodyRef.current;
                    if (body) {
                        stickBody.current = isNearBottom(body);
                    }
                }}
            >
                {logs.length === 0 && !task && (
                    <div className='df-output__empty'>暂无输出。编译程序或发送消息给开发助手后，输出会显示在这里。</div>
                )}
                {logs.map((log, idx) => (
                    <div key={idx} className='df-log'>
                        <span className='df-log__time'>{log.time}</span>
                        <span className={`df-log__level ${LEVEL_CLASS[log.level]}`}>{log.level}</span>
                        <span className='df-log__text'>{log.text}</span>
                    </div>
                ))}

                {/* 当前任务：编译过程实时输出（不走弹窗） */}
                {task && (
                    <div className={`df-output__task df-output__task--${task.status}`}>
                        <div className='df-output__task-head'>
                            <span className='df-output__task-title'>{task.title}</span>
                            <span className={`df-output__task-state df-output__task-state--${task.status}`}>
                                {task.status === 'running'
                                    ? <><span className='df-output__pulse' />编译中 · {elapsed}s</>
                                    : task.status === 'success'
                                        ? <><IconCheck size={12} />编译成功 · {elapsed}s</>
                                        : <><IconClose size={12} />编译失败 · {elapsed}s</>}
                            </span>
                            {task.detail && <span className='df-output__task-detail' title={task.detail}>{task.detail}</span>}
                        </div>
                        <pre className='df-output__task-log'>
                            {task.output || (task.status === 'running' ? '正在启动编译…' : (task.detail || '(无输出)'))}
                        </pre>
                    </div>
                )}
            </div>

            <div className='df-output__footer'>
                <span>{statusText(task)}</span>
                {task && <span>耗时 {elapsed}s</span>}
                <span>{logs.length} 行日志{task ? ` · ${outputLines} 行编译输出` : ''}</span>
            </div>
        </div>
    );
};
