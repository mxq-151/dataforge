/**
 * 业务本体建模 v2 端到端测试（Puppeteer + Electron CDP + 真实 LLM）。
 *
 * 约束：每轮总耗时 ≤ ONTO_MAX_ROUND_MS（默认 300000ms=5 分钟），
 * 估算模型费用 ≤ ONTO_MAX_COST_CNY（默认 1 元）；超限立即熔断并保留报告。
 *
 * 流程：
 *   1. 登录并打开本体建模页签；
 *   2. 复用/创建 olist_ods 9 张表的 v2 建模记录（createV2=true）；
 *   3. 点击「Agent 生成」→ 等待全局蓝图确认弹窗 → 校验并确认蓝图；
 *   4. 等待细化、校对、编译完成并自动保存草稿；
 *   5. 校验后端模型记录 schemaVersion/台账/统计，输出截图与 report.json。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const puppeteer = require('../node_modules/puppeteer-core');

const ROOT = path.resolve(import.meta.dirname, '..');
const OUT = path.join(ROOT, '.tmp-test', 'onto-e2e');
const PROFILE = '/tmp/df-onto-e2e-profile';
const PORT = Number(process.env.ONTO_CDP_PORT || 9335);
const BACKEND = process.env.ONTO_BACKEND || 'http://localhost:8082';
const MAX_ROUND_MS = Number(process.env.ONTO_MAX_ROUND_MS || 300_000);
const MAX_COST = Number(process.env.ONTO_MAX_COST_CNY || 1);
const MODEL = process.env.ONTO_MODEL || 'deepseek-flash';
const REASONING = process.env.ONTO_REASONING || 'low';

const RUN_ID = new Date().toISOString().replace(/[:.]/g, '-');
const RUN_DIR = path.join(OUT, RUN_ID);
fs.mkdirSync(RUN_DIR, { recursive: true });

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const log = (...args) => console.log(`[e2e-onto ${new Date().toISOString().slice(11, 19)}]`, ...args);
const startedAt = Date.now();

const report = {
  runId: RUN_ID,
  backend: BACKEND,
  model: MODEL,
  reasoning: REASONING,
  limits: { maxRoundMs: MAX_ROUND_MS, maxCostCny: MAX_COST },
  startedAt: new Date().toISOString(),
  status: 'running',
  logs: [],
  usage: null,
  estimatedCostCny: 0
};

let browser;
let child;
let testModelKey = null;
let aborted = null;

function estimateCost(tokens) {
  const cached = Math.min(Math.max(0, tokens.cacheRead || 0), Math.max(0, tokens.input));
  const uncached = Math.max(0, tokens.input - cached);
  return (uncached * 2 + cached * 0.2 + Math.max(0, tokens.output + (tokens.reasoning || 0)) * 8) / 1_000_000;
}

function readDshUsage(sinceMs = startedAt - 60_000) {
  const home = path.join(process.env.HOME || '', '.dataforge', 'dsh-home');
  const sessionsRoot = path.join(home, 'sessions');
  const cacheDir = path.join(home, 'storages', 'session_projcache', 'sessions');
  if (!testModelKey || !fs.existsSync(sessionsRoot) || !fs.existsSync(cacheDir)) return null;
  const projectDirs = fs.readdirSync(sessionsRoot).filter(name => name.includes(testModelKey));
  const ids = new Set();
  for (const project of projectDirs) {
    const dir = path.join(sessionsRoot, project);
    for (const sessionId of fs.readdirSync(dir)) {
      const sessionDir = path.join(dir, sessionId);
      try {
        const stat = fs.statSync(sessionDir);
        if (stat.mtimeMs >= sinceMs) ids.add(sessionId);
      } catch {}
    }
  }
  const totals = { input: 0, output: 0, reasoning: 0, cacheRead: 0 };
  let sessionCount = 0;
  for (const id of ids) {
    const file = path.join(cacheDir, `${id}.json`);
    if (!fs.existsSync(file)) continue;
    try {
      const cached = JSON.parse(fs.readFileSync(file, 'utf8'));
      const usage = cached?.record?.rows?.tokenUsage?.val?.totals;
      if (!usage) continue;
      sessionCount += 1;
      totals.input += Number(usage.uncachedInputTokens || 0) + Number(usage.cacheReadTokens || 0);
      totals.output += Number(usage.outputTokens || 0);
      totals.cacheRead += Number(usage.cacheReadTokens || 0);
    } catch {}
  }
  return { sessionCount, ...inputsNormalize(totals), cost: estimateCost(totals) };
}

function inputsNormalize(totals) {
  return { input: totals.input, output: totals.output, reasoning: totals.reasoning, cacheRead: totals.cacheRead };
}

function waitFor(fn, { timeout = 60_000, interval = 500, label = 'condition' } = {}) {
  const start = Date.now();
  let lastError;
  return (async () => {
    while (Date.now() - start < timeout) {
      try {
        const value = await fn();
        if (value) return value;
      } catch (error) {
        lastError = error;
      }
      await delay(interval);
    }
    throw new Error(`等待超时：${label}${lastError ? ` (${lastError.message})` : ''}`);
  })();
}

async function clickText(page, text, selector = 'button') {
  const clicked = await page.evaluate(({ text, selector }) => {
    const buttons = [...document.querySelectorAll(selector)];
    const target = buttons.find(item => !item.disabled && (item.textContent || '').replace(/\s+/g, ' ').includes(text));
    if (!target) return false;
    target.click();
    return true;
  }, { text, selector });
  if (!clicked) throw new Error(`找不到可点击元素：${text}`);
}

async function openOntologyTab(page) {
  const rect = await page.evaluate(() => {
    const candidates = [...document.querySelectorAll('li')].filter(item => (item.textContent || '').trim() === '本体建模');
    const el = candidates.find(item => {
      const box = item.getBoundingClientRect();
      return box.width > 0 && box.height > 0 && item.id && !item.id.includes('-hidden');
    }) || candidates[0];
    if (!el) return null;
    const box = el.getBoundingClientRect();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  });
  if (!rect) throw new Error('找不到本体建模页签');
  await page.mouse.click(rect.x, rect.y);
  await page.waitForSelector('.om-workbench', { timeout: 30_000 });
}

async function main() {
  try {
    try { execSync(`pkill -f "user-data-dir=${PROFILE}" 2>/dev/null || true`); } catch {}
    try { execSync("pkill -f 'electron-app/lib/backend/main.js' 2>/dev/null || true"); } catch {}
    try { execSync("pkill -f 'dsh-desktop-host/lib/cli.js --profile dataforge' 2>/dev/null || true"); } catch {}
    await delay(1200);
    fs.rmSync(PROFILE, { recursive: true, force: true });
    fs.mkdirSync(PROFILE, { recursive: true });
    const desktopStorage = path.join(process.env.HOME || '', 'Library/Application Support/DataForge/Local Storage');
    if (fs.existsSync(desktopStorage)) {
      fs.cpSync(desktopStorage, path.join(PROFILE, 'Local Storage'), { recursive: true, force: true });
    }

    const electron = path.join(ROOT, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron');
    log('启动 Electron', { port: PORT, backend: BACKEND });
    child = spawn(electron, [
      '.',
      `--user-data-dir=${PROFILE}`,
      `--electronUserData=${PROFILE}`,
      '--root-dir', path.join(process.env.HOME || '', '.dataforge'),
      '--plugins=local-dir:./plugins',
      `--remote-debugging-port=${PORT}`,
      '--no-sandbox'
    ], {
      cwd: path.join(ROOT, 'electron-app'),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const electronLog = fs.createWriteStream(path.join(RUN_DIR, 'electron.log'));
    child.stdout.pipe(electronLog);
    child.stderr.pipe(electronLog);

    await waitFor(async () => {
      try { return (await fetch(`http://127.0.0.1:${PORT}/json/version`)).ok; } catch { return false; }
    }, { timeout: 90_000, label: 'Electron CDP' });
    browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${PORT}`, defaultViewport: null });
    const page = await waitFor(async () => {
      const pages = await browser.pages();
      return pages.find(item => /index\.html|localhost:\d+|about:blank|file:\/\//.test(item.url())) || pages[0];
    }, { timeout: 60_000, label: 'Electron 页面' });

    await page.evaluateOnNewDocument(({ backend, model, reasoning }) => {
      localStorage.setItem('dataforge_api_host', backend);
      let existing = {};
      try { existing = JSON.parse(localStorage.getItem('dataforge_opencode_config') || '{}'); } catch {}
      const models = Array.isArray(existing.llmModels) ? existing.llmModels.map(item => ({ ...item })) : [];
      const matched = models.find(item => item.modelID === model);
      if (matched) matched.reasoningEffort = reasoning;
      else {
        models.push({
          id: 'e2e-flash', name: model, providerID: existing.modelProvider || 'deepseek', modelID: model,
          apiKey: existing.apiKey || '', baseUrl: existing.baseUrl || '',
          useResponsesApi: false, reasoningEffort: reasoning
        });
      }
      localStorage.setItem('dataforge_opencode_config', JSON.stringify({
        ...existing,
        model,
        modelProvider: existing.modelProvider || 'deepseek',
        llmModels: models,
        agentKitLlm: 'openai-compatible'
      }));
    }, { backend: BACKEND, model: MODEL, reasoning: REASONING });
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 60_000 }).catch(() => {});
    await waitFor(() => page.evaluate(() =>
      !!document.querySelector('input[placeholder="用户名"]') ||
      !!document.getElementById('shell-tab-dataforge.widget.ontology-modeling')), { timeout: 60_000, label: '登录页或工作台' });
    if (await page.evaluate(() => !!document.querySelector('input[placeholder="用户名"]'))) {
      await page.type('input[placeholder="用户名"]', 'admin');
      await page.type('input[placeholder="密码"]', '123456');
      await clickText(page, '登录');
    }
    await waitFor(() => page.evaluate(() =>
      !!document.getElementById('shell-tab-dataforge.widget.ontology-modeling') ||
      document.body.innerText.includes('本体建模')), { timeout: 60_000, label: '登录后页面' });
    await delay(3000);

    await openOntologyTab(page);

    // 通过已有记录获取 olist_ods 的 DDL 上下文，并显式创建 v2 记录（幂等）
    const recordsResp = await page.evaluate(async ({ backend }) => {
      const token = localStorage.getItem('auth_token');
      const r = await fetch(`${backend}/api/ontology/v2/modeling/models?offset=0&limit=50`, { headers: { Authorization: `Bearer ${token}` } });
      return r.json();
    }, { backend: BACKEND });
    const records = recordsResp?.data?.records || [];
    const olistRecord = records.find(item => /olist_ods/i.test(item.tableJson?.databaseName || '') && (item.tableJson?.tables?.length || 0) >= 9)
      || records.find(item => /olist/i.test(item.title || item.modelName || ''));
    let tableJson = olistRecord?.tableJson;
    if (!tableJson || (tableJson.tables?.length || 0) !== 9) {
      const snapshotFile = path.join(ROOT, '.tmp-test', 'last-ddl-context.json');
      if (!fs.existsSync(snapshotFile)) throw new Error('后端未找到 olist_ods 记录，且缺少 .tmp-test/last-ddl-context.json 快照');
      const raw = JSON.parse(fs.readFileSync(snapshotFile, 'utf8'));
      tableJson = raw.data ?? raw;
      log('使用 olist_ods 9 表 DDL 上下文快照创建测试记录', {
        databaseName: tableJson.databaseName,
        tables: tableJson.tables?.length,
        digest: tableJson.digest
      });
    }
    if (!tableJson?.tables || tableJson.tables.length !== 9) {
      throw new Error(`olist 记录表数量不是 9：${tableJson?.tables?.length ?? 0}`);
    }
    const openResult = await page.evaluate(async ({ backend, tableJson }) => {
      const token = localStorage.getItem('auth_token');
      const empty = {
        schemaVersion: 'business-model/v2',
        meta: {
          modelKey: '', blueprintRevision: 1,
          stats: { tables: 0, columns: 0, ignoredTables: 0, ignoredColumns: 0, entities: 0, attributes: 0, relations: 0, openQuestions: 0 },
          relationLedger: { ignoredCandidates: [], openQuestionCandidates: [] },
          tableLedger: { carrierOverrides: [] }
        },
        domains: [], entities: [], relations: [], tableMappings: [], openQuestions: []
      };
      const r = await fetch(`${backend}/api/ontology/v2/modeling/models/open`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ modelName: `E2E olist v2 ${new Date().toISOString()}`, tableJson, ontologyJson: empty, layoutJson: { positions: {} }, createV2: true })
      });
      return r.json();
    }, { backend: BACKEND, tableJson });
    if (openResult?.code !== 0 && openResult?.code !== 200) {
      throw new Error(`创建/打开 v2 建模记录失败：${JSON.stringify(openResult).slice(0, 400)}`);
    }
    const modelKey = openResult?.data?.record?.modelKey;
    if (!modelKey) throw new Error('后端未返回 modelKey');
    testModelKey = modelKey;
    report.modelKey = modelKey;
    log('v2 建模记录就绪', { modelKey, schemaVersion: openResult.data.record.schemaVersion || openResult.data.record.ontologyJson?.schemaVersion });
    await page.evaluate(key => localStorage.setItem('ontology-modeling:last-record', key), modelKey);
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 60_000 }).catch(() => {});
    await delay(1500);
    await openOntologyTab(page);
    await waitFor(() => page.evaluate(() => document.body.innerText.includes('9 张表')), { timeout: 45_000, label: 'v2 模型记录加载（9 张表）' });
    await delay(800);

    const roundStarted = Date.now();
    await clickText(page, 'Agent 生成');
    log('已点击 Agent 生成，等待全局蓝图确认');
    await page.waitForSelector('.om-modal__content textarea', { timeout: 120_000 });
    await delay(500);
    await page.screenshot({ path: path.join(RUN_DIR, '01-blueprint.png') }).catch(() => {});
    const blueprintText = await page.$eval('.om-modal__content textarea', el => el.value);
    const blueprint = JSON.parse(blueprintText);
    report.blueprint = {
      entities: blueprint.entities?.length ?? 0,
      tableDispositions: blueprint.tableDispositions?.length ?? 0,
      relations: blueprint.relations?.length ?? 0
    };
    log('蓝图已生成', report.blueprint);
    await clickText(page, '校验并确认蓝图');
    log('已确认蓝图，开始细化与编译');

    // 轮询 JSON DOM 状态 + 费用/时间熔断
    let finished = false;
    let lastProgress = '';
    while (Date.now() - roundStarted < MAX_ROUND_MS) {
      const snap = await page.evaluate(() => ({
        text: document.body.innerText,
        progress: document.querySelector('.om-statusbar')?.textContent || '',
        modalOpen: !!document.querySelector('.om-modal__content textarea'),
        stats: [...document.querySelectorAll('.om-result > div:first-child > div')].map(el => el.textContent || '').join(' | ')
      }));
      if (snap.progress && snap.progress !== lastProgress) {
        lastProgress = snap.progress;
        log('进度', snap.progress.slice(0, 160));
      }
      const usage = readDshUsage(roundStarted - 5000);
      if (usage) {
        report.usage = usage;
        report.estimatedCostCny = usage.cost;
        if (usage.cost >= MAX_COST) {
          aborted = `cost-budget-${usage.cost.toFixed(3)}`;
          log('触发费用熔断', { cost: usage.cost, usage });
          break;
        }
      }
      const saved = await page.evaluate(async ({ backend, modelKey }) => {
        const token = localStorage.getItem('auth_token');
        const r = await fetch(`${backend}/api/ontology/v2/modeling/models/${encodeURIComponent(modelKey)}`, {
          headers: { Authorization: `Bearer ${token}` }
        });
        const j = await r.json();
        const model = j?.data?.ontologyJson;
        return Boolean(model && model.schemaVersion === 'business-model/v2' && (model.entities?.length || 0) > 0);
      }, { backend: BACKEND, modelKey });
      if (saved && !snap.modalOpen) {
        // 确认日志显示完成或等待短暂写入
        if (/生成完成并已保存草稿|建模完成/.test(snap.text)) {
          finished = true;
          break;
        }
      }
      if (/建模失败：/.test(snap.text)) {
        aborted = 'pipeline-error';
        break;
      }
      await delay(2000);
    }
    const elapsedMs = Date.now() - roundStarted;
    report.elapsedMs = elapsedMs;
    report.elapsedSeconds = Math.round(elapsedMs / 1000) / 1; // seconds with decimal preserved below
    report.elapsed = Math.round(elapsedMs / 1000);
    if (!aborted && elapsedMs > MAX_ROUND_MS) aborted = `time-budget-${Math.round(elapsedMs / 1000)}s`;
    if (aborted && aborted === 'pipeline-error') {
      const pageText = await page.evaluate(() => document.querySelector('.om-stage-error')?.textContent || document.body.innerText.slice(-2000));
      report.errorText = pageText.slice(0, 2000);
    }
    await page.screenshot({ path: path.join(RUN_DIR, '02-final.png') }).catch(() => {});
    // 图视图验收：恢复原图形画布，应渲染出实体节点与关系连线（默认图视图）
    try {
      await waitFor(() => page.evaluate(() => {
        const nodes = document.querySelectorAll('.om-canvas .react-flow__node');
        const canvas = document.querySelector('.om-canvas');
        if (!canvas || nodes.length === 0) return false;
        const rect = canvas.getBoundingClientRect();
        const first = nodes[0].getBoundingClientRect();
        return rect.height > 100 && first.width > 80 && first.height > 40;
      }), { timeout: 15_000, label: '图视图节点渲染' });
      const graphStats = await page.evaluate(() => {
        const canvas = document.querySelector('.om-canvas');
        const rect = canvas?.getBoundingClientRect();
        const nodes = [...document.querySelectorAll('.om-canvas .react-flow__node')];
        return {
          nodes: nodes.length,
          edges: document.querySelectorAll('.om-canvas .react-flow__edge').length,
          hasCanvas: !!canvas,
          canvasHeight: rect ? Math.round(rect.height) : 0,
          nodeWidth: nodes[0] ? Math.round(nodes[0].getBoundingClientRect().width) : 0
        };
      });
      report.graph = graphStats;
      await page.screenshot({ path: path.join(RUN_DIR, '03-graph.png') }).catch(() => {});
    } catch (error) {
      report.graphError = error instanceof Error ? error.message : String(error);
    }

    // 从后端读取最终记录做质量/台账校验
    const finalResp = await page.evaluate(async ({ backend, modelKey }) => {
      const token = localStorage.getItem('auth_token');
      const [record, validation] = await Promise.all([
        fetch(`${backend}/api/ontology/v2/modeling/models/${encodeURIComponent(modelKey)}`, { headers: { Authorization: `Bearer ${token}` } }).then(r => r.json()),
        fetch(`${backend}/api/ontology/v2/modeling/models/${encodeURIComponent(modelKey)}/validation`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } }).then(r => r.json())
      ]);
      return { record, validation };
    }, { backend: BACKEND, modelKey });
    fs.writeFileSync(path.join(RUN_DIR, 'final-record.json'), JSON.stringify(finalResp, null, 2));
    const record = finalResp?.record?.data;
    const model = record?.ontologyJson;
    const validation = finalResp?.validation?.data;
    if (model) {
      const boundColumns = (model.tableMappings || []).reduce((sum, m) => sum + (m.columnBindings?.length || 0) + (m.ignoredColumns?.length || 0), 0);
      const totalColumns = (record.tableJson?.tables || []).reduce((sum, t) => sum + (t.columns?.length || 0), 0);
      const allEvidence = [
        ...(model.entities || []).flatMap(e => e.evidence || []),
        ...(model.entities || []).flatMap(e => (e.attributes || []).flatMap(a => a.evidence || [])),
        ...(model.relations || []).flatMap(r => r.evidence || []),
        ...(model.openQuestions || []).flatMap(q => q.evidence || [])
      ];
      const dataProfileEvidenceCount = allEvidence.filter(e => e?.type === 'data_profile').length;
      const openQuestionList = model.openQuestions || [];
      const openQuestionsWithProfileEvidence = openQuestionList.filter(q => (q.evidence || []).some(e => e?.type === 'data_profile')).length;
      const openQuestionRemainingList = openQuestionList.filter(q => q.status === 'open');
      const allRemainingHaveProfileEvidence = openQuestionRemainingList.every(q => (q.evidence || []).some(e => e?.type === 'data_profile'));
      report.quality = {
        schemaVersion: model.schemaVersion,
        domains: model.domains?.length || 0,
        entities: model.entities?.length || 0,
        attributes: model.meta?.stats?.attributes ?? (model.entities || []).reduce((sum, e) => sum + (e.attributes?.length || 0), 0),
        relations: model.relations?.length || 0,
        tableMappings: model.tableMappings?.length || 0,
        tablesInContext: record.tableJson?.tables?.length || 0,
        columnsInContext: totalColumns,
        nonIgnoredTableColumnsHandled: boundColumns,
        openQuestions: openQuestionList.length,
        openQuestionsResolved: openQuestionList.filter(q => q.status === 'resolved').length,
        openQuestionsRemaining: openQuestionRemainingList.length,
        openQuestionsWithRecommendation: openQuestionList.filter(q => Boolean(q.recommendation)).length,
        openQuestionsWithProfileEvidence,
        allRemainingHaveProfileEvidence,
        dataProfileEvidenceCount,
        scoreAttributes: (model.entities || []).flatMap(e => e.attributes || []).filter(a => a.semanticType === 'score').length,
        validationOk: validation?.ok,
        validationErrors: (validation?.issues || []).filter(i => i.severity === 'error' || i.severity === 'conflict').length
      };
      report.validationIssues = (validation?.issues || []).slice(0, 20);
    }
    report.status = aborted ? 'aborted' : (finished ? 'completed' : 'incomplete');
    report.abortedReason = aborted;
    // 数据画像验收：无开放问题，或确有 data_profile 证据，且事实型问题已解决或所有剩余问题均已带数据画像证据（均为口径型）
    const dataProfileOk = (report.quality?.openQuestions ?? 0) === 0 ||
      ((report.quality?.dataProfileEvidenceCount ?? 0) >= 1 &&
        ((report.quality?.openQuestionsResolved ?? 0) >= 1 || report.quality?.allRemainingHaveProfileEvidence === true));
    const ok = report.status === 'completed' &&
      report.quality?.schemaVersion === 'business-model/v2' &&
      report.quality?.tableMappings === 9 &&
      report.quality?.tablesInContext === 9 &&
      report.quality?.columnsInContext === report.quality?.nonIgnoredTableColumnsHandled &&
      report.quality?.validationOk === true &&
      (report.quality?.validationErrors ?? 1) === 0 &&
      dataProfileOk &&
      report.graph?.hasCanvas === true &&
      report.graph?.nodes === 9 &&
      (report.graph?.canvasHeight ?? 0) > 100 &&
      (report.graph?.nodeWidth ?? 0) > 80 &&
      (report.estimatedCostCny || 0) <= MAX_COST &&
      elapsedMs <= MAX_ROUND_MS;
    report.ok = ok;
    fs.writeFileSync(path.join(RUN_DIR, 'report.json'), JSON.stringify(report, null, 2));
    log('E2E 结束', {
      status: report.status,
      ok,
      elapsedMs,
      costCny: report.estimatedCostCny,
      quality: report.quality,
      runDir: RUN_DIR
    });
    if (!ok) process.exitCode = 1;
  } catch (error) {
    report.status = 'failed';
    report.error = error instanceof Error ? error.stack || error.message : String(error);
    report.elapsedMs = Date.now() - startedAt;
    fs.writeFileSync(path.join(RUN_DIR, 'report.json'), JSON.stringify(report, null, 2));
    console.error('E2E_FAILED', error.message);
    process.exitCode = 1;
  } finally {
    try { browser?.disconnect(); } catch {}
    try { if (child?.pid) process.kill(-child.pid, 'SIGTERM'); } catch {}
    try { execSync(`pkill -f "remote-debugging-port=${PORT}" 2>/dev/null || true`); } catch {}
    try { execSync("pkill -f 'electron-app/lib/backend/main.js' 2>/dev/null || true"); } catch {}
    try { execSync("pkill -f 'dsh-desktop-host/lib/cli.js --profile dataforge' 2>/dev/null || true"); } catch {}
    await delay(800);
    try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch {}
    setTimeout(() => process.exit(process.exitCode || 0), 300);
  }
}

await main();
