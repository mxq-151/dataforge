/**
 * 浏览器侧需求模型读取：FileService 负责工作区 IO，公共纯函数负责验证。
 * 不引入 Node crypto/path；hash 使用浏览器 Web Crypto。
 */
import type { FileService } from '@theia/filesystem/lib/browser/file-service';
import { URI } from '@theia/core/lib/common/uri';
import {
  requirementModelPathForDoc,
  verifyRequirementModel,
  type RequirementModel,
  type RequirementModelIssue,
} from '../../../common/requirement-model';

export interface BrowserRequirementModelResult {
  ok: boolean;
  code?: string;
  message?: string;
  issues: RequirementModelIssue[];
  model?: RequirementModel;
  modelPath?: string;
  documentHash?: string;
}

async function sha256(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join('');
}

export async function loadBrowserRequirementModel(input: {
  files?: FileService;
  docUri: string;
  document: string;
  resolveUri?: (path: string) => string;
  /** 知识库等未注入 FileService 的入口可复用全局 Theia FS 桥。 */
  readText?: (path: string) => Promise<string>;
}): Promise<BrowserRequirementModelResult> {
  const relative = input.docUri;
  const pathInfo = requirementModelPathForDoc(relative);
  if (!pathInfo) {
    return {
      ok: false,
      code: 'E_REQUIREMENT_MODEL_PATH',
      message: '无法从需求文档路径推导结构化模型路径',
      issues: [{ code: 'E_REQUIREMENT_MODEL_SHAPE', message: '文档必须位于 docs 或 requirement-docs 的合法域目录' }],
    };
  }
  const documentHash = await sha256(input.document);
  let raw: unknown;
  try {
    const candidates = [
      pathInfo.modelPath,
      `docs/${pathInfo.domain}/${pathInfo.domain}_需求模型.json`,
      `requirement-docs/${pathInfo.domain}/${pathInfo.domain}_需求模型.json`,
    ];
    let lastError: unknown;
    let loaded = false;
    for (const modelPath of candidates) {
      try {
        if (input.readText) {
          raw = JSON.parse(await input.readText(modelPath));
        } else if (input.files) {
          const modelUri = input.resolveUri ? input.resolveUri(modelPath) : modelPath;
          const content = await input.files.read(modelUri.startsWith('file://') || modelUri.startsWith('/')
            ? URI.fromFilePath(modelUri)
            : new URI(modelUri));
          raw = JSON.parse(content.value);
        } else {
          throw new Error('未提供需求模型文件读取能力');
        }
        loaded = true;
        break;
      } catch (error) {
        lastError = error;
      }
    }
    if (!loaded) throw lastError ?? new Error('需求模型不存在');
  } catch (error) {
    const notFound = /not found|ENOENT|404|不存在/i.test(error instanceof Error ? error.message : String(error));
    return {
      ok: false,
      code: notFound ? 'E_REQUIREMENT_MODEL_REQUIRED' : 'E_REQUIREMENT_MODEL_INVALID',
      message: notFound
        ? `缺少结构化需求模型 ${pathInfo.modelPath}；旧 Markdown 不能直接提交。请使用 docs-agent 重建模型并重新定稿。`
        : `需求模型读取或解析失败：${error instanceof Error ? error.message : String(error)}`,
      issues: [{ code: 'E_REQUIREMENT_MODEL_SHAPE', message: '模型文件不可读取或不是合法 JSON' }],
      modelPath: pathInfo.modelPath,
      documentHash,
    };
  }
  const verification = verifyRequirementModel({ model: raw, document: input.document, actualDocumentHash: documentHash });
  if (!verification.ok) {
    const stale = verification.issues.some(issue =>
      issue.code === 'E_REQUIREMENT_MODEL_DOC_HASH' || issue.code === 'E_REQUIREMENT_MODEL_PROJECTION_MISMATCH');
    return {
      ok: false,
      code: stale ? 'E_REQUIREMENT_MODEL_STALE' : 'E_REQUIREMENT_MODEL_INVALID',
      message: stale
        ? '需求模型与当前 Markdown 不一致；请由 docs-agent 重新投影、审查并定稿后再提交。'
        : '需求模型格式或稳定 ID 校验失败，请由 docs-agent 修复。',
      issues: verification.issues,
      modelPath: pathInfo.modelPath,
      documentHash,
    };
  }
  return {
    ok: true,
    issues: [],
    model: raw as RequirementModel,
    modelPath: pathInfo.modelPath,
    documentHash,
  };
}
