import * as React from '@theia/core/shared/react';
import AIPanel from './dataforge/components/ai/AIPanel';
import { useAuth } from './dataforge/contexts/AuthContext';
import { readAgentConfig } from './dataforge/services/opencodeLifecycle';
import { DEFAULT_TASK_TYPE_BY_MODULE, DEV_ASSISTANT_MODULE_ID } from './dataforge/hooks/opencode/client/types';
import { useAgentChatClient } from './dataforge/agent/useAgentChatClient';
import type { OpenCodeConfig } from './dataforge/types/opencode-backend';
import type { LogEntry } from './mock-data';
import type { ProjectInfo } from './dataforge/types/project';

export interface AgentChatHostProps {
  project: ProjectInfo;
  /**
   * 对话固定工作目录（项目工作区根目录）。
   *
   * 与文件浏览器的「当前浏览位置」无关：在左侧文件浏览器里点开/收起目录、进入子目录，
   * 都不会改变对话的 cwd，也不会中断正在进行的会话。会话是目录作用域的，
   * 一旦切目录就会中断当前会话并清空消息，因此这里必须用稳定的项目根目录。
   */
  workingDirectory: string;
  onLog: (entry: LogEntry) => void;
  onOpenFile?: (path: string) => void;
}

function nowTime(): string {
  return new Date().toLocaleTimeString('zh-CN', { hour12: false });
}

/**
 * 真实对话宿主（P4：开发助手已切到归一化 Agent 网关）。
 *
 * 不再启动/连接 opencode sidecar：引擎启动、切换、会话与流式事件统一由
 * 后端 4098 网关负责（见 src/node/agent）。这里只负责把视图模型交给 AIPanel。
 */
export const AgentChatHost: React.FC<AgentChatHostProps> = ({ project, workingDirectory, onLog, onOpenFile }) => {
  const [attempt, setAttempt] = React.useState(0);
  const { user } = useAuth();
  const config = React.useMemo<OpenCodeConfig>(() => readAgentConfig(), []);

  return (
    <AgentChatPanel
      key={`${project.id}:${attempt}`}
      config={config}
      project={project}
      workingDirectory={workingDirectory}
      onLog={onLog}
      onOpenFile={onOpenFile}
      onRetry={() => setAttempt(value => value + 1)}
    />
  );
};

const AgentChatPanel: React.FC<{
  config: OpenCodeConfig;
  project: ProjectInfo;
  workingDirectory: string;
  onLog: (entry: LogEntry) => void;
  onOpenFile?: (path: string) => void;
  onRetry: () => void;
}> = ({ config, project, workingDirectory, onLog, onOpenFile, onRetry }) => {
  const chatBackend = useAgentChatClient({
    config,
    moduleId: DEV_ASSISTANT_MODULE_ID,
    projectId: project.code,
    directory: workingDirectory,
    defaultTaskType: DEFAULT_TASK_TYPE_BY_MODULE[DEV_ASSISTANT_MODULE_ID]
  });
  const forwardedRef = React.useRef(0);

  // 把客户端运行日志转发到底部「执行结果」面板，便于排查真实错误
  React.useEffect(() => {
    const logs = chatBackend.logs;
    if (logs.length < forwardedRef.current) {
      forwardedRef.current = 0;
    }
    for (const entry of logs.slice(forwardedRef.current)) {
      const level: LogEntry['level'] =
        entry.level === 'error' ? 'ERROR' : entry.level === 'warn' ? 'WARN' : 'INFO';
      onLog({ time: nowTime(), level, text: entry.text });
    }
    forwardedRef.current = logs.length;
  }, [chatBackend.logs, onLog]);

  if (chatBackend.starting && !chatBackend.connected) {
    return (
      <div className="df-chat df-chat--idle">
        <div className="df-placeholder">
          <div className="df-placeholder__title">正在连接开发助手</div>
          <div className="df-placeholder__desc">读取应用内 LLM 配置并启动对话引擎（首次启动约 2-5 秒）…</div>
        </div>
      </div>
    );
  }

  if (chatBackend.error && !chatBackend.connected) {
    return (
      <div className="df-chat df-chat--idle">
        <div className="df-placeholder">
          <div className="df-placeholder__title">对话引擎启动失败</div>
          <div className="df-placeholder__desc" style={{ whiteSpace: 'pre-wrap', textAlign: 'left' }}>
            {chatBackend.error}
          </div>
          <button className="df-btn df-btn--primary" onClick={onRetry}>
            重试
          </button>
        </div>
      </div>
    );
  }

  return (
    <AIPanel
      chatBackend={chatBackend}
      llmModels={config.llmModels}
      moduleId={DEV_ASSISTANT_MODULE_ID}
      projectId={project.code}
      embedded
      onOpenFile={onOpenFile}
    />
  );
};
