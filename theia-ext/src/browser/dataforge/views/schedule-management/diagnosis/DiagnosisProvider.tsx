/**
 * 任务日志右键诊断的浮层。
 *
 * 交互形态：日志区域右键 → 选「性能分析 / 错误分析」→ 弹出悬浮对话框。
 * 浮层内不另写会话渲染，直接复用 AIPanel，并给它挂一个独立的
 * OpencodeClientProvider 实例：taskType 固定为 AGENTKIT_DIAG，打开时
 * 自动连接、新建诊断会话并把构造好的提示词发出去。
 *
 * 关闭浮层只卸载本 Provider，不触碰日志页面与任务实例状态；重复打开时
 * 用递增的 seq 作为 key 重建 Provider，因此每次都是新的诊断会话。
 */

import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import type { OpenCodeConfig } from '../../../types/opencode-backend';
import type { DSTaskInstance } from '../../../types/dolphinscheduler';
import { OpencodeClientProvider, useOpencodeClient } from '../../../hooks/opencode/useOpencodeClient';
import { AGENTKIT_TASK_IDS } from '../../../hooks/opencode/agentKitTasks';
import { ensureOpencodeStarted } from '../../../services/opencodeLifecycle';
import AIPanel from '../../../components/ai/AIPanel';
import { buildDiagnosisPrompt, DIAGNOSIS_MODE_LABEL, type ApplicationIdSource, type DiagnosisMode } from './taskDiagnosis';
import './diagnosis.css';

/** 浮层专用模块标识：非 data-explore 即走开发助手的固定目录策略。 */
export const SCHEDULE_DIAGNOSIS_MODULE_ID = 'schedule-diagnosis';

export interface DiagnosisRequest {
  task: DSTaskInstance;
  mode: DiagnosisMode;
  /** 有则作为强引用；没有时走 DS taskInstanceId */
  applicationId?: string;
  applicationIdSource?: ApplicationIdSource;
  /** 日志正文行数，用于在提示词里交代当前查看范围 */
  logLineCount: number;
}

interface DiagnosisLauncher {
  /** AI 服务配置是否就绪（未就绪时菜单项置灰） */
  available: boolean;
  open: (request: DiagnosisRequest) => void;
}

const DiagnosisLauncherContext = createContext<DiagnosisLauncher | null>(null);

/** 日志右键菜单读取该上下文发起诊断；不在 Provider 内时返回 null（不弹菜单）。 */
export function useDiagnosisLauncher(): DiagnosisLauncher | null {
  return useContext(DiagnosisLauncherContext);
}

export interface DiagnosisProviderProps {
  config?: OpenCodeConfig;
  username?: string;
  /** 诊断会话的工作目录（报告会落在其 {服务类型}/{作业标识}/ 子目录下） */
  workspaceDir?: string;
  children: React.ReactNode;
}

export function DiagnosisProvider({ config, username, workspaceDir, children }: DiagnosisProviderProps) {
  const [request, setRequest] = useState<{ seq: number; data: DiagnosisRequest } | null>(null);
  const seqRef = useRef(0);

  const open = useCallback(
    (data: DiagnosisRequest) => {
      if (!config) return;
      seqRef.current += 1;
      setRequest({ seq: seqRef.current, data });
    },
    [config]
  );

  const close = useCallback(() => setRequest(null), []);

  const launcher = useMemo<DiagnosisLauncher>(
    () => ({
      available: Boolean(config),
      open
    }),
    [config, open]
  );

  // Esc 关闭浮层，避免只能点关闭按钮
  useEffect(() => {
    if (!request) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [request, close]);

  return (
    <DiagnosisLauncherContext.Provider value={launcher}>
      {children}
      {request &&
        config &&
        createPortal(
          <div className="diag-overlay" role="dialog" aria-label={`任务智能诊断 - ${DIAGNOSIS_MODE_LABEL[request.data.mode]}`}>
            <div className="diag-overlay__panel">
              <div className="diag-overlay__header">
                <span className="diag-overlay__title">任务智能诊断 · {DIAGNOSIS_MODE_LABEL[request.data.mode]}</span>
                <span className="diag-overlay__subtitle" title={request.data.task.name}>
                  {request.data.task.name} ·{' '}
                  {request.data.applicationId ? `applicationId=${request.data.applicationId}` : `taskInstanceId=${request.data.task.id}`}
                </span>
                <button type="button" className="diag-overlay__close" onClick={close} title="关闭诊断浮层" aria-label="关闭诊断浮层">
                  <X size={14} />
                </button>
              </div>
              <div className="diag-overlay__body">
                <DiagnosisBootstrap
                  key={request.seq}
                  config={config}
                  username={username}
                  workspaceDir={workspaceDir}
                  request={request.data}
                />
              </div>
            </div>
          </div>,
          document.body
        )}
    </DiagnosisLauncherContext.Provider>
  );
}

type DiagnosisBootPhase = { kind: 'starting' } | { kind: 'ready' } | { kind: 'error'; message: string };

/**
 * 诊断浮层的 opencode 启动引导。
 *
 * 开发助手 / 数据探索进入模块时都会先调用 ensureOpencodeStarted() 拉起 sidecar；
 * 诊断浮层是从调度管理日志右键直接打开的，若用户此前没进过那两个模块，sidecar
 * 可能尚未运行。此时直接建客户端只会一直等健康检查（最终提示未连接），因此这里
 * 与那两个模块保持一致：先确保服务启动，成功后再挂客户端 Provider。
 */
function DiagnosisBootstrap({
  config,
  username,
  workspaceDir,
  request
}: {
  config: OpenCodeConfig;
  username?: string;
  workspaceDir?: string;
  request: DiagnosisRequest;
}) {
  const [phase, setPhase] = useState<DiagnosisBootPhase>({ kind: 'starting' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let alive = true;
    setPhase({ kind: 'starting' });
    ensureOpencodeStarted(false, username)
      .then(() => {
        if (alive) setPhase({ kind: 'ready' });
      })
      .catch(err => {
        if (!alive) return;
        setPhase({ kind: 'error', message: err instanceof Error ? err.message : String(err) });
      });
    return () => {
      alive = false;
    };
  }, [attempt, username]);

  if (phase.kind === 'starting') {
    return (
      <div className="diag-boot">
        <div className="df-placeholder">
          <div className="df-placeholder__title">正在启动任务智能诊断服务</div>
          <div className="df-placeholder__desc">读取应用内 LLM 配置并启动 opencode 服务…</div>
        </div>
      </div>
    );
  }

  if (phase.kind === 'error') {
    return (
      <div className="diag-boot">
        <div className="df-placeholder">
          <div className="df-placeholder__title">opencode 启动失败</div>
          <div className="df-placeholder__desc" style={{ whiteSpace: 'pre-wrap', textAlign: 'left' }}>
            {phase.message}
          </div>
          <button className="df-btn df-btn--primary" onClick={() => setAttempt(value => value + 1)}>
            重试
          </button>
        </div>
      </div>
    );
  }

  return (
    <OpencodeClientProvider
      config={config}
      username={username}
      moduleId={SCHEDULE_DIAGNOSIS_MODULE_ID}
      projectId={`schedule-diag-${request.task.id}`}
      directory={workspaceDir}
    >
      <DiagnosisSession request={request} llmModels={config.llmModels} />
    </OpencodeClientProvider>
  );
}

/** 自动连接 + 固定任务类型 + 首条提示词发送，其余交互全部复用 AIPanel。 */
function DiagnosisSession({ request, llmModels }: { request: DiagnosisRequest; llmModels?: OpenCodeConfig['llmModels'] }) {
  const backend = useOpencodeClient();

  // start 的引用会随日志刷新变化，用 ref 持有最新值，避免 effect 反复触发
  const startRef = useRef(backend.start);
  startRef.current = backend.start;
  const sentRef = useRef(false);

  const prompt = useMemo(
    () =>
      buildDiagnosisPrompt({
        mode: request.mode,
        task: request.task,
        applicationId: request.applicationId,
        applicationIdSource: request.applicationIdSource,
        logLineCount: request.logLineCount
      }),
    [request]
  );

  // 打开即连接（与开发助手/数据探索的自动启动保持一致）
  useEffect(() => {
    if (backend.connected || backend.starting) return;
    startRef.current().catch(err => {
      console.error('[schedule-diagnosis] start failed:', err);
    });
  }, [backend.connected, backend.starting]);

  // 连接就绪后先把任务类型切到任务智能诊断，再发送一次提示词。
  // 无会话时 sendMessage 会自动创建会话（即「打开即新建诊断会话」）。
  useEffect(() => {
    if (!backend.connected) return;
    if (backend.taskType !== AGENTKIT_TASK_IDS.DIAG) {
      backend.setTaskType(AGENTKIT_TASK_IDS.DIAG);
      return;
    }
    if (sentRef.current) return;
    sentRef.current = true;
    void backend.sendMessage(prompt);
  }, [backend.connected, backend.taskType, backend.sendMessage, backend.setTaskType, prompt]);

  return (
    <AIPanel
      chatBackend={backend}
      llmModels={llmModels}
      moduleId={SCHEDULE_DIAGNOSIS_MODULE_ID}
      projectId={String(request.task.id)}
      pinnedTaskType={AGENTKIT_TASK_IDS.DIAG}
      embedded
    />
  );
}
