/**
 * 手动「回写本体」：设计文档 → 本体草稿/删除墓碑。
 *
 * agent 不自动写入本体。只有用户在文件树/编辑器右键确认后才调用本服务；
 * 写入的是待审批草稿（或 removed 条目的删除墓碑），不执行审批和全局发布。
 */
import { injectable, inject } from '@theia/core/shared/inversify';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { URI } from '@theia/core/lib/common/uri';
import { EditorManager } from '@theia/editor/lib/browser/editor-manager';
import { DataforgeService } from '../../dataforge-service';
import { MarkdownDocumentService } from '../editor/markdown-document-service';
import type { FileOpResult } from '../explorer/file-operations';
import { isPathUnder, toRelativePath, getBaseName } from '../utils/pathUtils';
import {
  designDocModelPathForDoc,
  designDocModelSchema,
  verifyDesignDocModel,
  buildDesignDocProposalPlan,
  type DesignDocModel,
  type DesignDocProposalPlan,
} from '@dataforge/contracts';
import { workspaceAssetsApi } from '../api/workspaceAssets';
import { validateProposalRules } from '../api/sqlRuleValidation';
import { ApiError } from '../api';

const asMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

async function sha256(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join('');
}

export interface AssetsProposalPreview {
  ok: true;
  batchId: string;
  total: number;
  writes: number;
  removals: number;
  /** 上次批次写入、当前模型已不存在，且经用户在预览中确认删除的资产。 */
  stale: number;
  staleAssetIds: string[];
  warning?: string;
  docPath: string;
}

export interface AssetsProposalResult extends FileOpResult {
  batchId?: string;
  written?: number;
  deleted?: number;
  /** 未审批草稿不能直接写墓碑，需要用户在资产审批中先审批再删除。 */
  skippedDrafts?: number;
  failed?: number;
  deletedCandidates?: number;
}

@injectable()
export class AssetsProposalService {
  @inject(FileService)
  protected readonly fileService: FileService;

  @inject(EditorManager)
  protected readonly editorManager: EditorManager;

  @inject(MarkdownDocumentService)
  protected readonly markdownService: MarkdownDocumentService;

  @inject(DataforgeService)
  protected readonly dataforge: DataforgeService;

  /** 右键后只做只读检查与计划预览，不写任何资产。 */
  async preview(path: string): Promise<AssetsProposalPreview | { ok: false; error: string }> {
    try {
      const loaded = await this.loadPlan(path);
      if (!loaded.ok) return loaded;
      let staleAssetIds: string[] = [];
      let warning: string | undefined;
      try {
        staleAssetIds = await this.staleBatchAssetIds(loaded.plan);
      } catch (error) {
        warning = `无法读取批次旧资产，本次只处理模型内条目：${asMessage(error)}`;
      }
      return {
        ok: true,
        batchId: loaded.plan.batchId,
        total: loaded.plan.assets.length,
        writes: loaded.plan.assets.length - loaded.plan.removed.length,
        removals: loaded.plan.removed.length,
        stale: staleAssetIds.length,
        staleAssetIds,
        ...(warning ? { warning } : {}),
        docPath: loaded.docPath,
      };
    } catch (error) {
      return { ok: false, error: asMessage(error) };
    }
  }

  async submit(path: string, confirmedStaleAssetIds: string[] = []): Promise<AssetsProposalResult> {
    let loaded: Awaited<ReturnType<AssetsProposalService['loadPlan']>>;
    try {
      loaded = await this.loadPlan(path);
    } catch (error) {
      return { ok: false, error: asMessage(error) };
    }
    if (!loaded.ok) return loaded;

    const { plan } = loaded;
    const failures: string[] = [];
    let written = 0;
    let deleted = 0;
    let skippedDrafts = 0;

    // 只删除预览中已经展示并经用户确认的“批次内已消失”资产。
    for (const assetId of new Set(confirmedStaleAssetIds)) {
      try {
        if (plan.assets.some(asset => asset.assetId === assetId)) continue;
        const head = await workspaceAssetsApi.head(assetId);
        if (head.data.deleteTag === 1) continue;
        if (head.data.entityType === 'SourceField') continue;
        if (head.data.state === 'draft' || head.data.assetState === 0) {
          skippedDrafts += 1;
          continue;
        }
        await workspaceAssetsApi.remove(assetId, head.data.assetVersion);
        deleted += 1;
      } catch (error) {
        failures.push(`${assetId}: ${asMessage(error)}`);
      }
    }

    for (const asset of plan.assets) {
      try {
        if (asset.removed) {
          const head = await workspaceAssetsApi.head(asset.assetId);
          if (head.data.deleteTag === 1) continue;
          if (head.data.state === 'draft' || head.data.assetState === 0) {
            skippedDrafts += 1;
            continue;
          }
          await workspaceAssetsApi.remove(asset.assetId, head.data.assetVersion);
          deleted += 1;
          continue;
        }
        if (asset.relationPatch || asset.payloadPatch) {
          await this.writeRelationPatch(asset.assetId, asset.relationPatch ?? {}, plan.batchId, asset.payloadPatch);
          written += 1;
          continue;
        }
        await this.writeDraft(asset.assetId, asset.entityType, asset.content, plan.batchId);
        written += 1;
      } catch (error) {
        failures.push(`${asset.assetId}: ${asMessage(error)}`);
      }
    }

    // 删除检测是只读核对：没有发布版或后端尚未升级时不把已完成的写入判为失败。
    let deletedCandidates: number | undefined;
    try {
      const impact = await workspaceAssetsApi.listBatchDeleted({ batchId: plan.batchId, limit: 500 });
      deletedCandidates = impact.data.total;
    } catch {
      deletedCandidates = undefined;
    }

    const summary = `批次 ${plan.batchId}：写入 ${written} 项，删除 ${deleted} 项`
      + (skippedDrafts > 0 ? `；${skippedDrafts} 项未审批草稿未删除，请先在资产审批中处理` : '')
      + (deletedCandidates !== undefined ? `；批次删除检测候选 ${deletedCandidates} 项` : '')
      + '。草稿需在「知识库 → 资产审批」中人工审批，之后再全局发布。';
    if (failures.length > 0) {
      return {
        ok: false,
        batchId: plan.batchId,
        written,
        deleted,
        skippedDrafts,
        failed: failures.length,
        deletedCandidates,
        error: `${summary}\n失败 ${failures.length} 项：\n${failures.slice(0, 12).join('\n')}${failures.length > 12 ? `\n…另有 ${failures.length - 12} 项` : ''}`,
      };
    }
    return {
      ok: true,
      path,
      batchId: plan.batchId,
      written,
      deleted,
      skippedDrafts,
      deletedCandidates,
      message: summary,
    };
  }

  /** 只读列出本批次中不在当前模型计划内的活跃资产，供用户确认是否删除。 */
  protected async staleBatchAssetIds(plan: DesignDocProposalPlan): Promise<string[]> {
    const plannedIds = new Set(plan.assets.map(asset => asset.assetId));
    const stale: string[] = [];
    let offset = 0;
    for (;;) {
      const batch = await workspaceAssetsApi.listBatch({ batchId: plan.batchId, offset, limit: 200 });
      const records = batch.data?.records ?? [];
      for (const asset of records) {
        // SourceField 是本体既有的外部资产，design 文档只合并关系补丁，绝不能作为批次残留被删除。
        if (asset.entityType === 'SourceField') continue;
        if (!asset.entityType && /^table:[^/]+\/[^/]+\/[^/]+\/[^/]+$/.test(asset.assetId ?? '')) continue;
        if (asset.deleteTag !== 1 && !plannedIds.has(asset.assetId)) stale.push(asset.assetId);
      }
      if (records.length === 0 || offset + records.length >= (batch.data?.total ?? records.length)) break;
      offset += records.length;
    }
    return stale;
  }

  /**
   * 合并既有 SourceField 资产的补丁：
   * relations 补丁（usesValueDomain / parentField）与 payload 补丁（aliases）分别按指定键覆盖，
   * 读取当前头 payload/relations 后原样保留其它内容，不覆盖字段其它字段。
   */
  protected async writeRelationPatch(
    assetId: string,
    patch: Record<string, unknown>,
    batchId: string,
    payloadPatch?: Record<string, unknown>,
  ): Promise<void> {
    let detail: {
      entityType: string;
      deleteTag: number;
      payload?: Record<string, unknown> | null;
      relations?: Record<string, unknown> | null;
    };
    try {
      detail = (await workspaceAssetsApi.detail(assetId)).data;
    } catch (error) {
      throw new Error(`读取字段资产失败，无法写入补丁：${asMessage(error)}`);
    }
    if (!detail || detail.deleteTag === 1) {
      throw new Error(`字段资产 ${assetId} 不存在或已删除，无法写入补丁；请先发布对应 SourceField`);
    }
    const existingRelations = detail.relations && typeof detail.relations === 'object'
      ? detail.relations
      : {};
    const existingPayload = detail.payload && typeof detail.payload === 'object'
      ? detail.payload
      : {};
    await this.writeDraft(assetId, detail.entityType || 'SourceField', {
      payload: { ...existingPayload, ...(payloadPatch ?? {}) },
      relations: { ...existingRelations, ...patch },
    }, batchId);
  }

  protected async writeDraft(
    assetId: string,
    entityType: string,
    content: { payload: Record<string, unknown>; relations: Record<string, unknown> },
    batchId: string,
  ): Promise<void> {
    let head: { assetVersion: number; contentHash: string | null; state?: string; assetState?: number; deleteTag: number } | undefined;
    try {
      head = (await workspaceAssetsApi.head(assetId)).data;
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== 404) throw error;
    }
    if (!head || head.deleteTag === 1) {
      await workspaceAssetsApi.createDraft(assetId, entityType, content, batchId);
      return;
    }
    if (head.state === 'draft' || head.assetState === 0) {
      await workspaceAssetsApi.updateDraft(assetId, head.assetVersion, content, head.contentHash, batchId);
      return;
    }
    // 已审批/已发布资产没有可直接编辑的草稿。后端 createDraft 会基于当前头派生新版本。
    await workspaceAssetsApi.createDraft(assetId, entityType, content, batchId);
  }

  protected async loadPlan(path: string): Promise<
    { ok: true; plan: DesignDocProposalPlan; docPath: string }
    | { ok: false; error: string }
  > {
    const docPathResult = this.relativeDocPath(path);
    if (!docPathResult.ok) return docPathResult;
    const { docPath } = docPathResult;
    const dirty = this.dirtyReason(path);
    if (dirty) return { ok: false, error: dirty };

    let document: string;
    try {
      document = (await this.fileService.read(URI.fromFilePath(path))).value;
    } catch (error) {
      return { ok: false, error: `读取设计文档失败：${asMessage(error)}` };
    }

    const pathInfo = designDocModelPathForDoc(docPath);
    if (!pathInfo) {
      return { ok: false, error: '只有 docs/<域>/<域>_数仓设计.md 可以提交回写本体' };
    }
    let model: DesignDocModel;
    try {
      const modelUri = this.modelUri(pathInfo.modelPath);
      const raw = JSON.parse((await this.fileService.read(modelUri)).value) as unknown;
      model = designDocModelSchema.parse(raw) as DesignDocModel;
    } catch (error) {
      return {
        ok: false,
        error: `读取结构化设计模型失败：${asMessage(error)}。请先由 docs-agent 通过 docs_designDoc 生成并定稿。`,
      };
    }

    const actualDocumentHash = await sha256(document);
    const verification = verifyDesignDocModel({ model, document, actualDocumentHash });
    if (!verification.ok) {
      return {
        ok: false,
        error: `设计文档模型未通过一致性校验：${verification.issues.map(issue => issue.message).join('；')}`,
      };
    }
    const projectName = this.dataforge.selectedProject?.name?.trim();
    if (!projectName) return { ok: false, error: '缺少当前项目名称，无法生成 batchId' };
    // 预览与确认提交都重新实时 parse：不信模型中的旧回执、computation/params/expression。
    const validation = await validateProposalRules(model);
    if (!validation.ok) return { ok: false, error: validation.error };
    const plan = buildDesignDocProposalPlan({
      model,
      docPath,
      projectName,
      ruleValidations: validation.validations,
    });
    if (plan.assets.length === 0) return { ok: false, error: '设计模型中没有可提交的条目' };
    return { ok: true, plan, docPath };
  }

  protected relativeDocPath(path: string): { ok: true; docPath: string } | { ok: false; error: string } {
    const root = this.dataforge.projectWorkspaceRoot ?? this.dataforge.workspaceRoot;
    if (!root || !isPathUnder(path, root)) {
      return { ok: false, error: '设计文档必须位于当前项目工作区内' };
    }
    const docPath = toRelativePath(path, root);
    if (!designDocModelPathForDoc(docPath)) {
      return { ok: false, error: '只有 docs/<域>/<域>_数仓设计.md 可以提交回写本体' };
    }
    return { ok: true, docPath };
  }

  /** 模型与文档同属一个项目根；浏览器 FileService 使用 file URI 读取。 */
  protected modelUri(modelRelativePath: string): URI {
    const root = this.dataforge.projectWorkspaceRoot ?? this.dataforge.workspaceRoot;
    if (!root) throw new Error('缺少当前项目工作区');
    const base = root.replace(/[\\/]+$/, '');
    const relative = modelRelativePath.replace(/\\/g, '/');
    return URI.fromFilePath(`${base}/${relative}`);
  }

  protected dirtyReason(path: string): string | undefined {
    const target = path.replace(/[/\\]+$/, '');
    const dirtyInEditor = [...this.editorManager.all].some(widget => {
      const resource = widget.getResourceUri()?.path.toString();
      return !!resource && resource.replace(/[/\\]+$/, '') === target && widget.saveable.dirty;
    });
    const dirtyInDocument = this.markdownService.dirtyPaths().some(dirty => dirty.replace(/[/\\]+$/, '') === target);
    if (dirtyInEditor || dirtyInDocument) {
      return `${getBaseName(path)} 有未保存的修改，请先保存再提交回写本体`;
    }
    return undefined;
  }
}
