#!/usr/bin/env node
/**
 * 将旧式质检 SQL 路径迁移到新规范：
 *   sql/{engine}/quality/<file>.sql  ->  sql/{engine}/{业务}_quality/<file>.sql
 *
 * 业务域从文件内 -- @quality: ... target=<db>.<table> 的目标表命名推导：
 *   dwd_olist_order_fact_d -> olist（第二段为业务域）
 *
 * 用法：
 *   node scripts/migrate-quality-sql-paths.mjs <工作区目录> [--apply]
 * 默认 dry-run，仅打印迁移计划；加 --apply 才真正移动文件。
 */
import fs from 'node:fs';
import path from 'node:path';

const LAYERS = new Set(['ods', 'dim', 'dwd', 'dws', 'ads', 'dqc', 'tmp']);
const BUSINESS_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

const USAGE = `
用法:
  node scripts/migrate-quality-sql-paths.mjs <工作区目录> [--apply]

说明:
  默认只展示迁移计划（dry-run），不会修改磁盘。
  加 --apply 后才执行移动，并清理空的旧 quality 目录。

示例:
  node scripts/migrate-quality-sql-paths.mjs /path/to/workspace --apply
`;

function parseArgs(argv) {
  let root = '';
  let apply = false;
  for (const arg of argv) {
    if (arg === '--apply') apply = true;
    else if (arg === '--dry-run') apply = false;
    else if (arg === '-h' || arg === '--help') {
      console.log(USAGE.trim());
      process.exit(0);
    } else if (arg.startsWith('-')) {
      throw new Error(`未知参数: ${arg}`);
    } else if (!root) {
      root = arg;
    } else {
      throw new Error(`多余的位置参数: ${arg}`);
    }
  }
  return { root: path.resolve(root || process.cwd()), apply };
}

function isDirectory(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function walkFiles(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(abs, base));
    } else if (entry.isFile()) {
      out.push({ abs, rel: path.relative(base, abs).split(path.sep).join('/') });
    }
  }
  return out;
}

function businessFromTable(tableName) {
  const tokens = String(tableName || '').toLowerCase().split(/[_-]+/).filter(Boolean);
  if (tokens.length >= 2 && LAYERS.has(tokens[0])) {
    const business = tokens[1] || '';
    return BUSINESS_PATTERN.test(business) ? business : undefined;
  }
  return undefined;
}

/** 提取所有 @quality 锚点的 target，并推导唯一业务域。 */
function resolveBusiness(content) {
  const targets = [];
  for (const line of content.split(/\r?\n/)) {
    const match = /^\s*--\s*@quality\s*:\s*(.*)$/i.exec(line);
    if (!match) continue;
    const rest = match[1].trim();
    const targetMatch = /(?:^|\s)target=(["']?)([^\s"']+)\1/i.exec(rest);
    if (targetMatch) targets.push(targetMatch[2].trim().toLowerCase());
  }
  if (targets.length === 0) {
    return { error: '缺少 -- @quality 锚点或 target=db.table' };
  }
  const businesses = new Set();
  for (const target of targets) {
    const table = target.includes('.') ? target.slice(target.lastIndexOf('.') + 1) : target;
    const business = businessFromTable(table);
    if (!business) {
      return { error: `无法从 target=${target} 推导业务域（表名需为 <layer>_<业务>_...）` };
    }
    businesses.add(business);
  }
  if (businesses.size > 1) {
    return { error: `文件内多个 @quality target 指向不同业务域（${[...businesses].join(', ')}），请手动拆分` };
  }
  return { business: [...businesses][0] };
}

function moveFile(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    fs.renameSync(src, dest);
  } catch (error) {
    if (error && error.code === 'EXDEV') {
      fs.copyFileSync(src, dest);
      fs.unlinkSync(src);
    } else {
      throw error;
    }
  }
}

function cleanupEmptyDir(dir) {
  if (!isDirectory(dir)) return false;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) cleanupEmptyDir(path.join(dir, entry.name));
  }
  if (fs.readdirSync(dir).length === 0) {
    fs.rmdirSync(dir);
    return true;
  }
  return false;
}

function main() {
  const { root, apply } = parseArgs(process.argv.slice(2));
  const sqlRoot = path.join(root, 'sql');
  if (!isDirectory(sqlRoot)) {
    console.error(`未找到 SQL 目录: ${sqlRoot}`);
    process.exit(1);
  }

  const plan = [];
  const conflicts = [];
  const errors = [];
  const warned = [];
  const ek = fs.readdirSync(sqlRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  for (const engine of ek) {
    const oldDir = path.join(sqlRoot, engine, 'quality');
    if (!isDirectory(oldDir)) continue;
    const files = walkFiles(oldDir).sort((a, b) => a.rel.localeCompare(b.rel));
    if (files.length === 0) {
      warned.push(`旧质检目录为空: sql/${engine}/quality`);
      continue;
    }
    for (const file of files) {
      const srcRel = `sql/${engine}/quality/${file.rel}`;
      if (!file.rel.toLowerCase().endsWith('.sql')) {
        warned.push(`跳过非 SQL 文件: ${srcRel}`);
        continue;
      }
      const content = fs.readFileSync(file.abs, 'utf8');
      const resolved = resolveBusiness(content);
      if (resolved.error) {
        errors.push(`${srcRel}: ${resolved.error}`);
        continue;
      }
      const destAbs = path.join(sqlRoot, engine, `${resolved.business}_quality`, ...file.rel.split('/'));
      const destRel = `sql/${engine}/${resolved.business}_quality/${file.rel}`;
      let action = 'move';
      if (fs.existsSync(destAbs)) {
        const existing = fs.readFileSync(destAbs, 'utf8');
        if (existing === content) {
          action = 'dedupe'; // 目标已存在同内容文件，apply 时删除旧文件
        } else {
          conflicts.push(`${srcRel} -> ${destRel}: 目标文件已存在且内容不同`);
          continue;
        }
      }
      if (action === 'move' && plan.some((item) => item.destAbs === destAbs && item.action === 'move')) {
        conflicts.push(`${srcRel} -> ${destRel}: 多个旧文件映射到同一目标`);
        continue;
      }
      plan.push({ srcAbs: file.abs, srcRel, destAbs, destRel, action });
    }
  }

  for (const item of plan) {
    if (item.action === 'dedupe') {
      console.log(`[${apply ? 'APPLY' : 'DRY-RUN'}] 删除重复旧文件: ${item.srcRel}（目标已存在同内容文件 ${item.destRel}）`);
    } else {
      console.log(`[${apply ? 'APPLY' : 'DRY-RUN'}] 迁移: ${item.srcRel} -> ${item.destRel}`);
    }
    if (!apply) continue;
    if (item.action === 'dedupe') {
      fs.unlinkSync(item.srcAbs);
    } else {
      moveFile(item.srcAbs, item.destAbs);
    }
  }

  if (apply) {
    for (const engine of ek) {
      const oldDir = path.join(sqlRoot, engine, 'quality');
      if (!isDirectory(oldDir)) continue;
      if (fs.readdirSync(oldDir).length === 0) {
        cleanupEmptyDir(oldDir);
        console.log(`[APPLY] 清理空目录: sql/${engine}/quality`);
      } else {
        warned.push(`旧目录仍有非 SQL 残留文件，未删除: sql/${engine}/quality`);
      }
    }
  }

  for (const msg of warned) console.warn(`WARN  ${msg}`);
  for (const msg of conflicts) console.error(`CONFLICT  ${msg}`);
  for (const msg of errors) console.error(`ERROR  ${msg}`);

  const moved = plan.filter((item) => item.action === 'move').length;
  const deduped = plan.filter((item) => item.action === 'dedupe').length;
  console.log(`\n汇总: 计划迁移 ${moved} 个，去重删除 ${deduped} 个，冲突 ${conflicts.length} 个，错误 ${errors.length} 个${apply ? '（已执行）' : '（dry-run，未修改文件；加 --apply 执行）'}`);
  if (conflicts.length > 0 || errors.length > 0) process.exit(1);
}

try {
  main();
} catch (error) {
  console.error(`执行失败: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
