import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  emptyModelSpec,
  entityKindLabel,
  normalizeModelSpec,
  roleLabel,
  semanticTypeLabel,
  tableRoleLabel
} from '../src/browser/dataforge/views/ontology-modeling/ontologyModelSpec.js';
import { extractFactBase, validateBlueprint } from '@dataforge/contracts/ontology';
import {
  CANVAS_RADIAL_OPTIONS,
  radialLayout,
  toCanvasModel
} from '../src/browser/dataforge/views/ontology-modeling/modelingGraphAdapter.js';

test('emptyModelSpec 与 normalizeModelSpec 保持 v2 契约形状', () => {
  const empty = emptyModelSpec();
  assert.equal(empty.schemaVersion, 'business-model/v2');
  assert.deepEqual(empty.meta.stats, {
    tables: 0, columns: 0, ignoredTables: 0, ignoredColumns: 0,
    entities: 0, attributes: 0, relations: 0, openQuestions: 0
  });
  const normalized = normalizeModelSpec({
    schemaVersion: 'business-model/v2',
    meta: { modelKey: 'mk_test', blueprintRevision: 2, stats: { tables: 1 } },
    domains: [{ code: 'trade', name: '交易域' }],
    entities: [{
      code: 'order', name: '订单', kind: 'event', domainCode: 'trade', grain: '每单一行',
      attributes: [{ code: 'order_id', name: '订单ID', role: 'key', semanticType: 'identifier', evidence: [] }],
      evidence: []
    }],
    relations: [],
    tableMappings: [],
    openQuestions: []
  });
  assert.equal(normalized.meta.modelKey, 'mk_test');
  assert.equal(normalized.entities[0].code, 'order');
  assert.equal(normalized.entities[0].attributes[0].role, 'key');
});

test('展示标签辅助', () => {
  assert.equal(entityKindLabel('aggregate'), '汇总数据集');
  assert.equal(roleLabel('measure'), '度量');
  assert.equal(semanticTypeLabel('status'), '状态');
  assert.equal(tableRoleLabel('ignored'), '已忽略');
});

test('共享契约在校验预算下可用于蓝图校验', () => {
  const context = {
    digest: 'sha256:test',
    databaseName: 'test',
    tables: [{
      tableAssetId: 'table:hive/test/t_order',
      tableName: 't_order',
      tableComment: 't_order 订单表',
      columns: [
        { name: 'order_id', type: 'string', comment: '订单ID', nullable: false, primaryKey: true, fieldAssetId: 'table:hive/test/t_order/order_id' }
      ],
      constraints: [{ type: 'PRIMARY_KEY', name: 'PRIMARY_KEY:order_id', columns: ['order_id'] }]
    }]
  };
  const facts = extractFactBase(context);
  const result = validateBlueprint({
    schemaVersion: 'blueprint/v2',
    revision: 1,
    status: 'draft',
    domains: [{ code: 'trade', name: '交易域' }],
    entities: [{ code: 'order', name: '订单', kind: 'event', domainCode: 'trade', grain: '每行一笔订单', evidence: [{ type: 'ddl_comment', tableAssetId: 'table:hive/test/t_order', quote: 't_order 订单表' }] }],
    tableDispositions: [{ tableAssetId: 'table:hive/test/t_order', tableName: 't_order', role: 'carrier', entityCodes: ['order'], evidence: [{ type: 'ddl_comment', tableAssetId: 'table:hive/test/t_order', quote: 't_order 订单表' }] }],
    relations: [],
    ignoredRelationCandidates: [],
    glossary: [],
    openQuestions: []
  }, context, { facts });
  assert.equal(result.ok, true);
});

test('v2 模型可投影为画布模型并生成中心发散布局', () => {
  const model: any = {
    schemaVersion: 'business-model/v2',
    meta: { modelKey: 'mk_graph', blueprintRevision: 1, stats: {}, relationLedger: { ignoredCandidates: [], openQuestionCandidates: [] }, tableLedger: { carrierOverrides: [] } },
    domains: [{ code: 'trade', name: '交易域' }, { code: 'customer', name: '客户域' }],
    entities: [
      { code: 'order', name: '订单', kind: 'event', domainCode: 'trade', grain: '每单一行', attributes: [{ code: 'order_id', name: '订单ID', role: 'key', semanticType: 'identifier', evidence: [] }, { code: 'order_status', name: '订单状态', role: 'dimension', semanticType: 'status', evidence: [], valueDomain: { source: 'ddl_comment', values: [{ code: 'paid', label: '已支付' }] } }], evidence: [] },
      { code: 'customer', name: '客户', kind: 'subject', domainCode: 'customer', grain: '每客户一行', attributes: [{ code: 'customer_id', name: '客户ID', role: 'key', semanticType: 'identifier', evidence: [] }], evidence: [] },
      { code: 'order_item', name: '订单明细', kind: 'detail', domainCode: 'trade', grain: '每单每商品一行', attributes: [], evidence: [] }
    ],
    relations: [
      { code: 'order_customer', name: '下单客户', fromEntity: 'order', toEntity: 'customer', kind: 'reference', cardinality: 'many_to_one', optional: false, bindings: [{ bindingId: 'b1', fromTableAssetId: 't_order', fromColumns: ['customer_id'], fromFieldAssetIds: ['f1'], toTableAssetId: 't_customer', toColumns: ['customer_id'], toFieldAssetIds: ['f2'], type: 'declared_fk' }], evidence: [] },
      { code: 'order_item_order', name: '订单明细', fromEntity: 'order_item', toEntity: 'order', kind: 'composition', cardinality: 'many_to_one', optional: false, bindings: [], evidence: [] }
    ],
    tableMappings: [
      { tableAssetId: 't_order', tableName: 'olist_orders', role: 'carrier', entityCodes: ['order'], columnBindings: [], ignoredColumns: [], evidence: [] },
      { tableAssetId: 't_customer', tableName: 'olist_customers', role: 'carrier', entityCodes: ['customer'], columnBindings: [], ignoredColumns: [], evidence: [] },
      { tableAssetId: 't_item', tableName: 'olist_order_items', role: 'carrier', entityCodes: ['order_item'], columnBindings: [], ignoredColumns: [], evidence: [] }
    ],
    openQuestions: []
  };
  const canvas = toCanvasModel(model);
  assert.equal(canvas.entities.length, 3);
  assert.equal(canvas.entities[0].entityKind, 'event');
  assert.equal(canvas.entities[0].representedBy[0], 'olist_orders');
  assert.equal(canvas.entities[0].enumIndividuals?.[0]?.label, '已支付');
  assert.equal(canvas.relations.length, 2);
  const layout = radialLayout(canvas, CANVAS_RADIAL_OPTIONS);
  assert.ok(layout.centerCode);
  assert.equal(Object.keys(layout.positions).length, 3);
  assert.ok(layout.width > 0 && layout.height > 0);
});
