/** Zod 运行时契约；浏览器与 DSH 共用，不依赖 Node API。 */
import { z } from 'zod';
import { REQUIREMENT_MODEL_SCHEMA_VERSION } from './types';

const hashSchema = z.string().regex(/^(?:sha256:)?[a-fA-F0-9]{64}$/, '必须是 sha256 十六进制摘要');

export const requirementModelItemSchema = z.object({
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

export const requirementOpenQuestionSchema = z.object({
  code: z.string().trim().min(1),
  question: z.string().min(1),
  category: z.string().optional(),
  blocking: z.boolean().optional(),
  status: z.string().optional(),
  affects: z.array(z.string()).optional(),
}).passthrough();

export const requirementModelSchema = z.object({
  schemaVersion: z.literal(REQUIREMENT_MODEL_SCHEMA_VERSION),
  documentHash: hashSchema,
  indicators: z.array(requirementModelItemSchema).default([]),
  cleaningRules: z.array(requirementModelItemSchema).default([]),
  qualityRules: z.array(requirementModelItemSchema).default([]),
  acceptanceItems: z.array(requirementModelItemSchema).default([]),
  deliveryObjects: z.array(requirementModelItemSchema).default([]),
  openQuestions: z.array(requirementOpenQuestionSchema).default([]),
  extra: z.record(z.string(), z.unknown()).optional(),
}).passthrough();

export type ParsedRequirementModel = z.infer<typeof requirementModelSchema>;
