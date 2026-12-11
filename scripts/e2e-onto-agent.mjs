/**
 * onto-agent 三阶段建模端到端测试（Puppeteer + Electron CDP）。
 *
 * 前置：
 *   1) dataforge-server 已启动（默认 http://localhost:8082）；
 *   2) 应用已构建（npm run build）；
 *   3) 应用已带远程调试端口启动：
 *        cd electron-app && npm run start -- --remote-debugging-port=9339
 *      默认端口 9339，可用 E2E_CDP_PORT 覆盖。
 *
 * 验证链路：新建小模型（客户/订单/订单明细）→ Agent 生成（实体类）→ 确认并继续（属性）
 * → 确认并继续（关系）→ 保存；断言画布状态栏实体/关系计数，并截图留证。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const puppeteer = require('../node_modules/puppeteer-core');

const CDP_PORT = Number(process.env.E2E_CDP_PORT ?? 9339);
// 选一组有外键链路的表：订单 → 客户、支付 → 订单；不使用上一次运行已建模的表集合，
// 否则后端按 table_md5 直接打开旧记录，不会重新走三阶段生成。
const TABLES = (process.env.E2E_TABLES ?? 'olist_customers,olist_orders,olist_order_payments')
  .split(',')
  .map(item => item.trim())
  .filter(Boolean);
const STAGE_TIMEOUT_MS = Number(process.env.E2E_STAGE_TIMEOUT_MS ?? 600_000);
const OUT_DIR = path.resolve(import.meta.dirname, '..', '.screenshots', 'onto-e2e', new Date().toISOString().replace(/[:.]/g, '-'));

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const log = (...args) => console.log('[e2e-onto]', ...args);

function fail(message) {
  throw new Error(message);
}

async function connect() {
  for (let attempt = 1; attempt <= 30; attempt += 1) {
    try {
      const browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${CDP_PORT}`, defaultViewport: null });
      const pages = await browser.pages();
      const page = pages.find(candidate => candidate.url().includes('index.html')) ?? pages[0];
      await page.waitForSelector('body', { timeout: 15000 });
      return { browser, page };
    } catch (error) {
      if (attempt === 30) throw error;
      await sleep(1000);
    }
  }
  throw new Error('无法连接 Electron CDP');
}

async function clickTabByText(page, text) {
  const rect = await page.evaluate(label => {
    const tab = [...document.querySelectorAll('li.lm-TabBar-tab')]
      .find(item => (item.textContent ?? '').trim() === label && item.getBoundingClientRect().y < 200);
    if (!tab) return null;
    const box = tab.getBoundingClientRect();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  }, text);
  if (!rect) fail(`找不到左侧入口：${text}`);
  await page.mouse.click(rect.x, rect.y);
}

async function clickButtonByText(page, text, root = '.om-workbench') {
  const clicked = await page.evaluate(({ label, scope }) => {
    const container = document.querySelector(scope) ?? document;
    const button = [...container.querySelectorAll('button')]
      .find(item => (item.textContent ?? '').trim() === label && item.getClientRects().length > 0 && !item.hasAttribute('disabled'));
    if (!button) return false;
    button.click();
    return true;
  }, { label: text, scope: root });
  if (!clicked) fail(`找不到可点击按钮：${text}`);
}

/** 按包含关系匹配按钮，用于「创建模型 / 仍要新建模型」这类会随提示切换的文案。 */
async function clickButtonContaining(page, text, root = '.om-workbench') {
  const clicked = await page.evaluate(({ label, scope }) => {
    const container = document.querySelector(scope) ?? document;
    const button = [...container.querySelectorAll('button')]
      .find(item => (item.textContent ?? '').includes(label) && item.getClientRects().length > 0 && !item.hasAttribute('disabled'));
    if (!button) return false;
    button.click();
    return true;
  }, { label: text, scope: root });
  if (!clicked) fail(`找不到可点击按钮（包含）：${text}`);
}

async function openModeling(page) {
  await page.waitForFunction(() => document.body.innerText.includes('DataForge'), { timeout: 30000 });
  // 应用重启后可能停在项目列表；先进入第一个可访问项目，再打开本体建模。
  if (await page.$('.df-project-card')) {
    await page.evaluate(() => document.querySelector('.df-project-card')?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    await page.waitForFunction(() => !document.querySelector('.df-project-card'), { timeout: 30000 });
    await sleep(800);
  }
  if (!(await page.$('.om-workbench'))) {
    await clickTabByText(page, '本体建模');
    await page.waitForSelector('.om-workbench', { timeout: 20000 });
  }
}

async function openLauncher(page) {
  if (!(await page.$('.om-launcher'))) {
    await page.select('.om-select', '__new__');
    await page.waitForSelector('.om-launcher', { timeout: 15000 });
  }
  await page.waitForFunction(() => document.querySelectorAll('.om-table-option').length > 0, { timeout: 30000 });
}

async function prepareNewModel(page) {
  await openLauncher(page);
  const nameInput = await page.$('.om-launcher input[placeholder="填写本体模型名称"]');
  if (!nameInput) fail('找不到模型名称输入框');
  await nameInput.click();
  await page.keyboard.down('Meta');
  await page.keyboard.press('A');
  await page.keyboard.up('Meta');
  await page.keyboard.press('Backspace');
  await nameInput.type(`E2E 三阶段本体 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`);

  for (const table of TABLES) {
    const selected = await page.evaluate(name => {
      const option = [...document.querySelectorAll('.om-table-option')].find(item => (item.textContent ?? '').trim().startsWith(name));
      const input = option?.querySelector('input[type="checkbox"]');
      if (!input || input.checked) return Boolean(input);
      input.click();
      return true;
    }, table);
    if (!selected) fail(`找不到表选项：${table}`);
  }
  await sleep(400);
  await clickButtonContaining(page, '新建模型', '.om-launcher');
  await page.waitForFunction(() => !document.querySelector('.om-launcher'), { timeout: 60000 });
  // 记录创建/打开完成：出现 Agent 生成 或已有模型节点。
  await page.waitForFunction(() => {
    const text = document.querySelector('.om-workbench')?.innerText ?? '';
    return text.includes('Agent 生成') || /阶段\s*1\/3/.test(text) || document.querySelectorAll('.om-canvas').length > 0;
  }, { timeout: 60000 });
  log('新模型已打开');
}

async function waitStageDone(page, expectedGenerated) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < STAGE_TIMEOUT_MS) {
    const snapshot = await page.evaluate(() => ({
      progress: document.querySelector('.om-batch__progress')?.textContent?.trim() ?? '',
      status: document.querySelector('.om-statusbar')?.innerText ?? '',
      stageError: document.querySelector('.om-stage-error')?.innerText ?? null,
      logs: [...document.querySelectorAll('.om-log-entry, .om-runlog__entry')].map(item => item.textContent ?? '').slice(-8),
      busy: !!document.querySelector('.om-spin'),
    }));
    if (snapshot.stageError) fail(`阶段失败：${snapshot.stageError}`);
    if (!snapshot.busy && (snapshot.progress.includes(`已有 ${expectedGenerated} 个历史阶段结果`)
      || (expectedGenerated === 3 && snapshot.progress.includes('历史阶段已全部处理')))) {
      log(`阶段 ${expectedGenerated}/3 完成`, snapshot.status.replace(/\s+/g, ' ').slice(0, 160));
      return snapshot;
    }
    await sleep(2000);
  }
  fail(`等待第 ${expectedGenerated} 阶段超时（${STAGE_TIMEOUT_MS}ms）`);
}

async function clickContinue(page) {
  await clickButtonByText(page, '确认并继续');
  await sleep(500);
}

async function dismissStageError(page) {
  const clicked = await page.evaluate(() => {
    const panel = document.querySelector('.om-stage-error');
    if (!panel) return false;
    const button = [...panel.querySelectorAll('button')].find(item => (item.textContent ?? '').trim() === '知道了');
    if (!button) return false;
    button.click();
    return true;
  });
  if (clicked) await sleep(300);
}

/** 阶段执行 + 一次瞬时失败重试（模型流式输出偶发 invalid JSON 时重新生成本阶段）。 */
async function runStage(page, expected, firstAction) {
  try {
    await firstAction();
    return await waitStageDone(page, expected);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/invalid JSON|Internal error|stream|timeout|超时/i.test(message)) throw error;
    log(`阶段 ${expected} 瞬时失败，重试一次：${message.slice(0, 120)}`);
    await dismissStageError(page);
    await clickButtonByText(page, '重新生成本阶段');
    await sleep(800);
    return await waitStageDone(page, expected);
  }
}

/** 读取当前阶段进度：新模型、部分完成或全部完成。 */
async function stageState(page) {
  return page.evaluate(() => {
    const progress = document.querySelector('.om-batch__progress')?.textContent ?? '';
    const generatedMatch = /已有 (\d+) 个历史阶段结果/.exec(progress);
    const buttons = [...document.querySelectorAll('.om-workbench button')];
    const hasGenerate = buttons.some(item => (item.textContent ?? '').trim() === 'Agent 生成' && !item.hasAttribute('disabled'));
    const confirm = buttons.find(item => (item.textContent ?? '').trim() === '确认并继续');
    return {
      progress,
      generated: generatedMatch ? Number(generatedMatch[1]) : 0,
      allDone: progress.includes('历史阶段已全部处理'),
      hasGenerate,
      canContinue: Boolean(confirm && !confirm.hasAttribute('disabled')),
    };
  });
}

async function saveModel(page) {
  await clickButtonByText(page, '保存');
  await sleep(500);
  // 相同表集合已有其他模型时，保存前会出现重合提示；本轮是显式测试草稿，选择仍然保存。
  const overlapConfirmed = await page.evaluate(() => {
    const button = [...document.querySelectorAll('button')]
      .find(item => (item.textContent ?? '').trim() === '仍然保存' && item.getClientRects().length > 0 && !item.hasAttribute('disabled'));
    if (!button) return false;
    button.click();
    return true;
  });
  if (overlapConfirmed) log('已确认表重合提示并继续保存');
  await page.waitForFunction(() => {
    const dialogVisible = [...document.querySelectorAll('button')].some(item => (item.textContent ?? '').trim() === '仍然保存' && item.getClientRects().length > 0);
    const text = document.querySelector('.om-statusbar')?.textContent ?? '';
    return !dialogVisible && text.includes('已保存');
  }, { timeout: 60000 });
}

/** 从当前工作区对应的浏览器 local storage / 接口状态中提取 modelKey。 */
async function currentModelKey(page) {
  return page.evaluate(() => {
    const selects = [...document.querySelectorAll('.om-topbar select, .om-select')];
    const selected = selects.map(select => select.value).find(value => value?.startsWith('mk_'));
    return selected ?? null;
  });
}

/** 通过页面已有登录态读取后端记录，避免在脚本中处理账号密码。 */
async function apiRequest(page, path, options = {}) {
  return page.evaluate(async ({ path: requestPath, method }) => {
    const token = localStorage.getItem('auth_token');
    const host = localStorage.getItem('dataforge_api_host') || 'http://localhost:8082';
    const response = await fetch(`${host}${requestPath}`, {
      method,
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    const body = await response.json();
    return body?.data ?? body;
  }, { path, method: options.method ?? 'GET' });
}

async function fetchSavedModel(page, modelKey) {
  if (!modelKey) return null;
  return apiRequest(page, `/api/ontology/v2/modeling/models/${encodeURIComponent(modelKey)}`);
}

async function validateSavedModel(page, modelKey) {
  if (!modelKey) return null;
  return apiRequest(page, `/api/ontology/v2/modeling/models/${encodeURIComponent(modelKey)}/validation`, { method: 'POST' });
}

/** 读取当前用户工作区中的 finalize artifact。 */
async function readArtifactModel(page, modelKey) {
  const userName = await page.evaluate(() => {
    const token = localStorage.getItem('auth_token') ?? '';
    try {
      const payload = JSON.parse(atob(token.split('.')[1] ?? ''));
      return typeof payload.username === 'string' ? payload.username : 'admin';
    } catch {
      return 'admin';
    }
  });
  const file = path.join(process.env.HOME ?? '', '.dataforge', 'localhost_8082', userName,
    'build_onto', modelKey, '.vds', 'onto', `${modelKey}.model.json`);
  try {
    return { file, model: JSON.parse(fs.readFileSync(file, 'utf8')).model };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error), file };
  }
}

function canonicalJson(value) {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort()
      .map(key => [key, canonicalJson(value[key])])
      .filter(([, item]) => item !== undefined && !(Array.isArray(item) && item.length === 0)));
  }
  return value;
}

function auditSavedModel(record) {
  const model = record?.ontologyJson;
  const context = record?.tableJson;
  if (!model || !Array.isArray(model.entities) || !context?.tables) {
    return { ok: false, errors: ['模型记录缺少 ontologyJson/tableJson'] };
  }
  const errors = [];
  const tables = context.tables;
  const owners = new Map();
  for (const entity of model.entities) {
    for (const tableId of entity.representedBy ?? []) {
      owners.set(tableId, [...(owners.get(tableId) ?? []), entity.entityCode]);
    }
  }
  let columns = 0;
  let bound = 0;
  for (const table of tables) {
    const ids = owners.get(table.tableAssetId) ?? [];
    if (ids.length !== 1) errors.push(`${table.tableName} 物理实体数=${ids.length}`);
    const entity = model.entities.find(item => item.entityCode === ids[0]);
    if (!entity) continue;
    const pk = (table.constraints ?? [])
      .filter(c => /PRIMARY[_\s-]*KEY/i.test(`${c.type ?? ''} ${c.name ?? ''}`))
      .flatMap(c => c.columns ?? []);
    if (pk.length > 0) {
      const actual = [...(entity.naturalKey ?? [])].map(x => String(x).toLowerCase()).sort();
      const expected = [...pk].map(x => x.toLowerCase()).sort();
      if (JSON.stringify(actual) !== JSON.stringify(expected)) errors.push(`${entity.entityCode} naturalKey 不一致`);
    }
    for (const column of table.columns ?? []) {
      columns += 1;
      const matches = entity.attributes?.filter(attr => attr.sourceFieldId === column.fieldAssetId) ?? [];
      if (matches.length === 1) bound += 1;
      else errors.push(`${entity.entityCode}.${column.name} 绑定数=${matches.length}`);
    }
  }
  for (const relation of model.relations ?? []) {
    if (relation.derivation === 'declared_fk' && !(relation.evidence?.length > 0)) {
      errors.push(`${relation.relationCode} 缺少外键证据`);
    }
  }
  const derivedDuplicates = (model.entities ?? []).filter(entity =>
    (entity.derivationKind === 'identity_merge' || entity.derivationKind === 'value_enum')
    && (entity.representedBy?.length ?? 0) === 0
    && (entity.attributes?.length ?? 0) === 0
    && (entity.enumIndividuals?.length ?? 0) === 0);
  if (derivedDuplicates.length > 0) {
    errors.push(`存在 ${derivedDuplicates.length} 个空派生概念：${derivedDuplicates.map(e => e.entityCode).join(',')}`);
  }
  return {
    ok: errors.length === 0,
    errors,
    modelKey: record.modelKey,
    counts: {
      entities: model.entities.length,
      physicalEntities: (model.entities ?? []).filter(e => (e.representedBy?.length ?? 0) > 0).length,
      attributes: (model.entities ?? []).reduce((n, e) => n + (e.attributes?.length ?? 0), 0),
      columns,
      boundAttributes: bound,
      relations: (model.relations ?? []).length,
      valueDomains: (model.entities ?? []).reduce((n, e) => n + (e.attributes ?? []).filter(a => a.valueDomain?.allowedValues?.length > 0).length, 0),
    },
  };
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const { browser, page } = await connect();
  const report = { startedAt: new Date().toISOString(), tables: TABLES, stages: [], cdpPort: CDP_PORT, mode: 'fresh' };
  try {
    await openModeling(page);
    await page.screenshot({ path: path.join(OUT_DIR, '01-modeling-open.png') });
    log('本体建模工作台已打开');

    await prepareNewModel(page);
    await page.screenshot({ path: path.join(OUT_DIR, '02-model-created.png') });

    // 阶段 1：实体类（表名 → 实体）；若打开的是已完成/部分完成的记录，从当前进度继续。
    const initial = await stageState(page);
    log('初始阶段状态', JSON.stringify(initial));
    let completed = initial.allDone ? 3 : initial.generated;
    if (initial.allDone) {
      report.mode = 'compat-existing';
      log('记录已全部完成，以 compat-existing 模式归一化旧模型并重新保存（不冒充 fresh 三阶段）');
    } else if (initial.hasGenerate) {
      const first = await runStage(page, 1, () => clickButtonByText(page, 'Agent 生成'));
      report.stages.push({ stage: 'entities', status: first.status });
      await page.screenshot({ path: path.join(OUT_DIR, '03-entities-done.png') });
      completed = 1;
    } else if (initial.canContinue) {
      const target = completed + 1;
      const resumed = await runStage(page, target, () => clickContinue(page));
      report.stages.push({ stage: ['entities', 'attributes', 'relations'][target - 1], status: resumed.status });
      await page.screenshot({ path: path.join(OUT_DIR, `0${target + 2}-stage-${target}-done.png`) });
      completed = target;
    }

    // 阶段 2/3：属性（字段 → 属性）→ 关系（外键/语义 → 关系）
    while (completed < 3) {
      const target = completed + 1;
      const result = await runStage(page, target, () => clickContinue(page));
      report.stages.push({ stage: ['entities', 'attributes', 'relations'][target - 1], status: result.status });
      await page.screenshot({ path: path.join(OUT_DIR, `0${target + 2}-stage-${target}-done.png`) });
      completed = target;
    }

    await saveModel(page);
    report.saved = true;
    await page.screenshot({ path: path.join(OUT_DIR, '06-saved.png'), fullPage: false });

    const modelKey = await currentModelKey(page);
    const savedRecord = await fetchSavedModel(page, modelKey);
    report.modelKey = modelKey ?? savedRecord?.modelKey ?? null;
    if (report.mode === 'fresh' && report.stages.length !== 3) {
      fail(`fresh 模式必须实际完成三个新阶段，实际记录 ${report.stages.length} 个`);
    }
    report.quality = auditSavedModel(savedRecord);
    if (!report.quality.ok) fail(`模型结构审计失败：${report.quality.errors.slice(0, 8).join('；')}`);
    const artifact = await readArtifactModel(page, report.modelKey);
    if (artifact.model && savedRecord?.ontologyJson) {
      report.artifact = { file: artifact.file, matchesSavedModel: JSON.stringify(canonicalJson(artifact.model)) === JSON.stringify(canonicalJson(savedRecord.ontologyJson)) };
      if (!report.artifact.matchesSavedModel) fail('finalize artifact 与后端保存的 ModelSpec 全文不一致');
    } else if (report.mode === 'fresh') {
      fail(`fresh 模式无法读取 finalize artifact：${artifact.error ?? 'unknown'}`);
    } else {
      report.artifact = { file: artifact.file, available: false, reason: artifact.error };
    }
    const validation = await validateSavedModel(page, report.modelKey);
    report.validation = validation;
    const validationIssues = validation?.issues ?? [];
    const validationErrors = validationIssues.filter(issue => String(issue.severity).toLowerCase() === 'error');
    const validationConflicts = validationIssues.filter(issue => String(issue.severity).toLowerCase() === 'conflict');
    report.validationSummary = {
      errors: validationErrors.length,
      conflicts: validationConflicts.length,
      warnings: validationIssues.filter(issue => !['error', 'conflict'].includes(String(issue.severity).toLowerCase())).length,
    };
    if (validationErrors.length > 0) {
      fail(`后端校验存在 ${validationErrors.length} 个 error：${validationErrors.slice(0, 5).map(issue => `${issue.code ?? ''} ${issue.message ?? ''}`).join('；')}`);
    }
    if (validationConflicts.length > 0) {
      log(`后端提示 ${validationConflicts.length} 个已有资产冲突（不计为结构 error），详见 report.json`);
    }

    const final = await page.evaluate(() => ({
      statusbar: document.querySelector('.om-statusbar')?.innerText ?? '',
      topbar: document.querySelector('.om-topbar')?.innerText ?? '',
      entityCount: document.querySelectorAll('.om-canvas__node, .om-node').length,
      stageError: document.querySelector('.om-stage-error')?.innerText ?? null,
    }));
    report.final = final;
    const entityMatch = /(\d+)\s*实体/.exec(final.statusbar);
    const entityCount = entityMatch ? Number(entityMatch[1]) : 0;
    if (entityCount < TABLES.length) fail(`实体数量异常：${final.statusbar}`);
    const relationMatch = /(\d+)\s*组关系/.exec(final.statusbar);
    const relationGroups = relationMatch ? Number(relationMatch[1]) : 0;
    const selectedTableNames = new Set((savedRecord?.tableJson?.tables ?? [])
      .map(table => String(table.tableName ?? '').split('.').pop().toLowerCase()));
    const expectedFk = (savedRecord?.tableJson?.tables ?? []).reduce((total, table) =>
      total + (table.constraints ?? []).filter(c => {
        const refName = String(c.refTable ?? '').split('.').pop().toLowerCase();
        return refName && selectedTableNames.has(refName);
      }).length, 0);
    // 无外键/无可信语义候选的表允许 0 关系；有声明外键时至少应产生对应关系组。
    if (expectedFk > 0 && relationGroups < 1) fail(`存在 ${expectedFk} 条外键但关系阶段为 0：${final.statusbar}`);
    if (final.stageError) fail(`存在阶段错误：${final.stageError}`);
    log('E2E 通过', final.statusbar.replace(/\s+/g, ' ').slice(0, 220));
    report.passed = true;
  } catch (error) {
    report.passed = false;
    report.error = error instanceof Error ? error.message : String(error);
    await page.screenshot({ path: path.join(OUT_DIR, 'error.png') }).catch(() => undefined);
    console.error('[e2e-onto] 失败:', report.error);
    process.exitCode = 1;
  } finally {
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(OUT_DIR, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
    console.log('[e2e-onto] 报告:', path.join(OUT_DIR, 'report.json'));
    await browser.disconnect();
  }
}

await main();
