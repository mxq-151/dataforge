#!/usr/bin/env node
/**
 * 提交设计文档模型中的共享 ValueDomain 资产与 SourceField 关系补丁
 * （usesValueDomain / parentField）。
 *
 * 设计文档已去 JSON 化（Markdown 单一事实源）：模型由 `docs/<域>/<域>_数仓设计.md`
 * 经 contracts 的 `parseDesignDocModel` 当次解析得到，`.vds/design-docs/*.json` 已废弃。
 * `--model <json>` 仅为显式兼容旧调用保留（直接读取指定 JSON 模型文件，不推荐）。
 *
 * 原「解析设计文档受控表 → 后端 /semspec/sql/parse 校验 → 提交规则资产」流程
 * 已随 /semspec/sql/parse 下线而移除；设计文档与语料改为由前端「回写语义规约」
 * 上传语料快照，由后端统一解析并生成草稿。
 *
 * 用法（解析 Markdown 需先构建 contracts：`npm run build --prefix contracts`）：
 *   node scripts/design-doc-to-semspec.mjs \
 *     --doc <数仓设计.md> [--model <旧JSON模型.json>] [--host http://localhost:8082] \
 *     [--project test_project] [--batchId <batchId>]
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import smCrypto from 'sm-crypto';

const { sm2, sm4 } = smCrypto;

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const CONTRACTS_LIB = path.resolve(SCRIPT_DIR, '../contracts/lib/index.js');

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
const explicitModelPath = typeof args.model === 'string' ? path.resolve(args.model) : undefined;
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

/**
 * 加载 contracts 构建产物（与 migrate-design-doc-single-source.mjs 相同兜底）：
 * tsc 产物使用 bundler 风格的无扩展名相对导入，Node ESM 无法直接解析；先尝试直接 import，
 * 失败时用 esbuild（仓库根 devDependency）把产物打包到临时 ESM 文件后再 import。
 */
async function loadContracts() {
  try {
    return await import(pathToFileURL(CONTRACTS_LIB).href);
  } catch (directError) {
    let esbuild;
    try {
      esbuild = await import('esbuild');
    } catch {
      throw new Error(
        `无法直接 import ${CONTRACTS_LIB}（${directError instanceof Error ? directError.message : String(directError)}），且未找到 esbuild 兜底打包`,
      );
    }
    const result = await esbuild.build({
      entryPoints: [CONTRACTS_LIB],
      bundle: true,
      format: 'esm',
      platform: 'node',
      write: false,
      logLevel: 'silent',
    });
    const bundled = result.outputFiles?.[0]?.text;
    if (!bundled) throw new Error('esbuild 打包 contracts 构建产物失败（无输出）');
    const tempFile = path.join(os.tmpdir(), `dataforge-contracts-${process.pid}-${Date.now()}.mjs`);
    fs.writeFileSync(tempFile, bundled, 'utf8');
    try {
      return await import(pathToFileURL(tempFile).href);
    } finally {
      try { fs.rmSync(tempFile, { force: true }); } catch { /* ignore */ }
    }
  }
}

/** 从 Markdown（Markdown 单一事实源）解析设计文档模型。 */
async function loadModelFromMarkdown(docFile) {
  if (!fs.existsSync(CONTRACTS_LIB)) {
    throw new Error(`未找到 contracts 构建产物：${CONTRACTS_LIB}\n请先运行：npm run build --prefix contracts`);
  }
  const contracts = await loadContracts();
  const { parseDesignDocModel } = contracts;
  if (typeof parseDesignDocModel !== 'function') {
    throw new Error('contracts 构建产物缺少 parseDesignDocModel，请重新构建 contracts');
  }
  const document = fs.readFileSync(docFile, 'utf8');
  const parsed = parseDesignDocModel(document);
  if (parsed.layout !== 'merged-v2') {
    throw new Error(`设计文档布局不受支持：${parsed.layout}（仅支持 merged-v2，请先迁移/重建文档）`);
  }
  const errorIssues = parsed.issues.filter(issue => issue.severity === 'error');
  if (errorIssues.length > 0) {
    const detail = errorIssues
      .slice(0, 5)
      .map(issue => `${issue.code}${issue.section ? `@${issue.section}` : ''}${issue.line ? `:${issue.line}` : ''} ${issue.message}`)
      .join('；');
    throw new Error(`设计文档解析存在 ${errorIssues.length} 个 error 级 issue：${detail}`);
  }
  return parsed.model;
}

async function commitValueDomainsAndFieldRelations(model, batchId) {
  const failures = [];
  const valueDomains = model?.design?.valueDomains ?? [];
  const fieldRelations = new Map();
  for (const valueDomain of valueDomains) {
    const name = String(valueDomain?.name ?? '').trim();
    if (!name) continue;
    // 值域枚举值仅支持 code / label / ordinal（description / aliases / parentCode 已移除）
    const values = (valueDomain.values ?? []).map((value) => {
      const code = String(value?.code ?? '').trim();
      if (!code) return undefined;
      const label = String(value?.label ?? '').trim();
      return {
        code,
        ...(label ? { label } : {}),
        ...(typeof value?.ordinal === 'number' && Number.isInteger(value.ordinal) ? { ordinal: value.ordinal } : {}),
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
  let model;
  let sourceLabel;
  if (explicitModelPath) {
    // 兼容旧调用：显式 --model <json> 仍读取该 JSON 模型文件（已废弃，仅作离线兜底）
    if (!fs.existsSync(explicitModelPath)) {
      throw new Error(`--model 指定的模型文件不存在：${explicitModelPath}`);
    }
    model = JSON.parse(fs.readFileSync(explicitModelPath, 'utf8'));
    sourceLabel = `${explicitModelPath}（旧 JSON 模型兼容模式，已不推荐；建议移除 --model 直接解析 Markdown）`;
  } else {
    if (!fs.existsSync(docPath)) {
      throw new Error(`设计文档不存在：${docPath}`);
    }
    model = await loadModelFromMarkdown(docPath);
    sourceLabel = docPath;
  }
  console.log(`model=${sourceLabel}`);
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
