import * as React from '@theia/core/shared/react';
import { injectable, postConstruct } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { codicon } from '@theia/core/lib/browser/widgets/widget';
import { DataforgeModuleHost } from './dataforge-module-host';
import { DataSourceProvider } from './dataforge/contexts/DataSourceContext';
import { useAuth } from './dataforge/contexts/AuthContext';
import { OpencodeBackendProvider } from './dataforge/hooks/opencode/useOpencodeBackend';
import { OpencodeClientProvider, useOpencodeClient } from './dataforge/hooks/opencode/useOpencodeClient';
import { buildDeBaseDir, createDeSessionService } from './dataforge/hooks/opencode/dataExploreSessionService';
import DataExploreView from './dataforge/views/data-explore/DataExploreView';
import type { OpenCodeConfig } from './dataforge/types/opencode-backend';
import { ensureOpencodeStarted, readAgentConfig } from './dataforge/services/opencodeLifecycle';
import { getPlatformDefaultWorkspace } from './dataforge/utils/workspacePath';

type Phase =
    | { kind: 'starting' }
    | { kind: 'ready'; config: OpenCodeConfig; deBaseDir: string | null }
    | { kind: 'error'; message: string };

/**
 * 数据探索模块（Theia 主区 widget）。
 *
 * 复用原项目的真实聊天栈：OpencodeBackendProvider（真实 sidecar）+
 * OpencodeClientProvider（按 individual 目录隔离会话）+ DataExploreView（AIPanel + SQL 编辑器）。
 * 启动失败时展示后端返回的真实错误，不渲染模拟数据。
 */
@injectable()
export class DataExploreWidget extends ReactWidget {

    static readonly ID = 'dataforge.widget.data-explore.view';

    constructor() {
        super();
        this.id = DataExploreWidget.ID;
        this.title.label = '数据探索';
        this.title.caption = '数据探索 · 自然语言取数';
        this.title.iconClass = codicon('database');
        this.title.closable = false;
        this.addClass('df-widget');
        this.addClass('df-widget--data-explore');
    }

    @postConstruct()
    protected init(): void {
        this.update();
    }

    protected render(): React.ReactNode {
        return (
            <DataforgeModuleHost>
                <DataExploreHost />
            </DataforgeModuleHost>
        );
    }
}

const DataExploreHost: React.FC = () => {
    const { user } = useAuth();
    const [phase, setPhase] = React.useState<Phase>({ kind: 'starting' });
    const [attempt, setAttempt] = React.useState(0);

    React.useEffect(() => {
        let alive = true;
        setPhase({ kind: 'starting' });
        ensureOpencodeStarted()
            .then(async () => {
                if (!alive) {
                    return;
                }
                // 基础目录根为 $HOME/.dataforge（其下为 <username>/individual/<timestamp>/）
                const base = await getPlatformDefaultWorkspace();
                if (!alive) {
                    return;
                }
                setPhase({
                    kind: 'ready',
                    config: readAgentConfig(),
                    deBaseDir: buildDeBaseDir(base, user?.username),
                });
            })
            .catch(error => {
                if (!alive) {
                    return;
                }
                setPhase({ kind: 'error', message: error instanceof Error ? error.message : String(error) });
            });
        return () => {
            alive = false;
        };
    }, [attempt, user?.username]);

    if (phase.kind === 'starting') {
        return (
            <div className='df-placeholder'>
                <div className='df-placeholder__title'>正在连接数据探索助手</div>
                <div className='df-placeholder__desc'>读取应用内 LLM 配置并启动 opencode 服务…</div>
            </div>
        );
    }
    if (phase.kind === 'error') {
        return (
            <div className='df-placeholder'>
                <div className='df-placeholder__title'>opencode 启动失败</div>
                <div className='df-placeholder__desc' style={{ whiteSpace: 'pre-wrap', textAlign: 'left' }}>{phase.message}</div>
                <button className='df-btn df-btn--primary' onClick={() => setAttempt(value => value + 1)}>重试</button>
            </div>
        );
    }

    return (
        <DataSourceProvider>
            <OpencodeBackendProvider options={{
                serverUrl: phase.config.opencodeServerUrl,
                permissionMode: phase.config.permissionMode,
                config: phase.config,
            }}>
                <OpencodeClientProvider
                    config={phase.config}
                    username={user?.username}
                    moduleId='data-explore'
                    projectId='__data_explore__'
                    directory={phase.deBaseDir}
                    dataExploreService={createDeSessionService(phase.deBaseDir, user?.username ?? 'user')}
                >
                    <DataExploreSlot config={phase.config} deBaseDir={phase.deBaseDir} />
                </OpencodeClientProvider>
            </OpencodeBackendProvider>
        </DataSourceProvider>
    );
};

const DataExploreSlot: React.FC<{ config: OpenCodeConfig; deBaseDir: string | null }> = ({ config, deBaseDir }) => {
    const chatBackend = useOpencodeClient();
    const startRef = React.useRef(chatBackend.start);
    startRef.current = chatBackend.start;

    // 进入数据探索时自动建立连接（原 App.tsx 的 DataExploreClientSlot 逻辑）
    React.useEffect(() => {
        if (!chatBackend.connected && !chatBackend.starting) {
            startRef.current().catch(error => {
                console.error('[DataExploreWidget] 连接 opencode 失败:', error);
            });
        }
    }, [chatBackend.connected, chatBackend.starting]);

    return (
        <DataExploreView
            chatBackend={chatBackend}
            llmModels={config.llmModels}
            baseWorkspace={deBaseDir ?? undefined}
        />
    );
};
