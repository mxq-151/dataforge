#!/usr/bin/env node
/**
 * 设计文档去 JSON 化一次性迁移脚本（Markdown 单一事实源，Phase 2 Step 0）。
 *
 * 用法（需先构建 contracts：`npm run build --prefix contracts`）：
 *   node scripts/migrate-design-doc-single-source.mjs [--workspace <dir>] [--apply]
 *
 * - 默认 dry-run；仅在显式传入 `--apply` 时写盘与删除旧 JSON。
 * - 扫描 `<workspace>/docs/<域>/<域>_数仓设计.md`，对应 `<workspace>/.vds/design-docs/<domain>.json`。
 * - 无 JSON → 跳过（可能已迁移）；有 JSON → 校验旧 schema 与 documentHash（与 md sha256 比对），
 *   不一致即视为 stale JSON 并标记失败（不写不删）。
 * - 用新版 projectDesignDocModel 重投影为 merged-v2（补齐 2.1 物理表映射、2.8 两表、粒度词典；
 *   design.cleaningMappings/qualityMappings 为空但规则条目字段带 targetTable/target/ruleType 等物理元数据时，
 *   自动从规则条目合成 2.8 映射行，避免迁移后 2.8 无内容）；
 *   再用 parseDesignDocModel 做 round-trip 校验：layout=merged-v2、无 error 级 issue、
 *   且 project(parse(nextDoc), nextDoc) === nextDoc；失败保留旧 JSON 与原文。
 * - 成功后：原子写 md（临时文件 + rename），并删除 `.vds/design-docs/<domain>.json` 与
 *   `<domain>.issues.json`（若存在）。
 * - 结束时打印 migrated / skipped / failed 汇总；存在失败时退出码非 0。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const CONTRACTS_LIB = path.resolve(SCRIPT_DIR, '../contracts/lib/index.js');
const OLD_SCHEMA_VERSION = 'design-doc/v1';
const DESIGN_DOCS_DIR = '.vds/design-docs';

function printUsage() {
  console.log('用法: node scripts/migrate-design-doc-single-source.mjs [--workspace <dir>] [--apply]');
  console.log('  --workspace <dir>  工作区根目录（默认当前目录）');
  console.log('  --apply            实际写盘并删除旧 JSON（默认 dry-run）');
}

function parseArgs(argv) {
  const options = { workspace: process.cwd(), apply: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--apply') {
      options.apply = true;
    } else if (arg === '--workspace' || arg === '-w') {
      const next = argv[index + 1];
      if (!next) throw new Error('--workspace 缺少目录参数');
      options.workspace = next;
      index += 1;
    } else if (arg.startsWith('--workspace=')) {
      options.workspace = arg.slice('--workspace='.length);
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return options;
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function normalizeStoredHash(value) {
  return String(value ?? '').trim().replace(/^sha256:/i, '').toLowerCase();
}

function text(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

/** 旧 JSON 模型（可能含墓碑与映射侧业务字段）→ 可被新投影器安全渲染的模型。 */
function normalizeLegacyModel(rawModel, helpers = {}) {
  const model = { ...rawModel };
  for (const collection of ['indicators', 'cleaningRules', 'qualityRules', 'acceptanceItems', 'deliveryObjects']) {
    const items = Array.isArray(model[collection]) ? model[collection] : [];
    model[collection] = items
      .filter(item => item && typeof item === 'object' && item.changeStatus !== 'removed')
      .map((item) => {
        const fields = item.fields && typeof item.fields === 'object' ? { ...item.fields } : {};
        return { ...item, fields };
      });
  }
  if (Array.isArray(model.openQuestions)) {
    model.openQuestions = model.openQuestions.filter(item => item && typeof item === 'object');
  }
  const design = model.design && typeof model.design === 'object' ? { ...model.design } : undefined;
  if (design) {
    const cleaningRules = new Map(model.cleaningRules.map(item => [text(item.code), item]));
    const qualityRules = new Map(model.qualityRules.map(item => [text(item.code), item]));
    const { normalizeDesignTableName, normalizeColumnNames, normalizeQualityRuleType } = helpers;
    const normalizeTable = (value) => {
      const raw = text(value);
      if (!raw) return '';
      if (typeof normalizeDesignTableName === 'function') return normalizeDesignTableName(raw);
      return raw.replace(/^[`"']+|[`"']+$/g, '').split('.').pop().trim().toLowerCase();
    };
    const normalizeFields = (value) => {
      const raw = text(value);
      if (!raw) return '';
      if (typeof normalizeColumnNames === 'function') return normalizeColumnNames(raw).join('、');
      return raw;
    };
    const tableMappings = Array.isArray(design.tableMappings) ? design.tableMappings : [];
    const mappingByTable = new Map(
      tableMappings
        .filter(mapping => text(mapping.table))
        .map(mapping => [text(mapping.table).toLowerCase(), mapping]),
    );

    // 旧模型可能把 2.3/2.4 业务字段只写在 mapping 上：迁移到规则条目（权威字段）后再投影，避免丢失。
    const cleaningMappings = Array.isArray(design.cleaningMappings)
      ? design.cleaningMappings.map((mapping) => {
          const ruleCode = text(mapping.ruleCode) || text(mapping.code);
          const rule = cleaningRules.get(ruleCode);
          if (rule?.fields) {
            for (const key of ['meaning', 'exception', 'owner']) {
              if (!text(rule.fields[key]) && text(mapping[key])) rule.fields[key] = text(mapping[key]);
            }
          }
          return { ...mapping, ruleCode };
        })
      : [];
    // 兼容旧模型把清洗物理落点（targetTable 等）写在 cleaningRules[].fields、design.cleaningMappings 为空的形态：
    // 从规则条目字段合成 2.8.1 映射行，避免迁移后 2.8 物理实现映射丢失。
    const cleaningMappingKeys = new Set(cleaningMappings.map(mapping => text(mapping.ruleCode).toLowerCase()).filter(Boolean));
    for (const rule of model.cleaningRules) {
      const ruleCode = text(rule.code);
      if (!ruleCode || cleaningMappingKeys.has(ruleCode.toLowerCase())) continue;
      const targetTable = normalizeTable(rule.fields?.targetTable);
      if (!targetTable) continue;
      const tableMapping = mappingByTable.get(targetTable.toLowerCase());
      const sources = Array.isArray(tableMapping?.sources) ? tableMapping.sources.map(text).filter(Boolean) : [];
      cleaningMappings.push({
        ruleCode,
        ...(sources.length ? { sourceTable: sources.join('、') } : {}),
        targetTable,
      });
      cleaningMappingKeys.add(ruleCode.toLowerCase());
    }
    design.cleaningMappings = cleaningMappings;

    const qualityMappings = Array.isArray(design.qualityMappings)
      ? design.qualityMappings.map((mapping) => {
          const ruleCode = text(mapping.ruleCode) || text(mapping.code);
          const rule = qualityRules.get(ruleCode);
          if (rule?.fields) {
            for (const key of ['metricRef', 'severity', 'handling', 'trigger', 'acceptance', 'meaning', 'owner']) {
              if (!text(rule.fields[key]) && text(mapping[key])) rule.fields[key] = text(mapping[key]);
            }
          }
          return { ...mapping, ruleCode };
        })
      : [];
    // 同上：从 qualityRules[].fields（targetTable/target/targetField/targetFields/ruleType/type）合成 2.8.2 映射行。
    const qualityMappingKeys = new Set(qualityMappings.map(mapping => text(mapping.ruleCode).toLowerCase()).filter(Boolean));
    for (const rule of model.qualityRules) {
      const ruleCode = text(rule.code);
      if (!ruleCode || qualityMappingKeys.has(ruleCode.toLowerCase())) continue;
      const fields = rule.fields ?? {};
      const rawTargetTable = text(fields.targetTable) || (() => {
        const target = text(fields.target);
        if (!target) return '';
        const first = target.split(/[,\uFF0C\u3001;\uFF1B\s]+/).find(Boolean) ?? '';
        return first.includes('.') ? first.slice(0, first.lastIndexOf('.')) : '';
      })();
      const targetTable = normalizeTable(rawTargetTable);
      const rawType = text(fields.ruleType) || text(fields.type);
      const ruleType = rawType
        ? (typeof normalizeQualityRuleType === 'function' ? (normalizeQualityRuleType(rawType) || rawType) : rawType)
        : '';
      let rawField = text(fields.targetField) || text(fields.targetFields);
      if (!rawField) {
        // fields.target 可能是 table.column[,column]（字段级规则）或仅表名（行数/对账/指标一致性等表级规则）：
        // 仅表名不产生目标字段，避免把表名误写进 2.8.2 目标字段列。
        const legacyTarget = text(fields.target);
        if (legacyTarget) {
          const lower = legacyTarget.toLowerCase();
          const tableOnly = !legacyTarget.includes('.')
            && (lower === targetTable.toLowerCase() || lower === text(fields.targetTable).toLowerCase());
          rawField = tableOnly ? '' : legacyTarget;
        }
      }
      const targetField = normalizeFields(rawField);
      if (!targetTable && !ruleType && !targetField) continue;
      qualityMappings.push({
        ruleCode,
        ...(ruleType ? { ruleType } : {}),
        ...(targetTable ? { targetTable } : {}),
        ...(targetField ? { targetField } : {}),
      });
      qualityMappingKeys.add(ruleCode.toLowerCase());
    }
    design.qualityMappings = qualityMappings;

    model.design = design;
  }
  return model;
}

/**
 * 加载 contracts 构建产物。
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

function collectDesignDocs(workspace) {
  const docsDir = path.join(workspace, 'docs');
  if (!fs.existsSync(docsDir)) return [];
  const result = [];
  const entries = fs.readdirSync(docsDir, { withFileTypes: true })
    .sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const domainDir = path.join(docsDir, entry.name);
    let files = [];
    try {
      files = fs.readdirSync(domainDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith('_数仓设计.md')) continue;
      const absolutePath = path.join(domainDir, file.name);
      const relativePath = path.relative(workspace, absolutePath).split(path.sep).join('/');
      result.push({ absolutePath, relativePath });
    }
  }
  return result;
}

function writeFileAtomic(filePath, content) {
  const tempPath = `${filePath}.migrate-${process.pid}.tmp`;
  fs.writeFileSync(tempPath, content, 'utf8');
  try {
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try { fs.rmSync(tempPath, { force: true }); } catch { /* ignore */ }
    throw error;
  }
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`参数错误：${error instanceof Error ? error.message : String(error)}`);
    printUsage();
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    printUsage();
    return;
  }
  const workspace = path.resolve(options.workspace);
  if (!fs.existsSync(workspace) || !fs.statSync(workspace).isDirectory()) {
    console.error(`工作区不存在或不是目录：${workspace}`);
    process.exitCode = 1;
    return;
  }
  if (!fs.existsSync(CONTRACTS_LIB)) {
    console.error(`未找到 contracts 构建产物：${CONTRACTS_LIB}\n请先运行：npm run build --prefix contracts`);
    process.exitCode = 1;
    return;
  }
  const contracts = await loadContracts();
  const { designDocPathInfo, parseDesignDocModel, projectDesignDocModel } = contracts;
  if (typeof designDocPathInfo !== 'function' || typeof parseDesignDocModel !== 'function' || typeof projectDesignDocModel !== 'function') {
    console.error('contracts 构建产物缺少 designDocPathInfo / parseDesignDocModel / projectDesignDocModel，请重新构建 contracts');
    process.exitCode = 1;
    return;
  }

  console.log(`[migrate] workspace=${workspace} mode=${options.apply ? 'apply' : 'dry-run'}`);
  const docs = collectDesignDocs(workspace);
  let migrated = 0;
  let skipped = 0;
  let failed = 0;

  for (const doc of docs) {
    const info = designDocPathInfo(doc.relativePath);
    if (!info) {
      skipped += 1;
      console.log(`[skip] ${doc.relativePath}：路径不符合 docs/<域>/<域>_数仓设计.md`);
      continue;
    }
    const jsonRelPath = `${DESIGN_DOCS_DIR}/${info.domain}.json`;
    const issuesRelPath = `${DESIGN_DOCS_DIR}/${info.domain}.issues.json`;
    const jsonPath = path.join(workspace, jsonRelPath);
    const issuesPath = path.join(workspace, issuesRelPath);
    if (!fs.existsSync(jsonPath)) {
      skipped += 1;
      console.log(`[skip] ${doc.relativePath}：未找到旧 JSON 模型 ${jsonRelPath}（可能已迁移）`);
      continue;
    }

    const fail = (reason, detail) => {
      failed += 1;
      console.log(`[fail] ${doc.relativePath}：${reason}`);
      if (detail) console.log(`       ${detail}`);
      console.log(`       保留旧 JSON：${jsonRelPath}`);
    };

    let document;
    try {
      document = fs.readFileSync(doc.absolutePath, 'utf8');
    } catch (error) {
      fail(`读取 Markdown 失败：${error instanceof Error ? error.message : String(error)}`);
      continue;
    }

    let rawModel;
    try {
      rawModel = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    } catch (error) {
      fail(`JSON 模型无法解析：${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    if (!rawModel || typeof rawModel !== 'object' || Array.isArray(rawModel)) {
      fail('JSON 模型不是对象');
      continue;
    }
    if (rawModel.schemaVersion !== OLD_SCHEMA_VERSION) {
      fail(`旧 JSON schemaVersion 不受支持：${String(rawModel.schemaVersion)}（期望 ${OLD_SCHEMA_VERSION}）`);
      continue;
    }
    const expectedHash = normalizeStoredHash(rawModel.documentHash);
    const actualHash = sha256Hex(document);
    if (!expectedHash || expectedHash !== actualHash) {
      fail(
        '设计文档与旧 JSON 模型不一致（stale JSON）',
        `documentHash=${expectedHash || '<空>'} actual=${actualHash}`,
      );
      continue;
    }

    const oldModel = normalizeLegacyModel(rawModel, {
      normalizeDesignTableName: contracts.normalizeDesignTableName,
      normalizeColumnNames: contracts.normalizeColumnNames,
      normalizeQualityRuleType: contracts.normalizeQualityRuleType,
    });
    let nextDocument;
    try {
      nextDocument = projectDesignDocModel(oldModel, document);
    } catch (error) {
      fail(`重投影失败：${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    const parsed = parseDesignDocModel(nextDocument);
    if (parsed.layout !== 'merged-v2') {
      fail(`重投影结果布局不是 merged-v2：${parsed.layout}`);
      continue;
    }
    const errorIssues = parsed.issues.filter(issue => issue.severity === 'error');
    if (errorIssues.length > 0) {
      fail(
        `重投影文档解析存在 ${errorIssues.length} 个 error 级 issue`,
        errorIssues.slice(0, 5).map(issue => `${issue.code}${issue.section ? `@${issue.section}` : ''}${issue.line ? `:${issue.line}` : ''} ${issue.message}`).join('；'),
      );
      continue;
    }
    const reProjected = projectDesignDocModel(parsed.model, nextDocument);
    if (reProjected !== nextDocument) {
      fail('round-trip 不一致：project(parse(nextDoc)) !== nextDoc');
      continue;
    }

    if (!options.apply) {
      console.log(`[dry-run] 将写入 ${doc.relativePath}（重投影为 merged-v2，补齐 2.1 物理表映射 / 2.8 物理实现映射 / 粒度词典）`);
      console.log(`[dry-run] 将删除 ${jsonRelPath}`);
      if (fs.existsSync(issuesPath)) console.log(`[dry-run] 将删除 ${issuesRelPath}`);
      migrated += 1;
      continue;
    }

    try {
      const hadIssuesBaseline = fs.existsSync(issuesPath);
      writeFileAtomic(doc.absolutePath, nextDocument);
      fs.rmSync(jsonPath, { force: true });
      if (hadIssuesBaseline) fs.rmSync(issuesPath, { force: true });
      console.log(`[applied] 已迁移 ${doc.relativePath}，已删除 ${jsonRelPath}${hadIssuesBaseline ? `、${issuesRelPath}` : ''}`);
      migrated += 1;
    } catch (error) {
      fail(`写入/删除失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  console.log(`[summary] migrated=${migrated} skipped=${skipped} failed=${failed} mode=${options.apply ? 'apply' : 'dry-run'}`);
  if (failed > 0) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(`迁移脚本异常：${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  process.exitCode = 1;
});
