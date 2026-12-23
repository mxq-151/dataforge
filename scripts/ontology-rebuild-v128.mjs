#!/usr/bin/env node
/**
 * 按本体 v1.28 新规范重建 docker 环境中的本体资产。
 *
 * 背景：v1.28 统一九类资源为 name/remark 并移除 code/ruleCode/entityCode/relationCode/
 * canonicalName 等编码属性，删除 MetricIntentPolicy。存量资产按旧模型写入，需要：
 *   1. delete   删除按文档回写的规则资产（Metric/CleaningRule/QualityRule/CleaningVersion）
 *              与已废弃的 MetricIntentPolicy；
 *   2. migrate  原地迁移保留资产（Concept/BusinessEntity/BusinessRelation/Dimension/
 *              DimensionLevel）的 payload 字段命名（名称统一 name，去编码字段）；
 *   3. sync     触发数据源全量元数据同步（POST /devops/datasource/{id}/sync-metadata），
 *              由 DDL 元数据链路重建 SourceEntity/SourceField；
 *   4. lineage  重放 OpenLineage/Marquez 任务拓扑（DataTask/LineageEdge）；
 *   5. publish  全局发布（先 precheck）+ 向量索引重建；
 *   6. verify   按类型统计并抽查 payload 是否符合新规范。
 *
 * 规则资产（Metric/CleaningRule/QualityRule/CleaningVersion）的重建由
 * scripts/design-doc-to-ontology.mjs 按数仓设计文档完成，在本脚本 delete 之后执行。
 *
 * 用法：
 *   node scripts/ontology-rebuild-v128.mjs --host http://localhost:8082 \
 *     [--datasource-id 2] [--phases delete,migrate,sync,lineage,publish,vectors,verify] [--dry-run]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import smCrypto from 'sm-crypto';

const { sm2, sm4 } = smCrypto;

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i += 1) {
    const key = argv[i];
    if (!key.startsWith('--')) continue;
    if (key === '--dry-run') { args.dryRun = true; continue; }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) { args[key.slice(2)] = true; continue; }
    args[key.slice(2)] = value;
    i += 1;
  }
  return args;
}

const args = parseArgs(process.argv);
const host = (args.host || process.env.DF_HOST || 'http://localhost:8082').replace(/\/$/, '');
const datasourceId = args['datasource-id'] || process.env.DF_DATASOURCE_ID || '';
const phases = String(args.phases || 'delete,migrate,sync,lineage,publish,vectors,verify')
  .split(',').map(item => item.trim()).filter(Boolean);

// ── 登录 / API（与 design-doc-to-ontology.mjs 同协议）──────────────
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
    throw new Error(`${method} ${apiPath} -> ${response.status}: ${text.slice(0, 500)}`);
  }
  return parsed;
}

// ── 资产清单 ──────────────────────────────────────────────────────
async function listIds(entityType, includeDeleted = false) {
  const ids = [];
  let offset = 0;
  for (;;) {
    const page = await api('GET',
      `/asset-contract/assets?entityType=${encodeURIComponent(entityType)}&includeDeleted=${includeDeleted}&offset=${offset}&limit=500`);
    const records = page.data?.records ?? [];
    for (const record of records) {
      ids.push({ assetId: record.assetId, assetVersion: record.assetVersion });
    }
    offset += records.length;
    if (records.length === 0 || offset >= (page.data?.total ?? 0)) break;
  }
  return ids;
}

async function detail(assetId) {
  const res = await api('GET', `/asset-contract/assets/detail?assetId=${encodeURIComponent(assetId)}`);
  return res.data;
}

/** 全量当前头备份（含 payload/relations）。 */
async function backupAll(entityTypes) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outDir = path.resolve(import.meta.dirname, '..', '.tmp');
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, `ontology-backup-${stamp}.json`);
  const dump = { generatedAt: new Date().toISOString(), host, types: {} };
  for (const entityType of entityTypes) {
    const heads = await listIds(entityType, false);
    const records = [];
    for (const head of heads) {
      const view = await detail(head.assetId);
      records.push(view);
    }
    dump.types[entityType] = records;
    console.log(`backup ${entityType}: ${records.length}`);
  }
  fs.writeFileSync(outFile, JSON.stringify(dump, null, 2));
  console.log(`backup written: ${outFile}`);
  return outFile;
}

// ── Phase 1：删除按旧规范写入的规则资产 ───────────────────────────
const DELETE_TYPES = ['Metric', 'CleaningRule', 'QualityRule', 'CleaningVersion', 'MetricIntentPolicy'];

async function phaseDelete() {
  for (const entityType of DELETE_TYPES) {
    const heads = await listIds(entityType, false);
    console.log(`delete ${entityType}: ${heads.length}`);
    if (args.dryRun) continue;
    for (const head of heads) {
      await api('DELETE', `/asset-contract/assets/${head.assetId}?expectedAssetVersion=${head.assetVersion}`);
    }
  }
}

// ── Phase 2：原地迁移保留资产的 payload 命名 ──────────────────────
function transformPayload(entityType, payload) {
  const next = { ...payload };
  if (entityType === 'Concept') {
    // canonicalName → name；payload 不再保存 code（编码仍参与 assetId）。
    if (next.canonicalName !== undefined && next.name === undefined) next.name = next.canonicalName;
    delete next.canonicalName;
    delete next.code;
    delete next.termCode;
    delete next.normalizedCanonicalName;
  } else if (entityType === 'BusinessEntity') {
    delete next.entityCode;
  } else if (entityType === 'BusinessRelation') {
    delete next.relationCode;
  } else if (entityType === 'Dimension' || entityType === 'DimensionLevel') {
    delete next.code;
  }
  return next;
}

const MIGRATE_TYPES = ['Concept', 'BusinessEntity', 'BusinessRelation', 'Dimension', 'DimensionLevel'];

async function phaseMigrate() {
  for (const entityType of MIGRATE_TYPES) {
    const heads = await listIds(entityType, false);
    let migrated = 0;
    let skipped = 0;
    for (const head of heads) {
      const view = await detail(head.assetId);
      const content = view?.content ?? view;
      const payload = content?.payload;
      if (!payload) throw new Error(`资产缺 payload：${head.assetId}`);
      const nextPayload = transformPayload(entityType, payload);
      const unchanged = JSON.stringify(nextPayload) === JSON.stringify(payload);
      if (unchanged) { skipped += 1; continue; }
      if (args.dryRun) { migrated += 1; continue; }
      await api('POST', '/asset-contract/assets/commit', {
        assetId: head.assetId,
        entityType,
        content: { payload: nextPayload, relations: content.relations ?? {} },
        batchId: 'ontology_rebuild_v128',
      });
      migrated += 1;
    }
    console.log(`migrate ${entityType}: total=${heads.length} migrated=${migrated} unchanged=${skipped}`);
  }
}

// ── Phase 3：数据源全量元数据同步（DDL → SourceEntity/SourceField）─
async function phaseSync() {
  if (!datasourceId) {
    console.log('sync: 未提供 --datasource-id，跳过（SourceEntity/SourceField 保持不变）');
    return;
  }
  console.log(`sync datasource ${datasourceId}: 全量元数据同步（重建物理资产）...`);
  if (args.dryRun) return;
  await api('POST', `/devops/datasource/${datasourceId}/sync-metadata`);
  console.log('sync done');
}

// ── Phase 4：任务拓扑重放 ─────────────────────────────────────────
async function phaseLineage() {
  console.log('lineage sync...');
  if (args.dryRun) return;
  const res = await api('POST', '/asset-contract/lineage/sync');
  console.log('lineage done:', JSON.stringify(res.data ?? {}).slice(0, 300));
}

// ── Phase 4.5：清理血缘同步噪声 ───────────────────────────────────
// Marquez 全量同步会把交互会话任务（task:dataforge/kyuubi_user_* 等）与重复的
// 哈希形 lineage:ol_* 边一并入图；保留 --keep-task-prefix 指定的 ETL 任务前缀，
// 删除其余 DataTask 与哈希形 LineageEdge（与既有具名边重复，触发 R-GI6）。
async function phasePruneLineage() {
  const keepPrefixes = String(args['keep-task-prefix'] || '')
    .split(',').map(item => item.trim()).filter(Boolean);
  const taskHeads = await listIds('DataTask', false);
  let prunedTasks = 0;
  for (const head of taskHeads) {
    const keep = keepPrefixes.length > 0
      && keepPrefixes.some(prefix => head.assetId.startsWith(prefix));
    if (keep) continue;
    if (args.dryRun) { prunedTasks += 1; continue; }
    await api('DELETE', `/asset-contract/assets/${head.assetId}?expectedAssetVersion=${head.assetVersion}`);
    prunedTasks += 1;
  }
  const edgeHeads = await listIds('LineageEdge', false);
  let prunedEdges = 0;
  for (const head of edgeHeads) {
    if (!/^lineage:ol_[0-9a-f]{24}$/.test(head.assetId)) continue;
    if (args.dryRun) { prunedEdges += 1; continue; }
    await api('DELETE', `/asset-contract/assets/${head.assetId}?expectedAssetVersion=${head.assetVersion}`);
    prunedEdges += 1;
  }
  console.log(`prune-lineage: tasks deleted=${prunedTasks}/${taskHeads.length}, hash edges deleted=${prunedEdges}/${edgeHeads.length}`);
}

// ── Phase 5：全局发布 + 向量索引重建 ──────────────────────────────
async function phasePublish() {
  const precheck = await api('GET', '/asset-contract/releases/precheck');
  const blockers = precheck.data?.blockers ?? precheck.data?.errors ?? [];
  console.log('publish precheck:', JSON.stringify(precheck.data ?? {}).slice(0, 600));
  if (!args.dryRun) {
    const res = await api('POST', '/asset-contract/releases');
    console.log('published:', JSON.stringify(res.data ?? {}).slice(0, 400));
  }
}

async function phaseVectors() {
  console.log('vector index rebuild...');
  if (args.dryRun) return;
  const res = await api('POST', '/asset-contract/indexes/vectors/rebuild', {});
  console.log('vectors:', JSON.stringify(res.data ?? {}).slice(0, 300));
}

// ── Phase 6：验证 ─────────────────────────────────────────────────
async function phaseVerify() {
  const counts = {};
  for (const entityType of ['Concept', 'BusinessDomain', 'SemanticBinding', 'BusinessEntity',
    'BusinessRelation', 'Dimension', 'DimensionLevel', 'SourceEntity', 'SourceField',
    'Metric', 'CleaningRule', 'CleaningVersion', 'QualityRule', 'MetricIntentPolicy',
    'DataTask', 'LineageEdge']) {
    const heads = await listIds(entityType, false);
    counts[entityType] = heads.length;
  }
  console.log('asset counts:', JSON.stringify(counts, null, 1));

  const problems = [];
  const sampleBy = async (entityType, predicate) => {
    const heads = await listIds(entityType, false);
    for (const head of heads) {
      const view = await detail(head.assetId);
      // LatestAssetView：payload/relations 在顶层（content 包裹仅存在于部分历史形态）。
      const payload = view?.payload ?? view?.content?.payload ?? {};
      if (predicate(payload)) return { assetId: head.assetId, payload };
    }
    return null;
  };
  const badConcept = await sampleBy('Concept', p => p.canonicalName !== undefined || p.code !== undefined);
  if (badConcept) problems.push(`Concept 仍有旧字段: ${badConcept.assetId}`);
  const noNameConcept = await sampleBy('Concept', p => !p.name);
  if (noNameConcept) problems.push(`Concept 缺 name: ${noNameConcept.assetId}`);
  const badEntity = await sampleBy('BusinessEntity', p => p.entityCode !== undefined);
  if (badEntity) problems.push(`BusinessEntity 仍有 entityCode: ${badEntity.assetId}`);
  const badRelation = await sampleBy('BusinessRelation', p => p.relationCode !== undefined);
  if (badRelation) problems.push(`BusinessRelation 仍有 relationCode: ${badRelation.assetId}`);
  const badLevel = await sampleBy('DimensionLevel', p => p.code !== undefined);
  if (badLevel) problems.push(`DimensionLevel 仍有 code: ${badLevel.assetId}`);
  const badMetric = await sampleBy('Metric', p => p.code !== undefined || p.ruleCode !== undefined);
  if (badMetric) problems.push(`Metric 仍有编码字段: ${badMetric.assetId}`);
  const badCleaning = await sampleBy('CleaningRule', p => p.ruleCode !== undefined);
  if (badCleaning) problems.push(`CleaningRule 仍有 ruleCode: ${badCleaning.assetId}`);
  const badQuality = await sampleBy('QualityRule', p => p.code !== undefined);
  if (badQuality) problems.push(`QualityRule 仍有 code: ${badQuality.assetId}`);
  if (counts.MetricIntentPolicy > 0) problems.push('MetricIntentPolicy 应已删除');
  if (problems.length > 0) {
    console.error('VERIFY_FAILED');
    for (const problem of problems) console.error('  ' + problem);
    process.exit(5);
  }
  console.log('verify OK');
}

const RUNNERS = {
  backup: async () => backupAll([...DELETE_TYPES, ...MIGRATE_TYPES, 'BusinessDomain', 'SemanticBinding',
    'SourceEntity', 'SourceField', 'DataTask', 'LineageEdge']),
  delete: phaseDelete,
  migrate: phaseMigrate,
  sync: phaseSync,
  lineage: phaseLineage,
  'prune-lineage': phasePruneLineage,
  publish: phasePublish,
  vectors: phaseVectors,
  verify: phaseVerify,
};

async function main() {
  console.log(`host=${host} phases=${phases.join(',')} dryRun=${!!args.dryRun}`);
  for (const phase of phases) {
    const runner = RUNNERS[phase];
    if (!runner) throw new Error(`未知 phase：${phase}（可选 backup/delete/migrate/sync/lineage/publish/vectors/verify）`);
    console.log(`──── phase ${phase} ────`);
    await runner();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
