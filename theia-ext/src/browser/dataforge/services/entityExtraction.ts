/**
 * 表级实体关系抽取（前端驱动 agentkit）。
 *
 * 流程：前端把「表 + 字段 + 主键/外键」上下文交给 agentkit 中专用的 `er-extractor`
 * （kit: entity-extract），要求其按 JSON Schema 返回业务实体/关系草稿；本模块只负责
 * 调用 opencode 会话并把结果归一化。是否提交后端由界面上的用户确认，本模块不写本体。
 *
 * 纯模型（类型 / prompt / schema / 归一化）在 ./entityExtractionModel，可独立单测。
 */

import { createOpencodeClient, type OpencodeClient } from '@opencode-ai/sdk/v2/client';
import { getApiHost, getAuthToken } from '../api/index';
import { ensureOpencodeStarted, readAgentConfig } from './opencodeLifecycle';
import {
  ENTITY_EXTRACTION_AGENT,
  ENTITY_EXTRACTION_SCHEMA,
  buildEntityExtractionPrompt,
  normalizeEntityExtraction,
  validateExtractionForSubmit
} from './entityExtractionModel';
import type { EntityExtractionResult, EntityExtractionRunParams } from './entityExtractionModel';

export {
  ENTITY_EXTRACTION_AGENT,
  ENTITY_EXTRACTION_SCHEMA,
  buildEntityExtractionPrompt,
  normalizeEntityExtraction,
  validateExtractionForSubmit
};
export type {
  EntityExtractionResult,
  EntityExtractionRunParams,
  EntityKind,
  ExtractedAttribute,
  ExtractedEntity,
  ExtractedRelation,
  ExtractedRelationEvidence,
  ExtractionField,
  PhysicalForeignKey,
  RelatedTableDomains
} from './entityExtractionModel';

let clientPromise: Promise<OpencodeClient> | null = null;

/** 懒创建 opencode 客户端：确保服务已启动后再连接，失败下次重试。 */
async function getClient(): Promise<OpencodeClient> {
  if (!clientPromise) {
    clientPromise = (async () => {
      const config = readAgentConfig();
      await ensureOpencodeStarted();
      return createOpencodeClient({
        baseUrl: config.opencodeServerUrl,
        authToken: (await getAuthToken()) ?? undefined,
        permissionMode: config.permissionMode,
        apiHost: getApiHost()
      } as unknown as Parameters<typeof createOpencodeClient>[0]);
    })().catch(error => {
      clientPromise = null;
      throw error;
    });
  }
  return clientPromise;
}

const errorText = (error: unknown): string => {
  if (error instanceof Error) {
    return error.message;
  }
  if (error && typeof error === 'object' && 'message' in error) {
    return String((error as { message: unknown }).message);
  }
  return JSON.stringify(error);
};

/**
 * 前端驱动 agentkit 执行一次表级抽取。
 *
 * 使用 opencode 的 `format: json_schema` 约束输出，直接拿到结构化草稿；
 * 会话在结束后删除，避免抽取批次污染开发助手的会话列表。
 */
export async function runEntityExtraction(params: EntityExtractionRunParams): Promise<EntityExtractionResult> {
  const client = await getClient();
  const created = await client.session.create({ title: `实体关系抽取 ${params.tableName}` });
  if (created.error) {
    throw new Error(`创建抽取会话失败：${errorText(created.error)}`);
  }
  const sessionId = created.data?.id;
  if (!sessionId) {
    throw new Error('创建抽取会话失败：服务端未返回 sessionId');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 180_000);
  try {
    const result = await client.session.prompt(
      {
        sessionID: sessionId,
        agent: ENTITY_EXTRACTION_AGENT,
        parts: [{ type: 'text', text: buildEntityExtractionPrompt(params) }],
        format: { type: 'json_schema', schema: ENTITY_EXTRACTION_SCHEMA, retryCount: 2 }
      },
      { signal: controller.signal }
    );
    if (result.error) {
      throw new Error(`抽取 agent 调用失败：${errorText(result.error)}`);
    }
    const structured = result.data?.info?.structured;
    if (!structured) {
      throw new Error('抽取 agent 未返回结构化结果（请确认模型支持 JSON Schema 输出）');
    }
    return normalizeEntityExtraction(structured);
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error('抽取超时（180 秒），请稍后重试');
    }
    throw error;
  } finally {
    clearTimeout(timer);
    void client.session.delete({ sessionID: sessionId }).catch(() => undefined);
  }
}
