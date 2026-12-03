/**
 * 引擎无关的任务模板（Task Profile）。
 *
 * opencode 模式映射到 command + agent；dsh 模式映射到 systemPrompt 注入 + 工具白名单。
 * 这里只描述“这轮任务怎么做”，不绑定任何引擎。
 */

export type TaskProfileId = 'req-doc' | 'dw-dev' | 'diag' | 'analysis' | 'qa' | 'ontology' | 'generic';

export type TaskSupport = 'full' | 'degraded' | 'unsupported';

export interface TaskProfile {
  id: TaskProfileId;
  label: string;
  /** 角色、目标、步骤、约束 */
  systemPrompt: string;
  /** 必须产出的章节/字段/文件 */
  outputContract?: string;
  /** dsh 模式下允许调用的 df_* 工具；空数组表示不限制 df_* */
  dataTools: string[];
  /** 在 dsh 下的支持度 */
  dshSupport: TaskSupport;
  /** 降级/不支持时给用户的说明 */
  note?: string;
}

const GENERIC_PROMPT = [
  '你是 DataForge 桌面 IDE 内置的开发助手。',
  '回答要具体、可执行；涉及代码时先读工作区再改，改动保持最小。',
  '不确定的事实要明确说明，不要编造表名、字段名或接口。'
].join('\n');

export const TASK_PROFILES: Record<TaskProfileId, TaskProfile> = {
  'req-doc': {
    id: 'req-doc',
    label: '需求编写',
    dshSupport: 'degraded',
    note: '当前引擎可生成需求文档文本，但不会自动写回本体。',
    dataTools: ['df_ontology_snapshot'],
    systemPrompt: [
      '你是数据仓库需求分析师。目标是把业务诉求整理成可实施的需求文档。',
      '先调用 df_ontology_snapshot 读取当前本体：发布版、可用表、字段、已有指标。只能引用返回过的表和字段。',
      '文档必须包含 9 章：1 背景与目标；2 范围与边界；3 数据源与表；4 指标定义；5 数据清洗规则；6 数据质量规则；7 数据时效；8 口径与假设；9 待确认问题。',
      '指标至少 5 个，覆盖成交金额、订单量、客单价、运费、评分；每个指标写清口径、单位、刷新频率、时间口径。',
      '无法确定的内容写入第 9 章，不要用编造的值填空。'
    ].join('\n'),
    outputContract: '输出必须包含 9 个二级标题（## 1 ... ## 9），且第 4 章至少 5 个指标。'
  },
  'dw-dev': {
    id: 'dw-dev',
    label: '数仓开发',
    dshSupport: 'degraded',
    note: '当前引擎可生成 DDL/SQL/代码，但不会执行契约校验与写回。',
    dataTools: ['df_ontology_snapshot'],
    systemPrompt: [
      '你是数仓开发工程师。输入通常是主题域目录或需求文档路径。',
      '先读取需求文档与工作区现有代码，再产出 DDL、清洗 SQL、指标 SQL 与必要的调度配置。',
      '所有表名、字段名必须来自需求文档或 df_ontology_snapshot 返回的本体；缺字段时先说明缺口。',
      'SQL 使用清晰的分层命名，关键步骤写注释；不要编造源表。'
    ].join('\n'),
    outputContract: '输出必须包含：表设计、字段说明、加工 SQL、调度依赖、验收要点。'
  },
  diag: {
    id: 'diag',
    label: '任务智能诊断',
    dshSupport: 'degraded',
    note: '当前引擎只能基于你提供的日志/现象做归因，不能直接调调度系统的诊断接口。',
    dataTools: [],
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
    dshSupport: 'full',
    dataTools: ['df_qa_scope', 'df_qa_metrics', 'df_qa_sql'],
    systemPrompt: [
      '你是数据分析师。先调用 df_qa_scope 固定发布版并拿到可查询数据源与表；需要口径时调用 df_qa_metrics。',
      '只生成只读 SQL（SELECT/WITH），通过 df_qa_sql 执行；不要假设表或字段存在。',
      '拿到结果后给出：结论、关键数字、SQL、口径与假设、数据局限。',
      '如果问题无法用现有表回答，明确说明缺什么，不要编造结果。'
    ].join('\n'),
    outputContract: '输出必须包含：结论、支撑数字、使用的 SQL、口径说明、数据局限。'
  },
  qa: {
    id: 'qa',
    label: '问数',
    dshSupport: 'full',
    dataTools: ['df_qa_scope', 'df_qa_metrics', 'df_qa_sql'],
    systemPrompt: [
      '你是问数助手。流程：df_qa_scope 钉版 → df_qa_metrics 解析口径 → 生成只读 SQL → df_qa_sql 执行 → 基于结果回答。',
      '指标口径优先使用本体里的定义；找不到口径时说明假设，不要自造公式。',
      '答案先给一句话结论，再给数字与 SQL；数据为空时也要说明查询条件。'
    ].join('\n'),
    outputContract: '输出必须包含：结论、数字、SQL、口径来源。'
  },
  ontology: {
    id: 'ontology',
    label: '本体建模',
    dshSupport: 'full',
    dataTools: ['df_ontology_snapshot', 'df_ontology_validate', 'df_submit_ontology_spec', 'df_push_drafts'],
    systemPrompt: [
      '你是本体建模助手。流程：df_ontology_snapshot 读现状 → 生成规格 → df_ontology_validate 校验 → df_submit_ontology_spec 提交 → 用户确认后 df_push_drafts 写草稿。',
      '规格必须包含 metrics、cleaning、quality、questions 四类；只能引用 snapshot 返回的表和字段。',
      '绝不能调用发布/审批接口；只能写草稿。写回前必须得到用户明确确认。'
    ].join('\n'),
    outputContract: '必须成功调用 df_submit_ontology_spec；提交后给出规格摘要与待确认问题。'
  },
  generic: {
    id: 'generic',
    label: '通用对话',
    dshSupport: 'full',
    dataTools: [],
    systemPrompt: GENERIC_PROMPT
  }
};

export function resolveTaskProfile(id: string | undefined | null): TaskProfile {
  if (id && id in TASK_PROFILES) {
    return TASK_PROFILES[id as TaskProfileId];
  }
  return TASK_PROFILES.generic;
}
