import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  DESIGN_DOC_SCHEMA_VERSION,
  buildMetricLineageGraph,
  type DesignDocModel,
} from '@dataforge/contracts';
import { metricLineageToMarquezLineage } from '../src/browser/dataforge/views/data-lineage/metricLineageAdapter';

function lineageModel(): DesignDocModel {
  return {
    schemaVersion: DESIGN_DOC_SCHEMA_VERSION,
    documentHash: 'a'.repeat(64),
    indicators: [
      {
        code: 'm01_union_gmv',
        name: '合并 GMV',
        fields: {
          sourceTable: 'FULL_OUTER(olist_dwd.dwd_order_fact_d, olist_dwd.dwd_refund_fact_d)',
          sourceSpec: JSON.stringify({
            combine: 'FULL_OUTER',
            sources: [
              { table: 'olist_dwd.dwd_order_fact_d' },
              { table: 'olist_dwd.dwd_refund_fact_d' },
            ],
          }),
          targetTable: 'olist_dws.dws_trade_d',
        },
      },
      {
        code: 'm02_rolling_6d',
        name: '6 日滚动成交额',
        fields: {
          sourceTable: 'olist_dwd.dwd_order_fact_d',
          targetTable: 'olist_dws.dws_trade_d',
          derivation: 'WINDOW',
          windowSpec: JSON.stringify({
            partitionBy: ['customer_id'],
            orderBy: ['order_date DESC'],
            frame: 'ROWS BETWEEN 6 PRECEDING AND CURRENT ROW',
          }),
        },
      },
      {
        code: 'm03_removed',
        name: '已移除指标',
        changeStatus: 'removed',
        fields: {
          sourceTable: 'olist_dwd.dwd_order_fact_d',
          targetTable: 'olist_dws.dws_trade_d',
        },
      },
    ],
    cleaningRules: [],
    qualityRules: [],
    acceptanceItems: [],
    deliveryObjects: [],
    openQuestions: [],
  };
}

describe('指标血缘图数据投影（多来源 / 窗口派生）', () => {
  test('按 sourceSpec.sources 展开多来源节点与边，并标注 combine', () => {
    const graph = buildMetricLineageGraph(lineageModel());
    const m01 = graph.nodes.find(node => node.kind === 'metric' && node.code === 'm01_union_gmv');
    assert.ok(m01);
    assert.equal(m01!.combine, 'FULL_OUTER');
    assert.equal(m01!.derivation, 'SINGLE_AGG');
    assert.deepEqual(m01!.sourceTables, ['olist_dwd.dwd_order_fact_d', 'olist_dwd.dwd_refund_fact_d']);

    const sourceNodes = graph.nodes.filter(node => node.kind === 'source_table');
    assert.deepEqual(
      sourceNodes.map(node => node.table).sort(),
      ['olist_dwd.dwd_order_fact_d', 'olist_dwd.dwd_refund_fact_d'],
    );
    const sourceEdges = graph.edges.filter(edge => edge.kind === 'source_to_metric' && edge.target === 'metric:m01_union_gmv');
    assert.equal(sourceEdges.length, 2);
    assert.ok(sourceEdges.every(edge => edge.combine === 'FULL_OUTER' && edge.label === 'FULL_OUTER'));
    assert.equal(graph.edges.filter(edge => edge.kind === 'metric_to_target' && edge.source === 'metric:m01_union_gmv').length, 1);
    // removed 指标不进入投影
    assert.ok(!graph.nodes.some(node => node.code === 'm03_removed'));
  });

  test('窗口派生指标节点标注 derivation=WINDOW 与窗口规格摘要', () => {
    const graph = buildMetricLineageGraph(lineageModel());
    const m02 = graph.nodes.find(node => node.kind === 'metric' && node.code === 'm02_rolling_6d');
    assert.ok(m02);
    assert.equal(m02!.derivation, 'WINDOW');
    assert.deepEqual(m02!.windowSpec, {
      partitionBy: ['customer_id'],
      orderBy: ['order_date DESC'],
      frame: 'ROWS BETWEEN 6 PRECEDING AND CURRENT ROW',
    });
    assert.equal(m02!.windowSummary, 'partitionBy: customer_id；orderBy: order_date DESC；frame: ROWS BETWEEN 6 PRECEDING AND CURRENT ROW');
    const edge = graph.edges.find(edge => edge.kind === 'source_to_metric' && edge.target === 'metric:m02_rolling_6d');
    assert.equal(edge?.combine, 'SINGLE');
  });

  test('适配为 Marquez Lineage 结构：指标节点 METRIC、表节点 DATASET、边双向闭合', () => {
    const lineage = metricLineageToMarquezLineage(buildMetricLineageGraph(lineageModel()));
    const metricNodes = lineage.graph.filter(node => node.type === 'METRIC');
    assert.equal(metricNodes.length, 2);
    const m02 = metricNodes.find(node => node.id === 'metric:m02_rolling_6d')!;
    assert.equal((m02.data as { derivation?: string }).derivation, 'WINDOW');
    assert.equal((m02.data as { windowSummary?: string }).windowSummary?.includes('partitionBy: customer_id'), true);
    const datasetNodes = lineage.graph.filter(node => node.type === 'DATASET');
    assert.ok(datasetNodes.length >= 2);
    assert.ok(datasetNodes.every(node => 'physicalName' in node.data));
    const m02Node = lineage.graph.find(node => node.id === 'metric:m02_rolling_6d')!;
    assert.equal(m02Node.inEdges.length, 1);
    assert.equal(m02Node.outEdges.length, 1);
    assert.equal(m02Node.inEdges[0]!.label, 'SINGLE');
    const m01Node = lineage.graph.find(node => node.id === 'metric:m01_union_gmv')!;
    assert.ok(m01Node.inEdges.every(edge => edge.label === 'FULL_OUTER'));
  });
});
