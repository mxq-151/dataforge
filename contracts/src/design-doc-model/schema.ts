/** Zod 运行时契约；浏览器与 DSH 共用，不依赖 Node API。 */
import { z } from 'zod';
import { DESIGN_DOC_SCHEMA_VERSION } from './types';

const hashSchema = z.string().regex(/^(?:sha256:)?[a-fA-F0-9]{64}$/, '必须是 sha256 十六进制摘要');

export const designDocItemSchema = z.object({
  code: z.string().trim().min(1).max(160),
  name: z.string().optional(),
  assetId: z.string().optional(),
  proposedId: z.string().optional(),
  docRef: z.string().optional(),
  fields: z.record(z.string(), z.string()).default({}),
  extra: z.record(z.string(), z.unknown()).optional(),
  changeStatus: z.enum(['added', 'changed', 'removed', 'unchanged']).optional(),
  contentHash: z.string().optional(),
}).passthrough();

export const designDocOpenQuestionSchema = z.object({
  code: z.string().trim().min(1),
  question: z.string().min(1),
  category: z.string().optional(),
  blocking: z.boolean().optional(),
  status: z.string().optional(),
  affects: z.array(z.string()).optional(),
}).passthrough();

export const warehouseDesignLayerSchema = z.object({
  code: z.string().trim().min(1).max(32),
  purpose: z.string().optional(),
}).passthrough();

export const warehouseDesignTableMappingSchema = z.object({
  code: z.string().trim().min(1).max(160),
  deliveryCode: z.string().trim().min(1).optional(),
  layer: z.string().trim().min(1).max(32),
  database: z.string().trim().min(1).max(128).optional(),
  table: z.string().trim().min(1).max(160),
  engine: z.string().optional(),
  grain: z.string().optional(),
  materializes: z.array(z.string().trim().min(1)).default([]),
  sources: z.array(z.string().trim().min(1)).optional(),
}).passthrough();

export const warehouseDesignCleaningMappingSchema = z.object({
  code: z.string().trim().min(1).max(160),
  ruleCode: z.string().trim().min(1),
  sourceTable: z.string().optional(),
  targetTable: z.string().optional(),
  targetLayer: z.string().optional(),
  engine: z.string().optional(),
  targetFields: z.string().optional(),
  targetLevel: z.string().optional(),
  params: z.string().optional(),
  exception: z.string().optional(),
  meaning: z.string().optional(),
  owner: z.string().optional(),
  priority: z.string().optional(),
  executionOrder: z.string().optional(),
  version: z.string().optional(),
}).passthrough();

export const warehouseDesignQualityMappingSchema = z.object({
  code: z.string().trim().min(1).max(160),
  ruleCode: z.string().trim().min(1),
  targetTable: z.string().optional(),
  targetField: z.string().optional(),
  ruleType: z.string().optional(),
  params: z.string().optional(),
  threshold: z.string().optional(),
  acceptance: z.string().optional(),
  metricRef: z.string().optional(),
  meaning: z.string().optional(),
  owner: z.string().optional(),
  severity: z.string().optional(),
  handling: z.string().optional(),
  trigger: z.string().optional(),
}).passthrough();

export const warehouseDesignGrainVocabularySchema = z.object({
  entities: z.array(z.object({
    atom: z.string().trim().min(1),
    columns: z.array(z.string().trim().min(1)),
  }).passthrough()).optional(),
  rollups: z.array(z.object({
    from: z.string().trim().min(1),
    to: z.string().trim().min(1),
    keyColumns: z.array(z.string().trim().min(1)).default([]),
  }).passthrough()).optional(),
}).passthrough();

export const warehouseDesignValueDomainValueSchema = z.object({
  code: z.string().trim().min(1).max(128),
  label: z.string().optional(),
  description: z.string().optional(),
  aliases: z.array(z.string().trim().min(1)).optional(),
  ordinal: z.number().int().optional(),
  parentCode: z.string().optional(),
}).strict();

export const warehouseDesignValueDomainSchema = z.object({
  name: z.string().trim().min(1).max(128),
  label: z.string().optional(),
  valueType: z.string().trim().min(1),
  source: z.string().trim().optional(),
  sourceTable: z.string().trim().optional(),
  values: z.array(warehouseDesignValueDomainValueSchema).default([]),
  usedBy: z.array(z.string().trim().min(1)).optional(),
  remark: z.string().optional(),
}).strict();

export const warehouseDesignMetricDrillSchema = z.object({
  metricCode: z.string().trim().min(1),
  sliceableBy: z.array(z.string().trim().min(1)).optional(),
}).strict();

export const warehouseDesignFieldHierarchySchema = z.object({
  child: z.string().trim().min(1),
  parent: z.string().trim().min(1),
  remark: z.string().optional(),
}).strict();

export const warehouseDesignFieldAliasSchema = z.object({
  field: z.string().trim().min(1),
  aliases: z.array(z.string().trim().min(1)).default([]),
  remark: z.string().optional(),
}).strict();

export const warehouseDesignSchema = z.object({
  layers: z.array(warehouseDesignLayerSchema).default([]),
  tableMappings: z.array(warehouseDesignTableMappingSchema).default([]),
  cleaningMappings: z.array(warehouseDesignCleaningMappingSchema).default([]),
  qualityMappings: z.array(warehouseDesignQualityMappingSchema).default([]),
  grainVocabulary: warehouseDesignGrainVocabularySchema.optional(),
  valueDomains: z.array(warehouseDesignValueDomainSchema).default([]),
  metricDrills: z.array(warehouseDesignMetricDrillSchema).default([]),
  fieldHierarchies: z.array(warehouseDesignFieldHierarchySchema).default([]),
  fieldAliases: z.array(warehouseDesignFieldAliasSchema).default([]),
}).passthrough();

export const designDocModelSchema = z.object({
  schemaVersion: z.literal(DESIGN_DOC_SCHEMA_VERSION),
  documentHash: hashSchema,
  indicators: z.array(designDocItemSchema).default([]),
  cleaningRules: z.array(designDocItemSchema).default([]),
  qualityRules: z.array(designDocItemSchema).default([]),
  acceptanceItems: z.array(designDocItemSchema).default([]),
  deliveryObjects: z.array(designDocItemSchema).default([]),
  openQuestions: z.array(designDocOpenQuestionSchema).default([]),
  design: warehouseDesignSchema.optional(),
  extra: z.record(z.string(), z.unknown()).optional(),
}).passthrough();
