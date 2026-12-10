/**
 * 「需求记录」：把已定稿 Markdown 接入 ontology-v2 需求记录闭环。
 *
 * 提交前拦未保存修改；随后依次执行 open/draft → validation → removal-impact → publish →
 * proposals/submit。存在删除影响、稳定 ID 缺失、校验失败或版本冲突时停止自动上线，
 * 由用户在「知识库 → 需求与提案」中处理。提案审批与全局发布是后续独立步骤。
 */
import { injectable, inject } from '@theia/core/shared/inversify';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { URI } from '@theia/core/lib/common/uri';
import { EditorManager } from '@theia/editor/lib/browser/editor-manager';
import { MessageService } from '@theia/core/lib/common/message-service';
import { DataforgeService } from '../../dataforge-service';
import { MarkdownDocumentService } from '../editor/markdown-document-service';
import type { FileOpResult } from '../explorer/file-operations';
import { baseNameOf, isRequirementDocPath, parseRequirementTitle, requirementTitleError } from './requirement-doc';
import { isPathUnder, toRelativePath } from '../utils/pathUtils';
import { canonicalRequirementFilePath } from '../../../common/requirement-submission/requirement-file-path';
import { submitRequirementRecordWorkflow } from './requirement-record-submission';
import { loadBrowserRequirementModel } from './requirement-model-file';

const asMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

@injectable()
export class RequirementProposalService {
  @inject(FileService)
  protected readonly fileService: FileService;

  @inject(EditorManager)
  protected readonly editorManager: EditorManager;

  @inject(MarkdownDocumentService)
  protected readonly markdownService: MarkdownDocumentService;

  @inject(MessageService)
  protected readonly messages: MessageService;

  @inject(DataforgeService)
  protected readonly dataforge: DataforgeService;

  /**
   * 右键「需求提案」的第一步：读文档取默认标题，不提交任何东西。
   * 失败原因（非需求文档 / 有未保存修改 / 读不出来）直接回给菜单，由视图就地提示。
   */
  async draftTitle(path: string): Promise<{ ok: true; title: string } | { ok: false; error: string }> {
    if (!isRequirementDocPath(path)) {
      return { ok: false, error: '只有「{域}_数仓设计.md」（历史 {域}_开发需求.md）可以提交需求提案' };
    }
    const dirty = this.dirtyReason(path);
    if (dirty) {
      return { ok: false, error: dirty };
    }
    try {
      const markdown = await this.readDocument(path);
      return { ok: true, title: parseRequirementTitle(markdown, path) };
    } catch (error) {
      return { ok: false, error: `读取需求文档失败：${asMessage(error)}` };
    }
  }

  /** 提交需求提案：标题经用户在弹窗里确认后再落库（创建后不可编辑）。 */
  async submit(path: string, title: string): Promise<FileOpResult> {
    if (!isRequirementDocPath(path)) {
      return { ok: false, error: '只有「{域}_数仓设计.md」（历史 {域}_开发需求.md）可以提交需求提案' };
    }
    const invalid = requirementTitleError(title);
    if (invalid) {
      return { ok: false, error: invalid };
    }
    const dirty = this.dirtyReason(path);
    if (dirty) {
      return { ok: false, error: dirty };
    }

    let document: string;
    try {
      document = await this.readDocument(path);
    } catch (error) {
      const message = asMessage(error);
      this.log('ERROR', `[requirement] 读取 ${baseNameOf(path)} 失败：${message}`);
      return { ok: false, error: `读取需求文档失败：${message}` };
    }
    if (!document.trim()) {
      return { ok: false, error: '需求文档内容为空，未提交' };
    }

    const fileName = baseNameOf(path);
    const root = this.dataforge.projectWorkspaceRoot ?? this.dataforge.workspaceRoot;
    if (!root || !isPathUnder(path, root)) {
      return { ok: false, error: '需求文档必须位于当前项目工作区内，才能作为需求记录提交' };
    }
    const filePath = canonicalRequirementFilePath(toRelativePath(path, root));
    if (!filePath) {
      return { ok: false, error: '无法把需求文档路径规范化为工作区相对路径，已停止提交' };
    }
    const modelResult = await loadBrowserRequirementModel({ files: this.fileService, docUri: filePath, document });
    if (!modelResult.ok || !modelResult.model) {
      this.log('WARN', `[requirement] ${modelResult.message}`);
      await this.messages.warn(modelResult.message ?? '结构化需求模型校验未通过，已停止提交');
      return { ok: false, error: modelResult.message ?? '结构化需求模型校验未通过' };
    }

    this.log('INFO', `[requirement] 提交需求记录：${filePath}`);
    try {
      const result = await submitRequirementRecordWorkflow({
        filePath,
        document,
        requirementModel: modelResult.model,
        onProgress: progress => this.log('INFO', `[requirement] ${progress.message}`)
      });
      if (result.ok) {
        this.log('OK', `[requirement] ${result.message}（${fileName}）`);
        return { ok: true, path, message: result.message };
      }
      this.log('WARN', `[requirement] ${result.message}`);
      if (result.needsAttention) {
        await this.messages.warn(result.message);
      }
      return { ok: false, error: result.message };
    } catch (error) {
      const message = asMessage(error);
      this.log('ERROR', `[requirement] 提交 ${fileName} 失败：${message}`);
      return { ok: false, error: message };
    }
  }

  // ============================== 内部实现 ==============================

  protected async readDocument(path: string): Promise<string> {
    const file = await this.fileService.read(URI.fromFilePath(path));
    return file.value;
  }

  /**
   * 未保存修改拦截：编辑器标签与 Markdown 文档视图各有一份脏标记
   * （文档视图编辑态复用 MonacoEditorModel，但不在 EditorManager 里）。
   */
  protected dirtyReason(path: string): string | undefined {
    const target = path.replace(/[/\\]+$/, '');
    const dirtyInEditor = [...this.editorManager.all].some(widget => {
      const resource = widget.getResourceUri()?.path.toString();
      return !!resource && resource.replace(/[/\\]+$/, '') === target && widget.saveable.dirty;
    });
    const dirtyInDocument = this.markdownService.dirtyPaths().some(dirty => dirty.replace(/[/\\]+$/, '') === target);
    if (dirtyInEditor || dirtyInDocument) {
      return `${baseNameOf(path)} 有未保存的修改，请先保存再提交需求提案`;
    }
    return undefined;
  }

  protected log(level: 'INFO' | 'WARN' | 'ERROR' | 'OK', text: string): void {
    this.dataforge.appendLog({
      time: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
      level,
      text
    });
  }
}
