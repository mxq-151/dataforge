import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeModelSpec } from '../src/browser/dataforge/views/ontology-modeling/ontologyModelSpec.js';

test('normalizeModelSpec：保留字段值域并修复旧反向外键证据', () => {
  const table = 'table:hive/app_core/app_order';
  const field = `${table}/order_id`;
  const model = normalizeModelSpec({
    specVersion: 'model-spec/v1',
    domains: [],
    entities: [
      {
        entityCode: 'order',
        name: '订单',
        representedBy: [table],
        naturalKey: ['order_id'],
        attributes: [{
          attributeCode: 'order_id',
          name: '订单ID',
          sourceFieldId: field,
          role: 'natural_key',
          valueDomain: {
            allowedValues: [{ code: '1', label: '已创建' }],
            source: 'ddl_declared',
            confirmed: true
          }
        }]
      },
      { entityCode: 'customer', name: '客户', representedBy: ['table:hive/app_core/app_customer'] }
    ],
    relations: [
      {
        relationCode: 'fk_order_customer',
        fromEntity: 'order',
        toEntity: 'customer',
        cardinality: 'many_to_one',
        derivation: 'declared_fk',
        inverseOf: 'order_customer_orders',
        evidence: [{
          tableAssetId: table,
          constraintName: 'fk_customer',
          fromColumns: ['customer_id'],
          toColumns: ['customer_id']
        }]
      },
      {
        relationCode: 'order_customer_orders',
        fromEntity: 'customer',
        toEntity: 'order',
        cardinality: 'one_to_many',
        derivation: 'declared_fk',
        inverseOf: 'fk_order_customer',
        evidence: []
      }
    ]
  });

  const attribute = model.entities.find(entity => entity.entityCode === 'order')?.attributes[0];
  assert.deepEqual(attribute?.valueDomain?.allowedValues, [{ code: '1', label: '已创建' }]);
  // 非人工确认来源不能被标记为 confirmed。
  assert.equal(attribute?.valueDomain?.confirmed, undefined);
  const inverse = model.relations.find(relation => relation.relationCode === 'order_customer_orders');
  assert.equal(inverse?.evidence.length, 1);
  assert.equal(inverse?.evidence[0]?.constraintName, 'fk_customer');
});
