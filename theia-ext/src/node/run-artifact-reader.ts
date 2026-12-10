/**
 * 后端只读读取数仓设计 run 的 SQLite 产物（交付映射查看器用）。
 *
 * 中间产物只写 `<procs>/<project>/procs.db` 后，前端不能再通过 FileService 读
 * handoff.json / delivery-map.json；统一由控制端口调用本模块，返回与旧查看器一致的
 * DeliveryMapView 结构，前端只负责渲染。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface DeliveryMetricRow {
  shortName: string;
  name: string;
  domainCode: string;
  formula: string;
  unit: string;
  timeField: string;
}

export interface DeliveryDomainView {
  name: string;
  code: string;
  dir: string;
  tableCount?: number;
  status: 'ok' | 'missing' | 'empty';
  message?: string;
  metrics: DeliveryMetricRow[];
}

export interface DeliveryMapView {
  ok: boolean;
  message?: string;
  runId?: string;
  businessName?: string;
  domains: DeliveryDomainView[];
}

type ArtifactRow = {
  id: number;
  run_id: string | null;
  kind: string;
  content: string | null;
  blob_path: string | null;
  storage: string;
};

function textOf(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeHost(raw?: string): string {
  let host = (raw ?? process.env.DATAFORGE_API_HOST ?? 'localhost:8082').trim();
  host = host.replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//, '');
  host = host.split('/')[0];
  host = host.replace(/^.*@/, '');
  host = host.replace(/:/g, '_');
  host = host.replace(/[^0-9A-Za-z._-]/g, '-').replace(/-+/g, '-').replace(/^[-.]+|[-.]+$/g, '');
  return host || 'localhost_8082';
}

function dataforgeHome(): string {
  return process.env.DATAFORGE_HOME?.trim() || path.join(os.homedir(), '.dataforge');
}

function sanitizeCode(value: string): string {
  return value.replace(/[^0-9A-Za-z._-]/g, '-') || 'project';
}

/** 与 agentkit shared/lib/procs.ts 的 projectCode 对齐：默认目录名 + index.json 的 projectRoot 比对。 */
function resolveProjectCode(procsRoot: string, projectRoot: string, hint?: string): string {
  const root = path.resolve(projectRoot);
  const base = hint?.trim() ? sanitizeCode(hint.trim()) : sanitizeCode(path.basename(root));
  const direct = path.join(procsRoot, base, 'index.json');
  try {
    const index = JSON.parse(fs.readFileSync(direct, 'utf8')) as { projectRoot?: string };
    if (!index.projectRoot || path.resolve(index.projectRoot) === root) return base;
  } catch {
    // 没有 index.json 时按默认目录名尝试
  }
  try {
    for (const entry of fs.readdirSync(procsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === base) continue;
      try {
        const index = JSON.parse(fs.readFileSync(path.join(procsRoot, entry.name, 'index.json'), 'utf8')) as {
          projectRoot?: string;
        };
        if (index.projectRoot && path.resolve(index.projectRoot) === root) return entry.name;
      } catch {
        // 忽略损坏的 index
      }
    }
  } catch {
    // procsRoot 不存在
  }
  return base;
}

function readArtifact(db: DatabaseSync, kind: string, runId?: string): ArtifactRow | null {
  const sql = runId
    ? 'SELECT * FROM artifacts WHERE run_id = ? AND kind = ? ORDER BY version DESC, id DESC LIMIT 1'
    : 'SELECT * FROM artifacts WHERE kind = ? ORDER BY created_at DESC, id DESC LIMIT 1';
  const row = db.prepare(sql).get(...(runId ? [runId, kind] : [kind])) as ArtifactRow | undefined;
  return row ?? null;
}

function artifactText(row: ArtifactRow | null): string | null {
  if (!row) return null;
  if (row.storage === 'inline') return row.content;
  if (row.blob_path) {
    try {
      return fs.readFileSync(row.blob_path, 'utf8');
    } catch {
      return null;
    }
  }
  return null;
}

export function readDeliveryMapView(input: {
  projectRoot: string;
  projectCode?: string;
  host?: string;
}): DeliveryMapView {
  const projectRoot = path.resolve(input.projectRoot || '');
  if (!projectRoot) return { ok: false, message: '缺少项目根目录，无法定位交付映射。', domains: [] };
  // 项目根形如 ~/.dataforge/<host>/warehouse/<project>，procs 与 warehouse 同级；
  // 优先按项目根反推 host 目录，避免后端进程未注入 DATAFORGE_API_HOST 时定位失败。
  const siblingProcs = path.join(path.dirname(path.dirname(projectRoot)), 'procs');
  const procsRoot = fs.existsSync(siblingProcs)
    ? siblingProcs
    : path.join(dataforgeHome(), normalizeHost(input.host), 'procs');
  const code = resolveProjectCode(procsRoot, projectRoot, input.projectCode);
  const dbPath = path.join(procsRoot, code, 'procs.db');
  if (!fs.existsSync(dbPath)) {
    return {
      ok: false,
      message: '尚未生成设计文档：项目 SQLite 产物库不存在。请先完成一次「数仓设计」。',
      domains: [],
    };
  }

  let db: DatabaseSync;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch (error) {
    return {
      ok: false,
      message: `无法读取项目 SQLite 产物库：${error instanceof Error ? error.message : String(error)}`,
      domains: [],
    };
  }

  try {
    const handoffRow = readArtifact(db, 'handoff');
    if (!handoffRow) {
      return {
        ok: false,
        message: '尚未生成设计文档：SQLite 中没有 req-doc handoff 产物。请先完成一次「数仓设计」。',
        domains: [],
      };
    }
    const handoffText = artifactText(handoffRow);
    if (!handoffText) {
      return { ok: false, message: `handoff 产物 #${handoffRow.id} 内容不可读。`, domains: [] };
    }
    const handoff = JSON.parse(handoffText) as {
      runId?: unknown;
      requirement?: {
        businessName?: unknown;
        domainCodes?: unknown;
        docPath?: unknown;
        specArtifactId?: unknown;
      };
    };
    const runId = textOf(handoff.runId) || handoffRow.run_id || '';
    // handoff.json 的 requirement 是既有外部持久化键，保持读取兼容。
    const designDoc = handoff.requirement ?? {};
    const businessName = textOf(designDoc.businessName) || '数仓设计文档';
    const domainCodes = Array.isArray(designDoc.domainCodes)
      ? designDoc.domainCodes.map(textOf).filter(Boolean)
      : [];
    const docPath = textOf(designDoc.docPath);
    const dir = docPath ? path.basename(path.dirname(docPath)) : '';
    const name = businessName;
    const codeText = domainCodes.join('、');

    const deliveryRow = runId ? readArtifact(db, 'delivery-map', runId) : readArtifact(db, 'delivery-map');
    const deliveryText = artifactText(deliveryRow);
    if (!deliveryText) {
      return {
        ok: false,
        runId,
        businessName,
        domains: [
          {
            name,
            code: codeText,
            dir,
            status: 'missing',
            message: 'SQLite 中没有交付映射产物；请重跑 req-render。',
            metrics: [],
          },
        ],
      };
    }
    const map = JSON.parse(deliveryText) as {
      metrics?: unknown;
      tables?: unknown;
    };
    const metrics = Array.isArray(map.metrics)
      ? map.metrics
          .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
          .map((item) => ({
            shortName: textOf(item.shortName) || textOf(item.name),
            name: textOf(item.name),
            domainCode: textOf(item.domainCode),
            formula: textOf(item.formula) || textOf(item.caliber),
            unit: textOf(item.unit),
            timeField: textOf(item.timeField),
          }))
      : [];
    if (metrics.length === 0) {
      return {
        ok: false,
        runId,
        businessName,
        domains: [{ name, code: codeText, dir, status: 'empty', message: '交付映射中没有指标口径。', metrics: [] }],
      };
    }
    return {
      ok: true,
      runId,
      businessName,
      domains: [
        {
          name,
          code: codeText,
          dir,
          tableCount: Array.isArray(map.tables) ? map.tables.length : undefined,
          status: 'ok',
          metrics,
        },
      ],
    };
  } catch (error) {
    return {
      ok: false,
      message: `解析 SQLite 产物失败：${error instanceof Error ? error.message : String(error)}`,
      domains: [],
    };
  } finally {
    try {
      db.close();
    } catch {
      // 关闭失败不阻塞
    }
  }
}
