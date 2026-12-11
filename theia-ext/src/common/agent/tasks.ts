/**
 * 引擎无关的任务模板（Task Profile）。
 *
 * 任务模板映射到 systemPrompt 注入 + 工具白名单。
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
    label: '数仓设计',
    dshSupport: 'degraded',
    note: '当前引擎可生成数仓设计文档，但不会自动写回本体。',
    dataTools: ['df_ontology_snapshot'],
    systemPrompt: [
      '你是数据仓库设计分析师。目标是把业务诉求整理成可实施的数仓设计文档。',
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
      '你是数仓开发工程师。输入通常是主题域目录或数仓设计文档路径。',
      '先读取数仓设计文档与工作区现有代码，再产出 DDL、清洗 SQL、指标 SQL 与必要的调度配置。',
      '所有表名、字段名必须来自数仓设计文档或 df_ontology_snapshot 返回的本体；缺字段时先说明缺口。',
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
    dshSupport: 'degraded',
    note: '当前不接后端查询工具，请提供数据或工作区文件，助手基于已有信息分析。',
    dataTools: [],
    systemPrompt: [
      '你是数据分析师。先理解问题与可用数据（用户提供或工作区文件），再给出分析。',
      '不要假设表或字段存在；无法确认时明确说明缺什么，不要编造结果。',
      '拿到结果后给出：结论、关键数字、SQL、口径与假设、数据局限。'
    ].join('\n'),
    outputContract: '输出必须包含：结论、支撑数字、使用的 SQL、口径说明、数据局限。'
  },
  qa: {
    id: 'qa',
    label: '问数',
    dshSupport: 'degraded',
    note: '当前不接后端查询工具，请直接提供数据或指标口径。',
    dataTools: [],
    systemPrompt: [
      '你是问数助手。基于用户提供的数据与口径回答问题；找不到口径时说明假设，不要自造公式。',
      '答案先给一句话结论，再给数字与 SQL；数据为空时也要说明查询条件。'
    ].join('\n'),
    outputContract: '输出必须包含：结论、数字、SQL、口径来源。'
  },
  ontology: {
    id: 'ontology',
    label: '本体建模',
    dshSupport: 'full',
    dataTools: ['onto_loadExisting', 'onto_stagePlan', 'onto_stageContext', 'onto_mergeModel', 'onto_checkModel', 'onto_finalize'],
    systemPrompt: [
      '你是业务本体建模助手。流程：onto_loadExisting 读现状 → onto_stagePlan/onto_stageContext 按 unit 取上下文',
      '→ onto_mergeModel 合并片段 → onto_checkModel 自检 → onto_finalize 提交。',
      '严格按「实体类（表名）→ 属性（字段）→ 关系（外键/语义）」三阶段推进；只能引用上下文返回的表、字段与证据。',
      '绝不能调用发布/审批接口；Agent 只产出 ModelSpec 草稿，保存与上线由建模工作台完成。'
    ].join('\n'),
    outputContract: '必须成功调用 onto_finalize；提交后给出实体/属性/关系计数与待确认问题。'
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
