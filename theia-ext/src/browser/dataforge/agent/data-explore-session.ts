/**
 * 数据探索会话目录服务：类型与路径实现从 legacy opencode hooks 抽出。
 *
 * 只依赖文件系统桥与路径工具，不依赖任何 opencode 运行时。
 */
import { initFileSystemAPI } from '../hooks/useFileSystem';
import { joinPath } from '../utils/pathUtils';

/** 一个数据探索会话的工作目录与其中 SQL 文件 */
export interface DeSessionDir {
  /** individual/{timestamp} 完整目录路径 */
  dir: string;
  /** {dir}/user_{username}.sql 文件路径 */
  filePath: string;
}

/** 新建会话目录时写入的默认 SQL 内容 */
export const DE_DEFAULT_SQL = '-- 输入 SQL 查询语句\n';

/** 计算数据探索 individual/ 基础目录；缺少宿主/用户名时返回 null */
export function buildDeBaseDir(baseWorkspace?: string, username?: string): string | null {
  if (!baseWorkspace || !username) return null;
  return joinPath(baseWorkspace, username, 'individual');
}

/** 计算智能问数 ask-data/ 基础目录（与数据探索 individual/ 隔离）；缺少宿主/用户名时返回 null */
export function buildAskDataBaseDir(baseWorkspace?: string, username?: string): string | null {
  if (!baseWorkspace || !username) return null;
  return joinPath(baseWorkspace, username, 'ask-data');
}

/**
 * 数据探索会话目录服务：模块层算好 baseDir 后构造，交给 Agent 客户端使用。
 * 内部自行访问文件系统，对调用方隐藏 individual/ 目录结构细节。
 */
export interface DataExploreSessionService {
  /** individual/ 基础目录（模块层计算传入） */
  baseDir: string | null;
  /** 扫描 individual/ 下所有时间戳会话目录（最新在前） */
  listDirs: () => Promise<DeSessionDir[]>;
  /** 新建时间戳会话目录并写入初始 SQL（未提供时写入默认 SQL；创建失败返回 null） */
  createDir: (initialSql?: string) => Promise<DeSessionDir | null>;
  /** 删除会话目录（目录不存在时忽略） */
  removeDir: (dir: string) => Promise<void>;
}

export function createDeSessionService(baseDir: string | null, username: string): DataExploreSessionService {
  const fileName = `user_${username || 'user'}.sql`;

  /**
   * 数据探索个人目录（<home>/.dataforge/<username>/individual）缺失时自动创建（mkdir -p）。
   * 不能假设 backend 或用户已提前建好：目录不存在时 listDirs 会报
   * "Unable to resolve nonexistent file 'individual'"，会话列表和 SQL 标签全部为空。
   */
  const ensureBaseDir = async (): Promise<boolean> => {
    if (!baseDir) {
      return false;
    }
    try {
      const api = await initFileSystemAPI();
      if (!(await api.exists(baseDir))) {
        await api.createDir(baseDir);
      }
      return true;
    } catch (err) {
      console.warn('[dataExploreSessionService] 创建个人目录失败:', baseDir, err);
      return false;
    }
  };

  return {
    baseDir,
    async listDirs() {
      // 首次进入模块时个人目录可能尚不存在：先补建再扫描，避免读目录报错
      const root = baseDir;
      if (!root || !(await ensureBaseDir())) {
        return [];
      }
      try {
        const api = await initFileSystemAPI();
        const entries = await api.readDir(root);
        const list: DeSessionDir[] = [];
        for (const e of entries) {
          if (!e.isDirectory || !e.name || !/^\d+$/.test(e.name)) continue;
          const dir = joinPath(root, e.name);
          list.push({ dir, filePath: joinPath(dir, fileName) });
        }
        return list.sort((a, b) => b.dir.localeCompare(a.dir));
      } catch {
        return [];
      }
    },
    async createDir(initialSql?: string) {
      // 父级个人目录尚未创建时也一并补齐，保证会话目录落在 individual/ 下
      const root = baseDir;
      if (!root || !(await ensureBaseDir())) {
        return null;
      }
      const dir = joinPath(root, String(Date.now()));
      const filePath = joinPath(dir, fileName);
      try {
        const api = await initFileSystemAPI();
        await api.createDir(dir);
        if (!(await api.exists(filePath))) {
          await api.writeFile(filePath, new TextEncoder().encode(initialSql ?? DE_DEFAULT_SQL));
        }
      } catch (err) {
        console.error('[dataExploreSessionService] 创建会话目录失败:', err);
        return null;
      }
      return { dir, filePath };
    },
    async removeDir(dir) {
      try {
        const api = await initFileSystemAPI();
        await api.removeDir(dir);
      } catch (err) {
        console.warn('[dataExploreSessionService] 删除会话目录失败:', err);
      }
    }
  };
}

// ─── 数据探索命名 Notebook 持久化（individual/<名称>.sql，显式保存） ──────────

/** Notebook 名称规范化：去首尾空白与末尾 .sql 后缀 */
export function normalizeNotebookName(raw: string): string {
  return raw.trim().replace(/\.sql$/i, '').trim();
}

/** Notebook 名称校验：返回错误文案；合法返回 undefined */
export function validateNotebookName(raw: string): string | undefined {
  const name = normalizeNotebookName(raw);
  if (!name) return '请输入 Notebook 名称';
  if (name.length > 80) return 'Notebook 名称不能超过 80 个字符';
  if (/[\\/:*?"<>|]/.test(name)) return 'Notebook 名称不能包含 \\ / : * ? " < > | 等字符';
  if (name === '.' || name === '..') return 'Notebook 名称无效';
  return undefined;
}

export interface NotebookFile {
  /** Notebook 名称（不含 .sql 扩展名） */
  name: string;
  /** 磁盘文件路径 individual/<name>.sql */
  filePath: string;
}

export type NotebookSaveResult =
  | { ok: true; notebook: NotebookFile }
  | { ok: false; error: string };

export interface NotebookService {
  baseDir: string | null;
  /** 列出已保存的 Notebook（individual/ 下 .sql 文件，按名称排序） */
  list: () => Promise<NotebookFile[]>;
  /** 新建 Notebook 文件（同名文件已存在时失败） */
  create: (name: string, sql: string) => Promise<NotebookSaveResult>;
  /** 覆盖保存已有 Notebook 文件 */
  update: (filePath: string, sql: string) => Promise<{ ok: true } | { ok: false; error: string }>;
}

export function createNotebookService(baseDir: string | null): NotebookService {
  const ensureBaseDir = async (): Promise<boolean> => {
    if (!baseDir) return false;
    try {
      const api = await initFileSystemAPI();
      if (!(await api.exists(baseDir))) {
        await api.createDir(baseDir);
      }
      return true;
    } catch (err) {
      console.warn('[notebookService] 创建个人目录失败:', baseDir, err);
      return false;
    }
  };

  return {
    baseDir,
    async list() {
      if (!baseDir || !(await ensureBaseDir())) {
        return [];
      }
      try {
        const api = await initFileSystemAPI();
        const entries = await api.readDir(baseDir);
        const files: NotebookFile[] = [];
        for (const entry of entries) {
          if (!entry.isFile || !entry.name) continue;
          if (!/\.sql$/i.test(entry.name)) continue;
          const name = entry.name.replace(/\.sql$/i, '');
          files.push({ name, filePath: joinPath(baseDir, entry.name) });
        }
        return files.sort((a, b) => a.name.localeCompare(b.name));
      } catch {
        return [];
      }
    },
    async create(name, sql) {
      const invalid = validateNotebookName(name);
      if (invalid) return { ok: false, error: invalid };
      const normalized = normalizeNotebookName(name);
      if (!baseDir || !(await ensureBaseDir())) {
        return { ok: false, error: '无法访问个人工作目录' };
      }
      const filePath = joinPath(baseDir, `${normalized}.sql`);
      try {
        const api = await initFileSystemAPI();
        if (await api.exists(filePath)) {
          return { ok: false, error: `已存在同名 Notebook「${normalized}」` };
        }
        await api.writeFile(filePath, new TextEncoder().encode(sql));
        return { ok: true, notebook: { name: normalized, filePath } };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    async update(filePath, sql) {
      try {
        const api = await initFileSystemAPI();
        await api.writeFile(filePath, new TextEncoder().encode(sql));
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  };
}

