/** Zod 运行时契约；浏览器与 DSH 共用，不依赖 Node API。 */
import { z } from 'zod';
import { DESIGN_DOC_SCHEMA_VERSION } from './types';

const metricSourceTablePattern = /^[a-z][a-z0-9_]*\.[a-z0-9_]+$/;
const metricSourceTimeFieldPattern = /^[A-Za-z_][A-Za-z0-9_]*$/;
const metricSourceDrillableFieldPattern = /^[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*$/;

export const metricSourceRefSchema = z.object({
  table: z.string().trim().regex(metricSourceTablePattern, '必须是规范「库.表」（真实数据库名）'),
  branchFilter: z.string().trim().min(1, 'branchFilter 必须是非空原始过滤表达式').optional(),
  timeField: z.string().trim().regex(metricSourceTimeFieldPattern, 'timeField 必须是列名标识符 [A-Za-z_][A-Za-z0-9_]*').optional(),
  drillableFields: z.array(
    z.string().trim().regex(metricSourceDrillableFieldPattern, 'drillableFields 元素必须是「库.表.列」三段式全限定字段'),
  ).min(1, 'drillableFields 必须是非空列表').optional(),
}).strict();

export const metricSourceSpecSchema = z.object({
  combine: z.enum(['SINGLE', 'UNION_ALL', 'UNION_DISTINCT', 'FULL_OUTER']),
  sources: z.array(metricSourceRefSchema).min(1),
}).strict().superRefine((spec, context) => {
  if (spec.combine === 'SINGLE' && spec.sources.length > 1) {
    context.addIssue({
      code: 'custom',
      message: 'sourceSpec.combine=SINGLE 只允许 1 个来源表',
      path: ['sources'],
    });
  }
  if (spec.combine !== 'SINGLE' && spec.sources.length < 2) {
    context.addIssue({
      code: 'custom',
      message: `sourceSpec.combine=${spec.combine} 至少需要 2 个来源表`,
      path: ['sources'],
    });
  }
  const seen = new Set<string>();
  for (const source of spec.sources) {
    const key = source.table.toLowerCase();
    if (seen.has(key)) {
      context.addIssue({
        code: 'custom',
        message: `sourceSpec.sources 存在重复来源表 ${source.table}`,
        path: ['sources'],
      });
    }
    seen.add(key);
  }
});

export const metricDerivationSchema = z.enum(['SINGLE_AGG', 'WINDOW']);

export const metricWindowSpecSchema = z.object({
  partitionBy: z.array(z.string().trim().min(1)).optional(),
  orderBy: z.array(z.string().trim().min(1)).optional(),
  frame: z.string().trim().min(1).optional(),
}).strict();

export const designDocItemSchema = z.object({
  code: z.string().trim().min(1).max(160),
  name: z.string().optional(),
  fields: z.record(z.string(), z.string()).default({}),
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
  ruleCode: z.string().trim().min(1),
  sourceTable: z.string().optional(),
  targetTable: z.string().optional(),
  action: z.string().optional(),
  target: z.string().optional(),
  version: z.string().optional(),
  params: z.string().optional(),
  targetLayer: z.string().optional(),
  meaning: z.string().optional(),
  exception: z.string().optional(),
  owner: z.string().optional(),
}).passthrough();

export const warehouseDesignQualityMappingSchema = z.object({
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

export const warehouseDesignMetricTimeBindingSchema = z.object({
  metricCode: z.string().trim().min(1),
  field: z.string().trim().min(1),
  grain: z.string().trim().min(1),
  role: z.string().trim().min(1),
  timezone: z.string().trim().min(1),
  alignment: z.string().trim().min(1),
  requiredFilter: z.boolean().default(false),
  remark: z.string().optional(),
}).strict();

export const warehouseDesignTableRelationSchema = z.object({
  code: z.string().trim().min(1),
  leftTable: z.string().trim().min(1),
  leftFields: z.array(z.string().trim().min(1)).default([]),
  rightTable: z.string().trim().min(1),
  rightFields: z.array(z.string().trim().min(1)).default([]),
  cardinality: z.string().trim().min(1),
  remark: z.string().optional(),
}).strict();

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
  ordinal: z.number().int().optional(),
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
  metricTimeBindings: z.array(warehouseDesignMetricTimeBindingSchema).default([]),
  tableRelations: z.array(warehouseDesignTableRelationSchema).default([]),
  fieldHierarchies: z.array(warehouseDesignFieldHierarchySchema).default([]),
  fieldAliases: z.array(warehouseDesignFieldAliasSchema).default([]),
}).passthrough();

export const designDocModelSchema = z.object({
  schemaVersion: z.literal(DESIGN_DOC_SCHEMA_VERSION),
  indicators: z.array(designDocItemSchema).default([]),
  cleaningRules: z.array(designDocItemSchema).default([]),
  qualityRules: z.array(designDocItemSchema).default([]),
  acceptanceItems: z.array(designDocItemSchema).default([]),
  deliveryObjects: z.array(designDocItemSchema).default([]),
  openQuestions: z.array(designDocOpenQuestionSchema).default([]),
  design: warehouseDesignSchema.optional(),
}).passthrough();
