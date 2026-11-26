# run 目录 → SQLite 表设计（procs.db）

> 状态：设计稿（2026-11-27）。目标：用外部 SQLite 替换 `~/.dataforge/<host>/procs/<project>/` 下的 run 中间产物目录，按产物作用域分表，并顺手修掉文件方案的三处覆盖写损失。

## 1. 现状盘点：run 目录里到底有什么

实证自 `shared/lib/procs.ts`、`shared/lib/events.ts`、四套 kit 的读写代码与真实 run 目录。

| 现文件 | 内容 | 作用域 | 读写模式 |
|---|---|---|---|
| `<procs>/index.json` | activeByKit + runs[] 注册表 | **项目级** | upsert（三文件非原子） |
| `<procs>/events.jsonl` | runId=null 的孤儿工具事件 | **项目级** | 追加 |
| `<procs>/req-doc/handoff.json` | handoff v2（finalize 交接） | **项目级** | **每轮 finalize 覆盖**（历史丢失） |
| `<procs>/dw-dev/state.json` | dw-dev 全部 run 状态 + activeRunId + stages/冻结 | **项目级** | 整文件读改写 |
| `<procs>/data-analysis/` | ana 状态单文件 | **项目级** | 同上 |
| `runs/<runId>/run.json` | RunMeta（跨 kit 共用元数据 + kits 补丁，finalize 时塞入 usage 快照） | **会话级** | upsert |
| `runs/<runId>/events.jsonl` | ToolEvent 流（attempt 靠读全文计数） | **会话级** | 追加 |
| `runs/<runId>/usage.json` | usage 快照（session/runWindow/byAgent） | **会话级** | finalize 覆盖 |
| `runs/<runId>/req-doc/run.json` | ReqRunState v2（业务名/模型钉定/doc 指针） | **会话级** | upsert |
| `runs/<runId>/req-doc/evidence/{model,context}.json` | 装载/视图证据 | **会话级** | 每 run 覆盖 |
| `runs/<runId>/req-doc/reviews/{review.json,review-report.md}` | 审查明细 + 人读报告 | **会话级** | **每轮审查覆盖**（round1 明细被 round2 冲掉） |
| `runs/<runId>/req-doc/outputs/domains/<dir>/delivery-map.json` | 交付映射（按文档） | **文件级** | 每 render 覆盖 |
| `runs/<runId>/req-doc/outputs/history/<dir>/<ts>.md` | 文档历史归档（带头注） | **文件级** | 追加 |
| workspace `requirement-docs/**/*.md` | 文档本体 | **文件级** | 编辑器事实源，**不进 DB** |

## 2. 布局决策

- **每项目一个库**：`<procs>/<project>/procs.db`（WAL 模式）。与现目录语义一致（删项目=删库、跨 host 天然隔离），避免全局单库的写锁竞争与跨项目脏数据。
- **PRAGMA**：`journal_mode=WAL; busy_timeout=5000; synchronous=NORMAL; foreign_keys=ON`（events.run_id 例外，见 §4）。
- **JSON 列策略**：kit 状态、findings、usage 明细等自由演化的载荷存 TEXT(JSON)，**高频过滤/聚合列提升为真实列**并建索引——避免为每套 kit 各建一套窄表。
- **时间戳**：沿用 ISO-8601 TEXT（与 `nowIso()` 一致），不引入 epoch 转换歧义。

## 3. 表设计（DDL）

### 3.1 项目级（跨 run 的注册与指针）

```sql
-- 库级元信息（替代 index.json 头部）
CREATE TABLE meta (
  key   TEXT PRIMARY KEY,          -- schema_version / host / project_code / project_root
  value TEXT NOT NULL
);

-- run 注册表（合并 index.json.runs[] 与 runs/<runId>/run.json 的顶层元数据）
CREATE TABLE runs (
  run_id      TEXT PRIMARY KEY,
  host        TEXT NOT NULL,
  project_code TEXT NOT NULL,
  project_root TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

-- run × kit 关联（替代 index.runs[].kits 与 activeByKit）
CREATE TABLE run_kits (
  run_id        TEXT NOT NULL REFERENCES runs(run_id),
  kit           TEXT NOT NULL,     -- req-doc / dw-dev / data-analysis / task-diag
  is_active     INTEGER NOT NULL DEFAULT 0,   -- 替代 activeByKit[kit]
  status        TEXT,              -- running / completed / failed（替代 RunMeta.kits[kit].status）
  business_name TEXT,
  model_version INTEGER,
  finalized_at  TEXT,
  PRIMARY KEY (run_id, kit)
);
CREATE UNIQUE INDEX ux_run_kits_active ON run_kits(kit) WHERE is_active = 1;
-- 「续跑已有 run」契约的 runId 来源②③变成：SELECT run_id FROM run_kits WHERE kit=? AND is_active=1

-- 项目级 handoff（替代 req-doc/handoff.json 单文件覆盖写 → 追加式保留全部 finalize 历史）
CREATE TABLE handoffs (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  kit          TEXT NOT NULL,
  run_id       TEXT NOT NULL,
  payload      TEXT NOT NULL,      -- handoff v2 原文（JSON）
  finalized_at TEXT NOT NULL,
  UNIQUE (kit, run_id)             -- 同 run 重复 finalize 走 UPDATE（force 放行重定稿场景）
);

-- kit 项目级状态（替代 dw-dev/state.json、data-analysis 项目状态单文件）
CREATE TABLE kit_project_state (
  kit        TEXT PRIMARY KEY,
  state      TEXT NOT NULL,        -- 整个 state.json 原文（含 activeRunId/stages/reopen）
  updated_at TEXT NOT NULL
);
-- 注意：dw-dev 契约冻结判定改为读此表 JSON；guard 语义不变。
```

### 3.2 会话级（一次 run 的过程产物）

```sql
-- kit 级 run 状态（替代 runs/<runId>/req-doc/run.json 等；四套 kit 共用一张表）
CREATE TABLE run_states (
  run_id        TEXT NOT NULL REFERENCES runs(run_id),
  kit           TEXT NOT NULL,
  state         TEXT NOT NULL,     -- ReqRunState/DwRun 等原文（JSON），kit 自由演化
  business_name TEXT,
  doc_path      TEXT,              -- 提升列：req-doc 的 doc.docPath（最常查）
  finalized_at  TEXT,
  updated_at    TEXT NOT NULL,
  PRIMARY KEY (run_id, kit)
);

-- 工具调用事件（替代 events.jsonl；attempt 由计数查询得出，不再读全文）
CREATE TABLE events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id      TEXT,                -- 可空：建 run 前失败的孤儿事件（落项目根）；
                                   -- 不加 FK：runId 可能提取自失败输出的半路值
  kit         TEXT NOT NULL,
  tool        TEXT NOT NULL,
  session_id  TEXT,
  message_id  TEXT,
  agent       TEXT,
  attempt     INTEGER NOT NULL DEFAULT 1,
  args_hash   TEXT NOT NULL,
  arg_bytes   INTEGER NOT NULL,
  args        TEXT,                -- 脱敏摘要（digestArgs 原文）
  result_code TEXT NOT NULL,
  ok          INTEGER NOT NULL,
  result_bytes INTEGER NOT NULL,
  started_at  TEXT NOT NULL,
  ended_at    TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  at          TEXT NOT NULL
);
CREATE INDEX ix_events_run_tool ON events(run_id, tool);
CREATE INDEX ix_events_hash ON events(args_hash);
CREATE INDEX ix_events_session ON events(session_id);
CREATE INDEX ix_events_kit_time ON events(kit, started_at);
-- attempt 语义不变：INSERT 前算 1 + COUNT(*) WHERE run_id=? AND tool=? AND args_hash=?

-- usage 快照（替代 usage.json 覆盖写 → 按采集时点追加；汇总列供成本看板直查）
CREATE TABLE usage_snapshots (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id         TEXT NOT NULL,
  kit            TEXT NOT NULL,
  granularity    TEXT NOT NULL,    -- assistant-message
  available      INTEGER NOT NULL,
  collected_at   TEXT NOT NULL,
  run_started_at TEXT,
  total_tokens   INTEGER,          -- 提升列：runWindow.tokens.total
  cost           REAL,             -- 提升列：runWindow.cost
  messages       INTEGER,
  payload        TEXT NOT NULL,    -- usage.json 原文（含 session/runWindow/byAgent）
  UNIQUE (run_id, collected_at)
);

-- 装载/视图证据（替代 evidence/{model,context}.json；每 run 每 kind 一份）
CREATE TABLE evidence (
  run_id        TEXT NOT NULL REFERENCES runs(run_id),
  kind          TEXT NOT NULL,     -- model / context（kit 可扩展）
  model_version INTEGER,           -- 提升列（req-artifact 定位用）
  manifest_hash TEXT,
  content       TEXT NOT NULL,     -- JSON 原文
  created_at    TEXT NOT NULL,
  PRIMARY KEY (run_id, kind)
);

-- 审查明细（替代 reviews/review.json 覆盖写 → 按轮追加；修掉 round1 明细被 round2 冲掉）
CREATE TABLE reviews (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id         TEXT NOT NULL,
  round          INTEGER NOT NULL DEFAULT 1,
  verdict        TEXT,             -- pass / fail（LLM 审查员结论）
  pass           INTEGER,          -- 工具侧 pass（含数据级缺口）
  blocking_count INTEGER NOT NULL DEFAULT 0,
  warning_count  INTEGER NOT NULL DEFAULT 0,
  findings       TEXT NOT NULL,    -- findings JSON 原文
  graph          TEXT,             -- 图校验结果 JSON
  report_text    TEXT,             -- review-report.md 全文（落盘文件删除后可从库导出）
  created_at     TEXT NOT NULL
);
CREATE INDEX ix_reviews_run_round ON reviews(run_id, round);
```

### 3.3 文件级（围绕交付文件本体的产物）

```sql
-- 文档历史归档（替代 outputs/history/<dir>/<ts>.md 裸文件；带结构化归档原因）
CREATE TABLE doc_versions (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_path     TEXT NOT NULL,      -- workspace 内绝对路径（文档本体仍在文件系统）
  dir_name     TEXT NOT NULL,
  run_id       TEXT,               -- 归档动作所属 run（覆盖发生时的新 run）
  version      INTEGER NOT NULL,   -- 该 doc_path 的第 N 个历史版本，从 1 递增
  archived_at  TEXT NOT NULL,
  reason       TEXT NOT NULL,      -- render-overwrite / manual-repair / scope-reload …
  content      TEXT NOT NULL,      -- 归档正文全文（含/不含头注由 reason 区分）
  content_hash TEXT NOT NULL,      -- sha1，去重
  bytes        INTEGER NOT NULL
);
CREATE INDEX ix_doc_versions_path ON doc_versions(doc_path, archived_at DESC);
-- 头注不再拼进正文：「[历史归档] 来源 run/时间」变结构化列，导出时按需渲染

-- 交付映射（替代 outputs/domains/<dir>/delivery-map.json）
CREATE TABLE delivery_maps (
  run_id    TEXT NOT NULL REFERENCES runs(run_id),
  doc_path  TEXT NOT NULL,
  dir_name  TEXT NOT NULL,
  payload   TEXT NOT NULL,         -- delivery-map 原文 JSON
  updated_at TEXT NOT NULL,
  PRIMARY KEY (run_id, doc_path)
);

-- 交付文件本体登记（前端列目录/校验用；文件内容不进库）
CREATE TABLE artifacts (
  path       TEXT PRIMARY KEY,     -- workspace 绝对路径
  run_id     TEXT,
  kind       TEXT NOT NULL,        -- requirement-doc / delivery-map / report …
  dir_name   TEXT,
  bytes      INTEGER NOT NULL,
  sha256     TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
```

## 4. 访问映射（req-artifact kind → 查询）

| req-artifact kind | 现路径 | SQL |
|---|---|---|
| `index` | `<procs>/index.json` | `runs JOIN run_kits`（active 由 `is_active=1` 行给出） |
| `run` | `runs/<id>/req-doc/run.json` | `run_states WHERE run_id=? AND kit=?` |
| `model` / `context` | `evidence/*.json` | `evidence WHERE run_id=? AND kind IN (?)` |
| `review` | `reviews/review.json`（只有最后一轮） | `reviews WHERE run_id=? ORDER BY round DESC`（可回看任意轮） |
| `delivery` | `outputs/domains/<dir>/delivery-map.json` | `delivery_maps WHERE run_id=? AND doc_path=?` |
| `handoff` | `<procs>/req-doc/handoff.json` | `handoffs WHERE kit=? ORDER BY finalized_at DESC LIMIT 1` |

## 5. 文件方案 → DB 的语义升级（不只是 1:1 搬家）

1. **三处覆盖写改追加**：handoff（按 finalize）、review（按轮）、usage（按采集时点）——历史可回放，「上一轮审查明细丢失」「旧 handoff 被新 run 冲掉」两类问题根治。
2. **原子性**：现在「写 run.json + upsertRunMeta + upsertIndex」跨三个文件无事务，崩溃留半写状态；DB 里一个事务完成。
3. **attempt 计数**：appendEvent 现在重读整个 jsonl 数行；改为一条 `COUNT(*)` 查询，O(1) 且免全文 IO。
4. **结构化归档**：doc_versions 把「[历史归档] 来源 run/原因」从文本头注升级为列，可按 run/原因检索，导出时再渲染头注。
5. **跨 run 分析成为一等能力**：重试热点（`attempt>1` 分布）、审查 error 按章聚合趋势、成本按 agent/kit 汇总——以前要扫全部 run 目录。

## 6. 不进 DB 的东西

- **文档本体** `requirement-docs/**/*.md`：编辑器（Monaco）与用户直接编辑的事实源在文件系统，DB 只存指针（artifacts）与历史副本（doc_versions）。
- **workspace `contracts/**.json`**：dw-dev 冻结契约本体留在工作区（guard 的冻结判定读 kit_project_state），DB 只存状态。
- **task-diag 的 `.diag/runs/<runId>/evidence/**`**：在 workspace、有 guard 隔离语义，本轮不动。

## 7. 迁移与兼容

1. **一次性导入脚本**：扫现存 `procs/<project>/` 目录树 → 按上表 INSERT（history 文件 content 进 doc_versions，reason 先统一记 `legacy-import`）。
2. **双写过渡期**：工具层写 DB 为主、JSON 文件继续落一份兼容快照（前端 theia-ext 交付映射查看器仍读 handoff.json），前端切 DB（better-sqlite3 只读打开）后删 JSON 写入。
3. **锁语义替换**：`io.ts` 的 updateText 跨进程文件锁退位给 SQLite 原生锁；`writeJsonAtomic` 在双写期保留。
4. **契约面不变**：req-artifact 的 args/返回形状不动（guard TOOL_ARGS 与 golden contracts 无需改），只换实现背后的存储。
