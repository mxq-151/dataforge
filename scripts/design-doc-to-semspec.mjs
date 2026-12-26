#!/usr/bin/env node
/**
 * 提交结构化设计模型中的共享 ValueDomain 资产与 SourceField 关系补丁
 * （usesValueDomain / parentField）。
 *
 * 原「解析设计文档受控表 → 后端 /semspec/sql/parse 校验 → 提交规则资产」流程
 * 已随 /semspec/sql/parse 下线而移除；设计文档与语料改为由前端「回写语义规约」
 * 上传语料快照，由后端统一解析并生成草稿。
 *
 * 用法：
 *   node scripts/design-doc-to-semspec.mjs \
 *     --doc <数仓设计.md> [--model <olist.json>] [--host http://localhost:8082] \
 *     [--project test_project] [--batch-id <batchId>]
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
const batchId = args.batchId || `${args.project || inferProjectName(docPath)}_${path.basename(docPath)}`;

function inferProjectName(doc) {
  const parts = doc.replaceAll('\\', '/').split('/');
  const warehouseIndex = parts.lastIndexOf('warehouse');
  return (warehouseIndex >= 0 && parts[warehouseIndex + 1]) ? parts[warehouseIndex + 1] : 'test_project';
}

// ── 登录 / API（与 semspec-rebuild-v128.mjs 同协议）────────────────────────────
const TOKEN_FILE = path.join(os.tmpdir(), `df-design-doc-semspec-token-${crypto.createHash('sha1').update(host).digest('hex')}.txt`);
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
      await api('POST', '/semspec/assets/commit', {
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
      const detailRes = await api('GET', `/semspec/assets/detail?assetId=${encodeURIComponent(fieldId)}`);
      const detail = detailRes?.data ?? detailRes;
      const existingRelations = detail?.relations && typeof detail.relations === 'object' ? detail.relations : {};
      await api('POST', '/semspec/assets/commit', {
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

async function main() {
  const model = fs.existsSync(modelPath) ? JSON.parse(fs.readFileSync(modelPath, 'utf8')) : undefined;
  console.log(`model=${fs.existsSync(modelPath) ? modelPath : '(missing, 无 ValueDomain/SourceField 补丁可提交)'}`);
  console.log(`batchId=${batchId}`);
  const failures = await commitValueDomainsAndFieldRelations(model, batchId);
  if (failures.length > 0) {
    for (const failure of failures) console.error('  VALUE_DOMAIN_FAIL', failure.assetId, failure.error.slice(0, 400));
    process.exit(5);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
