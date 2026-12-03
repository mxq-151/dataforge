import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { readDeliveryMapView } from '../src/node/run-artifact-reader';

const TMP = path.join(process.cwd(), '.tmp', `run-artifacts-${process.pid}`);
fs.mkdirSync(TMP, { recursive: true });

after(() => {
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch {
    // 清理失败不影响断言
  }
});

test('readDeliveryMapView 从 SQLite artifacts 读取 handoff 与 delivery-map', () => {
  process.env.DATAFORGE_HOME = TMP;
  const projectRoot = path.join(TMP, 'warehouse', 'demo');
  const procsDir = path.join(TMP, 'localhost_8082', 'procs', 'demo');
  fs.mkdirSync(procsDir, { recursive: true });
  fs.writeFileSync(path.join(procsDir, 'index.json'), JSON.stringify({ projectRoot }), 'utf8');

  const db = new DatabaseSync(path.join(procsDir, 'procs.db'));
  db.exec(
    'CREATE TABLE artifacts (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, kind TEXT, name TEXT, version INTEGER, content TEXT, blob_path TEXT, storage TEXT, created_at TEXT)',
  );
  const insert = db.prepare(
    'INSERT INTO artifacts (run_id, kind, name, version, content, blob_path, storage, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const now = new Date().toISOString();
  insert.run(
    'req-1',
    'handoff',
    'handoff.json',
    1,
    JSON.stringify({
      version: 3,
      kit: 'req-doc',
      runId: 'req-1',
      requirement: {
        businessName: '交易域',
        domainCodes: ['trade'],
        docPath: path.join(projectRoot, 'requirement-docs', '交易域', '交易域_开发需求.md'),
      },
    }),
    null,
    'inline',
    now,
  );
  insert.run(
    'req-1',
    'delivery-map',
    'delivery-map.json',
    1,
    JSON.stringify({
      metrics: [{ shortName: 'GMV', name: '成交总额', unit: '元', caliber: '支付成功订单金额之和' }],
      tables: [{}, {}],
    }),
    null,
    'inline',
    now,
  );
  db.close();

  const view = readDeliveryMapView({ projectRoot, projectCode: 'demo' });
  assert.equal(view.ok, true);
  assert.equal(view.businessName, '交易域');
  assert.equal(view.domains[0]?.metrics[0]?.name, '成交总额');
  assert.equal(view.domains[0]?.tableCount, 2);
});

test('没有 handoff 产物时给出明确提示（不读文件）', () => {
  process.env.DATAFORGE_HOME = TMP;
  const projectRoot = path.join(TMP, 'warehouse', 'empty');
  const procsDir = path.join(TMP, 'localhost_8082', 'procs', 'empty');
  fs.mkdirSync(procsDir, { recursive: true });
  fs.writeFileSync(path.join(procsDir, 'index.json'), JSON.stringify({ projectRoot }), 'utf8');
  const db = new DatabaseSync(path.join(procsDir, 'procs.db'));
  db.exec(
    'CREATE TABLE artifacts (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, kind TEXT, name TEXT, version INTEGER, content TEXT, blob_path TEXT, storage TEXT, created_at TEXT)',
  );
  db.close();

  const view = readDeliveryMapView({ projectRoot, projectCode: 'empty' });
  assert.equal(view.ok, false);
  assert.match(view.message ?? '', /SQLite/);
});
