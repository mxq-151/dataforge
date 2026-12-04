/**
 * ChatInput — 对话输入区域
 *
 * 包含 textarea、发送/中断按钮、LLM 选择、任务类型选择
 * 支持 @ 触发库表/文件自动补全
 */

import React, { useState, useCallback, useRef, useEffect } from 'react';
import { Send, StopCircle } from 'lucide-react';
import AutoCompleteDropdown from './AutoCompleteDropdown';
import LLMSelector from './LLMSelector';
import useAutoCompleteData, { AutoCompleteItem } from '../../hooks/opencode/useAutoCompleteData';
import {
  AGENTKIT_TASK_IDS,
  AGENTKIT_TASKS,
  listRequirementDomains,
  resolveAgentKitTask,
  validateAgentKitTaskInput
} from '../../hooks/opencode/agentKitTasks';
import { routeTaskInput } from '../../hooks/opencode/taskInputRouting';
import type { FileNode } from '../../types';
import type { LLMModelConfig } from '../../types/opencode-backend';

interface ChatInputProps {
  busy: boolean;
  onSend: (text: string) => void;
  onInterrupt: () => void;
  /** 文件树（仅开发助手模块传入，用于文件名补全） */
  fileTree?: FileNode[];
  /** LLM 模型列表 */
  llmModels: LLMModelConfig[];
  /** 当前选中的 LLM 模型 ID */
  selectedLLMId: string | null;
  /** 切换 LLM 模型 */
  onLLMChange: (m: LLMModelConfig | null) => void;
  /** LLM 选择器是否禁用 */
  llmDisabled: boolean;
  /** 任务类型（覆盖角色，决定系统指令） */
  taskType: string;
  /** 切换任务类型 */
  onTaskTypeChange: (t: string) => void;
  /** 模块 ID（决定任务类型下拉框选项） */
  moduleId: string;
  /** 工作空间路径（用于文件补全时截取相对路径显示） */
  workspacePath?: string;
  /** 预填文本（仅当输入框为空时回显，如回滚对话时回显用户消息），nonce 变化触发 */
  prefill?: { text: string; nonce: number };
  /** 锁定任务类型下拉框（浮层诊断固定走任务智能诊断时使用） */
  taskTypeLocked?: boolean;
}

const ChatInput: React.FC<ChatInputProps> = ({
  busy,
  onSend,
  onInterrupt,
  fileTree,
  llmModels,
  selectedLLMId,
  onLLMChange,
  llmDisabled,
  taskType,
  onTaskTypeChange,
  moduleId,
  workspacePath,
  prefill,
  taskTypeLocked
}) => {
  const [value, setValue] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const agentKitTask = resolveAgentKitTask(taskType);

  // 预填：仅当输入框为空时回显文本（nonce 变化触发，跳过初始 nonce=0）
  useEffect(() => {
    if (!prefill || prefill.nonce === 0) return;
    setValue(prev => (prev.trim() !== '' ? prev : prefill.text));
  }, [prefill?.nonce]);

  // 切换任务后，上一条工作流的校验提示不再适用
  useEffect(() => {
    setLocalError(null);
  }, [taskType]);

  // 自动补全状态
  const allItems = useAutoCompleteData(fileTree, workspacePath);
  const [autocompleteOpen, setAutocompleteOpen] = useState(false);
  const [autocompleteItems, setAutocompleteItems] = useState<AutoCompleteItem[]>([]);
  const [selectedIndex, setSelectedIndex] = useState(0);
  /** @ 触发位置（光标在文本中的索引） */
  const triggerPosRef = useRef<number>(-1);

  // 自动调整 textarea 高度
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 200) + 'px';
  }, [value]);

  /** 检测当前光标位置是否处于 @ 触发状态，返回触发关键词 */
  const detectTrigger = useCallback((text: string, cursorPos: number): string | null => {
    // 从光标位置向前查找最近的 @
    let atPos = -1;
    for (let i = cursorPos - 1; i >= 0; i--) {
      const ch = text[i];
      if (ch === '@') {
        atPos = i;
        break;
      }
      // 遇到空格或换行则终止（@ 后不能有空格）
      if (ch === ' ' || ch === '\n' || ch === '\t') break;
    }
    if (atPos === -1) return null;
    // 提取 @ 后的关键词
    const keyword = text.substring(atPos + 1, cursorPos);
    // 关键词中不能有空格
    if (/\s/.test(keyword)) return null;
    triggerPosRef.current = atPos;
    return keyword;
  }, []);

  /** 根据关键词过滤候选项 */
  const filterItems = useCallback(
    (keyword: string): AutoCompleteItem[] => {
      const lower = keyword.toLowerCase();
      let matched = allItems.filter(
        item =>
          item.label.toLowerCase().startsWith(lower) ||
          item.insertText.toLowerCase().includes(lower) ||
          (item.detail && item.detail.toLowerCase().includes(lower))
      );
      // 去重：表用 库名.表名 区分；文件用完整路径区分；其他按 kind+insertText
      const seen = new Set<string>();
      matched = matched.filter(item => {
        const key = `${item.kind}:${item.insertText}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      // 限制最多 50 条
      return matched.slice(0, 50);
    },
    [allItems]
  );

  /** 处理输入变化，检测是否需要弹出自动补全 */
  const handleChange = useCallback(
    (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      const newText = e.target.value;
      const cursorPos = e.target.selectionStart ?? newText.length;
      setValue(newText);

      const keyword = detectTrigger(newText, cursorPos);
      if (keyword !== null) {
        const filtered = filterItems(keyword);
        setAutocompleteItems(filtered);
        setSelectedIndex(0);
        setAutocompleteOpen(true);
      } else {
        setAutocompleteOpen(false);
        triggerPosRef.current = -1;
      }
    },
    [detectTrigger, filterItems]
  );

  /** 选中某个补全项，替换文本中的 @关键词 为补全文本 */
  const handleSelect = useCallback(
    (item: AutoCompleteItem) => {
      const el = textareaRef.current;
      if (!el || triggerPosRef.current < 0) return;
      const before = value.substring(0, triggerPosRef.current);
      const after = value.substring(el.selectionStart ?? value.length);
      const newValue = before + item.insertText + after;
      setValue(newValue);
      setAutocompleteOpen(false);
      triggerPosRef.current = -1;
      // 聚焦并设置光标到插入文本后
      requestAnimationFrame(() => {
        const pos = before.length + item.insertText.length;
        el.focus();
        el.setSelectionRange(pos, pos);
      });
    },
    [value]
  );

  const handleSend = useCallback(async () => {
    const trimmed = value.trim();
    if (!trimmed || busy || checking) return;

    if (agentKitTask) {
      // 明显是提问/寒暄：不套命令模板、也不做产物校验，按普通对话发出去，
      // 由编排器自己的「对话分诊」回答（否则「你是谁」会被当成业务名称去查文档）。
      let route = routeTaskInput(agentKitTask, trimmed);
      // 数仓开发的裸域名要按 requirement-docs 下真实存在的目录判定；
      // 路径 / --req / 开发意图在无目录信息时已经能判成命令，只有裸域名需要再查一次。
      if (!route.command && agentKitTask.id === AGENTKIT_TASK_IDS.CODE) {
        route = routeTaskInput(agentKitTask, trimmed, {
          requirementDomains: await listRequirementDomains(workspacePath)
        });
      }
      if (!route.command) {
        setLocalError(null);
        onSend(trimmed);
      } else {
        setChecking(true);
        try {
          const check = await validateAgentKitTaskInput(agentKitTask, trimmed, workspacePath);
          if (!check.ok) {
            // 校验不通过时保留输入框内容，让用户按提示修正后直接重发
            setLocalError(check.message);
            return;
          }
          setLocalError(null);
          onSend(check.args);
        } finally {
          setChecking(false);
        }
      }
    } else {
      setLocalError(null);
      onSend(trimmed);
    }

    setValue('');
    setAutocompleteOpen(false);
  }, [value, busy, checking, agentKitTask, workspacePath, onSend]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      // 自动补全打开时，拦截方向键和回车
      if (autocompleteOpen && autocompleteItems.length > 0) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          setSelectedIndex(prev => (prev + 1) % autocompleteItems.length);
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          setSelectedIndex(prev => (prev - 1 + autocompleteItems.length) % autocompleteItems.length);
          return;
        }
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          handleSelect(autocompleteItems[selectedIndex]);
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          setAutocompleteOpen(false);
          return;
        }
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        handleSend();
      }
    },
    [autocompleteOpen, autocompleteItems, selectedIndex, handleSelect, handleSend]
  );

  return (
    <div className="ai-panel__input-area">
      <div className="ai-panel__input-row">
        <textarea
          ref={textareaRef}
          className="ai-panel__input"
          value={value}
          onChange={e => {
            setLocalError(null);
            handleChange(e);
          }}
          onKeyDown={handleKeyDown}
          placeholder={agentKitTask ? agentKitTask.inputHint : '输入你的问题... (输入 @ 触发库表/文件补全)'}
          rows={1}
          disabled={busy}
        />
        {autocompleteOpen && (
          <AutoCompleteDropdown
            items={autocompleteItems}
            selectedIndex={selectedIndex}
            onSelect={handleSelect}
            onHover={setSelectedIndex}
          />
        )}
      </div>
      <div className="ai-panel__input-toolbar">
        <LLMSelector models={llmModels} selectedId={selectedLLMId} onChange={onLLMChange} disabled={llmDisabled} />
        <select
          className="ai-panel__task-type-select"
          value={taskType}
          onChange={e => onTaskTypeChange(e.target.value)}
          disabled={taskTypeLocked}
          title={taskTypeLocked ? '当前诊断已固定任务类型' : '任务类型'}
        >
          {moduleId === 'data-explore' ? (
            <>
              <option value={AGENTKIT_TASK_IDS.DATA}>{AGENTKIT_TASKS[AGENTKIT_TASK_IDS.DATA].label}</option>
              <option value={AGENTKIT_TASK_IDS.TASK}>{AGENTKIT_TASKS[AGENTKIT_TASK_IDS.TASK].label}</option>
            </>
          ) : (
            <>
              <option value={AGENTKIT_TASK_IDS.DOCS}>{AGENTKIT_TASKS[AGENTKIT_TASK_IDS.DOCS].label}</option>
              <option value={AGENTKIT_TASK_IDS.CODE}>{AGENTKIT_TASKS[AGENTKIT_TASK_IDS.CODE].label}</option>
              <option value={AGENTKIT_TASK_IDS.ONTO}>{AGENTKIT_TASKS[AGENTKIT_TASK_IDS.ONTO].label}</option>
              <option value={AGENTKIT_TASK_IDS.TASK}>{AGENTKIT_TASKS[AGENTKIT_TASK_IDS.TASK].label}</option>
              <option value={AGENTKIT_TASK_IDS.DATA}>{AGENTKIT_TASKS[AGENTKIT_TASK_IDS.DATA].label}</option>
            </>
          )}
        </select>
        {busy ? (
          <button className="ai-panel__btn ai-panel__btn--stop" onClick={onInterrupt} title="停止生成">
            <StopCircle size={18} />
          </button>
        ) : (
          <button className="ai-panel__btn ai-panel__btn--send" onClick={handleSend} disabled={!value.trim() || checking} title="发送">
            <Send size={18} />
          </button>
        )}
      </div>
      {agentKitTask && localError && <div className="ai-panel__agentkit-hint ai-panel__agentkit-hint--error">{localError}</div>}
    </div>
  );
};

export default React.memo(ChatInput);
