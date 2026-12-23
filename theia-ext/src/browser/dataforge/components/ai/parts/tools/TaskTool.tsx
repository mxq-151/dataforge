/**
 * 子智能体派发过程行。
 *
 * - 主行：创建子智能体 · 角色 · 任务描述；运行中扫光并显示步骤数。
 * - 内层：优先使用本轮已归一化的子工具事件，沿左侧过程线实时展示；
 *   旧版 task 或缺少事件时，回退到读取子会话消息。
 * - 展开：完整 IN/OUT、子会话文本/推理及历史工具。
 */

import React, { useEffect, useMemo, useState } from 'react';
import BasicTool, { GenericTool, ToolIO } from '../BasicTool';
import TextPartDisplay from '../TextPartDisplay';
import ReasoningPartDisplay from '../ReasoningPartDisplay';
import { ToolRegistry } from '../ToolRegistry';
import { renderable } from '../../timeline/projection';
import { usePartsData } from '../PartsDataContext';
import type { ToolProps } from '../ToolRegistry';
import type { MessageEntry, Part, Session, ToolPart } from '../../../../types/agent-backend';
import { agentDisplayName, firstLine } from '../tool-presentation';

function taskSession(
  input: Record<string, unknown>,
  currentSessionID: string | undefined,
  sessions: Session[] | undefined
): string | undefined {
  if (!currentSessionID || !sessions?.length) return undefined;
  const description = firstLine(input.description ?? input.instruction);
  const agentRaw = String(input.subagent_type ?? input.agentId ?? input.agent ?? '');
  return sessions
    .filter(s => s.parentID === currentSessionID && !s.time?.archived)
    .filter(s => (description ? s.title.startsWith(description) : true))
    .filter(s => (agentRaw ? s.title.includes(agentRaw) || s.title.includes(agentDisplayName(agentRaw)) : true))
    .sort((a, b) => (b.time?.created ?? 0) - (a.time?.created ?? 0))[0]?.id;
}

const SUBAGENT_REFRESH_MS = 1500;

function toolState(part: Part): Record<string, any> {
  return ((part as ToolPart).state ?? {}) as Record<string, any>;
}

function childIdentity(part: ToolPart): { dispatchId?: string; childSessionId?: string } {
  const state = toolState(part);
  const metadata = (state.metadata ?? {}) as Record<string, unknown>;
  const dispatchId = [metadata.dispatchId, state.dispatchId, (part as any).dispatchId].find(value => typeof value === 'string');
  const childSessionId = [metadata.childSessionId, metadata.sessionId, state.childSessionId, state.sessionId].find(
    value => typeof value === 'string'
  );
  return {
    dispatchId: dispatchId as string | undefined,
    childSessionId: childSessionId as string | undefined
  };
}

interface SubagentTranscriptProps {
  sessionID: string;
  running: boolean;
  /** 已有实时步骤树时，空的历史消息不再重复占位。 */
  hideEmpty?: boolean;
}

const SubagentTranscript: React.FC<SubagentTranscriptProps> = ({ sessionID, running, hideEmpty = false }) => {
  const { loadSessionMessages } = usePartsData();
  const [entries, setEntries] = useState<MessageEntry[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    const load = async () => {
      try {
        const result = await loadSessionMessages?.(sessionID);
        if (cancelled) return;
        if (result) {
          setEntries(result);
          setFailed(false);
        }
      } catch {
        if (!cancelled) setFailed(true);
      }
    };
    void load();
    if (running) timer = setInterval(() => void load(), SUBAGENT_REFRESH_MS);
    return () => {
      cancelled = true;
      if (timer) clearInterval(timer);
    };
  }, [sessionID, running, loadSessionMessages]);

  if (failed && !entries) return <div className="ai-panel__subagent-transcript-empty">子智能体对话暂不可读，工具事件仍会保留在执行记录中。</div>;
  if (!entries) return <div className="ai-panel__subagent-transcript-empty">正在读取子智能体对话…</div>;

  const assistantEntries = entries.filter(entry => entry.info.role === 'assistant');
  if (assistantEntries.length === 0) {
    if (hideEmpty) return null;
    return <div className="ai-panel__subagent-transcript-empty">{running ? '等待子智能体输出…' : '子智能体没有额外文本输出'}</div>;
  }

  return (
    <div className="ai-panel__subagent-transcript">
      {assistantEntries.map(entry => {
        const parts = entry.parts.filter(part => {
          if (!renderable(part)) return false;
          return part.type === 'text' || part.type === 'reasoning' || part.type === 'tool';
        });
        if (parts.length === 0) return null;
        return (
          <div className="ai-panel__subagent-transcript-message" key={entry.info.id}>
            {parts.map(part => {
              if (part.type === 'text') return <TextPartDisplay key={part.id} part={part} message={entry.info} />;
              if (part.type === 'reasoning') {
                return <ReasoningPartDisplay key={part.id} part={part} message={entry.info} turnParts={entry.parts} />;
              }
              const state = toolState(part);
              const Renderer = ToolRegistry.render((part as ToolPart).tool) ?? GenericTool;
              return (
                <Renderer
                  key={part.id}
                  partID={part.id}
                  callID={(part as ToolPart).callID}
                  tool={(part as ToolPart).tool}
                  input={(state.input ?? {}) as Record<string, unknown>}
                  metadata={(state.metadata ?? {}) as Record<string, unknown>}
                  output={typeof state.output === 'string' ? state.output : undefined}
                  error={typeof state.error === 'string' ? state.error : undefined}
                  status={state.status ?? 'pending'}
                />
              );
            })}
          </div>
        );
      })}
    </div>
  );
};

const TaskTool: React.FC<ToolProps> = props => {
  const {
    tool,
    input,
    metadata,
    output,
    error,
    status,
    startedAt,
    open,
    onOpenChange,
    partID,
    callID,
    turnParts
  } = props;
  const { loadSessionMessages, currentSessionID, sessions } = usePartsData();
  const [elapsed, setElapsed] = useState(0);

  const isRunning = status === 'pending' || status === 'running';
  const agent = input.agentId ?? input.subagent_type ?? input.agent ?? metadata.agentId;
  const agentName = agentDisplayName(agent);
  const description = firstLine(input.description ?? input.instruction ?? input.prompt, 220);
  const dispatchId = [metadata.dispatchId, input.dispatchId].find(value => typeof value === 'string') as string | undefined;
  const childSessionId = useMemo(() => {
    const value = metadata.childSessionId ?? metadata.sessionId;
    if (typeof value === 'string' && value) return value;
    return taskSession(input, currentSessionID, sessions);
  }, [metadata.childSessionId, metadata.sessionId, input, currentSessionID, sessions]);

  useEffect(() => {
    if (!isRunning) return;
    const started = startedAt ?? Date.now();
    const tick = () => setElapsed(Math.max(0, Date.now() - started));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [isRunning, startedAt, partID]);

  const childCalls = useMemo(() => {
    if (!turnParts?.length) return [];
    return turnParts.filter((part): part is ToolPart => {
      if (part.type !== 'tool' || part.id === partID) return false;
      const candidate = part as ToolPart;
      const identity = childIdentity(candidate);
      if (dispatchId && identity.dispatchId === dispatchId) return true;
      if (childSessionId && identity.childSessionId === childSessionId) return true;
      // 单个在途子任务时，旧事件不带关联字段；只收紧随主派发后的工具，避免吞并兄弟任务。
      if (!dispatchId && !childSessionId && callID) {
        const state = toolState(candidate);
        return state.parentCallId === callID || state.dispatchId === callID;
      }
      return false;
    });
  }, [turnParts, partID, dispatchId, childSessionId, callID]);

  const runningChildren = childCalls.filter(part => {
    const state = toolState(part);
    return state.status === 'running' || state.status === 'pending';
  }).length;

  const elapsedLabel = elapsed >= 1000 ? ` · ${Math.floor(elapsed / 1000)}s` : '';
  const progress = isRunning
    ? `${childCalls.length > 0 ? `${childCalls.length} 个步骤` : '正在启动'}${runningChildren > 0 && childCalls.length > 0 ? ` · ${runningChildren} 个执行中` : ''}${elapsedLabel}`
    : childCalls.length > 0
      ? `${childCalls.length} 个步骤`
      : '';
  const subtitle = [description, progress].filter(Boolean).join(' · ');
  const expandableTranscript = !!(childSessionId && loadSessionMessages);

  return (
    <div className="ai-panel__subagent-branch">
      <BasicTool
        toolName="subagent"
        status={status}
        open={open}
        onOpenChange={onOpenChange}
        errorSummary={error}
        hideDetails={!expandableTranscript && !output && !error}
        className="ai-panel__basic-tool--sub-agent"
        trigger={{ title: `创建子智能体 · ${agentName}`, subtitle }}
      >
        {expandableTranscript && (
          <div className="ai-panel__subagent-history">
            <SubagentTranscript sessionID={childSessionId!} running={isRunning} hideEmpty={childCalls.length > 0} />
          </div>
        )}
        {open && <ToolIO input={input} output={output} error={error} />}
      </BasicTool>
      {childCalls.length > 0 && (
        <div className="ai-panel__subagent-steps" data-subagent-steps={dispatchId ?? childSessionId ?? callID}>
          {childCalls.map(part => {
            const state = toolState(part);
            const toolName = String(part.tool ?? 'tool');
            const childInput = (state.input ?? {}) as Record<string, unknown>;
            const Renderer = ToolRegistry.render(toolName) ?? GenericTool;
            return (
              <Renderer
                key={part.id}
                partID={part.id}
                callID={part.callID}
                tool={toolName}
                input={childInput}
                metadata={(state.metadata ?? {}) as Record<string, unknown>}
                output={typeof state.output === 'string' ? state.output : undefined}
                error={typeof state.error === 'string' ? state.error : undefined}
                status={state.status ?? 'pending'}
                turnParts={turnParts}
              />
            );
          })}
        </div>
      )}
    </div>
  );
};

export default React.memo(TaskTool);
