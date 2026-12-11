import * as React from '@theia/core/shared/react';
import { injectable, postConstruct } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { codicon } from '@theia/core/lib/browser/widgets/widget';
import { DataforgeModuleHost } from './dataforge-module-host';
import { DataSourceProvider, useDataSourceCache } from './dataforge/contexts/DataSourceContext';
import { useAuth } from './dataforge/contexts/AuthContext';
import { buildDeBaseDir, createDeSessionService } from './dataforge/agent/data-explore-session';
import { useAgentExploreClient } from './dataforge/agent/useAgentExploreClient';
import DataExploreView from './dataforge/views/data-explore/DataExploreView';
import { dataExploreService } from './dataforge/services/data-explore-service';
import type { AgentUiConfig } from './dataforge/types/agent-backend';
import { readAgentConfig } from './dataforge/services/agent-config';
import { getPlatformDefaultWorkspace } from './dataforge/utils/workspacePath';

type Phase =
  { kind: 'starting' } | { kind: 'ready'; config: AgentUiConfig; deBaseDir: string | null } | { kind: 'error'; message: string };

/**
 * 数据探索模块（Theia 主区 widget）。
 *
 * 复用归一化 Agent 网关 + DataExploreView（AIPanel + SQL 编辑器）。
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
    void (async () => {
      try {
        // 基础目录根为 $HOME/.dataforge（其下为 <username>/individual/<timestamp>/）
        const base = await getPlatformDefaultWorkspace();
        if (!alive) {
          return;
        }
        setPhase({
          kind: 'ready',
          config: readAgentConfig(),
          deBaseDir: buildDeBaseDir(base, user?.username)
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
        <div className="df-placeholder__title">正在连接数据探索助手</div>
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
      <DataExploreSlot config={phase.config} deBaseDir={phase.deBaseDir} username={user?.username} />
    </DataSourceProvider>
  );
};

const DataExploreSlot: React.FC<{ config: AgentUiConfig; deBaseDir: string | null; username?: string }> = ({
  config,
  deBaseDir,
  username
}) => {
  const service = React.useMemo(
    () => createDeSessionService(deBaseDir, username ?? 'user'),
    [deBaseDir, username]
  );
  // 数据源选择框是唯一状态源：编辑器执行/校验与 data-agent 工具都用这一份选中项。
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
    ...(datasource ? { datasource } : {})
  });

  if (chatBackend.starting && !chatBackend.connected) {
    return (
      <div className="df-placeholder">
        <div className="df-placeholder__title">正在连接数据探索助手</div>
        <div className="df-placeholder__desc">通过统一 Agent 网关启动 dsh 引擎（首次约 2-5 秒）…</div>
      </div>
    );
  }
  if (chatBackend.error && !chatBackend.connected) {
    return (
      <div className="df-placeholder">
        <div className="df-placeholder__title">数据探索引擎启动失败</div>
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
    <DataExploreView
      chatBackend={chatBackend}
      llmModels={config.llmModels}
      baseWorkspace={deBaseDir ?? undefined}
      selectedDataSourceId={selectedDataSourceId}
      onDataSourceChange={setSelectedDataSourceId}
    />
  );
};
