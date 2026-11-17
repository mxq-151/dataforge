/**
 * 任务日志右键诊断的纯逻辑层。
 *
 * 只做三件事，便于单测覆盖：
 * 1. 从 appIds 字段 / 日志正文里解析 Spark applicationId；
 * 2. 判定日志区域是否应该弹出诊断菜单（加载中、空日志、缺少任务实例标识都不给入口）；
 * 3. 按「性能分析 / 错误分析」两个方向构造传给任务智能诊断 agent 的提示词。
 *
 * 不依赖 React，也不发起任何请求。
 */

import type { DSTaskInstance } from '../../../types/dolphinscheduler';

export type DiagnosisMode = 'performance' | 'error';

/** 右键菜单里的两个分析方向（顺序即展示顺序）。 */
export const DIAGNOSIS_MODE_LABEL: Record<DiagnosisMode, string> = {
  performance: '性能分析',
  error: '错误分析',
};

/** DS 日志与 appIds 里常见的 Spark applicationId 形态：application_{时间戳}_{序号}。 */
const APPLICATION_ID_PATTERN = /application_\d+_\d+/g;

export type ApplicationIdSource = 'appIds' | 'log';

export interface ApplicationIdMatch {
  /** 用于发起诊断的主 applicationId（多个时取第一个） */
  applicationId: string;
  /** 文本中出现的全部 applicationId（已去重） */
  all: string[];
  source: ApplicationIdSource;
}

function matchUnique(text: string | null | undefined): string[] {
  if (!text) return [];
  return Array.from(new Set(text.match(APPLICATION_ID_PATTERN) ?? []));
}

/**
 * 解析 applicationId：优先看任务实例的 appIds 字段，其次从日志正文里找。
 * 两边都没有时返回 null，由调用方置灰菜单项。
 */
export function extractApplicationId(
  appIds: string | null | undefined,
  log: string | null | undefined,
): ApplicationIdMatch | null {
  const fromAppIds = matchUnique(appIds);
  if (fromAppIds.length > 0) {
    return { applicationId: fromAppIds[0], all: fromAppIds, source: 'appIds' };
  }
  const fromLog = matchUnique(log);
  if (fromLog.length > 0) {
    return { applicationId: fromLog[0], all: fromLog, source: 'log' };
  }
  return null;
}

/** 统计日志行数，用于在提示词里说明「当前查看的日志范围」。 */
export function countLogLines(log: string | null | undefined): number {
  const text = (log ?? '').replace(/\n+$/, '');
  return text ? text.split('\n').length : 0;
}

export interface LogMenuState {
  /** 是否允许弹出诊断菜单 */
  show: boolean;
  /** 允许弹出但分析项不可用时的原因（菜单项置灰展示） */
  disabledReason?: string;
  /** 允许弹出时的提示（例如没有 applicationId，将走 DS 任务实例日志） */
  note?: string;
  applicationId?: string;
  applicationIdSource?: ApplicationIdSource;
}

/**
 * 判定日志区域的右键菜单状态。
 *
 * - 缺少任务实例标识 / 日志加载中 / 空日志：整块不弹菜单（不拦截浏览器默认菜单）；
 * - 有日志但没有 applicationId：菜单仍可用，走 DS 任务实例日志（taskInstanceId 是
 *   DS log.task 的后端 ref.jobId），并给出提示。
 */
export function resolveLogMenuState(opts: {
  taskInstanceId: number | null | undefined;
  loading: boolean;
  log: string | null | undefined;
  appIds?: string | null;
}): LogMenuState {
  const { taskInstanceId, loading, log, appIds } = opts;
  if (taskInstanceId === null || taskInstanceId === undefined) return { show: false };
  if (loading) return { show: false };

  const content = (log ?? '').trim();
  if (!content || content === '暂无日志') return { show: false };

  const match = extractApplicationId(appIds, content);
  if (!match) {
    return {
      show: true,
      note: '未找到 applicationId，将使用 DS 任务实例日志定位',
    };
  }

  return {
    show: true,
    applicationId: match.applicationId,
    applicationIdSource: match.source,
  };
}

export interface DiagnosisPromptInput {
  mode: DiagnosisMode;
  task: DSTaskInstance;
  applicationId?: string | null;
  applicationIdSource?: ApplicationIdSource | null;
  logLineCount: number;
}

/** 两个分析方向的聚焦点：性能看耗时/资源/倾斜/等待，错误看异常/失败原因/错误日志。 */
const MODE_FOCUS: Record<DiagnosisMode, string> = {
  performance:
    '聚焦性能问题：耗时分布（排队与调度等待、启动、执行）、资源占用（CPU/内存/槽位/队列）、数据倾斜、反压与各类等待，判断变慢发生在哪一段。',
  error:
    '聚焦错误问题：异常与失败原因（异常栈、退出码、被 kill 原因）、错误日志关键行、重试与失败传播，判断失败的直接原因。',
};

/**
 * 构造发起诊断的提示词。
 *
 * 只带结构化上下文与当前日志范围，不内联整段日志正文：诊断 agent 通过
 * applicationId 自行取证据，避免把大段日志塞进会话上下文。
 */
export function buildDiagnosisPrompt(input: DiagnosisPromptInput): string {
  const { mode, task, applicationId, applicationIdSource, logLineCount } = input;
  const label = DIAGNOSIS_MODE_LABEL[mode];
  const sourceText = applicationIdSource === 'appIds'
    ? '任务实例 appIds 字段'
    : applicationIdSource === 'log'
      ? '日志正文'
      : null;
  const applicationText = applicationId
    ? `${applicationId}${sourceText ? `（来源：${sourceText}）` : ''}`
    : '未提供（将使用 DS 任务实例日志作为调度侧证据）';

  return [
    `${label}请求：请对下面这个调度任务实例做${label}。`,
    '',
    '任务实例上下文：',
    `- 项目：${task.projectName || '-'}（projectCode=${task.projectCode}）`,
    `- 工作流实例：${task.processInstanceName || '-'}（processInstanceId=${task.processInstanceId}）`,
    `- 工作流定义：${task.processDefinitionName || '-'}`,
    `- 任务实例 ID：${task.id}`,
    `- 任务名：${task.name}`,
    `- 任务类型：${task.taskType}`,
    `- 开始时间：${task.startTime || '-'}`,
    `- 结束时间：${task.endTime || '-'}`,
    `- 耗时：${task.duration || '-'}`,
    `- 重试次数：${task.retryTimes}`,
    `- Worker 组：${task.workerGroup || '-'}`,
    `- applicationId：${applicationText}`,
    `- 日志范围：界面当前展示的完整日志，共 ${logLineCount} 行`,
    '',
    `分析方向：${MODE_FOCUS[mode]}`,
    '请按任务智能诊断流程定位根因；证据不足时明确列出缺口，不要臆测。',
  ].join('\n');
}
