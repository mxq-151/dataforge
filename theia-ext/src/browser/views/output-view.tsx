import * as React from '@theia/core/shared/react';
import { LogEntry, ProjectInfo } from '../mock-data';
import { IconCheck, IconClose, IconDot, IconTerminal } from '../icons';

export interface OutputViewProps {
    project: ProjectInfo | undefined;
    logs: LogEntry[];
    onClear: () => void;
}

const LEVEL_CLASS: Record<LogEntry['level'], string> = {
    INFO: 'df-log__level--info',
    WARN: 'df-log__level--warn',
    ERROR: 'df-log__level--error',
    OK: 'df-log__level--ok'
};

export const OutputView: React.FC<OutputViewProps> = ({ project, logs, onClear }) => {
    const bodyRef = React.useRef<HTMLDivElement>(null);

    React.useEffect(() => {
        const el = bodyRef.current;
        if (el) {
            el.scrollTop = el.scrollHeight;
        }
    }, [logs]);

    return (
        <div className='df-output'>
            <div className='df-output__toolbar'>
                <span className='df-output__title'><IconTerminal size={13} />执行结果</span>
                <span className='df-output__status'>
                    <IconDot size={6} className='df-dot--ok' />
                    {project ? `${project.code} · 任务已完成` : '等待任务'}
                </span>
                <span className='df-output__spacer' />
                <button className='df-icon-btn' title='清空输出' onClick={onClear}><IconClose size={13} /></button>
            </div>

            <div className='df-output__body' ref={bodyRef}>
                {logs.length === 0 && (
                    <div className='df-output__empty'>暂无输出。发送一条消息给开发助手即可看到模拟运行日志。</div>
                )}
                {logs.map((log, idx) => (
                    <div key={idx} className='df-log'>
                        <span className='df-log__time'>{log.time}</span>
                        <span className={`df-log__level ${LEVEL_CLASS[log.level]}`}>{log.level}</span>
                        <span className='df-log__text'>{log.text}</span>
                    </div>
                ))}
            </div>

            <div className='df-output__footer'>
                <span><IconCheck size={12} /> exit code 0</span>
                <span>耗时 21.4s</span>
                <span>{logs.length} 行输出</span>
            </div>
        </div>
    );
};
