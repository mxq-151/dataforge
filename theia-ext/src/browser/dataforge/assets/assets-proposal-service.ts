/**
 * 手动「回写语义规约」：设计文档 → 语义规约草稿/删除墓碑。
 *
 * agent 不自动写入语义规约。只有用户在文件树/编辑器右键确认后才调用本服务；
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
import { storageBindingCorpusApi, type StorageBindingCorpusFile } from '../api/storageBindingCorpus';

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
    void confirmedStaleAssetIds;
    try {
      const loaded = await this.loadVerifiedModel(path);
      if (!loaded.ok) return loaded;
      const projectName = this.dataforge.selectedProject?.name?.trim();
      if (!projectName) return { ok: false, error: '缺少当前项目名称，无法生成 batchId' };
      const fileName = loaded.docPath.split('/').pop() ?? loaded.docPath;
      const batchId = `${projectName}_${fileName}`;
      if (batchId.length > 512) return { ok: false, error: 'batchId 超过后端 512 字符上限' };
      const root = this.dataforge.projectWorkspaceRoot ?? this.dataforge.workspaceRoot;
      if (!root) return { ok: false, error: '缺少当前项目工作区' };
      const files = await this.collectCorpusFiles(root);
      if (files.length === 0) {
        return { ok: false, error: '工作区未找到 docs/**/*.md、sql/{engine}/**/*.sql 或 ddl/{engine}/**/*.sql' };
      }
      // 只上传语料快照；后端解析设计文档/ETL SQL/DDL 并直接写入语义规约资产草稿与 StorageBinding 语料。
      const uploaded = await storageBindingCorpusApi.upload({ files, designDocPath: loaded.docPath, batchId });
      return {
        ok: true,
        path,
        batchId,
        written: 0,
        deleted: 0,
        message: `语料快照 ${uploaded.data?.snapshotId ?? ''} 已上传，后端已解析语料并生成语义规约资产草稿；`
          + '请到「知识库 → 资产审批」审批后执行全局发布。',
      };
    } catch (error) {
      return { ok: false, error: `语料上传/语义规约解析失败，未写入语义规约：${asMessage(error)}` };
    }
  }

  /** 收集工作区中参与语料装配的文件：docs/**\/*.md、sql/{engine}/**\/*.sql、ddl/{engine}/**\/*.sql。 */
  protected async collectCorpusFiles(root: string): Promise<StorageBindingCorpusFile[]> {
    const out: StorageBindingCorpusFile[] = [];
    const walk = async (dir: string, relativePrefix: string, suffix: string): Promise<void> => {
      let stat;
      try {
        stat = await this.fileService.resolve(URI.fromFilePath(dir));
      } catch {
        return;
      }
      if (!stat.isDirectory) return;
      const children = [...(stat.children ?? [])].sort((a, b) => a.name.localeCompare(b.name));
      for (const child of children) {
        const childPath = child.resource.path.toString();
        const rel = `${relativePrefix}/${child.name}`;
        if (child.isDirectory) {
          if (!child.isSymbolicLink) {
            await walk(childPath, rel, suffix);
          }
          continue;
        }
        if (child.isFile && child.name.toLowerCase().endsWith(suffix)) {
          try {
            const content = (await this.fileService.read(URI.fromFilePath(childPath))).value;
            out.push({ path: rel, content });
          } catch (error) {
            throw new Error(`读取语料文件失败 ${rel}：${asMessage(error)}`);
          }
        }
      }
    };
    const base = root.replace(/[/\\]+$/, '');
    await walk(`${base}/docs`, 'docs', '.md');
    // 只收集引擎目录下的 SQL/DDL，避免把 ddl/ 根下的说明文件或未知目录带进语料导致后端拒收
    for (const engine of ['hive', 'spark', 'flink', 'doris', 'starrocks', 'clickhouse', 'mysql', 'pg', 'postgresql', 'oracle']) {
      await walk(`${base}/sql/${engine}`, `sql/${engine}`, '.sql');
      await walk(`${base}/ddl/${engine}`, `ddl/${engine}`, '.sql');
    }
    return out;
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
        // SourceField 是语义规约既有的外部资产，design 文档只合并关系补丁，绝不能作为批次残留被删除。
        if (asset.entityType === 'SourceField') continue;
        if (!asset.entityType && /^table:[^/]+\/[^/]+\/[^/]+\/[^/]+$/.test(asset.assetId ?? '')) continue;
        if (asset.deleteTag !== 1 && !plannedIds.has(asset.assetId)) stale.push(asset.assetId);
      }
      if (records.length === 0 || offset + records.length >= (batch.data?.total ?? records.length)) break;
      offset += records.length;
    }
    return stale;
  }

  protected async loadVerifiedModel(path: string): Promise<
    { ok: true; model: DesignDocModel; docPath: string } | { ok: false; error: string }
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
      return { ok: false, error: '只有 docs/<域>/<域>_数仓设计.md 可以提交回写语义规约' };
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
    return { ok: true, model, docPath };
  }

  protected async loadPlan(path: string): Promise<
    { ok: true; plan: DesignDocProposalPlan; docPath: string }
    | { ok: false; error: string }
  > {
    const loaded = await this.loadVerifiedModel(path);
    if (!loaded.ok) return loaded;
    const { model, docPath } = loaded;
    const projectName = this.dataforge.selectedProject?.name?.trim();
    if (!projectName) return { ok: false, error: '缺少当前项目名称，无法生成 batchId' };
    // 文档先落盘、用户手动回写语料：预览只做本地模型校验与数量统计，不依赖后端 /semspec/sql/parse；
    // 真正的语料解析、语义规约校验与草稿写入在后端上传接口完成。
    const plan = buildDesignDocProposalPlan({
      model,
      docPath,
      projectName,
      ruleValidations: {},
      allowUnvalidatedRules: true,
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
      return { ok: false, error: '只有 docs/<域>/<域>_数仓设计.md 可以提交回写语义规约' };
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
      return `${getBaseName(path)} 有未保存的修改，请先保存再提交回写语义规约`;
    }
    return undefined;
  }
}
