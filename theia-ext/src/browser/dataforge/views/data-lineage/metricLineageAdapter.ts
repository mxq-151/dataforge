/**
 * 指标血缘图适配层：把 @dataforge/contracts 的 MetricLineageGraph 投影为
 * ReactFlow（LineageGraph）可渲染的 Marquez Lineage 结构。
 *
 * - 指标节点：NodeType=METRIC，data 携带 derivation / windowSummary / combine；
 * - 来源表/目标表节点：NodeType=DATASET（dataset 节点渲染）；
 * - 边保留来源方向与多来源组合方式标签（SINGLE / UNION_ALL / UNION_DISTINCT / FULL_OUTER）。
 *
 * 数据来源：设计文档模型 2.2（buildMetricLineageGraph），不依赖 Marquez 服务。
 */
import type { MetricLineageGraph, MetricLineageNode } from '@dataforge/contracts';
import type { DatasetData, Lineage, LineageNode, MetricLineageNodeData, NodeType } from '../../types/marquez';

function tableDatasetData(node: MetricLineageNode): DatasetData {
  const table = node.table ?? node.label;
  const namespace = table.includes('.') ? table.slice(0, table.lastIndexOf('.')) : '';
  const name = table.includes('.') ? table.slice(table.lastIndexOf('.') + 1) : table;
  return {
    id: { namespace, name },
    type: 'DATASET',
    name: table,
    physicalName: table,
    createdAt: '',
    updatedAt: '',
    namespace,
    sourceName: 'design-doc',
    fields: [],
    tags: node.kind === 'source_table' ? ['source_table'] : ['target_table'],
    lastModifiedAt: null,
    description: null,
    facets: {},
    currentVersion: '',
  };
}

function metricNodeData(node: MetricLineageNode): MetricLineageNodeData {
  return {
    kind: 'metric',
    code: node.code ?? node.label,
    label: node.label,
    combine: node.combine ?? 'SINGLE',
    derivation: node.derivation ?? 'SINGLE_AGG',
    ...(node.windowSummary ? { windowSummary: node.windowSummary } : {}),
    ...(node.windowSpec ? { windowSpec: node.windowSpec as unknown as Record<string, unknown> } : {}),
    ...(node.sourceTables?.length ? { sourceTables: node.sourceTables } : {}),
  };
}

function marquezNodeType(node: MetricLineageNode): NodeType {
  return node.kind === 'metric' ? 'METRIC' : 'DATASET';
}

/** MetricLineageGraph → Marquez 兼容的 Lineage（供 LineageGraph 复用布局与渲染）。 */
export function metricLineageToMarquezLineage(graph: MetricLineageGraph): Lineage {
  const inEdges = new Map<string, Array<{ origin: string; destination: string }>>();
  const outEdges = new Map<string, Array<{ origin: string; destination: string }>>();
  for (const node of graph.nodes) {
    inEdges.set(node.id, []);
    outEdges.set(node.id, []);
  }
  for (const edge of graph.edges) {
    const single = { origin: edge.source, destination: edge.target, ...(edge.label ? { label: edge.label } : {}) };
    outEdges.get(edge.source)?.push(single);
    inEdges.get(edge.target)?.push(single);
  }
  const nodes: LineageNode[] = graph.nodes.map((node) => ({
    id: node.id,
    type: marquezNodeType(node),
    data: node.kind === 'metric' ? metricNodeData(node) : tableDatasetData(node),
    inEdges: inEdges.get(node.id) ?? [],
    outEdges: outEdges.get(node.id) ?? [],
  }));
  return { graph: nodes };
}

export default metricLineageToMarquezLineage;
