import * as React from '@theia/core/shared/react';
import { OpencodeBackendProvider } from './dataforge/hooks/opencode/useOpencodeBackend';
import { OpencodeClientProvider, useOpencodeClient } from './dataforge/hooks/opencode/useOpencodeClient';
import AIPanel from './dataforge/components/ai/AIPanel';
import { useAuth } from './dataforge/contexts/AuthContext';
import {
    ensureOpencodeStarted,
    readAgentConfig,
} from './dataforge/services/opencodeLifecycle';
import type { OpenCodeConfig } from './dataforge/types/opencode-backend';
import type { LogEntry, ProjectInfo } from './mock-data';

export interface AgentChatHostProps {
    project: ProjectInfo;
    /** 文件浏览器当前工作目录（开发助手 cwd 跟随它变化） */
    workspaceRoot: string;
    onLog: (entry: LogEntry) => void;
    onOpenFile?: (path: string) => void;
}

type Phase =
    | { kind: 'starting' }
    | { kind: 'ready'; config: OpenCodeConfig; model?: string }
    | { kind: 'error'; message: string };

function nowTime(): string {
    return new Date().toLocaleTimeString('zh-CN', { hour12: false });
}

/**
 * 真实 opencode 对话宿主。
 *
 * 先用应用内 LLM 配置确保 sidecar 就绪（失败时显示后端返回的真实原因，不回落模拟数据），
 * 再挂上 opencode 的 Provider 栈渲染原项目的 AIPanel（会话/流式/工具/权限均走真实后端）。
 */
export const AgentChatHost: React.FC<AgentChatHostProps> = ({ project, workspaceRoot, onLog, onOpenFile }) => {
    const [phase, setPhase] = React.useState<Phase>({ kind: 'starting' });
    const [attempt, setAttempt] = React.useState(0);
    const { user } = useAuth();

    // 目录切换时给出明确说明：旧会话已在旧目录结束，新消息在新目录建会话
    const previousRoot = React.useRef(workspaceRoot);
    React.useEffect(() => {
        if (previousRoot.current === workspaceRoot) {
            return;
        }
        const from = previousRoot.current;
        previousRoot.current = workspaceRoot;
        onLog({
            time: nowTime(),
            level: 'WARN',
            text: `[agent] 工作目录已切换：${from} → ${workspaceRoot}；旧目录会话已结束，新消息将在新目录创建会话`
        });
    }, [workspaceRoot, onLog]);

    React.useEffect(() => {
        let alive = true;
        setPhase({ kind: 'starting' });
        onLog({ time: nowTime(), level: 'INFO', text: '[agent] 正在使用应用内 LLM 配置启动 opencode…' });
        ensureOpencodeStarted()
            .then(status => {
                if (!alive) {
                    return;
                }
                const config = readAgentConfig();
                setPhase({ kind: 'ready', config, model: status.model });
                onLog({
                    time: nowTime(),
                    level: 'OK',
                    text: `[agent] opencode 就绪：${status.url} · model=${status.model ?? '(服务端默认)'} · cwd=${workspaceRoot}`
                });
            })
            .catch(error => {
                if (!alive) {
                    return;
                }
                const message = error instanceof Error ? error.message : String(error);
                setPhase({ kind: 'error', message });
                onLog({ time: nowTime(), level: 'ERROR', text: `[agent] opencode 启动失败：${message}` });
            });
        return () => {
            alive = false;
        };
    }, [attempt, project.id, onLog]);

    if (phase.kind === 'starting') {
        return (
            <div className='df-chat df-chat--idle'>
                <div className='df-placeholder'>
                    <div className='df-placeholder__title'>正在连接开发助手</div>
                    <div className='df-placeholder__desc'>读取应用内 LLM 配置并启动 opencode 服务…</div>
                </div>
            </div>
        );
    }

    if (phase.kind === 'error') {
        return (
            <div className='df-chat df-chat--idle'>
                <div className='df-placeholder'>
                    <div className='df-placeholder__title'>opencode 启动失败</div>
                    <div className='df-placeholder__desc' style={{ whiteSpace: 'pre-wrap', textAlign: 'left' }}>
                        {phase.message}
                    </div>
                    <button className='df-btn df-btn--primary' onClick={() => setAttempt(value => value + 1)}>
                        重试
                    </button>
                </div>
            </div>
        );
    }

    return (
        <OpencodeBackendProvider options={{
            serverUrl: phase.config.opencodeServerUrl,
            permissionMode: phase.config.permissionMode,
            config: phase.config,
        }}>
            <OpencodeClientProvider
                config={phase.config}
                username={user?.username}
                moduleId='dev-assistant'
                projectId={project.code}
                directory={workspaceRoot}
            >
                <AgentPanelBridge
                    config={phase.config}
                    project={project}
                    onLog={onLog}
                    onOpenFile={onOpenFile}
                />
            </OpencodeClientProvider>
        </OpencodeBackendProvider>
    );
};

const AgentPanelBridge: React.FC<{
    config: OpenCodeConfig;
    project: ProjectInfo;
    onLog: (entry: LogEntry) => void;
    onOpenFile?: (path: string) => void;
}> = ({ config, project, onLog, onOpenFile }) => {
    const chatBackend = useOpencodeClient();
    const forwardedRef = React.useRef(0);
    const startRef = React.useRef(chatBackend.start);
    startRef.current = chatBackend.start;

    // 首次显示时自动建立到真实 sidecar 的连接（原 App.tsx 的 DevAssistantClientSlot 逻辑）
    React.useEffect(() => {
        if (!chatBackend.connected && !chatBackend.starting) {
            startRef.current().catch(error => {
                console.error('[AgentChatHost] 连接 opencode 失败:', error);
            });
        }
    }, [chatBackend.connected, chatBackend.starting]);

    // 把 opencode 客户端的运行日志转发到底部「执行结果」面板，便于排查真实错误
    React.useEffect(() => {
        const logs = chatBackend.logs;
        if (logs.length < forwardedRef.current) {
            forwardedRef.current = 0;
        }
        for (const entry of logs.slice(forwardedRef.current)) {
            const level: LogEntry['level'] = entry.level === 'error' ? 'ERROR' : entry.level === 'warn' ? 'WARN' : 'INFO';
            onLog({ time: nowTime(), level, text: entry.text });
        }
        forwardedRef.current = logs.length;
    }, [chatBackend.logs, onLog]);

    return (
        <AIPanel
            chatBackend={chatBackend}
            llmModels={config.llmModels}
            moduleId='dev-assistant'
            projectId={project.code}
            embedded
            onOpenFile={onOpenFile}
        />
    );
};
