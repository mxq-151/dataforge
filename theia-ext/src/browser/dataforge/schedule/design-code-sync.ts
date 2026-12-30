/** 提交调度前的设计文档/代码 MD5 记录与对比（工作区文件 .vds/design-code-md5.json）。 */
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { URI } from '@theia/core/lib/common/uri';
import {
  buildDesignCodeSnapshot,
  compareDesignCodeSnapshot,
  md5Hex,
  type DesignCodeChangeResult,
  type DesignCodeSnapshot
} from './design-code-md5';

const RECORD_RELATIVE_PATH = '.vds/design-code-md5.json';
const DESIGN_DOC_PATTERN = /_数仓设计\.md$/;
/** 参与代码 MD5 的目录与文件扩展名（设计文档主要约束 ETL SQL / DDL 与 Spark/Flink 作业代码）。 */
const CODE_DIR_EXTENSIONS: Record<string, string[]> = {
  sql: ['.sql'],
  ddl: ['.sql'],
  'spark-app': ['.java', '.scala'],
  'flink-app': ['.java', '.scala']
};
const SKIP_DIRS = new Set(['target', 'build', 'node_modules', '.git', 'dist']);

function stripTrailingSlash(value: string): string {
  return value.replace(/[/\\]+$/, '');
}

async function walkFiles(
  fileService: FileService,
  root: string,
  relativeDir: string,
  accept: (name: string) => boolean,
  out: Record<string, string>
): Promise<void> {
  const absoluteDir = `${root}/${relativeDir}`;
  let stat;
  try {
    stat = await fileService.resolve(URI.fromFilePath(absoluteDir));
  } catch {
    return;
  }
  if (!stat.isDirectory) return;
  const children = [...(stat.children ?? [])].sort((left, right) => left.name.localeCompare(right.name));
  for (const child of children) {
    if (child.isDirectory) {
      if (!child.isSymbolicLink && !SKIP_DIRS.has(child.name)) {
        await walkFiles(fileService, root, `${relativeDir}/${child.name}`, accept, out);
      }
      continue;
    }
    if (!accept(child.name)) continue;
    const relativePath = `${relativeDir}/${child.name}`;
    try {
      const content = (await fileService.read(URI.fromFilePath(`${root}/${relativePath}`))).value;
      out[relativePath] = md5Hex(content);
    } catch {
      // 单个文件读取失败不影响其余文件
    }
  }
}

/** 扫描工作区当前设计文档与代码文件，生成 MD5 快照。 */
export async function collectDesignCodeSnapshot(fileService: FileService, projectRoot: string): Promise<DesignCodeSnapshot> {
  const root = stripTrailingSlash(projectRoot);
  const designDocs: Record<string, string> = {};
  const codeFiles: Record<string, string> = {};
  await walkFiles(fileService, root, 'docs', name => DESIGN_DOC_PATTERN.test(name), designDocs);
  for (const [dir, extensions] of Object.entries(CODE_DIR_EXTENSIONS)) {
    await walkFiles(fileService, root, dir, name => extensions.some(ext => name.toLowerCase().endsWith(ext)), codeFiles);
  }
  return buildDesignCodeSnapshot(designDocs, codeFiles);
}

function normalizeHashMap(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'string' && value) out[key] = value;
  }
  return out;
}

/** 读取最近一次提交调度成功时记录的设计文档/代码 MD5 快照。 */
export async function readDesignCodeSnapshot(fileService: FileService, projectRoot: string): Promise<DesignCodeSnapshot | undefined> {
  const root = stripTrailingSlash(projectRoot);
  const uri = URI.fromFilePath(`${root}/${RECORD_RELATIVE_PATH}`);
  try {
    if (!(await fileService.exists(uri))) return undefined;
    const parsed = JSON.parse((await fileService.read(uri)).value) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.codeMd5 !== 'string') return undefined;
    return {
      version: 1,
      designDocs: normalizeHashMap(parsed.designDocs),
      codeFiles: normalizeHashMap(parsed.codeFiles),
      codeMd5: parsed.codeMd5,
      recordedAt: typeof parsed.recordedAt === 'string' ? parsed.recordedAt : ''
    };
  } catch {
    return undefined;
  }
}

/** 提交调度前对比：设计文档或代码 MD5 相对上次成功提交是否发生变化。 */
export async function checkDesignCodeChange(fileService: FileService, projectRoot: string): Promise<DesignCodeChangeResult> {
  const previous = await readDesignCodeSnapshot(fileService, projectRoot);
  if (!previous) {
    return { hasBaseline: false, designChanged: false, codeChanged: false, changedDesignDocs: [] };
  }
  const current = await collectDesignCodeSnapshot(fileService, projectRoot);
  return compareDesignCodeSnapshot(previous, current);
}

/** 提交调度成功后记录当前设计文档/代码 MD5，作为下次对比基线。 */
export async function recordDesignCodeSnapshot(fileService: FileService, projectRoot: string): Promise<void> {
  const root = stripTrailingSlash(projectRoot);
  const snapshot = await collectDesignCodeSnapshot(fileService, root);
  const vdsUri = URI.fromFilePath(`${root}/.vds`);
  try {
    if (!(await fileService.exists(vdsUri))) {
      await fileService.createFolder(vdsUri);
    }
  } catch {
    // 目录已存在或创建失败时由后续写入报错决定
  }
  await fileService.write(URI.fromFilePath(`${root}/${RECORD_RELATIVE_PATH}`), JSON.stringify(snapshot, null, 2));
}
