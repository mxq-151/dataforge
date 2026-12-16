/** 工具业务图标：14px 线性图标，与 Harness 过程行一致，不使用彩色类型徽章。 */
import React from 'react';
import {
  BookOpen,
  Bot,
  Brain,
  Braces,
  Database,
  FileSearch,
  FileText,
  FolderOpen,
  Globe,
  ListChecks,
  Network,
  PencilLine,
  Search,
  ShieldCheck,
  Sparkles,
  Terminal,
  Wrench
} from 'lucide-react';

const ICONS: Record<string, React.ComponentType<{ size?: number | string; strokeWidth?: number | string }>> = {
  read: FileText,
  docs_read: BookOpen,
  list: FolderOpen,
  glob: FileSearch,
  grep: Search,
  bash: Terminal,
  edit: PencilLine,
  write: PencilLine,
  apply_patch: PencilLine,
  code_write: Braces,
  code_check: ListChecks,
  code_plan: ListChecks,
  code_plan_report: ListChecks,
  code_plan_validate: ShieldCheck,
  code_run_harness: Terminal,
  docs_validate: ShieldCheck,
  docs_design_validate: ShieldCheck,
  docs_submit: ShieldCheck,
  onto_check_model: ShieldCheck,
  df_ontology_validate: ShieldCheck,
  data_run_sql: Database,
  data_validate_sql: ShieldCheck,
  data_resolve_metrics: Search,
  data_search_ontology: Search,
  data_normalize_semantics: Sparkles,
  data_recommend_sources: Database,
  data_semantic_package: Braces,
  data_clarification: ListChecks,
  data_reason_ontology: Network,
  data_query_graph: Network,
  data_check_metric_support: ShieldCheck,
  data_query_targets: Database,
  data_semantic_context: Database,
  onto_infer: Network,
  docs_ontology_infer: Network,
  docs_ontology_relations: Network,
  df_ontology_snapshot: Network,
  task: Bot,
  subagent: Bot,
  docs_dispatch: Bot,
  code_dispatch: Bot,
  webfetch: Globe,
  websearch: Search,
  question: Sparkles,
  skill: Sparkles,
  reasoning: Brain
};

export function toolIconName(tool: string): string {
  return tool.replace(/-/g, '_');
}

const ToolIcon: React.FC<{ tool: string; size?: number }> = ({ tool, size = 14 }) => {
  const Icon = ICONS[tool] ?? ICONS[toolIconName(tool)] ?? Wrench;
  return <Icon size={size} strokeWidth={1.6} aria-hidden="true" />;
};

export default React.memo(ToolIcon);
