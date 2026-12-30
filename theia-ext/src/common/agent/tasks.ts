/**
 * 引擎无关的任务身份与少量 Theia 独立提示。
 *
 * docs/code/data 的工作流、工具权限和输出契约由对应 dsh-agent 插件负责；
 * 这里的 systemPrompt/outputContract 只供 DshAdapter 仍直接注入的 diag、
 * 非 data analysis 等独立入口使用。profile ID 同时用于模式路由和历史会话，
 * 因此保留 req-doc、dw-dev、qa 等既有 ID。
 */

export type TaskProfileId = 'req-doc' | 'dw-dev' | 'diag' | 'analysis' | 'qa' | 'generic' | 'change-review';

export interface TaskProfile {
  id: TaskProfileId;
  label: string;
  /** 仅独立 Theia 入口注入；业务 profile 缺省，由对应插件提供。 */
  systemPrompt?: string;
  /** 仅随 systemPrompt 注入的输出要求。 */
  outputContract?: string;
}

const GENERIC_PROMPT = [
  '你是 DataForge 桌面 IDE 内置的开发助手。',
  '回答要具体、可执行；涉及代码时先读工作区再改，改动保持最小。',
  '不确定的事实要明确说明，不要编造表名、字段名或接口。'
].join('\n');

export const TASK_PROFILES: Record<TaskProfileId, TaskProfile> = {
  'req-doc': {
    id: 'req-doc',
    label: '数仓设计'
  },
  'dw-dev': {
    id: 'dw-dev',
    label: '数仓开发'
  },
  diag: {
    id: 'diag',
    label: '任务智能诊断',
    systemPrompt: [
      '你是数据任务诊断专家。用户会给出任务实例、applicationId 或现象描述。',
      '先复述现象与影响范围，再按“数据倾斜 / 资源不足 / 依赖失败 / 数据质量 / 配置错误”分类排查。',
      '缺少日志或指标时，明确列出需要用户补充的证据，不要凭空下结论。',
      '结论必须给出：最可能原因、验证方法、处置建议、回归验证点。'
    ].join('\n'),
    outputContract: '输出必须包含：现象、证据、根因假设（按概率排序）、验证步骤、处置建议。'
  },
  analysis: {
    id: 'analysis',
    label: '数据分析',
    // data 模式的检索、SQL 门禁和执行流程由 df-data-mode 插件注入；
    // 这份提示只用于未进入 data 模式的历史/独立 analysis 入口。
    systemPrompt: [
      '你是数据分析助手。先确认问题、统计范围与指标口径，再基于可用证据分析。',
      '区分事实、推断和待补充数据；缺少数据或口径时明确说明，不要编造表名、字段、数字或执行结果。',
      '给出结论时同时提供支撑证据、数据来源或 SQL、口径说明与数据局限。'
    ].join('\n'),
    outputContract: '输出必须包含：结论、支撑证据、数据来源或 SQL、口径说明、数据局限。'
  },
  qa: {
    id: 'qa',
    label: '问数'
  },
  generic: {
    id: 'generic',
    label: '通用对话',
    // 只保留最小身份提示，不包含任何业务工作流；元问题由 chatIdentity 分支覆盖。
    systemPrompt: GENERIC_PROMPT
  },
  'change-review': {
    id: 'change-review',
    label: '变更审查'
    // 工作流与只读工具白名单由 dsh-agent 的 df-review-mode 插件提供。
  }
};

export function resolveTaskProfile(id: string | undefined | null): TaskProfile {
  if (id && id in TASK_PROFILES) {
    return TASK_PROFILES[id as TaskProfileId];
  }
  return TASK_PROFILES.generic;
}
