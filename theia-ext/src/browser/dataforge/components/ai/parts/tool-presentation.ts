/**
 * 工具行的展示文案与参数摘要。
 *
 * 对齐 DeepSeek Harness：标题保持短而稳定，路径、命令、查询和进度放在同一行
 * 的次级摘要中。未知工具保留真实 wire 名称，避免把 DataForge 业务工具统一
 * 显示成无法区分的 “Called xxx”。
 */

const TOOL_TITLES: Record<string, string> = {
  read: '读取文件',
  list: '列出目录',
  glob: '查找文件',
  grep: '搜索文件内容',
  bash: '运行命令',
  edit: '编辑文件',
  write: '写入文件',
  apply_patch: '编辑文件',
  task: '创建子智能体',
  subagent: '创建子智能体',
  webfetch: '网页获取',
  websearch: '网页搜索',
  question: '提问',
  skill: '使用技能',
  todowrite: '更新计划',

  'docs-build-outline': '生成文档大纲',
  'ddl-write': '写入 DDL',
  'docs-design-validate': '校验设计模型',
  'docs-discover-context': '检索业务资源',
  'docs-semspec-infer': '语义规约关系推理',
  'docs-semspec-relations': '查询语义规约关系',
  'docs-read': '读取文档',
  'docs-submit': '提交阶段结果',
  'docs-validate': '校验文档',
  'docs-write': '写入文档',
  'docs-dispatch': '创建子智能体',

  'code-write': '写入代码',
  'code-check': '检查代码',
  'code-context': '读取开发上下文',
  'code-load-doc': '读取设计文档',
  'code-plan-report': '生成计划报告',
  'code-plan-validate': '校验执行计划',
  'code-plan': '登记开发计划',
  'code-run-harness': '运行作业验证',
  'code-stack': '选择技术栈',
  'code-dispatch': '创建子智能体',

  'data-resolve-term': '解析业务术语',
  'data-query-targets': '检索数据资产',
  'data-semantic-context': '获取指标口径',
  'data-validate-sql': '校验 SQL',
  'data-run-sql': '执行 SQL',

  // data-agent 实际 wire 名称（下划线，与 df-data-mode 工具注册一致）
  data_resolve_metrics: '检索指标与清洗规则',
  data_search_semspec: '检索语义规约资源',
  data_normalize_semantics: '语义归一',
  data_recommend_sources: '来源推荐',
  data_semantic_package: '最小语义包',
  data_clarification: '澄清问题',
  data_reason_semspec: '语义规约推理',
  data_query_graph: '图查询核查',
  data_check_metric_support: '指标来源核查',
  data_validate_sql: '校验 SQL',
  data_run_sql: '执行 SQL',

  'onto-load-existing': '加载已有模型',
  'onto-search-resources': '检索语义规约资源',
  'onto-infer': '语义规约关系推理',
  'onto-stage-plan': '规划建模阶段',
  'onto-stage-context': '获取阶段上下文',
  'onto-merge-model': '合并语义规约模型',
  'onto-check-model': '校验语义规约模型',

  df_semspec_snapshot: '获取语义规约快照',
  df_semspec_validate: '校验语义规约模型',
  df_submit_semspec_spec: '提交语义规约模型',
  df_push_drafts: '回写语义规约草稿'
};

const AGENT_LABELS: Record<string, string> = {
  'req-writer': '设计编写',
  'req-reviewer': '设计审查',
  'data-designer': '数据设计',
  'design-reviewer': '设计审查',
  'sql-developer': 'SQL 开发',
  'job-developer': '作业开发',
  'docs-agent': '数仓设计编排',
  'code-agent': '数仓开发编排',
  'data-agent': '智能问数'
};

export function agentDisplayName(agent: unknown): string {
  const id = typeof agent === 'string' ? agent : '';
  if (!id) return '子智能体';
  return AGENT_LABELS[id] ?? id;
}

export function firstLine(value: unknown, maxLength = 300): string {
  if (typeof value !== 'string') return '';
  const line = value.replace(/\r\n?/g, '\n').split('\n').find(item => item.trim())?.trim() ?? '';
  return line.length > maxLength ? `${line.slice(0, maxLength)}…` : line;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/**
 * 校验 SQL 工具入参拆分：sql 单独作为 SQL 代码框展示，其余参数（expectations 等）另列展示。
 * 空对象/空数组/undefined/null 参数不进入参数区，避免展示无意义的空壳。
 */
export function splitSqlToolInput(input: Record<string, unknown> | undefined): {
  sql: string;
  params: Record<string, unknown>;
} {
  const source = record(input);
  const sql = typeof source.sql === 'string' ? source.sql : '';
  const params: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (key === 'sql') continue;
    if (value === undefined || value === null) continue;
    if (Array.isArray(value) && value.length === 0) continue;
    if (typeof value === 'object' && !Array.isArray(value) && Object.keys(value as Record<string, unknown>).length === 0) continue;
    params[key] = value;
  }
  return { sql, params };
}

function pathOf(input: Record<string, unknown>): string {
  for (const key of ['filePath', 'path', 'docPath', 'artifactPath', 'url']) {
    const value = input[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return '';
}

function filesOf(input: Record<string, unknown>): Array<{ path?: string }> {
  const value = input.files ?? input.paths;
  if (!Array.isArray(value)) return [];
  return value.map(item => (typeof item === 'string' ? { path: item } : record(item))).filter(Boolean);
}

function countOf(value: unknown): number {
  return Array.isArray(value) ? value.length : 0;
}

/** 生成单行摘要；不把整篇文档、完整代码或大数组放进工具标题。 */
export function summarizeToolInput(
  tool: string,
  rawInput: Record<string, unknown> | undefined,
  metadata?: Record<string, unknown>
): string {
  const input = record(rawInput);
  const meta = record(metadata);
  const files = filesOf(input);

  if (tool === 'task' || tool === 'subagent' || tool === 'docs-dispatch' || tool === 'code-dispatch') {
    const description = firstLine(input.description ?? input.instruction ?? input.prompt);
    const agent = input.agentId ?? input.subagent_type ?? input.agent;
    const label = agent ? agentDisplayName(agent) : '';
    return [label, description].filter(Boolean).join(' · ');
  }

  if (tool === 'bash') {
    return firstLine(input.description) || firstLine(input.command ?? meta.command);
  }

  if (tool === 'code-write' || tool === 'docs-write' || tool === 'ddl-write') {
    if (files.length > 1) return `${files.length} 个文件`;
    const first = files[0]?.path ?? pathOf(input);
    return first || (typeof input.content === 'string' ? `${input.content.length} 字符` : '');
  }

  if (tool === 'code-check') {
    return files.length > 0 ? `检查 ${files.length} 个文件` : firstLine(input.scope) || pathOf(input);
  }

  if (tool === 'code-plan') {
    const tables = countOf(input.tables);
    const metrics = countOf(input.metrics);
    return [tables ? `${tables} 张表` : '', metrics ? `${metrics} 个指标` : ''].filter(Boolean).join(' · ');
  }

  if (tool === 'docs-discover-context' || tool === 'data-query-targets') {
    return firstLine(input.query ?? input.keyword ?? input.businessTerm ?? input.domain);
  }

  if (tool === 'grep') {
    const pattern = firstLine(input.pattern);
    const path = pathOf(input);
    return [pattern, path].filter(Boolean).join(' · ');
  }

  if (tool === 'glob') {
    return [firstLine(input.pattern), pathOf(input)].filter(Boolean).join(' · ');
  }

  if (tool === 'websearch') {
    return firstLine(input.query);
  }

  if (tool === 'question') {
    const questions = Array.isArray(input.questions) ? input.questions : [];
    return `${questions.length} 个问题`;
  }

  const path = pathOf(input);
  if (path) return path;

  for (const key of ['description', 'query', 'pattern', 'name', 'agentId', 'term', 'sql']) {
    const value = firstLine(input[key]);
    if (value) return value;
  }

  const scalar = Object.entries(input).find(([, value]) => typeof value === 'string' || typeof value === 'number');
  if (scalar) return `${scalar[0]}=${firstLine(scalar[1])}`;
  return tool ? tool : '';
}

export function toolDisplayName(tool: string, fallback?: string): string {
  return TOOL_TITLES[tool] ?? (fallback && fallback !== `Called ${tool}` ? fallback : '工具调用');
}

export function isSubagentTool(tool: string): boolean {
  return tool === 'task' || tool === 'subagent' || tool === 'docs-dispatch' || tool === 'code-dispatch';
}
