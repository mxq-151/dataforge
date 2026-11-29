# 中间产物存储 v2：SQLite 分析导向设计（四本账）

> 状态：设计稿 v2（2026-11-27）。**本设计取代** `docs/sqlite-run-store-design.md`（v1 仅存档参考）。
> v1 的思路是「把文件产物 1:1 搬进表」；v2 忽略文件形态，直接围绕三个分析目标重建模型：
> 1. **跟踪执行过程** —— 谁在什么时候、被谁派发、做了什么、结果如何；
> 2. **分析 token 使用** —— assistant 消息级账本，可按 run / agent / model / 轮次任意聚合；
> 3. **agent 之间的信息交换** —— 派发（ContextPacket）、回传（ChildResult）、跨 kit 交接（Handoff）成为一等记录。

## 0. 与 v1 的本质差异

| 维度 | v1（文件搬家式） | v2（分析导向） |
|---|---|---|
| 骨架 | 照搬目录结构（runs/、req-doc/、outputs/…） | 执行树 `runs → invocations → tool_calls` 是一等实体 |
| token | `usage_snapshots`：finalize 时一份 JSON 快照，重复采集重复计数 | `usage_messages`：assistant 消息级一行一条，UPSERT 幂等，任意维度聚合 |
| agent 交换 | handoff 单独一张表，ContextPacket/ChildResult 仍留在文件协议里 | `exchanges` 统一记账 dispatch / result / handoff 三类交换 |
| 中间产物 | evidence/reviews/delivery_maps/doc_versions 各一张表 | `artifacts` 一张表 + `kind` 分类 + `version`/`parent_id` 血缘 |
| 事件 | `events` 只有工具调用 | `tool_calls`（工具账）与 `run_events`（里程碑时间线）分离 |
| 交付关联 | 无正向账：delivery_maps/artifacts 只登记产物，交付文件靠 `run_states.doc_path` 零散关联且仅限 req-doc | `deliverables` 交付账：run ↔ 最终交付文件双向一跳；token/派发/审查/工具调用全部**两跳可达**交付文件 |
| 状态 | run_states 与产物混在文件树里 | **状态**（`run_states`，可变当前态）与**产物**（`artifacts`，不可变版本）明确分离 |

库位置与 PRAGMA 沿用 v1 结论：每项目一库 `<procs>/<project>/procs.db`，`journal_mode=WAL; busy_timeout=5000; synchronous=NORMAL; foreign_keys=ON`，时间戳一律 ISO-8601 TEXT。

## 1. 模型总览：四本账

```
执行账   runs ──< invocations ──< tool_calls          （追加型，事实记录）
                └──────< run_events                   （里程碑时间线）
消息账   invocations ──< exchanges                    （dispatch / result / handoff）
产物账   invocations ──< artifacts（kind+version+血缘） run_states（可变当前态）
token账  sessions ──< usage_messages                  （消息级账本，UPSERT）
交付账   runs ──< deliverables                        （最终交付文件登记，fs 本体不进库）
```

- **runs** 是会话级容器（对应现在的 RunMeta/index.json），也是全链路追溯的枢纽：所有过程信息挂 `run_id`，交付登记表把 `run_id` 映射到最终交付文件——因此**任何一条过程记录到交付文件都只有两跳**；
- **invocations** 是执行树的骨架：orchestrator 每派发一次 doc-writer / doc-reviewer 就是一行，parent_id 表达派发关系，session_id 用于与宿主会话（token 归因）配对；
- **exchanges** 是信息交换账：每一条 ContextPacket（dispatch）、ChildResult（result）、Handoff（handoff）一行；
- **artifacts** 是结构化产物账：只有「新版本追加」，永不 UPDATE；`run_states` 承接频繁 upsert 的活状态；
- **deliverables** 是交付账：run 的**最终交付文件**登记（本体留在文件系统），含交付时刻 hash 与过程汇总快照，是从交付物反查全过程的入口。

## 2. 中间产物类型体系（artifacts.kind 分类学）

| kind | 内容 | 产生者 | 版本策略 | 默认存储 |
|---|---|---|---|---|
| `run-state` | kit 活状态的历史留档（ReqRunState/DwRun 变更时刻） | 各 kit 工具 | 每次关键变更追加，当前态查 `run_states` | inline |
| `model-evidence` | 本体装载证据（/state/current，modelVersion+tables+assets+G2） | onto-retrieve | 每 run 重装载一版 | inline |
| `context-view` | S1 单文档上下文视图证据 | onto-context | 每次重装载一版 | inline |
| `skeleton` | S2 骨架底稿 | req-render | repair 不重跑，每 run ≤1 版 | blob |
| `review` | S4 审查明细（findings/graph） | doc-reviewer | **每轮一版**（根治 round1 被 round2 冲掉） | inline |
| `delivery-map` | 交付映射 | writer | 每 render 一版 | inline |
| `doc-version` | `requirement-docs/**.md` 历史归档正文 | 归档流程 | 按 doc_path 全局递增 | blob |
| `usage-report` | 采集元数据（attempts/warnings/boundaries/reason） | collectRunUsage | 每次采集一版 | inline |
| `budget-state` | 预算超限/暂停时刻的状态留档 | budget.spend | 每次暂停/超限一版 | inline |
| `diag-evidence` | task-diag workspace 证据的登记（本体不进库） | task-diag | 每次采集一版 | fs |

三档存储策略：
- `inline`：内容进 `content` TEXT 列（默认 ≤64KB，与 `DEFAULT_HANDOFF_BYTES` 对齐）；
- `blob`：超限或大二进制 → 内容寻址旁路文件 `<procs>/<project>/blobs/<hash[:2]>/<hash>`，DB 存 `blob_path`+hash，可去重；
- `fs`：事实源在工作区文件系统（文档本体、diag 证据），DB 只登记 `fs_path`+hash。

**artifacts 与 deliverables 的分工**（避免混淆）：
- `artifacts` 记**过程产物与历史版本**：skeleton/review/delivery-map/doc-version 等是「怎么一步步做出来的」，版本链 parent_id 回放过程；doc-version 存的是**被覆盖前的旧版本**。
- `deliverables` 记**最终交付了什么**：run 收尾（finalize / 完成 / 报告落盘）时登记交付文件本体路径——它是「最终给用户的那份」，一个 run 可交付多个文件（多行），交付时刻打 hash + 冻结过程汇总快照。

## 3. DDL

```sql
-- ===== 库级 =====
CREATE TABLE meta (
  key   TEXT PRIMARY KEY,          -- schema_version / created_at / host / legacy_imported_at
  value TEXT NOT NULL
);

-- ===== 1. 执行账 =====
CREATE TABLE runs (
  run_id          TEXT PRIMARY KEY,
  kit             TEXT NOT NULL,            -- 主 kit：req-doc / dw-dev / task-diag / data-analysis
  host            TEXT NOT NULL,
  project_code    TEXT NOT NULL,
  project_root    TEXT NOT NULL,
  business_name   TEXT,
  model_version   INTEGER,
  status          TEXT NOT NULL DEFAULT 'running'
                  CHECK (status IN ('running','completed','failed','stopped')),
  status_reason   TEXT,                     -- finalize / budget-exhausted / error / user-abort
  root_session_id TEXT,                     -- 宿主根会话 id（usage 会话树种子）
  started_at      TEXT NOT NULL,
  ended_at        TEXT,
  updated_at      TEXT NOT NULL
);
CREATE INDEX ix_runs_kit_time ON runs(kit, started_at DESC);
-- 「续跑已有 run」契约的 activeByKit 语义：每 kit×项目至多一个进行中 run
CREATE UNIQUE INDEX ux_runs_active ON runs(kit, project_code) WHERE status = 'running';

CREATE TABLE invocations (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id     TEXT NOT NULL REFERENCES runs(run_id),
  seq        INTEGER NOT NULL,              -- run 内派发序号，从 1 递增
  agent      TEXT NOT NULL,                 -- orchestrator / doc-writer / doc-reviewer / …
  role       TEXT,                          -- primary / worker / reviewer
  mode       TEXT,                          -- draft / repair / review / finalize / dispatch
  round      INTEGER,                       -- 审写循环轮次（可空）
  parent_id  INTEGER REFERENCES invocations(id),   -- 派发方（谁派的）
  session_id TEXT,                          -- 子代理宿主会话（与 usage_messages 配对）
  model_id   TEXT,
  provider_id TEXT,
  status     TEXT NOT NULL DEFAULT 'running'
             CHECK (status IN ('running','completed','failed','blocked','cancelled')),
  error      TEXT,
  started_at TEXT NOT NULL,
  ended_at   TEXT,
  UNIQUE (run_id, seq)
);
CREATE INDEX ix_invocations_run ON invocations(run_id, seq);
CREATE INDEX ix_invocations_session ON invocations(session_id) WHERE session_id IS NOT NULL;
CREATE INDEX ix_invocations_parent ON invocations(parent_id) WHERE parent_id IS NOT NULL;

CREATE TABLE tool_calls (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id        TEXT,                        -- 可空：建 run 前失败的孤儿调用；不加 FK（runId 可能取自半路输出）
  invocation_id INTEGER REFERENCES invocations(id),
  kit           TEXT NOT NULL,
  tool          TEXT NOT NULL,
  agent         TEXT,
  session_id    TEXT,
  message_id    TEXT,
  attempt       INTEGER NOT NULL DEFAULT 1,  -- 1 + COUNT(*) WHERE run_id IS ? AND tool=? AND args_hash=?
  args_hash     TEXT NOT NULL,               -- 同入参重试指纹（hashArgs）
  arg_bytes     INTEGER NOT NULL,
  args          TEXT,                        -- digestArgs 脱敏摘要 JSON（完整入参永不进库）
  result_code   TEXT NOT NULL,               -- OK / FAILED / THROWN / UNPARSED
  ok            INTEGER NOT NULL,
  result_bytes  INTEGER NOT NULL,
  error         TEXT,                        -- THROWN 时的异常消息（截断）
  started_at    TEXT NOT NULL,
  ended_at      TEXT NOT NULL,
  duration_ms   INTEGER NOT NULL
);
CREATE INDEX ix_tool_calls_run_tool ON tool_calls(run_id, tool);
CREATE INDEX ix_tool_calls_inv ON tool_calls(invocation_id) WHERE invocation_id IS NOT NULL;
CREATE INDEX ix_tool_calls_hash ON tool_calls(args_hash);
CREATE INDEX ix_tool_calls_time ON tool_calls(kit, started_at);

CREATE TABLE run_events (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id        TEXT,                        -- 可空（孤儿里程碑）
  invocation_id INTEGER REFERENCES invocations(id),
  kit           TEXT,
  type          TEXT NOT NULL,               -- run.created / run.status_changed / run.finalized /
                                             -- review.verdict / budget.exceeded / budget.paused /
                                             -- usage.collected / handoff.rejected / artifact.written …
  actor         TEXT,                        -- agent 名或 system
  level         TEXT NOT NULL DEFAULT 'info' CHECK (level IN ('info','warn','error')),
  detail        TEXT,                        -- JSON 自由载荷
  at            TEXT NOT NULL
);
CREATE INDEX ix_run_events_run ON run_events(run_id, at);
CREATE INDEX ix_run_events_type ON run_events(type);

-- ===== 2. 消息账：agent 间信息交换 =====
CREATE TABLE exchanges (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id         TEXT NOT NULL REFERENCES runs(run_id),
  invocation_id  INTEGER REFERENCES invocations(id),   -- dispatch/result 挂到对应派发
  kind           TEXT NOT NULL CHECK (kind IN ('dispatch','result','handoff')),
  from_agent     TEXT NOT NULL,
  to_agent       TEXT NOT NULL,
  status         TEXT CHECK (status IN ('ok','partial','failed','blocked')),  -- 仅 result 有值
  summary        TEXT,                        -- 回传/交接摘要（人读，≤120 行契约对应字段）
  payload        TEXT,                        -- ContextPacket / ChildResult / handoff envelope JSON（inline 时）
  payload_bytes  INTEGER NOT NULL DEFAULT 0,
  blob_path      TEXT,                        -- 超过 inline 阈值时的旁路文件
  refs           TEXT,                        -- JSON 数组：evidenceRefs / artifacts.id / 文件路径
  schema_version INTEGER NOT NULL DEFAULT 1,
  created_at     TEXT NOT NULL
);
CREATE INDEX ix_exchanges_run ON exchanges(run_id, created_at);
CREATE INDEX ix_exchanges_pair ON exchanges(run_id, kind, from_agent, to_agent);
CREATE INDEX ix_exchanges_inv ON exchanges(invocation_id) WHERE invocation_id IS NOT NULL;
-- 方向白名单（assertHandoffDirection）仍在应用层校验，DB 不设约束。

-- ===== 3. 产物账 =====
CREATE TABLE run_states (
  run_id        TEXT NOT NULL REFERENCES runs(run_id),
  kit           TEXT NOT NULL,
  state         TEXT NOT NULL,               -- ReqRunState / DwRun 等 JSON 原文（可变当前态，upsert）
  business_name TEXT,
  doc_path      TEXT,                        -- 提升列：req-doc 的 doc.docPath（最常查）
  finalized_at  TEXT,
  updated_at    TEXT NOT NULL,
  PRIMARY KEY (run_id, kit)
);

CREATE TABLE artifacts (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id        TEXT REFERENCES runs(run_id),   -- doc-version 可不绑定 run（全局按 doc_path 版本）
  invocation_id INTEGER REFERENCES invocations(id),
  producer      TEXT,                        -- 产出 agent / 工具名
  kind          TEXT NOT NULL,               -- §2 分类表；kind 集合可扩展，不加 CHECK
  name          TEXT,                        -- 业务定位键：dir_name / docPath / 'round-2' / kit 名…
  version       INTEGER NOT NULL DEFAULT 1,
  parent_id     INTEGER REFERENCES artifacts(id),   -- 版本血缘：新版本指向旧版本（repair/render 覆盖链）
  storage       TEXT NOT NULL DEFAULT 'inline' CHECK (storage IN ('inline','blob','fs')),
  content       TEXT,                        -- storage=inline
  blob_path     TEXT,                        -- storage=blob：内容寻址旁路文件
  fs_path       TEXT,                        -- storage=fs：工作区文件本体
  content_hash  TEXT NOT NULL,               -- sha1（blob 去重 / fs 完整性校验）
  bytes         INTEGER NOT NULL,
  created_at    TEXT NOT NULL
);
CREATE INDEX ix_artifacts_run ON artifacts(run_id, kind);
CREATE INDEX ix_artifacts_hash ON artifacts(content_hash);
CREATE INDEX ix_artifacts_lineage ON artifacts(parent_id) WHERE parent_id IS NOT NULL;
-- 注意：(run_id, kind, name, version) 唯一性由应用层保证——doc-version 的 run_id 为 NULL，
-- SQLite 的 UNIQUE 对 NULL 不生效，强行建唯一索引会失去约束意义。

-- ===== 4. token 账 =====
CREATE TABLE usage_messages (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id             TEXT REFERENCES runs(run_id),  -- 可空：极早期消息无法归属
  invocation_id      INTEGER REFERENCES invocations(id),  -- 事后按 session_id 补配对
  kit                TEXT,
  session_id         TEXT NOT NULL,
  message_id         TEXT NOT NULL,
  agent              TEXT,                   -- opencode mode/agent（粗归因；精确归因靠 invocation 配对）
  model_id           TEXT,
  provider_id        TEXT,
  in_run_window      INTEGER NOT NULL DEFAULT 1,
  input_tokens       INTEGER NOT NULL DEFAULT 0,
  output_tokens      INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens   INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens  INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens       INTEGER NOT NULL DEFAULT 0,
  cost               REAL NOT NULL DEFAULT 0,
  finish             TEXT,
  created_at         TEXT,                   -- 消息创建时间（host epoch → ISO）
  completed_at       TEXT,                   -- finalize 前采集可能为 NULL，重采集 UPSERT 刷新
  collected_at       TEXT NOT NULL,
  UNIQUE (session_id, message_id)            -- 幂等键：同一 assistant 消息只占一行
);
CREATE INDEX ix_usage_run ON usage_messages(run_id) WHERE run_id IS NOT NULL;
CREATE INDEX ix_usage_run_agent ON usage_messages(run_id, agent);
CREATE INDEX ix_usage_model ON usage_messages(model_id);
CREATE INDEX ix_usage_session ON usage_messages(session_id);

-- ===== 5. 交付账：run 与最终交付文件的关联 =====
CREATE TABLE deliverables (
  id                       INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id                   TEXT NOT NULL REFERENCES runs(run_id),
  kit                      TEXT NOT NULL,
  fs_path                  TEXT NOT NULL,   -- 交付文件本体路径（事实源在文件系统，不进库）
  kind                     TEXT NOT NULL,   -- requirement-doc / contract / diag-report / analysis-report …（可扩展，不加 CHECK）
  title                    TEXT,            -- 人读标题（文档标题 / 交付名）
  dir_name                 TEXT,            -- 业务定位（req-doc 的 dir 等）
  content_hash             TEXT NOT NULL,   -- 交付时刻文件 sha1；当前文件 hash 与之对比即可检测后续改动
  bytes                    INTEGER NOT NULL,
  status                   TEXT NOT NULL DEFAULT 'final'
                           CHECK (status IN ('final','superseded','withdrawn')),
  finalized_by_invocation  INTEGER REFERENCES invocations(id),  -- finalize 动作所在的派发
  -- 交付时刻的过程汇总快照（冗余列，列表页直查；精确值以 usage_messages 等实时聚合为准）
  invocations_count        INTEGER,         -- 参与本 run 的 agent 派发数
  tool_calls_count         INTEGER,
  usage_tokens             INTEGER,         -- in_run_window 的 total_tokens 汇总
  usage_cost               REAL,
  review_verdict           TEXT,            -- 最后一次 review 的 verdict（无审查流程为 NULL）
  created_at               TEXT NOT NULL,
  updated_at               TEXT NOT NULL,
  UNIQUE (run_id, fs_path)                  -- 同 run 重交付（force 重定稿）走 UPDATE 刷新 hash/快照
);
CREATE INDEX ix_deliverables_path ON deliverables(fs_path, created_at DESC);
CREATE INDEX ix_deliverables_kit ON deliverables(kit, created_at DESC);
-- 生命周期：新 run 交付同一路径时，旧行 status 置 'superseded'，新行 'final'；
-- 用户放弃交付置 'withdrawn'。历史归属链 = 按 fs_path 查多行 ORDER BY created_at。
```

## 4. 视图（常见分析开箱即用）

```sql
-- token/成本按 agent
CREATE VIEW v_usage_by_agent AS
SELECT run_id, agent, COUNT(*) AS messages,
       SUM(input_tokens) AS input, SUM(output_tokens) AS output,
       SUM(reasoning_tokens) AS reasoning,
       SUM(cache_read_tokens) AS cache_read, SUM(cache_write_tokens) AS cache_write,
       SUM(total_tokens) AS total, ROUND(SUM(cost), 6) AS cost
FROM usage_messages WHERE in_run_window = 1
GROUP BY run_id, agent;

-- token/成本按 model
CREATE VIEW v_usage_by_model AS
SELECT run_id, model_id, provider_id, COUNT(*) AS messages,
       SUM(total_tokens) AS total, ROUND(SUM(cost), 6) AS cost
FROM usage_messages WHERE in_run_window = 1
GROUP BY run_id, model_id, provider_id;

-- 缓存命中率（读缓存 / (冷读+读缓存)）
CREATE VIEW v_cache_efficiency AS
SELECT run_id, agent, model_id,
       SUM(cache_read_tokens) AS cache_read, SUM(input_tokens) AS cold_input,
       CASE WHEN SUM(cache_read_tokens) + SUM(input_tokens) > 0
            THEN ROUND(1.0 * SUM(cache_read_tokens) / (SUM(cache_read_tokens) + SUM(input_tokens)), 4)
            ELSE NULL END AS hit_rate
FROM usage_messages WHERE in_run_window = 1
GROUP BY run_id, agent, model_id;

-- 执行树（谁派发了谁，缩进路径）
CREATE VIEW v_invocation_tree AS
WITH RECURSIVE t AS (
  SELECT id, run_id, seq, agent, role, mode, round, parent_id, status,
         started_at, ended_at, 0 AS depth, printf('%02d', seq) AS path
  FROM invocations WHERE parent_id IS NULL
  UNION ALL
  SELECT i.id, i.run_id, i.seq, i.agent, i.role, i.mode, i.round, i.parent_id, i.status,
         i.started_at, i.ended_at, t.depth + 1, t.path || '.' || printf('%02d', i.seq)
  FROM invocations i JOIN t ON i.parent_id = t.id
)
SELECT * FROM t ORDER BY run_id, path;

-- 统一执行时间线（派发/回传/里程碑归并）
CREATE VIEW v_run_timeline AS
SELECT run_id, started_at AS at, 'invocation.start' AS type, agent AS actor,
       mode || '#' || seq AS detail
  FROM invocations
UNION ALL
SELECT run_id, ended_at, 'invocation.end', agent, status
  FROM invocations WHERE ended_at IS NOT NULL
UNION ALL
SELECT run_id, created_at, 'exchange.' || kind, from_agent || ' -> ' || to_agent,
       SUBSTR(COALESCE(summary, ''), 1, 120)
  FROM exchanges
UNION ALL
SELECT run_id, at, type, actor, SUBSTR(COALESCE(detail, ''), 1, 160)
  FROM run_events;

-- 重试热点（同入参指纹多次调用）
CREATE VIEW v_retry_hotspots AS
SELECT run_id, tool, args_hash, COUNT(*) AS attempts,
       SUM(duration_ms) AS spent_ms,
       SUM(CASE WHEN ok = 0 THEN duration_ms ELSE 0 END) AS wasted_ms
FROM tool_calls
GROUP BY run_id, tool, args_hash
HAVING COUNT(*) > 1;

-- agent 间交换矩阵
CREATE VIEW v_exchange_matrix AS
SELECT run_id, from_agent, to_agent, kind, COUNT(*) AS msgs, SUM(payload_bytes) AS bytes
FROM exchanges
GROUP BY run_id, from_agent, to_agent, kind;

-- 挂起的派发（有 dispatch 无 result）
CREATE VIEW v_pending_dispatches AS
SELECT d.id AS dispatch_id, d.run_id, d.from_agent, d.to_agent, d.created_at
FROM exchanges d
LEFT JOIN exchanges r
       ON r.kind = 'result' AND r.run_id = d.run_id AND r.invocation_id = d.invocation_id
WHERE d.kind = 'dispatch' AND r.id IS NULL;

-- 交付物全景：每个交付文件一屏看完 run 状态与过程汇总
CREATE VIEW v_deliverable_overview AS
SELECT d.fs_path, d.kind, d.title, d.status AS delivery_status, d.content_hash,
       d.run_id, r.kit, r.business_name, r.model_version, r.status AS run_status,
       d.invocations_count, d.tool_calls_count, d.usage_tokens, d.usage_cost,
       d.review_verdict, d.created_at AS delivered_at
FROM deliverables d JOIN runs r ON r.run_id = d.run_id
ORDER BY d.created_at DESC;
```

## 5. 三个分析目标的代表性查询

**跟踪执行过程**

```sql
-- 某次 run 全过程回放（派发→回传→里程碑一条线）
SELECT at, type, actor, detail FROM v_run_timeline WHERE run_id = ? ORDER BY at;

-- 执行树：审写循环里 orchestrator 派了几轮 writer/reviewer
SELECT path, agent, mode, round, status, started_at FROM v_invocation_tree WHERE run_id = ?;

-- 重试热点：哪些工具在反复失败烧时间
SELECT tool, attempts, wasted_ms FROM v_retry_hotspots WHERE run_id = ? ORDER BY wasted_ms DESC;

-- 挂起的子代理
SELECT * FROM v_pending_dispatches WHERE run_id = ?;
```

**token 分析**

```sql
-- 本次 run 谁最烧钱（agent 维度）
SELECT agent, messages, total, cost FROM v_usage_by_agent WHERE run_id = ? ORDER BY cost DESC;

-- 审写循环成本：按派发轮次归因（usage 经 invocation 配对）
SELECT i.round, i.mode, COUNT(u.message_id) AS msgs, SUM(u.total_tokens) AS tokens, ROUND(SUM(u.cost), 4) AS cost
FROM invocations i LEFT JOIN usage_messages u ON u.invocation_id = i.id
WHERE i.run_id = ?
GROUP BY i.round, i.mode ORDER BY i.round;

-- 缓存效率：模型 × agent
SELECT agent, model_id, hit_rate FROM v_cache_efficiency WHERE run_id = ? ORDER BY hit_rate;

-- 最贵的单条消息 Top 5
SELECT agent, model_id, total_tokens, cost, created_at
FROM usage_messages WHERE run_id = ? ORDER BY cost DESC LIMIT 5;

-- 跨 run 成本趋势（成本看板直查）
SELECT kit, DATE(started_at) AS day, COUNT(*) AS runs
FROM runs GROUP BY kit, day;
```

**agent 间信息交换**

```sql
-- 交换矩阵：谁给谁发了多少、多大
SELECT from_agent, to_agent, kind, msgs, bytes
FROM v_exchange_matrix WHERE run_id = ?;

-- handoff 追溯：跨 kit 交接内容与方向
SELECT created_at, from_agent, to_agent, summary, payload
FROM exchanges WHERE run_id = ? AND kind = 'handoff' ORDER BY created_at;

-- 审查失败的回传（fail verdict）及对应派发上下文
SELECT r.created_at, r.summary, d.payload AS dispatch_packet
FROM exchanges r LEFT JOIN exchanges d
       ON d.kind = 'dispatch' AND d.invocation_id = r.invocation_id
WHERE r.run_id = ? AND r.kind = 'result' AND r.status IN ('failed','partial')
ORDER BY r.created_at;
```

**从交付文件反查全链路**（交付账的核心价值：任何过程信息两跳可达交付文件）

```sql
-- 交付文件 → run → 全过程时间线
SELECT at, type, actor, detail FROM v_run_timeline
WHERE run_id = (SELECT run_id FROM deliverables WHERE fs_path = ? AND status = 'final');

-- 交付文件 → 这份交付花了多少 token / 钱（按 agent）
SELECT agent, messages, total, cost FROM v_usage_by_agent
WHERE run_id = (SELECT run_id FROM deliverables WHERE fs_path = ?);

-- 交付文件 → 审写循环：几轮派发、每轮 verdict
SELECT i.seq, i.agent, i.mode, i.round, i.status FROM v_invocation_tree
WHERE run_id = (SELECT run_id FROM deliverables WHERE fs_path = ?);

-- 交付文件完整性：当前文件是否还是交付时刻的那份
SELECT d.content_hash AS delivered_hash,
       (SELECT content_hash FROM artifacts
         WHERE kind = 'doc-version' AND name = ? ORDER BY version DESC LIMIT 1) AS latest_version_hash
FROM deliverables d WHERE d.fs_path = ? AND d.status = 'final';

-- 同一路径的交付历史（谁在哪次 run 交付过、后来被谁 superseded）
SELECT run_id, kit, status, content_hash, created_at
FROM deliverables WHERE fs_path = ? ORDER BY created_at;
```

## 6. 写入路径映射（现有代码 → 表）

| 现有代码点 | 写入表 | 说明 |
|---|---|---|
| `events.ts instrumentTool` finally 块 | `tool_calls` INSERT | attempt 改为一条 COUNT 查询；`collectUsage` 选项不变 |
| orchestrator 派发块（taskInputRouting / 手工派发） | `invocations` INSERT + `exchanges(kind=dispatch)` | 派发序号 = `SELECT COALESCE(MAX(seq),0)+1 FROM invocations WHERE run_id=?`；session_id 待子代理首条事件回填 |
| 子代理回传（normalizeChildResult 命中时） | `exchanges(kind=result)` + `invocations` UPDATE(status/ended_at) | 未命中 ChildResult 契约时仍记 result，status=NULL、summary=文本截断 |
| `protocol.ts writeHandoff / readHandoffFile` | `exchanges(kind=handoff)` | 方向白名单校验保留在应用层；文件写废除 |
| `usage.ts collectRunUsage` | `usage_messages` UPSERT（按 session_id+message_id）+ `run_events(type=usage.collected)` + `artifacts(kind=usage-report)` | 边界元数据（attempts/warnings/boundaries）进 usage-report 版本，消息本体进账本 |
| `procs.ts upsertRunMeta / index.json` | `runs` UPSERT + `run_events(run.created/run.status_changed)` | activeByKit 语义由 `ux_runs_active` 部分唯一索引承接 |
| kit 活状态（ReqRunState 等 upsert） | `run_states` UPSERT；关键节点可选留档 `artifacts(kind=run-state)` | 「状态可变、产物追加」分离 |
| **finalize / 交付确认**（req-finalize、dw-dev 完成、报告落盘） | **`deliverables` UPSERT** + `run_events(type=deliverable.registered)` | 登记 fs_path+交付时刻 hash；汇总冗余列（invocations/tool_calls/usage/verdict）此刻以子查询填充；同路径被新 run 交付时旧行置 `superseded` |
| **交付文件被外部修改**（编辑器保存钩子 / file watcher） | `run_events(type=deliverable.mutated, detail={fs_path, old_hash, new_hash})`；可选归档 `artifacts(kind=doc-version, reason=manual-repair)` | 手动修改本身入账；无 watcher 时为 lazy 检测（下次核对 freshness 才发现），见 §7 hash 失配语义 |
| **交付文件被重命名 / 移动**（宿主 FileRenameService 钩子） | `renameDeliverable(oldPath, newPath)`：UPDATE `deliverables.fs_path`、`run_states.doc_path`、`artifacts`（fs 登记 fs_path / delivery-map·doc-version 的 name=docPath）+ `run_events(type=deliverable.renamed)` | 路径只是登记列，UPDATE 即完成同步；无钩子时走 §7 的 hash relink 兜底 |
| req-render / doc-reviewer / writer 产出 | `artifacts` INSERT（version=上一版+1，parent_id=上一版 id） | repair 绝不覆盖旧行 |
| 文档历史归档（history/**.md） | `artifacts(kind=doc-version, storage=blob)` | 头注信息进列（name=docPath），导出时渲染 |
| `budget.ts spend / pause` | `run_events(budget.*)`；超限/暂停时刻留档 `artifacts(kind=budget-state)` | trail 明细留在 state JSON 内 |

## 7. 存储与运维

- **inline 阈值 64KB**（对齐 `DEFAULT_HANDOFF_BYTES`）：超过即转 blob；`payload_bytes`/`bytes` 永远记录真实大小。
- **blob 目录内容寻址**：`<procs>/<project>/blobs/<hash前2位>/<sha1>`，同名即同内容，天然去重；DELETE 行为不影响其他行引用。
- **保真红线**：`tool_calls.args` 只存 `digestArgs` 脱敏摘要；完整 prompt/payload 只在 exchanges/artifacts 的明确字段中，不进日志。
- **hash 失配语义（手动修改）**：所有 content_hash 都是**登记/交付时刻的快照指纹**，不是实时完整性约束——SQLite 不读文件系统，对比只发生在查询时（应用层对 fs_path 重算 sha1）。因此用户手动改文件：① 不破坏任何数据，历史归档（doc-version/blob 副本）与追溯链（交付文件 → run → 过程）依然成立；② 失配本身是设计内信号，含义是「登记后文件被外部修改」。消费方式：应用层提供 `verifyDeliverable(fs_path)` → `matched / mutated / missing`；有编辑器保存钩子或 file watcher 时把修改写入 `run_events(deliverable.mutated)` 并可选归档旧内容；orchestrator 续跑/repair 前先核对 freshness，mutated 时走「尊重用户改写」路径（基于用户改动继续，不回滚），与 agentkit 物化策略同精神。
- **路径失效语义（重命名/移动）**：与内容失效分开处理——`verifyDeliverable` 返回 `missing` 表示 fs_path 悬空。三层应对：① **主动同步（首选）**：宿主 `FileRenameService` 本就有重命名钩子，成功后调 `renameDeliverable(oldPath, newPath)` 一并 UPDATE deliverables/run_states/artifacts 的路径列（含 req-doc 的 dir_name）；② **hash relink 兜底**：无钩子时 file watcher 扫到「旧路径 missing + 新路径出现且 content_hash 匹配」→ 自动 `relinkDeliverable` + `run_events(deliverable.relinked)`；③ **历史链跨路径**：relink 不迁移按旧路径归档的 doc-version 历史（各路径历史独立保留），「同一文件的一生」靠 `ix_artifacts_hash` 按内容 hash 跨路径串起。路径只是登记列、hash 才是内容身份——这是 DB 方案对文件方案的又一个优势：v1 里重命名等于丢关联。
- **UPSERT 幂等**：`usage_messages` 重复采集不产生重复行；`completed_at/finish/tokens` 以最近一次采集刷新（finalize 前的消息未完成，边界不隐藏）。
- **保留策略**：`runs.status IN ('completed','failed','stopped')` 且 `ended_at` 早于 N 天的 run，可导出归档后按依赖序 DELETE（tool_calls → exchanges → usage_messages → artifacts → invocations → run_states → run_events → runs）；blob 按 hash 引用计数清理。
- **迁移**：v1 设计稿未实施，无存量双写负担；若需导入现存文件产物，写一次性导入脚本（history 文件 → doc-version，reason=legacy-import），导入完成写 `meta.legacy_imported_at`。

## 8. 兼容面

- **local-req-artifact 契约不变**：kind → 查询映射更新为——
  `index` → `runs`（active = `status='running'`）；`run` → `run_states`；`model`/`context` → `artifacts(kind=…)` 最新版；`review` → `artifacts(kind=review)` 全版本可回放；`delivery` → `artifacts(kind=delivery-map, name=docPath)`；`handoff` → `exchanges(kind=handoff)` 最新一条。
- **交付文件关联**：`run_states.doc_path` 保留为提升列（req-doc 单文档快路径），权威关联一律以 `deliverables`（run_id ↔ fs_path 双向）为准；前端交付映射查看器可直查 `v_deliverable_overview`。
- guard 的 TOOL_ARGS、golden contracts 不动；`local-req-artifact` 只读工具实现换成 SQL，参数与返回形状保持。
- 前端（theia-ext 交付映射查看器）在双写期继续读文件快照，切 better-sqlite3 只读打开后删除文件写入。
