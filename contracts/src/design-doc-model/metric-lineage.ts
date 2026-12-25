/**
 * 指标血缘图数据投影（纯函数，浏览器/DSH 共用）。
 *
 * 把设计模型 2.2 指标展开为「来源表 → 指标 → 目标表」节点与边：
 * - 单来源指标：一条 source_to_metric 边（combine=SINGLE）；
 * - 多来源指标（sourceSpec / UNION_ALL / UNION_DISTINCT / FULL_OUTER）：按 sources 展开多个来源节点，
 *   边标注组合方式；
 * - 窗口派生指标：指标节点标注 derivation=WINDOW 与窗口规格摘要（windowSummary）。
 *
 * 现有 Theia「数据血缘」视图（theia-ext/.../views/data-lineage/LineageGraph.tsx）展示的是
 * Marquez 物理表/作业血缘；指标血缘由本模块投影后，经 metricLineageAdapter 转换为 ReactFlow 可渲染图。
 */
import type {
  DesignDocModel,
  DesignDocItem,
  MetricDerivation,
  MetricLineageEdge,
  MetricLineageGraph,
  MetricLineageNode,
  MetricSourceSpec,
  MetricWindowSpec,
} from './types';
import {
  parseDesignCellList,
  resolveMetricDerivation,
  resolveMetricSourceSpec,
} from './design-spec';

/** 窗口规格摘要：如 `partitionBy: customer_id；orderBy: order_date DESC；frame: ROWS BETWEEN ...`。 */
export function metricWindowSummary(spec: MetricWindowSpec | undefined): string {
  if (!spec) return '';
  const parts: string[] = [];
  if (spec.partitionBy?.length) parts.push(`partitionBy: ${spec.partitionBy.join(', ')}`);
  if (spec.orderBy?.length) parts.push(`orderBy: ${spec.orderBy.join(', ')}`);
  if (spec.frame) parts.push(`frame: ${spec.frame}`);
  return parts.join('；');
}

function metricSourceSpecOf(item: DesignDocItem): MetricSourceSpec | undefined {
  const fields = item.fields ?? {};
  const resolution = resolveMetricSourceSpec(fields);
  if (resolution.spec) return resolution.spec;
  const raw = String(fields.sourceTable ?? fields.source ?? '').trim();
  if (!raw) return undefined;
  return { combine: 'SINGLE', sources: [{ table: raw }] };
}

function metricDerivationOf(item: DesignDocItem): { derivation: MetricDerivation; windowSpec?: MetricWindowSpec } {
  const resolved = resolveMetricDerivation(item.fields);
  return {
    derivation: resolved.derivation,
    ...(resolved.derivation === 'WINDOW' && resolved.windowSpec ? { windowSpec: resolved.windowSpec } : {}),
  };
}

/** 由设计文档模型投影指标血缘图（节点 id 稳定、可重复生成）。 */
export function buildMetricLineageGraph(model: DesignDocModel): MetricLineageGraph {
  const nodes: MetricLineageNode[] = [];
  const edges: MetricLineageEdge[] = [];
  const nodeIds = new Set<string>();
  const edgeIds = new Set<string>();
  const addNode = (node: MetricLineageNode): void => {
    if (nodeIds.has(node.id)) return;
    nodeIds.add(node.id);
    nodes.push(node);
  };
  const addEdge = (edge: MetricLineageEdge): void => {
    if (edgeIds.has(edge.id)) return;
    edgeIds.add(edge.id);
    edges.push(edge);
  };

  for (const item of model.indicators) {
    if (item.changeStatus === 'removed') continue;
    const fields = item.fields ?? {};
    const sourceSpec = metricSourceSpecOf(item);
    const combine = sourceSpec?.combine ?? 'SINGLE';
    const sourceTables = (sourceSpec?.sources ?? [])
      .map(ref => String(ref.table ?? '').trim())
      .filter(Boolean);
    const derivation = metricDerivationOf(item);
    const metricNodeId = `metric:${item.code}`;
    const label = String(item.name ?? '').trim() || String(fields.name ?? '').trim() || item.code;
    addNode({
      id: metricNodeId,
      kind: 'metric',
      code: item.code,
      label,
      combine,
      derivation: derivation.derivation,
      ...(derivation.windowSpec ? { windowSpec: derivation.windowSpec } : {}),
      ...(derivation.derivation === 'WINDOW' && derivation.windowSpec
        ? { windowSummary: metricWindowSummary(derivation.windowSpec) }
        : {}),
      sourceTables,
    });

    for (const table of sourceTables) {
      const sourceNodeId = `source_table:${table}`;
      addNode({
        id: sourceNodeId,
        kind: 'source_table',
        table,
        label: table,
        combine,
      });
      addEdge({
        id: `edge:${sourceNodeId}->${metricNodeId}`,
        source: sourceNodeId,
        target: metricNodeId,
        kind: 'source_to_metric',
        combine,
        label: combine,
      });
    }

    const targets = parseDesignCellList(fields.targetTable ?? fields.targetTables);
    for (const target of targets) {
      const targetNodeId = `target_table:${target}`;
      addNode({
        id: targetNodeId,
        kind: 'target_table',
        table: target,
        label: target,
      });
      addEdge({
        id: `edge:${metricNodeId}->${targetNodeId}`,
        source: metricNodeId,
        target: targetNodeId,
        kind: 'metric_to_target',
        label: 'MATERIALIZES',
      });
    }
  }

  return { nodes, edges };
}
