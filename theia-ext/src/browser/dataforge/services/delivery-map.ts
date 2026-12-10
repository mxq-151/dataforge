/**
 * 交付映射查看器：中间产物只存 SQLite，数据统一由后端控制端口读取。
 *
 * `loadDeliveryMapFromStore` 调 `/run/delivery-map`（后端 node:sqlite 读 procs.db）；
 * 下方文件版解析仅保留给旧测试/历史 v2 数据，不再被 UI 使用。
 */
import { controlFetch } from './control-client';

export interface DeliveryMapDirEntry {
  name: string;
  isDirectory: boolean;
}

/** 查看器需要的文件系统能力；由宿主用 Theia FileService 提供，测试用内存实现。 */
export interface DeliveryMapIo {
  listDir(dir: string): Promise<DeliveryMapDirEntry[]>;
  /** 文件不存在或不可读时返回 null，不要抛错。 */
  readText(file: string): Promise<string | null>;
}

export interface DeliveryMetricRow {
  /** 指标短名，缺失时回退到指标名称 */
  shortName: string;
  name: string;
  domainCode: string;
  formula: string;
  unit: string;
  timeField: string;
}

export type DeliveryDomainStatus = 'ok' | 'missing' | 'empty';

export interface DeliveryDomainView {
  name: string;
  code: string;
  dir: string;
  tableCount?: number;
  status: DeliveryDomainStatus;
  /** status 非 ok 时的明确提示 */
  message?: string;
  metrics: DeliveryMetricRow[];
}

export interface DeliveryMapView {
  /** 至少有一个域成功读出指标 */
  ok: boolean;
  /** 整体不可用时的原因（没有 handoff、没有域等） */
  message?: string;
  runId?: string;
  businessName?: string;
  domains: DeliveryDomainView[];
}

interface HandoffDomain {
  name?: unknown;
  code?: unknown;
  dir?: unknown;
  deliveryPath?: unknown;
  tableCount?: unknown;
}

interface HandoffDesignDoc {
  businessName?: unknown;
  domainCodes?: unknown;
  docPath?: unknown;
  deliveryMapPath?: unknown;
}

interface HandoffFile {
  version?: unknown;
  runId?: unknown;
  businessName?: unknown;
  domains?: unknown;
  requirement?: unknown;
}

function trimSlash(value: string): string {
  return value.replace(/[\\/]+$/, '');
}

function joinPath(...parts: string[]): string {
  return parts
    .map(part => trimSlash(part).replace(/\\/g, '/'))
    .filter(Boolean)
    .join('/');
}

function parentDir(value: string): string {
  const normalized = trimSlash(value).replace(/\\/g, '/');
  const index = normalized.lastIndexOf('/');
  return index > 0 ? normalized.slice(0, index) : normalized;
}

function baseName(value: string): string {
  const normalized = trimSlash(value).replace(/\\/g, '/');
  return normalized.slice(normalized.lastIndexOf('/') + 1);
}

function sanitizeProjectCode(value: string): string {
  return value.replace(/[^0-9A-Za-z._-]/g, '-').replace(/^-+|-+$/g, '') || 'project';
}

async function readJson(io: DeliveryMapIo, file: string): Promise<Record<string, unknown> | null> {
  const text = await io.readText(file);
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * 定位项目的 procs 目录。
 *
 * 项目根形如 `~/.dataforge/{host}/{repo}/{projectCode}`，向上两级即 `{host}`，
 * 因此 `procs` 与仓库目录同级。以 index.json 的 projectRoot 为准；
 * 名字相同但 projectRoot 不同的项目会因哈希后缀而分目录，所以必须逐个比对。
 */
export async function resolveProcsDir(
  projectRoot: string,
  projectCode: string,
  io: DeliveryMapIo
): Promise<string | null> {
  const hostDir = parentDir(parentDir(projectRoot));
  if (!hostDir) return null;
  const procsRoot = joinPath(hostDir, 'procs');
  const dirName = sanitizeProjectCode(projectCode || baseName(projectRoot));
  const direct = joinPath(procsRoot, dirName);

  const directIndex = await readJson(io, joinPath(direct, 'index.json'));
  if (directIndex && textOf(directIndex.projectRoot) === trimSlash(projectRoot).replace(/\\/g, '/')) {
    return direct;
  }

  const entries = await io.listDir(procsRoot);
  for (const entry of entries) {
    if (!entry.isDirectory || entry.name === dirName) continue;
    const index = await readJson(io, joinPath(procsRoot, entry.name, 'index.json'));
    if (index && textOf(index.projectRoot) === trimSlash(projectRoot).replace(/\\/g, '/')) {
      return joinPath(procsRoot, entry.name);
    }
  }

  // 还没有 index.json 的项目：按默认目录名返回，让上层给出「尚未生成设计文档」的明确提示。
  if (directIndex || entries.some(entry => entry.name === dirName)) return direct;
  return null;
}

function metricRows(map: Record<string, unknown>): DeliveryMetricRow[] {
  const metrics = Array.isArray(map.metrics) ? map.metrics : [];
  return metrics
    .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
    .map(item => ({
      shortName: textOf(item.shortName) || textOf(item.name),
      name: textOf(item.name),
      domainCode: textOf(item.domainCode),
      formula: textOf(item.formula) || textOf(item.caliber),
      unit: textOf(item.unit),
      timeField: textOf(item.timeField)
    }));
}

function domainView(
  raw: HandoffDomain,
  metrics: DeliveryMetricRow[],
  status: DeliveryDomainStatus,
  message?: string
): DeliveryDomainView {
  return {
    name: textOf(raw.name),
    code: textOf(raw.code),
    dir: textOf(raw.dir),
    tableCount: typeof raw.tableCount === 'number' ? raw.tableCount : undefined,
    status,
    ...(message ? { message } : {}),
    metrics
  };
}

/** 从后端 SQLite 产物读取交付映射（UI 唯一入口）。 */
export async function loadDeliveryMapFromStore(input: {
  projectRoot: string;
  projectCode?: string;
}): Promise<DeliveryMapView> {
  const res = await controlFetch('/run/delivery-map', {
    method: 'POST',
    body: JSON.stringify({ projectRoot: input.projectRoot, projectCode: input.projectCode })
  });
  if (!res.ok) {
    throw new Error(`读取交付映射失败（HTTP ${res.status}）`);
  }
  return (await res.json()) as DeliveryMapView;
}

export async function loadDeliveryMapView(input: {
  projectRoot: string;
  projectCode?: string;
  io: DeliveryMapIo;
}): Promise<DeliveryMapView> {
  const { projectRoot, projectCode, io } = input;
  const procsDir = await resolveProcsDir(projectRoot, projectCode ?? '', io);
  if (!procsDir) {
    return {
      ok: false,
      message: `未找到该项目的中间产物目录：${projectRoot} 还没有生成过数仓设计文档。`,
      domains: []
    };
  }

  const handoffFile = joinPath(procsDir, 'req-doc', 'handoff.json');
  const handoff = await readJson(io, handoffFile);
  if (!handoff) {
    return {
      ok: false,
      message: '尚未生成设计文档：未找到 req-doc/handoff.json。请先完成一次「数仓设计」。',
      domains: []
    };
  }
  const version = Number(handoff.version);
  // handoff.requirement 是既有持久化键；内部统一称 designDoc。
  const designDoc = asRecord(handoff.requirement);

  // v3：单文档单一交付映射，指针在 requirement 块内。
  if (version >= 3 && designDoc) {
    return loadDeliveryMapV3(handoff as HandoffFile, designDoc as HandoffDesignDoc, io);
  }

  // v2 及更早按主题域指针读取（旧包兼容）。
  if (version < 2) {
    return {
      ok: false,
      message: '交付指针版本过旧：当前查看器支持 handoff.json v2/v3。',
      domains: []
    };
  }
  if (!Array.isArray(handoff.domains)) {
    return {
      ok: false,
      runId: textOf(handoff.runId),
      message: 'handoff.json 结构无法识别：缺少 requirement（v3）或 domains（v2）指针。',
      domains: []
    };
  }

  const rawDomains = handoff.domains as HandoffDomain[];
  if (rawDomains.length === 0) {
    return {
      ok: false,
      runId: textOf(handoff.runId),
      businessName: textOf(handoff.businessName),
      message: 'handoff.json 未登记任何主题域，暂无交付映射可查看。',
      domains: []
    };
  }

  const domains: DeliveryDomainView[] = [];
  for (const raw of rawDomains) {
    const deliveryPath = textOf(raw.deliveryPath);
    if (!deliveryPath) {
      domains.push(domainView(raw, [], 'missing', '该主题域没有生成交付映射（handoff 中 deliveryPath 为空）。'));
      continue;
    }
    const map = await readJson(io, deliveryPath);
    if (!map) {
      domains.push(domainView(raw, [], 'missing', `交付映射文件缺失或无法解析：${deliveryPath}`));
      continue;
    }
    const metrics = metricRows(map);
    if (metrics.length === 0) {
      domains.push(domainView(raw, [], 'empty', '该主题域的交付映射中没有指标口径。'));
      continue;
    }
    domains.push(domainView(raw, metrics, 'ok'));
  }

  return {
    ok: domains.some(domain => domain.status === 'ok'),
    runId: textOf(handoff.runId),
    businessName: textOf(handoff.businessName),
    domains
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/**
 * v3：handoff 只有一个 requirement 块，交付映射是整份文档一份。
 * 以 requirement.businessName 作为视图标题，不再依赖顶层 businessName 或 domains。
 */
async function loadDeliveryMapV3(
  handoff: HandoffFile,
  designDoc: HandoffDesignDoc,
  io: DeliveryMapIo
): Promise<DeliveryMapView> {
  const runId = textOf(handoff.runId);
  const businessName = textOf(designDoc.businessName);
  const domainCodes = Array.isArray(designDoc.domainCodes)
    ? (designDoc.domainCodes as unknown[]).map(textOf).filter(Boolean)
    : [];
  const deliveryPath = textOf(designDoc.deliveryMapPath);
  const docPath = textOf(designDoc.docPath);
  const name = businessName || '数仓设计文档';
  const code = domainCodes.join('、');
  const dir = deliveryPath ? baseName(parentDir(deliveryPath)) : docPath ? baseName(parentDir(docPath)) : '';

  const missing = (message: string): DeliveryMapView => ({
    ok: false,
    runId,
    businessName,
    domains: [{ name, code, dir, status: 'missing', message, metrics: [] }]
  });

  if (!deliveryPath) {
    return missing('handoff.json 未登记交付映射路径（requirement.deliveryMapPath 为空）。');
  }
  const map = await readJson(io, deliveryPath);
  if (!map) {
    return missing(`交付映射文件缺失或无法解析：${deliveryPath}`);
  }
  const metrics = metricRows(map);
  if (metrics.length === 0) {
    return {
      ok: false,
      runId,
      businessName,
      domains: [{ name, code, dir, status: 'empty', message: '交付映射中没有指标口径。', metrics: [] }]
    };
  }
  const tableCount = Array.isArray(map.tables) ? map.tables.length : undefined;
  return {
    ok: true,
    runId,
    businessName,
    domains: [{ name, code, dir, tableCount, status: 'ok', metrics }]
  };
}
