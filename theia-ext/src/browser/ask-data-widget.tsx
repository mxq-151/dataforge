import * as React from '@theia/core/shared/react';
import { injectable, postConstruct } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { codicon } from '@theia/core/lib/browser/widgets/widget';
import { DataforgeModuleHost } from './dataforge-module-host';
import { DataSourceProvider, useDataSourceCache } from './dataforge/contexts/DataSourceContext';
import { useAuth } from './dataforge/contexts/AuthContext';
import { buildAskDataBaseDir, createDeSessionService } from './dataforge/agent/data-explore-session';
import { useAgentExploreClient } from './dataforge/agent/useAgentExploreClient';
import AskDataView from './dataforge/views/ask-data/AskDataView';
import { dataExploreService } from './dataforge/services/data-explore-service';
import type { AgentUiConfig } from './dataforge/types/agent-backend';
import { readAgentConfig } from './dataforge/services/agent-config';
import { getPlatformDefaultWorkspace } from './dataforge/utils/workspacePath';

type Phase =
  | { kind: 'starting' }
  | { kind: 'ready'; config: AgentUiConfig; deBaseDir: string | null }
  | { kind: 'error'; message: string };

/**
 * 智能问数模块（Theia 主区 widget）。
 *
 * 左侧智能体对话（data-agent + analysis profile），右侧问数结果看板：
 * 用户在右侧顶部选择数据源，智能体自主决定每个结果的展示方式（表格/图表/KPI）与布局。
 * 启动失败时展示后端返回的真实错误，不渲染模拟数据。
 */
@injectable()
export class AskDataWidget extends ReactWidget {
  static readonly ID = 'dataforge.widget.ask-data.view';

  constructor() {
    super();
    this.id = AskDataWidget.ID;
    this.title.label = '智能问数';
    this.title.caption = '智能问数 · 对话式问数看板';
    this.title.iconClass = codicon('dashboard');
    this.title.closable = false;
    this.addClass('df-widget');
    this.addClass('df-widget--ask-data');
  }

  @postConstruct()
  protected init(): void {
    this.update();
  }

  protected render(): React.ReactNode {
    return (
      <DataforgeModuleHost>
        <AskDataHost />
      </DataforgeModuleHost>
    );
  }
}

const AskDataHost: React.FC = () => {
  const { user } = useAuth();
  const [phase, setPhase] = React.useState<Phase>({ kind: 'starting' });
  const [attempt, setAttempt] = React.useState(0);

  React.useEffect(() => {
    let alive = true;
    setPhase({ kind: 'starting' });
    void (async () => {
      try {
        // 基础目录根为 $HOME/.dataforge（其下为 <username>/ask-data/）
        const base = await getPlatformDefaultWorkspace();
        if (!alive) {
          return;
        }
        setPhase({
          kind: 'ready',
          config: readAgentConfig(),
          deBaseDir: buildAskDataBaseDir(base, user?.username)
        });
      } catch (error) {
        if (!alive) {
          return;
        }
        setPhase({ kind: 'error', message: error instanceof Error ? error.message : String(error) });
      }
    })();
    return () => {
      alive = false;
    };
  }, [attempt, user?.username]);

  if (phase.kind === 'starting') {
    return (
      <div className="df-placeholder">
        <div className="df-placeholder__title">正在连接智能问数助手</div>
        <div className="df-placeholder__desc">读取应用内 LLM 配置并启动 dsh 服务（首次启动约 2-5 秒）…</div>
      </div>
    );
  }
  if (phase.kind === 'error') {
    return (
      <div className="df-placeholder">
        <div className="df-placeholder__title">Agent 服务启动失败</div>
        <div className="df-placeholder__desc" style={{ whiteSpace: 'pre-wrap', textAlign: 'left' }}>
          {phase.message}
        </div>
        <button className="df-btn df-btn--primary" onClick={() => setAttempt(value => value + 1)}>
          重试
        </button>
      </div>
    );
  }

  return (
    <DataSourceProvider>
      <AskDataSlot config={phase.config} deBaseDir={phase.deBaseDir} username={user?.username} />
    </DataSourceProvider>
  );
};

const AskDataSlot: React.FC<{ config: AgentUiConfig; deBaseDir: string | null; username?: string }> = ({
  config,
  deBaseDir,
  username
}) => {
  const service = React.useMemo(
    () => createDeSessionService(deBaseDir, username ?? 'user'),
    [deBaseDir, username]
  );
  // 数据源选择框是唯一状态源：每次 prompt 透传到 dsh 会话上下文，data-agent 工具只认这一份选中项。
  const { dataSources } = useDataSourceCache();
  const [selectedDataSourceId, setSelectedDataSourceId] = React.useState<number | null>(null);
  const datasource = React.useMemo(() => {
    const selected = dataSources.find(item => item.id === selectedDataSourceId);
    if (!selected) return undefined;
    return {
      id: selected.id,
      name: selected.datasourceName,
      engineType: dataExploreService.resolveEngineType(selected.datasourceType)
    };
  }, [dataSources, selectedDataSourceId]);
  const chatBackend = useAgentExploreClient({
    config,
    deBaseDir,
    username,
    service,
    surface: 'ask-data',
    ...(datasource ? { datasource } : {})
  });

  if (chatBackend.starting && !chatBackend.connected) {
    return (
      <div className="df-placeholder">
        <div className="df-placeholder__title">正在连接智能问数助手</div>
        <div className="df-placeholder__desc">通过统一 Agent 网关启动 dsh 引擎（首次约 2-5 秒）…</div>
      </div>
    );
  }
  if (chatBackend.error && !chatBackend.connected) {
    return (
      <div className="df-placeholder">
        <div className="df-placeholder__title">智能问数引擎启动失败</div>
        <div className="df-placeholder__desc" style={{ whiteSpace: 'pre-wrap', textAlign: 'left' }}>
          {chatBackend.error}
        </div>
        <button className="df-btn df-btn--primary" onClick={() => void chatBackend.start()}>
          重试
        </button>
      </div>
    );
  }

  return (
    <AskDataView
      chatBackend={chatBackend}
      llmModels={config.llmModels}
      selectedDataSourceId={selectedDataSourceId}
      onDataSourceChange={setSelectedDataSourceId}
    />
  );
};
