#!/usr/bin/env node
/**
 * 解析数仓设计文档第 2 部分「指标定义(2.2) / 数据清洗(2.3) / 质检规则(2.4)」
 * 三张受控表，将每条 SQL 经后端 /asset-contract/sql/parse 校验为 READY 候选后，
 * 写入后端本体资产（Metric / CleaningRule / QualityRule）。
 *
 * 用法：
 *   node scripts/design-doc-to-ontology.mjs \
 *     --doc <数仓设计.md> [--model <olist.json>] [--host http://localhost:8082] \
 *     [--project test_project] [--scope published] [--dry-run]
 *
 * 说明：
 * - 规则编码、名称、表达式 SQL 及 2.3/2.4 指定的动作/类型/阈值/严重级别/处置/触发
 *   全部从文档表格解析，文档是解析与写入的驱动来源；
 * - 文档表格未展示的治理输入（清洗版本/规则集、质检对账角色 comparison 等）从同项目
 *   结构化模型补充，保证后端解析与资产身份稳定；
 * - 后端不可用或任一规则非 READY 时 fail closed，不写入任何资产。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import smCrypto from 'sm-crypto';

const { sm2, sm4 } = smCrypto;

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i += 1) {
    const key = argv[i];
    if (!key.startsWith('--')) continue;
    const name = key.slice(2);
    if (name === 'dry-run') { args.dryRun = true; continue; }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) { args[name] = true; continue; }
    args[name] = value;
    i += 1;
  }
  return args;
}

const args = parseArgs(process.argv);
const DEFAULT_DOC = path.join(os.homedir(), '.dataforge/localhost_8082/warehouse/test_project/docs/olist/olist_数仓设计.md');
const docPath = path.resolve(args.doc || DEFAULT_DOC);
const modelPath = args.model
  ? path.resolve(args.model)
  : path.resolve(path.dirname(docPath), '../../.vds/design-docs', `${path.basename(path.dirname(docPath))}.json`);
const host = (args.host || process.env.DF_HOST || 'http://localhost:8082').replace(/\/$/, '');
const scope = args.scope || 'published';
const batchId = args.batchId || `${args.project || inferProjectName(docPath)}_${path.basename(docPath)}`;

function inferProjectName(doc) {
  const parts = doc.replaceAll('\\', '/').split('/');
  const warehouseIndex = parts.lastIndexOf('warehouse');
  return (warehouseIndex >= 0 && parts[warehouseIndex + 1]) ? parts[warehouseIndex + 1] : 'test_project';
}

// ── 登录 / API（与 df-api.mjs 同协议）────────────────────────────
const TOKEN_FILE = path.join(os.tmpdir(), `df-design-doc-ontology-token-${crypto.createHash('sha1').update(host).digest('hex')}.txt`);
const hex = n => crypto.randomBytes(n).toString('hex');

async function login() {
  const username = process.env.DF_USERNAME || 'admin';
  const password = process.env.DF_PASSWORD || '123456';
  const pkRes = await fetch(`${host}/api/system/auth/public-key`).then(r => r.json());
  const pk = pkRes.data;
  const publicKey = pk.publicKey.length === 128 ? `04${pk.publicKey}` : pk.publicKey;
  const k = hex(16);
  const iv = hex(16);
  const plain = JSON.stringify({ password, timestamp: Date.now(), nonce: hex(16) });
  const ciphertext = sm4.encrypt(plain, k, { mode: 'cbc', iv });
  const keyBytes = [];
  for (let i = 0; i < k.length; i += 2) keyBytes.push(parseInt(k.slice(i, i + 2), 16));
  const encryptedKey = `04${sm2.doEncrypt(keyBytes, publicKey, 1)}`;
  const res = await fetch(`${host}/api/system/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, mode: pk.mode, encryptedKey, iv, ciphertext }),
  }).then(r => r.json());
  if (!res.data?.token) throw new Error(`login failed: ${JSON.stringify(res).slice(0, 300)}`);
  fs.writeFileSync(TOKEN_FILE, res.data.token, { mode: 0o600 });
  return res.data.token;
}

async function api(method, apiPath, body, options = {}) {
  let token = fs.existsSync(TOKEN_FILE) ? fs.readFileSync(TOKEN_FILE, 'utf8').trim() : '';
  if (!token) token = await login();
  const url = apiPath.startsWith('http') ? apiPath : `${host}/api${apiPath}`;
  const response = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (response.status === 401 && !options.retried) {
    await login();
    return api(method, apiPath, body, { ...options, retried: true });
  }
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  if (!response.ok || (parsed && typeof parsed === 'object' && parsed.code && parsed.code !== 200)) {
    throw new Error(`${method} ${apiPath} -> ${response.status}: ${text.slice(0, 600)}`);
  }
  return parsed;
}

// ── Markdown 受控表解析 ──────────────────────────────────────────
function splitTableRow(line) {
  const text = line.trim();
  const cells = [];
  let current = '';
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (escaped) { current += ch; escaped = false; continue; }
    if (ch === '\\') { escaped = true; current += ch; continue; }
    if (ch === '|') { cells.push(current); current = ''; continue; }
    current += ch;
  }
  cells.push(current);
  if (cells[0].trim() === '') cells.shift();
  if (cells.length && cells[cells.length - 1].trim() === '') cells.pop();
  return cells;
}

function decodeCell(cell) {
  return String(cell ?? '')
    .replaceAll('\\|', '|')
    .replace(/<br\s*\/?>/gi, '\n')
    .trim();
}

function parseSectionTable(doc, sectionNo) {
  const lines = doc.split(/\r?\n/);
  const heading = new RegExp(`^###\\s+${sectionNo.replace('.', '\\.')}\\s+`);
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (heading.test(lines[i])) { start = i + 1; break; }
  }
  if (start < 0) throw new Error(`文档缺少 ### ${sectionNo} 章节`);
  let end = lines.length;
  for (let i = start; i < lines.length; i += 1) {
    if (/^#{2,3}\s+/.test(lines[i])) { end = i; break; }
  }
  const tableLines = lines.slice(start, end).filter(line => line.trim().startsWith('|'));
  if (tableLines.length < 2) throw new Error(`### ${sectionNo} 未找到受控表格`);
  const header = splitTableRow(tableLines[0]).map(decodeCell);
  const rows = [];
  for (const line of tableLines.slice(1)) {
    const cells = splitTableRow(line).map(decodeCell);
    if (cells.every(cell => /^-+$/.test(cell.replace(/\s/g, '')))) continue;
    const row = {};
    header.forEach((label, index) => { row[label] = cells[index] ?? ''; });
    rows.push(row);
  }
  return { header, rows };
}

/** 新协议 2.2：由逻辑表达式/过滤谓词/来源表/关联路径/时间绑定合成内存校验 SQL（不落盘）。 */
function synthesizeMetricSql(code, row) {
  const logicalExpression = String(row['逻辑表达式'] ?? '').trim();
  const sourceTable = String(row['来源表'] ?? '').trim();
  if (!logicalExpression || !sourceTable) return '';
  const lines = [
    `-- @metric: ${code} target=value`,
    `SELECT ${logicalExpression} AS value`,
    `FROM ${sourceTable} t`,
  ];
  const joinPath = String(row['关联路径'] ?? '').trim();
  if (joinPath && joinPath !== '—' && joinPath !== '-') {
    for (const segment of joinPath.split(/[;；]/).map(value => value.trim()).filter(Boolean)) {
      const normalized = segment.replace(/^(?:left|inner|right|full|cross)?\s*(?:outer\s+)?join\s+/i, '');
      if (/^[a-zA-Z_][\w$.]*\s+[a-zA-Z_]\w*\s+on\s+.+$/i.test(normalized)) lines.push(`LEFT JOIN ${normalized}`);
    }
  }
  const timeText = String(row['时间绑定'] ?? '').trim();
  const timeOptions = {};
  for (const match of timeText.matchAll(/([a-zA-Z_\u4e00-\u9fff][a-zA-Z0-9_\u4e00-\u9fff]*)\s*=\s*([^,，;；]+)/g)) {
    const rawKey = match[1].trim().toLowerCase();
    const key = rawKey === '字段' || rawKey === 'field' ? 'field'
      : rawKey === '粒度' || rawKey === 'grain' ? 'grain'
        : rawKey === '角色' || rawKey === 'role' ? 'role'
          : rawKey === '时区' || rawKey === 'timezone' ? 'timezone'
            : rawKey === '对齐' || rawKey === 'alignment' ? 'alignment'
              : rawKey === '必填过滤' || rawKey === 'requiredfilter' ? 'requiredFilter'
                : rawKey === '来源' || rawKey === 'source' ? 'source' : rawKey;
    timeOptions[key] = match[2].trim().replace(/^['"]|['"]$/g, '');
  }
  const column = timeOptions.field || '';
  let where = String(row['过滤谓词'] ?? '').trim();
  if (where === '—' || where === '-') where = '';
  if (column && !new RegExp(`(?:^|[^A-Za-z0-9_])${column}(?:$|[^A-Za-z0-9_])`, 'i').test(where)) {
    const placeholder = `t.${column} IS NOT NULL OR t.${column} IS NULL`;
    where = where ? `(${where}) AND (${placeholder})` : `(${placeholder})`;
  }
  if (where) lines.push(`WHERE ${where}`);
  return lines.join('\n');
}

function parseTimeBindingCell(raw) {
  const text = String(raw ?? '').trim();
  const options = {};
  for (const match of text.matchAll(/([a-zA-Z_\u4e00-\u9fff][a-zA-Z0-9_\u4e00-\u9fff]*)\s*=\s*([^,，;；]+)/g)) {
    const rawKey = match[1].trim().toLowerCase();
    const key = rawKey === '字段' || rawKey === 'field' ? 'field'
      : rawKey === '粒度' || rawKey === 'grain' ? 'grain'
        : rawKey === '角色' || rawKey === 'role' ? 'role'
          : rawKey === '时区' || rawKey === 'timezone' ? 'timezone'
            : rawKey === '对齐' || rawKey === 'alignment' ? 'alignment'
              : rawKey === '必填过滤' || rawKey === 'requiredfilter' ? 'requiredFilter'
                : rawKey === '来源' || rawKey === 'source' ? 'source' : rawKey;
    let value = match[2].trim();
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1);
    }
    options[key] = value;
  }
  const binding = {};
  if (options.grain) binding.grain = options.grain;
  if (options.role) binding.eventTimeRole = options.role;
  if (options.timezone) binding.timezone = options.timezone;
  if (options.alignment) binding.alignment = options.alignment;
  if (/^true$/i.test(options.requiredFilter ?? '')) binding.requiredFilter = true;
  else if (/^false$/i.test(options.requiredFilter ?? '')) binding.requiredFilter = false;
  if (options.source) binding.timeFieldSource = options.source;
  return Object.keys(binding).length > 0 ? binding : undefined;
}

function parseAnchorAttributes(sql) {
  const attrs = {};
  const line = sql.split(/\r?\n/).find(text => /--\s*@(metric|cleaning|rule|quality)\b/i.test(text));
  if (!line || !line.includes('=')) return attrs;
  const pattern = /([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(?:"((?:\\.|[^"])*)"|'((?:\\.|[^'])*)'|(\S+))/g;
  for (const match of line.matchAll(pattern)) {
    attrs[match[1].toLowerCase()] = (match[2] ?? match[3] ?? match[4] ?? '').replace(/\\"/g, '"').replace(/\\'/g, "'");
  }
  return attrs;
}

// ── 与前端一致的 businessInputs 白名单/归一 ───────────────────────
const RULE_INPUT_KEYS = {
  Metric: ['name', 'additivity', 'unit', 'direction', 'indicatorKind', 'refresh', 'caliberVersion', 'caliberEffectiveFrom', 'caliberEffectiveTo', 'recomputePath', 'sourceTable', 'caliber', 'remark', 'drillPaths'],
  CleaningRule: ['name', 'action', 'targetLevel', 'phase', 'rulesetCode', 'cleaningVersion', 'sourceTable', 'executionOrder', 'idempotency', 'status', 'referenceSets', 'mapRef', 'unmappedPolicy', 'method'],
  QualityRule: ['name', 'type', 'ruleType', 'baselineDays', 'periodDays', 'metricRef', 'warnThreshold', 'errorThreshold', 'expectedValue', 'aggMode'],
};
const ENTITY_OF_COLLECTION = { indicators: 'Metric', cleaningRules: 'CleaningRule', qualityRules: 'QualityRule' };
const COLLECTION_OF_SECTION = { '2.2': 'indicators', '2.3': 'cleaningRules', '2.4': 'qualityRules' };

function parseJsonObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim().startsWith('{')) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function normalizeQualityTrigger(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw) return '';
  if (raw === 'on-load' || raw === 'onload' || /加载时|入库时|写入时|同步时/.test(raw)) return 'on-load';
  if (raw === 'periodic' || /周期|定时|调度|daily|weekly|monthly|quarterly|yearly|每日|每天|每周|每月|每小时/.test(raw)) return 'periodic';
  return '';
}

function normalizeQualityHandling(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (['reject', 'quarantine', 'default-fill', 'standardize', 'mark-and-keep', 'purge-stale', 'rebuild-partition'].includes(raw)) return raw;
  const aliases = { 阻断: 'reject', 拒绝: 'reject', 隔离: 'quarantine', 填充: 'default-fill', 标准化: 'standardize', 保留: 'mark-and-keep', 告警: 'mark-and-keep', 警告: 'mark-and-keep' };
  return aliases[raw] || raw;
}

function buildBusinessInputs(collection, modelItem, row, sql, model, code) {
  const entityType = ENTITY_OF_COLLECTION[collection];
  const fields = modelItem?.fields ?? {};
  const base = parseJsonObject(fields.businessInputs) || parseJsonObject(fields.parserInputs);
  const attrs = parseAnchorAttributes(sql);
  const source = {
    ...fields,
    ...base,
    ...attrs,
    name: row['指标名称'] || row['规则名称'] || base.name || fields.name || row['指标编码'] || row['规则编码'],
  };
  let metricGrain;
  let definition;
  let timeBinding;
  if (collection === 'indicators') {
    source.additivity = row['可加性'] || attrs.additivity || fields.additivity || base.additivity;
    source.direction = row['指标方向'] || attrs.direction || fields.direction || base.direction;
    source.unit = row['单位'] || attrs.unit || fields.unit || base.unit;
    source.caliber = row['计算口径'] || source.caliber;
    source.definition = row['业务定义'] || source.definition;
    source.sourceTable = row['来源表'] || source.sourceTable;
    if (attrs.sourceTable) source.sourceTable = attrs.sourceTable;
    // 可下钻维度：优先 design.metricDrills，其次 2.2 可下钻维度列（库.表.列 → canonical SourceField ID）。
    const drill = (model?.design?.metricDrills ?? []).find(entry =>
      String(entry.metricCode ?? '').toLowerCase() === String(code ?? modelItem?.code ?? '').toLowerCase());
    const cellSliceable = splitListCell(row['可下钻维度']);
    const sliceable = drill && Array.isArray(drill.sliceableBy) && drill.sliceableBy.length > 0
      ? drill.sliceableBy
      : cellSliceable.map(token => {
          const parts = token.split('.');
          return parts.length === 3 ? `table:hive/${parts[0]}/${parts[1]}/${parts[2]}` : token;
        });
    if (sliceable.length > 0) source.sliceableBy = sliceable;
    else delete source.sliceableBy;
    metricGrain = row['统计粒度'] || attrs.grain || base.grain || fields.metricGrain;
    definition = row['业务定义'] || base.definition || fields.definition || fields.meaning;
    timeBinding = parseTimeBindingCell(row['时间绑定']) || buildTimeBindingInput(fields, base);
    delete source.usesCleaning;
    delete source.requiredFilters;
    delete source.aliases;
    if (definition) source.definition = definition;
    if (timeBinding) source.timeBinding = timeBinding;
  } else if (collection === 'cleaningRules') {
    source.action = row['动作'] || source.action;
    const levelMatch = /level\s*=\s*([a-zA-Z_]+)/i.exec(String(row['目标字段/层级'] ?? ''));
    source.targetLevel = levelMatch?.[1] || row['目标层级'] || source.targetLevel || fields.targetLevel;
    source.rulesetCode = base.rulesetCode || fields.rulesetCode;
    source.cleaningVersion = row['清洗版本'] || base.cleaningVersion || fields.cleaningVersion || fields.version;
    source.executionOrder = row['执行顺序'] || source.executionOrder;
    source.phase = base.phase || fields.phase;
    const cleaningSourceTable = base.sourceTable || fields.sourceTable || '';
    const canonicalSourceTable = canonicalSourceTableId(model, cleaningSourceTable);
    if (canonicalSourceTable && sql.toLowerCase().includes(String(canonicalSourceTable.split('/').pop()).toLowerCase())) {
      source.sourceTable = canonicalSourceTable;
    } else {
      delete source.sourceTable;
    }
  } else {
    source.type = (row['规则类型 ruleType'] || row['规则类型']) || source.type || fields.type || fields.ruleType;
    source.ruleType = (row['规则类型 ruleType'] || row['规则类型']) || source.ruleType || fields.ruleType || fields.type;
  }
  const input = {};
  for (const key of RULE_INPUT_KEYS[entityType]) {
    const value = structuredCloneSafe(source[key]);
    if (value !== undefined && value !== '' && value !== null) input[key] = value;
  }
  if (collection === 'indicators') {
    if (metricGrain) input.grain = metricGrain;
    if (definition) input.definition = definition;
    if (timeBinding) input.timeBinding = timeBinding;
    const filterSql = String(row['过滤谓词'] ?? '').trim();
    if (filterSql && filterSql !== '—' && filterSql !== '-') input.filterSql = filterSql;
    const rounding = String(row['舍入精度（可选）'] ?? '').trim();
    if (/^\d+$/.test(rounding)) input.rounding = Number(rounding);
    const querySemanticsRaw = String(row['查询语义（可选）'] ?? '').trim();
    if (querySemanticsRaw && querySemanticsRaw !== '—' && querySemanticsRaw !== '-') {
      try {
        const parsed = JSON.parse(querySemanticsRaw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) input.querySemantics = parsed;
      } catch { /* kv form omitted */ }
    }
    const drillPathsRaw = String(row['下钻路径（可选）'] ?? '').trim();
    if (drillPathsRaw && drillPathsRaw !== '—' && drillPathsRaw !== '-') {
      try {
        const parsed = JSON.parse(drillPathsRaw);
        if (Array.isArray(parsed)) input.drillPaths = parsed;
      } catch { /* ignore */ }
    }
    delete input.usesCleaning;
    delete input.requiredFilters;
    delete input.aliases;
    delete input.indicatorKind;
  }
  if (collection === 'qualityRules') {
    const remediationRaw = parseJsonObject(base.remediation) || {};
    const action = normalizeQualityHandling(row['处置动作'] || fields.handling || base.handling || remediationRaw.action || 'mark-and-keep');
    const trigger = normalizeQualityTrigger(row['触发方式'] || fields.trigger || remediationRaw.trigger || 'on-load') || 'on-load';
    const scope = remediationRaw.scope || (fields.targetKind === '表' || row['目标类型'] === '表' ? 'row' : 'field');
    input.remediation = { action, scope, trigger };
    const comparisonRaw = parseJsonObject(base.comparison) || parseJsonObject(fields.comparison);
    if (comparisonRaw && typeof comparisonRaw === 'object') {
      const comparison = {};
      for (const side of ['left', 'right']) {
        const role = comparisonRaw[side]?.role;
        if (role !== undefined && role !== '') comparison[side] = { role };
      }
      if (Object.keys(comparison).length > 0) input.comparison = comparison;
    }
  }
  return input;
}

function structuredCloneSafe(value) {
  if (value && typeof value === 'object') {
    try { return JSON.parse(JSON.stringify(value)); } catch { return undefined; }
  }
  return value;
}

function buildTimeBindingInput(fields, base) {
  const raw = base.timeBinding ?? fields.timeBinding;
  if (typeof raw === 'string' && raw.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch { /* fall through */ }
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw;
  }
  const eventTimeField = String(fields.eventTimeField ?? '').trim();
  const grain = String(fields.timeGrain ?? '').trim();
  const timeFieldSource = String(fields.timeFieldSource ?? '').trim();
  if (!eventTimeField && !grain && !timeFieldSource) return undefined;
  const binding = {};
  if (eventTimeField) binding.eventTimeField = eventTimeField;
  if (grain) binding.grain = grain;
  if (timeFieldSource) binding.timeFieldSource = timeFieldSource;
  for (const [key, field] of [['eventTimeRole', 'eventTimeRole'], ['timezone', 'timezone'], ['alignment', 'alignment'], ['boundary', 'boundary']]) {
    const value = String(fields[field] ?? '').trim();
    if (value) binding[key] = value;
  }
  const requiredFilterRaw = String(fields.timeRequiredFilter ?? '').trim().toLowerCase();
  if (requiredFilterRaw === 'true') binding.requiredFilter = true;
  else if (requiredFilterRaw === 'false') binding.requiredFilter = false;
  const windowRaw = String(fields.timeWindow ?? '').trim();
  if (windowRaw.startsWith('{')) {
    try {
      const parsed = JSON.parse(windowRaw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) binding.window = parsed;
    } catch { /* ignore */ }
  }
  return binding;
}

/**
 * 清洗规则 businessInputs.sourceTable 归一为 SourceEntity canonical ID
 * `table:{engine}/{db}/{table}`：设计模型常写短表名/层前缀，直接传给后端会让
 * payload.sourceTable 与字段 canonical 表不一致，发布时触发 R-CL34。
 */
function canonicalSourceTableId(model, raw) {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  if (/^table:[^/]+\/[^/]+\/[^/]+$/.test(text)) return text;
  const bare = text.replace(/^(ods|dwd|dws|ads|dim)\./i, '').split('.').pop();
  if (!bare) return '';
  const mapping = (model?.design?.tableMappings ?? []).find(
    entry => String(entry.table ?? '').toLowerCase() === String(bare).toLowerCase());
  if (!mapping) return '';
  const engine = String(mapping.engine ?? 'hive').trim().toLowerCase() || 'hive';
  const database = String(mapping.database ?? mapping.layer ?? '').trim().toLowerCase();
  const table = String(mapping.table ?? '').trim().toLowerCase();
  if (!database || !table) return '';
  return `table:${engine}/${database}/${table}`;
}

function modelItemByCode(model, collection, code) {
  const items = model?.[collection] ?? [];
  return items.find(item => String(item.code ?? '').toLowerCase() === code.toLowerCase());
}

function splitListCell(cell) {
  const text = String(cell ?? '').trim();
  if (!text || text === '—' || text === '-') return [];
  return text.split('、').map(item => item.trim()).filter(item => item && item !== '—');
}

function modelItems(doc, model) {
  const sections = {
    '2.2': parseSectionTable(doc, '2.2'),
    '2.3': parseSectionTable(doc, '2.3'),
    '2.4': parseSectionTable(doc, '2.4'),
  };
  const entries = [];
  for (const [sectionNo, collection] of Object.entries(COLLECTION_OF_SECTION)) {
    if (sectionNo === '2.2') {
      // 新协议 2.2 单表：一项指标编码一行；由逻辑契约列合成内存 @metric 校验 SQL。
      const seenMetricCodes = new Set();
      for (const row of sections[sectionNo].rows) {
        const code = String(row['指标编码'] ?? '').trim();
        if (!code) continue;
        const dedupeKey = code.toLowerCase();
        if (seenMetricCodes.has(dedupeKey)) continue;
        seenMetricCodes.add(dedupeKey);
        entries.push({
          sectionNo,
          collection,
          entityType: ENTITY_OF_COLLECTION[collection],
          code,
          name: row['指标名称'] || '',
          row,
          sql: synthesizeMetricSql(code, row),
          modelItem: modelItemByCode(model, collection, code),
        });
      }
      continue;
    }
    for (const row of sections[sectionNo].rows) {
      const code = row['规则编码'];
      if (!code) continue;
      // 2.3/2.4 只保留规则元数据；实现/检查 SQL 由 ETL/quality SQL 锚点承接，
      // 本脚本仅在模型显式提供 validationSql 时继续走 /sql/parse 校验。
      const sql = modelItemByCode(model, collection, code)?.fields?.validationSql
        || mappingValidationSql(model, collection, code)
        || '';
      entries.push({
        sectionNo,
        collection,
        entityType: ENTITY_OF_COLLECTION[collection],
        code,
        name: row['规则名称'] || '',
        row,
        sql,
        modelItem: modelItemByCode(model, collection, code),
      });
    }
  }
  return entries;
}

/** 单元格为「—」/空/无匹配锚点时返回空串，否则原样返回（供后续锚点校验）。 */
function parseCellRuleSql(cell, code, collection) {
  const text = String(cell ?? '').trim();
  if (!text || text === '—' || text === '-') return '';
  const anchorKind = collection === 'indicators' ? 'metric'
    : collection === 'cleaningRules' ? 'cleaning' : 'quality';
  if (!new RegExp(`--\\s*@${anchorKind}\\s*:\\s*${code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(text)) {
    return '';
  }
  return text;
}

function mappingValidationSql(model, collection, code) {
  const mappings = model?.design?.[collection === 'cleaningRules' ? 'cleaningMappings' : 'qualityMappings'] ?? [];
  const mapping = mappings.find(item => String(item.ruleCode ?? '').toLowerCase() === code.toLowerCase());
  const text = String((mapping ?? {}).validationSql ?? '').trim();
  return text && text !== '—' && text !== '-' ? text : '';
}

function validateCandidate(entry, parsed) {
  const data = parsed?.data ?? {};
  const candidates = (data.items ?? []).filter(item =>
    String(item.code ?? '').toLowerCase() === entry.code.toLowerCase() && item.entityType === entry.entityType);
  const issues = [];
  if (candidates.length !== 1) {
    issues.push(`后端未返回唯一 ${entry.entityType} 候选（实际 ${candidates.length} 个）`);
  }
  for (const candidate of candidates) {
    if (candidate.status !== 'READY') issues.push(`状态 ${candidate.status}，requiredInputs=${JSON.stringify(candidate.requiredInputs ?? [])}`);
    if ((candidate.requiredInputs ?? []).length > 0) issues.push(`存在未满足 requiredInputs: ${JSON.stringify(candidate.requiredInputs)}`);
  }
  for (const diagnostic of data.diagnostics ?? []) {
    if (String(diagnostic.severity).toLowerCase() !== 'error') continue;
    issues.push(`诊断 ${diagnostic.code}: ${diagnostic.message}`);
  }
  for (const unmapped of data.unmapped ?? []) {
    if (unmapped.code && String(unmapped.code).toLowerCase() !== entry.code.toLowerCase()) continue;
    if (unmapped.entityType && unmapped.entityType !== entry.entityType) continue;
    issues.push(`未映射 ${unmapped.reasonCode || ''}: ${unmapped.message || ''}`);
  }
  return { candidate: candidates.length === 1 ? candidates[0] : undefined, issues };
}

function assetIdFor(entry, candidate) {
  const item = entry.modelItem;
  if (entry.collection === 'cleaningRules') {
    return candidate.assetId || item?.assetId || item?.proposedId || `cleaning:${entry.code}`;
  }
  return item?.assetId || item?.proposedId || `${entry.entityType === 'Metric' ? 'metric' : 'quality'}:${entry.code}`;
}

function contentFor(entry, candidate, businessInputs) {
  const fields = entry.modelItem?.fields ?? {};
  const payload = { ...(candidate.payload ?? {}) };
  const relations = { ...(candidate.relations ?? {}) };
  const row = entry.row;
  if (entry.collection === 'indicators') {
    const definition = fields.definition || fields.meaning || fields.businessMeaning || '';
    payload.name = entry.name || payload.name || candidate.name || entry.code;
    if (definition && payload.definition === undefined) payload.definition = definition;
    const mergeFields = [
      ['domainCode', fields.domain], ['domain', fields.domain],
      ['caliber', fields.caliber], ['grain', fields.metricGrain],
      ['unit', fields.unit], ['precision', fields.precision], ['owner', fields.owner],
      ['refresh', fields.refresh], ['additivity', fields.additivity],
      ['caliberVersion', fields.caliberVersion],
    ];
    for (const [key, value] of mergeFields) {
      if (payload[key] === undefined && value !== undefined && value !== '') payload[key] = value;
    }
    if (payload.aliases === undefined && fields.aliases) {
      const rawAliases = String(fields.aliases).trim();
      let aliases = [];
      if (rawAliases.startsWith('[')) {
        try { const parsed = JSON.parse(rawAliases); if (Array.isArray(parsed)) aliases = parsed.map(value => String(value ?? '').trim()).filter(Boolean); } catch { /* ignore */ }
      } else {
        aliases = rawAliases.split(/[、,，;；\n]+/).map(value => value.trim()).filter(Boolean);
      }
      if (aliases.length > 0) payload.aliases = [...new Set(aliases)];
    }
    if (payload.requiredFilters === undefined && fields.requiredFilters) {
      try {
        const parsed = JSON.parse(String(fields.requiredFilters));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) payload.requiredFilters = parsed;
      } catch { /* ignore */ }
    }
    const sourceTable = fields.sourceTable || fields.source || businessInputs.sourceTable;
    if (payload.sourceTable === undefined && sourceTable) payload.sourceTable = sourceTable;
    if (typeof candidate.evidence?.expressionSql === 'string') payload.computationBasis = candidate.evidence.expressionSql;
    payload.sourceOfTruth = payload.sourceOfTruth || 'req-doc@dsh';
  } else if (entry.collection === 'cleaningRules') {
    payload.name = entry.name || payload.name || candidate.name || entry.code;
    payload.action = row['动作'] || payload.action;
    payload.phase = payload.phase || fields.phase || businessInputs.phase;
    payload.executionOrder = payload.executionOrder ?? row['执行顺序'] ?? fields.executionOrder;
    payload.idempotency = payload.idempotency ?? fields.idempotency;
    payload.status = payload.status || fields.status || 'active';
    payload.sourceTable = payload.sourceTable ?? businessInputs.sourceTable ?? fields.sourceTable;
    payload.scope = payload.scope ?? fields.scope ?? businessInputs.scope;
    payload.rulesetCode = payload.rulesetCode ?? fields.rulesetCode ?? businessInputs.rulesetCode;
    payload.cleaningVersion = payload.cleaningVersion ?? fields.cleaningVersion ?? fields.version ?? businessInputs.cleaningVersion;
    if (payload.predecessorCleaning === undefined && fields.predecessorCleaning) payload.predecessorCleaning = fields.predecessorCleaning;
    if (payload.owner === undefined && fields.owner) payload.owner = fields.owner;
  } else {
    payload.name = entry.name || payload.name || candidate.name || entry.code;
    payload.ruleType = (row['规则类型 ruleType'] || row['规则类型']) || payload.ruleType || fields.type;
    payload.severity = row['严重级别'] || payload.severity || fields.severity;
    payload.threshold = (row['阈值/预期'] || row['阈值']) || payload.threshold || fields.threshold;
    if (fields.owner && payload.owner === undefined) payload.owner = fields.owner;
    const remediation = { ...(payload.remediation ?? {}) };
    remediation.action = normalizeQualityHandling(row['处置动作'] || remediation.action || fields.handling) || 'mark-and-keep';
    remediation.trigger = normalizeQualityTrigger(row['触发方式'] || remediation.trigger || fields.trigger) || 'on-load';
    remediation.scope = remediation.scope || 'row';
    payload.remediation = remediation;
    if (fields.expression && payload.description === undefined) payload.description = fields.expression;
  }
  // 2.2/2.3/2.4 表格「备注」列：文档单元格优先，其次模型 fields.remark；空占位符「—」不写回。
  const remark = row['备注'] || fields.remark;
  if (payload.remark === undefined && remark && remark !== '—' && remark !== '-') payload.remark = remark;
  return { payload: dropUndefined(payload), relations: dropUndefined(relations) };
}

function dropUndefined(value) {
  if (Array.isArray(value)) return value.map(dropUndefined);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (item !== undefined) out[key] = dropUndefined(item);
    }
    return out;
  }
  return value;
}

async function main() {
  const doc = fs.readFileSync(docPath, 'utf8');
  const model = fs.existsSync(modelPath) ? JSON.parse(fs.readFileSync(modelPath, 'utf8')) : undefined;
  const entries = modelItems(doc, model);
  console.log(`doc=${docPath}`);
  console.log(`model=${fs.existsSync(modelPath) ? modelPath : '(missing, 仅用文档字段)'}`);
  console.log(`parsed rules: total=${entries.length} metrics=${entries.filter(e => e.collection === 'indicators').length} cleaning=${entries.filter(e => e.collection === 'cleaningRules').length} quality=${entries.filter(e => e.collection === 'qualityRules').length} batchId=${batchId}`);

  const failures = [];
  const accepted = [];
  for (const entry of entries) {
    if (!entry.sql) {
      if (entry.collection !== 'indicators') {
        // 2.3/2.4 只保留元数据，实现 SQL 由 ETL/quality SQL 锚点承接；无模型 validationSql 时跳过资产提交。
        continue;
      }
      failures.push({ code: entry.code, collection: entry.collection, error: '缺少逻辑表达式/来源表，无法合成指标校验 SQL' });
      continue;
    }
    const businessInputs = buildBusinessInputs(entry.collection, entry.modelItem, entry.row, entry.sql, model, entry.code);
    let parsed;
    try {
      parsed = await api('POST', '/asset-contract/sql/parse', {
        sql: entry.sql,
        dialect: 'hive',
        storageEngine: 'hive',
        catalogScope: scope,
        businessInputs: { [entry.code]: businessInputs },
      });
    } catch (error) {
      failures.push({ code: entry.code, collection: entry.collection, error: `parse 请求失败: ${error.message}` });
      continue;
    }
    const { candidate, issues } = validateCandidate(entry, parsed);
    if (issues.length > 0 || !candidate) {
      failures.push({ code: entry.code, collection: entry.collection, error: issues.join('；') });
      continue;
    }
    const assetId = assetIdFor(entry, candidate);
    const content = contentFor(entry, candidate, businessInputs);
    accepted.push({ entry, candidate, assetId, content });
  }

  if (failures.length > 0) {
    console.error('PARSE_VALIDATION_FAILED', failures.length);
    for (const failure of failures) console.error(`  ${failure.collection}/${failure.code}: ${failure.error}`);
    process.exit(2);
  }
  console.log(`parse READY: ${accepted.length}/${entries.length}（无 validationSql 的清洗/质检元数据跳过资产提交）`);
  const byCollection = accepted.reduce((acc, item) => {
    const key = item.entry.collection;
    acc[key] = (acc[key] ?? 0) + 1;
    return acc;
  }, {});
  console.log('by collection', byCollection);

  if (args.dryRun) {
    for (const item of accepted.slice(0, 8)) {
      console.log(`  DRY ${item.entry.entityType} ${item.assetId} name=${item.content.payload.name} keys=${Object.keys(item.content.payload).join(',')}`);
    }
    console.log('dry-run: no assets written');
    return;
  }

  const written = {};
  const commitFailures = [];
  for (const item of accepted) {
    try {
      await api('POST', '/asset-contract/assets/commit', {
        assetId: item.assetId,
        entityType: item.entry.entityType,
        content: item.content,
        batchId,
      });
      written[item.entry.entityType] = (written[item.entry.entityType] ?? 0) + 1;
      if (written[item.entry.entityType] % 10 === 0) console.log('committed', item.entry.entityType, written[item.entry.entityType]);
    } catch (error) {
      commitFailures.push({ code: item.entry.code, entityType: item.entry.entityType, assetId: item.assetId, error: error.message });
    }
  }
  console.log('written', written, 'failures', commitFailures.length);
  if (commitFailures.length > 0) {
    for (const failure of commitFailures.slice(0, 12)) console.error('  COMMIT_FAIL', failure.entityType, failure.assetId, failure.error.slice(0, 400));
    process.exit(3);
  }

  // v1.29 已移除 CleaningVersion 实体：清洗版本信息由 CleaningRule 自身 payload 承载，
  // 不再提交独立的 CleaningVersion 资产（保留旧函数仅供历史环境兼容）。

  // v1.29：共享 ValueDomain 资产 + SourceField 关系补丁（usesValueDomain / parentField）。
  const v129Failures = await commitValueDomainsAndFieldRelations(model, batchId);
  if (v129Failures.length > 0) {
    for (const failure of v129Failures) console.error('  V129_ASSET_FAIL', failure.assetId, failure.error.slice(0, 400));
    process.exit(5);
  }
}

function normalizeValueDomainName(raw) {
  return String(raw ?? '').normalize('NFC').trim().toLowerCase();
}

async function commitValueDomainsAndFieldRelations(model, batchId) {
  const failures = [];
  const valueDomains = model?.design?.valueDomains ?? [];
  const fieldRelations = new Map();
  for (const valueDomain of valueDomains) {
    const name = String(valueDomain?.name ?? '').trim();
    if (!name) continue;
    const values = (valueDomain.values ?? []).map((value) => {
      const code = String(value?.code ?? '').trim();
      if (!code) return undefined;
      const label = String(value?.label ?? '').trim();
      const description = String(value?.description ?? '').trim();
      const aliases = (value?.aliases ?? []).map(alias => String(alias ?? '').trim()).filter(Boolean);
      return {
        code,
        ...(label ? { label } : {}),
        ...(description ? { description } : {}),
        ...(aliases.length ? { aliases } : {}),
        ...(typeof value?.ordinal === 'number' && Number.isInteger(value.ordinal) ? { ordinal: value.ordinal } : {}),
        ...(String(value?.parentCode ?? '').trim() ? { parentCode: String(value.parentCode).trim() } : {}),
      };
    }).filter(Boolean);
    const label = String(valueDomain.label ?? '').trim();
    const remark = String(valueDomain.remark ?? '').trim();
    const assetId = `valuedomain:${normalizeValueDomainName(name)}`;
    const payload = {
      name,
      ...(label ? { label } : {}),
      valueType: String(valueDomain.valueType ?? '').trim(),
      values,
      ...(remark ? { remark } : {}),
    };
    try {
      await api('POST', '/asset-contract/assets/commit', {
        assetId,
        entityType: 'ValueDomain',
        content: { payload, relations: {} },
        batchId,
      });
      console.log('committed ValueDomain', assetId, `values=${values.length}`);
    } catch (error) {
      failures.push({ assetId, error: error.message });
    }
    for (const fieldRef of valueDomain.usedBy ?? []) {
      const field = String(fieldRef ?? '').trim();
      if (!field) continue;
      const patch = fieldRelations.get(field) ?? {};
      if (patch.usesValueDomain === undefined) patch.usesValueDomain = assetId;
      fieldRelations.set(field, patch);
    }
  }
  for (const hierarchy of model?.design?.fieldHierarchies ?? []) {
    const child = String(hierarchy?.child ?? '').trim();
    const parent = String(hierarchy?.parent ?? '').trim();
    if (!child || !parent) continue;
    const patch = fieldRelations.get(child) ?? {};
    if (patch.parentField === undefined) patch.parentField = parent;
    fieldRelations.set(child, patch);
  }
  for (const [fieldId, patch] of fieldRelations) {
    try {
      const detailRes = await api('GET', `/asset-contract/assets/detail?assetId=${encodeURIComponent(fieldId)}`);
      const detail = detailRes?.data ?? detailRes;
      const existingRelations = detail?.relations && typeof detail.relations === 'object' ? detail.relations : {};
      await api('POST', '/asset-contract/assets/commit', {
        assetId: fieldId,
        entityType: 'SourceField',
        content: {
          payload: detail?.payload ?? {},
          relations: { ...existingRelations, ...patch },
        },
        batchId,
      });
      console.log('committed SourceField relations', fieldId, JSON.stringify(patch));
    } catch (error) {
      failures.push({ assetId: fieldId, error: error.message });
    }
  }
  return failures;
}

/** 从清洗规则 assetId 提取版本资产 ID：cleaning:hive/库/表/规则集/版本/规则 → cleaning:hive/库/表/规则集/版本。 */
function cleaningVersionAssetId(ruleAssetId) {
  const parts = String(ruleAssetId).split('/');
  if (parts.length < 6 || !parts[0].startsWith('cleaning:')) return '';
  return parts.slice(0, 5).join('/');
}

async function commitCleaningVersions(accepted, batchId, documentHash) {
  const groups = new Map();
  for (const item of accepted) {
    if (item.entry.collection !== 'cleaningRules') continue;
    const versionId = cleaningVersionAssetId(item.assetId);
    if (!versionId) continue;
    if (!groups.has(versionId)) groups.set(versionId, []);
    groups.get(versionId).push(item);
  }
  const failures = [];
  for (const [versionId, items] of groups) {
    // cleaning:hive/{db}/{table}/rs/{v} → sourceTable = table:hive/{db}/{table}
    // （引擎段在首段 "cleaning:hive" 内，须保留）
    const sourceTable = 'table:' + versionId.split('/').slice(0, -2).join('/').replace(/^cleaning:/, '');
    const rules = items.map(item => item.assetId).sort();
    const rulesetCode = items[0].content.payload.rulesetCode
      ?? items[0].entry.modelItem?.fields?.rulesetCode
      ?? versionId.split('/')[3];
    const cleaningVersion = items[0].content.payload.cleaningVersion
      ?? items[0].entry.modelItem?.fields?.cleaningVersion
      ?? versionId.split('/')[4];
    const scopes = new Set(items.map(item => item.content.payload.target?.level ?? 'field'));
    // CleaningVersion.scope 封闭词表 row/field/both：混合层级统一为 both。
    const scope = scopes.size === 1 ? [...scopes][0] : 'both';
    const appliesToField = [...new Set(items.flatMap(item => {
      const fields = item.content.payload.target?.fields;
      return Array.isArray(fields) ? fields : [];
    }))].sort();
    const specDigest = crypto.createHash('sha256')
      .update(rules.map(ruleId => `${ruleId}\u0000`).join(''))
      .digest('hex');
    // R-CL16：map-code 的 mapRef / convert-unit 的 rateTableRef 必须在版本 referenceSets
    // 中声明（id + version + checksum），checksum 对贡献规则的实际映射 SQL 取哈希防静默更新。
    const refSqls = new Map();
    for (const item of items) {
      const ref = item.content.payload.params?.mapRef || item.content.payload.params?.rateTableRef;
      if (!ref) continue;
      if (!refSqls.has(ref)) refSqls.set(ref, []);
      refSqls.get(ref).push(String(item.content.payload.rawSql ?? ''));
    }
    const referenceSets = [...refSqls.entries()].map(([refId, sqls]) => ({
      id: refId,
      checksum: 'sha256:' + crypto.createHash('sha256').update(sqls.sort().join('\u0000')).digest('hex'),
      version: 'design-' + String(documentHash ?? '').slice(0, 12),
    }));
    const remark = items.map(item => item.content.payload.remark).find(value => value);
    try {
      await api('POST', '/asset-contract/assets/commit', {
        assetId: versionId,
        entityType: 'CleaningVersion',
        content: {
          payload: {
            sourceTable,
            rulesetCode,
            cleaningVersion,
            scope,
            materialization: 'logical',
            status: 'active',
            specDigest: `sha256:${specDigest}`,
            ...(referenceSets.length ? { referenceSets } : {}),
            ...(remark ? { remark } : {}),
          },
          relations: {
            hasRule: rules,
            ...(appliesToField.length ? { appliesToField } : {}),
          },
        },
        batchId,
      });
      console.log('committed CleaningVersion', versionId, `rules=${rules.length}`);
    } catch (error) {
      failures.push({ assetId: versionId, error: error.message });
    }
  }
  return failures;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
