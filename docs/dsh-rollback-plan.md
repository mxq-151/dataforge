# DSH 对话回滚能力方案（上下文回滚 + 文件变更回滚）

- 状态：Phase 1/2 已实施（上下文回滚 + 文件检查点/恢复）；Phase 3（preview 弹窗、GC 保留策略、撤销回滚）待后续实施
- 范围：`dsh-agent` 适配层（`theia-ext/src/node/agent`）及相关前后端契约、UI 能力开关
- 默认语义：回滚到某条用户消息，同时回滚对话上下文与 agent 对该消息及之后轮次产生的文件变更

---

## 1. 背景与现状

### 1.1 DSH 能力现状

DSH（DeepSeek Harness）当前通过 ACP 暴露的能力只有：

`session/new | session/list | session/resume | session/close | session/prompt | session/cancel | session/set_config_option | session/set_config_option(model) | request_permission`

**没有原生 revert / rewind / fork 的 ACP 接口**（`DSH_CAPABILITIES.revert = false`），但 DSH 会话是事件溯源（event-sourced）日志：

- 会话日志位于 `<DSH_HOME>/sessions/<projectKey(cwd)>/<acpSessionId>/session.v4.jsonl.zstd`
  - 当前随包 Harness 版本 `0.3.0-rc.4`，会话格式 `v4`
  - 首行为 header（含 `type`、`version`、`id`、`cwd`、`isSeeded` 等）
  - 后续为 JSONL 事件：`{"type","seq","time","data"}`，按 `seq` 连续递增
  - 物理编码为拼接的 zstd 帧（每帧带 checksum；也可配置为不压缩的明文 JSONL）
  - 轮次边界：`turn/start {turn}` / `turn/end {turn}`
  - 模型可见历史、工具历史、surface/projection、轮次计数均由日志事件派生
- 会话投影缓存：`<DSH_HOME>/storages/session_projcache/sessions/<acpSessionId>.json`
- 默认 `DSH_HOME`：`~/.dataforge/dsh-home`

因此，**保留日志前缀（截断到某个轮次 `turn/start` 之前）即得到一个合法的历史状态**，重新 `session/resume` 后 DSH 会从该前缀恢复上下文。

### 1.2 DataForge 工作区与文件状态

- 受管产物：`docs/`、`ddl/`、`sql/`、`spark-app/`、`flink-app/`、`sandbox/`（其中 `sandbox/fixtures` 可能参与校验）
- 内部状态：`.vds/`
  - `versions/<artifact>/vN.json`：按 artifact 的版本快照
  - `design-docs/<domain>.json`：设计文档结构化模型及 `.issues.json` 基线
  - `index.db`（SQLite，WAL）或 `index.json`（降级）：版本记录、实体锚点、冻结标记
  - `sessions/`、`queue/`
  - `events.jsonl`：平台事件审计日志（只追加）
- 文件写入均经 DataForge 受管工具（VDS / docs / code scaffold 等）；原生 `tool-fs / tool-bash / tool-pwsh` 等工具已在 DataForge profile 中禁用，写入范围限制在工作区内。

### 1.3 现有回滚链路（半成品）

- 前端：`AIPanel.handleRollback` 已实现「失败/不支持时回填输入框」与调用 `sendRollback(messageId)`；`MessageTimeline` 在用户消息上展示回滚按钮
- 客户端能力：`useAgentChatClient`、`useAgentExploreClient` 中 `capabilities.rollback` 硬编码为 `false`
- HTTP：`POST /agent/sessions/:id/revert`（body `{messageId, partId?}`）→ `AgentService.revert` → `engine.revert?.(...)`
- 适配器：`DshAdapter.revert` 未实现；`DSH_CAPABILITIES.revert = false`
- 会话记录：`TranscriptStore.replaceMessages(sessionId, list)` 已存在，可用于裁剪消息
- 缺失：消息移除的前端同步事件（SSE 目前无 `message.removed` / 回滚事件）

---

## 2. 目标与非目标

### 2.1 目标

回滚到某条用户消息 M（M 必须是 user 消息）：

1. **上下文回滚**
   - DataForge 时间线删除 M 及之后的所有消息；
   - DSH 会话上下文恢复到 M 发送之前，后续模型请求不再看到 M 及之后轮次的任何消息、工具调用与结果。
2. **文件变更回滚**
   - 将 M 及之后所有轮次中 **agent 实际改动过的文件** 恢复到 M 发送前的状态；
   - 用户在 M 之后手动修改的无关文件保持不动；
   - 若某个被回滚文件在之后又被用户手动改过（当前内容与 agent 预期终态不一致），该文件**跳过恢复并报告冲突**，不覆盖用户改动。
3. 回滚失败时不产生半截状态（文件/日志/消息保持一致）；具备备份与恢复能力。
4. 回滚前校验所有会话活跃状态，存在活跃会话时直接拒绝。
5. 前后端协议兼容现有接口，前端可收到回滚结果并刷新界面。

### 2.2 非目标

- 不实现远端后端副作用回滚（调用网关产生的服务端写入、发布状态等不在范围）。
- 不支持对 assistant 消息或 part 级别的回滚（`partId` 参数不支持）。
- 不支持对功能上线前创建的历史消息/会话回滚（无检查点与轮次映射），返回明确错误。
- 首版不提供「撤销回滚」的 UI 入口（备份保留在磁盘，可供后续扩展或人工恢复）。

---

## 3. 已确认的关键决策

| 编号 | 决策 | 说明 |
|---|---|---|
| D1 | **默认同时回滚对话与文件** | `restoreContext`、`restoreFiles` 默认 `true`；接口保留开关，便于后续提供「仅回滚对话」等选项 |
| D2 | **只恢复 agent 改动的文件，冲突跳过** | 基于每轮 pre/post 文件清单识别 `agentChangedPaths`；当前内容与预期终态不一致则标记冲突并跳过，不覆盖用户手改；未涉及文件不动 |
| D3 | **回滚前置检查：存在任一活跃会话则拒绝回滚** | 检查引擎管理下的**全部会话**（跨工作区）；任一活跃则返回 `409 E_ROLLBACK_ACTIVE_SESSIONS`，不做任何修改 |
| D4 | **采用「停 / 重启 DSH sidecar」方案** | 因 D3 已保证无活跃会话，停 sidecar 不会打断其他会话；相比新增插件跨进程协调通道，实现更简单、状态一致性最可靠 |

> D4 说明：停 sidecar 会释放 DSH 日志句柄、插件进程内的 SQLite 连接、`VdsStore` 内存状态与 watcher，使 Theia 主进程可以从磁盘一致地恢复工作区，并在重启后由插件重新从磁盘构建状态。其他空闲会话的 `engineSessionId` 与 DSH 日志保持不变，下次发消息时走现有 `ensureAcpSession → session/resume` 自动恢复。

---

## 4. 回滚前置条件

执行任何回滚动作前，必须全部满足，否则拒绝且不改动状态：

1. `sessionId` 存在，目标消息 M 存在且 `role === 'user'`。
2. **无活跃会话（全引擎范围）**
   - 遍历 `DshAdapter` 管理的全部会话（含其他工作区），以下任一情况即视为活跃：
     - `session.status` 为 `busy` 或 `retrying`
     - `runs` 中存在进行中的 prompt/run
     - 该会话存在待处理权限请求（`permissions`）或提问请求
   - 目标会话自身同样必须为 idle。
   - 拒绝返回：HTTP `409`，错误码 `E_ROLLBACK_ACTIVE_SESSIONS`，消息明确指出有会话正在执行，请等待完成或中断后再回滚；不暴露敏感信息（可返回活跃会话数量/标题）。
3. 目标消息存在回滚记录（`turns.json` 中有 `checkpointId`、`acpSessionId`、`dshTurn`、`startSeq`）；若不存在（旧会话或该轮检查点失败）→ 返回 `E_ROLLBACK_UNAVAILABLE`，不降级为仅改本地消息。
   - 若该轮 `postManifest` 缺失（turn 未正常收尾但记录存在），上下文回滚与可确认的 checkpoint 仍可执行，缺失部分按不完整记录处理并在结果中告警。

---

## 5. 总体设计

### 5.1 数据与存储布局

所有回滚相关数据放在工作区内部目录 `.vds/rollback/`（已被现有内部目录隐藏规则覆盖，不展示给用户）：

```text
.vds/rollback/
├── blobs/
│   └── <sha256[0:2]>/<sha256>         # 内容寻址 blob（所有检查点共享、去重）
├── sessions/
│   └── <dataforgeSessionId>/
│       ├── turns.json                 # 轮次映射与检查点索引（持久化）
│       └── checkpoints/
│           └── <checkpointId>/
│               └── manifest.json      # 该轮 prompt 前的完整清单
├── operations/
│   └── <opId>/                        # 回滚事务目录
│       ├── journal.json               # 阶段、备份引用
│       ├── backup-manifest.json       # 回滚前工作区快照
│       ├── dsh-session.log.bak        # 回滚前 DSH 会话日志
│       └── transcript.bak.json        # 回滚前消息列表切片
└── lock                               # 工作区级回滚锁（owner/PID/时间戳，可过期接管）
```

#### turns.json 记录结构

```jsonc
{
  "version": 1,
  "turns": [
    {
      "userMessageId": "msg_xxx",       // DataForge 消息 ID
      "turnId": "turn_xxx",             // 本次 prompt 的 turnId
      "checkpointId": "cp_xxx",         // prompt 前检查点
      "acpSessionId": "uuid",           // 该轮所属 ACP 会话 ID
      "dshTurn": 3,                     // DSH 日志中的 turn 编号
      "startSeq": 42,                   // 该轮 turn/start 事件的 seq
      "endSeq": 80,                     // 该轮 turn/end 事件的 seq（收尾后补全）
      "rollbackThroughSeq": 41,         // 回滚到该轮时日志应保留到的最大 seq（该轮之前最近一个 turn/end；
                                        // 首轮则为该轮用户输入入队 splice 之前）
      "logEndSeqBefore": 33,            // prompt 发送前日志已有的最后 seq（-1 表示空日志）
      "promptHash": "sha256:...",       // 用于校验匹配
      "createdAt": 1790000000000,
      "checkpointStatus": "complete"    // complete | degraded（index 快照失败等）
    }
  ]
}
```

`checkpointId` 同时作为 manifest 目录名；消息被回滚后对应记录从 `turns.json` 删除（备份保留在 operations 中）。

#### manifest.json 结构

```jsonc
{
  "version": 1,
  "checkpointId": "cp_xxx",
  "dataforgeSessionId": "ses_xxx",
  "turnId": "turn_xxx",
  "userMessageId": "msg_xxx",
  "createdAt": 1790000000000,
  "trackedRoots": ["docs", "ddl", "sql", "spark-app", "flink-app", "sandbox/fixtures"],
  "files": {
    "docs/域/域_数仓设计.md": { "sha256": "...", "size": 1234, "mode": 420 }
    // 工作区产物相对路径；缺失于 map 即视为不存在。
    // 只含 docs/ddl/sql/spark-app/flink-app/sandbox/fixtures 下的产物文件，
    // 不含 .vds 内部状态，避免恢复时把未受影响工件的版本链/模型一起覆盖。
  },
  "vds": {
    "indexSnapshot": "blob-sha256",    // index.db 或 index.json 的在线一致性快照 blob
    "indexBackend": "sqlite",           // sqlite | json
    "files": {
      ".vds/versions/sql__hive__x.sql/v1.json": { "sha256": "...", "size": 1234, "mode": 420 },
      ".vds/design-docs/域.json": { "sha256": "...", "size": 1234, "mode": 420 }
      // .vds/versions/** 与 .vds/design-docs/** 的文件状态；按受影响 artifact 选择性恢复
    }
  },
  "post": {                             // prompt 完成后回填：本轮结束后的状态
    "recordedAt": 1790000005000,
    "files": { "...": { "sha256": "...", "size": 1234 } },
    "vdsFiles": { "...": { "sha256": "...", "size": 1234 } },
    "agentChangedPaths": ["docs/域/域_数仓设计.md", "sql/hive/x.sql"] // 本轮前后 hash 不同的产物路径
  }
}
```

说明：
- 检查点只捕获受管范围（产物目录 + `.vds` 的 `versions`、`design-docs` 与索引快照，排除 `.vds/rollback`、`.vds/events.jsonl`、`.vds/sessions`、`.vds/queue`、`.semspec-cache`、`sandbox/scratch`）。
- `agentChangedPaths` 仅记录产物文件变化；由 `.vds/versions/<safeArtifact>` 或 `.vds/design-docs/<域>.json(.issues.json)` 的变化反推对应受影响 artifact，与产物路径取并集。
- `.vds/events.jsonl` 保持只追加审计，不回滚。
- `vds.indexSnapshot`：`sqlite` 后端使用只读连接执行在线备份（如 `VACUUM INTO` 到临时文件，失败重试；失败则该检查点 `checkpointStatus: "degraded"`，仅支持上下文回滚）；`json` 后端直接复制 `index.json` 为 blob。

### 5.2 检查点生命周期

1. **prompt 开始时**（`DshAdapter.prompt()` 发送 `session/prompt` 之前）：
   - 生成 `checkpointId`，扫描受管目录，计算文件 hash，把新内容写入 CAS（`blobs` 去重），生成 `manifest.json`。
   - 写入 `turns.json` 的初始记录（`dshTurn/startSeq` 待补）。
   - 检查点失败不阻断对话：记录 `checkpointStatus: "degraded"` 与错误日志，该消息回滚时降级为仅上下文回滚或返回不可文件回滚的说明。
2. **prompt 结束时**（成功 / 中断 / 错误均执行 `finally`）：
   - 捕获 当前文件清单为 `post.files`，计算 `agentChangedPaths = { p | pre(p) != post(p) }`（含新增/删除/修改）。
   - 读取 DSH 会话日志，定位新增轮次的 `turn/start`/`turn/end`，补全 `dshTurn`、`startSeq`、`endSeq`。
   - 更新 `turns.json` 与 `manifest.post`。
3. **会话删除**（`DshAdapter.deleteSession`）时清理该 DataForge 会话的 `checkpoints` 与 `turns.json`；CAS blob 由后续 GC 统一按保留策略回收（如保留最近 N 天 / 总大小上限）。
4. 保存检查点时需要考虑到的并发：检查点在 adapter 进程执行，与 DSH 插件进程的写入在有活跃轮次时可能并发；检查点只在 **会话 idle 且无活跃轮次** 时生成（prompt 开始前本就要求会话 idle）。

### 5.3 上下文回滚流程

对目标消息 M，取其轮次记录 `R`（`acpSessionId`、`startSeq`）：

1. 备份原 DSH 会话日志文件到 `operations/<opId>/dsh-session.log.bak`。
2. `session/close` 目标 ACP 会话（超时容错，记录警告）；随后 `DshAdapter.stop()` 停止 sidecar。
3. 定位并截断日志：
   - 通过扫描 `<sessionDir>` 选择当前最高版本生成文件（优先按记录保存的路径，其次校验 header 中 `id === acpSessionId`，避免硬编码目录算法/版本号）。
   - 解析 header 的 `version`；仅接受已适配版本（当前 v4），未知版本拒绝回滚。
   - `zstd` 模式：按顶层帧结构切分（magic `0x28 0xB5 0x2F 0xFD`），逐帧解压为 JSONL 文本行；明文模式直接读取。
   - **截断边界不能取 `startSeq`**：DSH 在 `turn/start` 之前会先写入 `agent/inbox/spliced {target:"next-turn", inserted:[用户消息]}`；若保留该事件，resume 后 inbox 投影仍持有被回滚的用户消息，下一次 `session/prompt` 会唤醒 driver 并按 FIFO 先把旧消息作为新轮次发送给模型（已用真实 Harness 验证）。正确边界是：保留到目标轮次之前最近一个 `turn/end`（`rollbackThroughSeq`）；首轮则保留到该轮输入入队 `agent/inbox/spliced` 之前（会话初始化事件 `permission/preset`、`sandbox/mode` 等保留）。
   - 若目标消息的 prompt 未在 DSH 日志产生 turn（例如会话建立/准入失败），不截断该 ACP 日志，仅按记录处理；区间内后续轮次若属于其它 ACP 会话，也按其最早轮次边界分别截断。
   - **重编码必须保持 header 独立帧**：DSH 的读取器要求第一个 zstd 帧解压后恰好只有一行 header（`assertIndependentHeaderFrame`），因此先写 header 独立 checksum 帧，再把事件行按大小分帧（每帧带 checksum）写入；明文模式保持每行以 `\n` 结尾。
   - 原子替换（临时文件 + rename），并 fsync；不删除/不改写 `session.lock`（flock 文件）。
   - 校验截断后最后一条事件为 `turn/end`，或整段前缀不含未闭合 turn；不满足则回滚日志并报错。
4. 删除投影缓存文件 `<DSH_HOME>/storages/session_projcache/sessions/<acpSessionId>.json`（不存在则忽略）。
5. 截断 `TranscriptStore`：
   - 在消息列表中找到 M 的下标 `i`；`removedMessageIds = messages[i..].map(id)`；
   - `store.replaceMessages(sessionId, messages.slice(0, i))`；
   - 从 `turns.json` 删除对应轮次及之后所有轮次记录（写入备份前先完成备份）。
6. 重启 sidecar 并恢复会话：
   - `await this.start(this.config)` 启动 sidecar；
   - `session/resume { sessionId: targetAcpSessionId, cwd: session.directory }`；
   - 若目标轮次的 `acpSessionId` 与当前 `session.engineSessionId` 不同（历史上 resume 失败重建过 ACP 会话），将 `session.engineSessionId` 重绑为 `targetAcpSessionId` 再 resume；
   - resume 失败 → 从备份恢复日志与 transcript、重启 sidecar 尝试恢复原状态，返回错误。
7. 更新会话元数据（`updatedAt`），发送 SSE 事件通知前端。

**为什么不会破坏日志有效性**：截断点位于某轮 `turn/start` 之前，保留的是已闭合轮次的完整前缀；所有 `seq` 连续、`turn/end` 闭合，不遗留未匹配工具调用。DSH 恢复时会从日志重算 `lastTurn`，下一次新轮次编号自然接续。

### 5.4 文件变更回滚流程

文件恢复采用「按 agent 实际改动路径精准恢复 + 冲突跳过」。

#### 5.4.1 受影响路径与预期终态

回滚目标消息 M 对应轮次 `T`：

1. 回滚区间 = `T` 及其之后的所有轮次（对应 `turns.json` 中从 M 开始的全部记录，按时间顺序）。
2. 令 `affectedPaths = ⋃(各轮 agentChangedPaths)`。
3. 对每个 `p ∈ affectedPaths`：
   - `expectedState(p)` = 回滚区间内**最后一次** agent 改动 `p` 后的状态（记录在该轮 `post.files` 中；若该轮 agent 删除了 `p`，则期望为「不存在」）。
   - `targetState(p)` = 目标轮次 `T` 的 `pre` 清单中的状态（存在则 hash+blob，否则不存在）。
4. 冲突判定（对 `p`）：
   - 读取当前磁盘实际状态 `currentState(p)`（hash 或不存在）。
   - 若 `currentState(p) !== expectedState(p)` → **冲突**：跳过，不修改该文件，也不修改其 VDS 元数据；记录 `{ path, reason: "conflict", expected, current }`。
   - 若一致 → 可安全恢复：
     - `targetState(p)` 存在且 hash 不同：从 CAS blob 原子写入/覆盖（恢复原文件权限）；
     - `targetState(p)` 不存在但当前存在：删除文件（若为 agent 在区间内新建的文件）；
     - `current` 不存在但 `targetState` 存在：重建文件。
   - 未出现在 `affectedPaths` 中的文件一律不动。
5. 若路径处于符号链接/非普通文件/越界等异常状态 → 视为冲突跳过并记录错误。

#### 5.4.2 `.vds` 内部状态的选择性恢复

对成功恢复（非冲突）的受影响 artifact，同步回滚其 VDS 元数据：

- `.vds/versions/<safeArtifact>/`：以目标检查点为准恢复版本快照文件（删除区间内新增的 vN 文件，恢复被改文件的原快照）。
- `.vds/design-docs/<domain>.json` 与 `.issues.json`：若受影响 artifact 是设计文档，恢复目标检查点版本及其模型/基线。
- 索引（`index.db` / `index.json`）：
  - 检查点已保存一致性 index 快照；
  - sidecar 已停止、无连接持有，Theia 侧离线打开当前 index 与检查点 index 快照，**仅对成功恢复的 artifact** 替换其 `versions` 记录与 `anchors` 记录（删除当前行并从检查点快照复制对应行）；未被回滚的 artifact 保持当前索引不变；
  - 若索引替换失败，则该 artifact 的元数据按冲突处理并回滚文件内容（或使用 operations 备份整体恢复），保证文件与索引一致。
- 未受影响的用户文件（包括其 VDS 历史）完全不动。
- 因 sidecar 重启，插件进程内的 `VdsStore` 内存状态、SQLite 连接、设计文档缓存均从恢复后的磁盘重新构建；`DiffWatcher` 启动时以恢复后的文件 hash 为新基线，不会把恢复动作误记为用户编辑版本。

#### 5.4.3 文件恢复顺序与安全

- 在工作区锁保护下执行；任何写入均有 operations 备份可逆。
- 所有读写限制在 `session.directory` 内，沿用/对齐 `resolveInsideWorkspace` 的路径安全规则（拒绝绝对路径、`..`、符号链接逃逸）。
- 文件写入使用临时文件 + 原子 rename；恢复后清理遗留临时文件。
- 冲突与跳过路径在最终响应中明确返回。

### 5.5 事务编排与失败恢复

引入 `RevertCoordinator`（位于 `theia-ext/src/node/agent/rollback/`）。

```text
① 前置校验（活跃会话、消息、轮次记录、检查点完整性）
② 获取工作区锁 .vds/rollback/lock
③ session/close 目标会话 → 停止 sidecar（释放 SQLite/WAL 与日志句柄，保证后续备份是静止状态）
④ 备份：当前工作区受影响文件 + index 一致性备份 + DSH 日志/投影缓存 + transcript/turns → operations/<opId>/
⑤ 恢复文件与受影响 .vds 元数据（按冲突规则跳过；单 artifact 索引替换失败时回退该 artifact）
⑥ 截断 DSH 日志 + 删除投影缓存
⑦ 截断 TranscriptStore + 更新 turns.json
⑧ 重启 sidecar + session/resume 目标会话并验证
⑨ 发 SSE 事件、更新会话元数据、释放锁；journal 标记 completed
```

**失败恢复**：
- ⑤~⑧ 任一步失败：按 journal 逆序从 ③ 的备份恢复工作区文件与索引、恢复 DSH 日志、恢复 transcript、重启 sidecar 并 resume 原会话；返回错误。
- 若恢复也失败：保留 `operations/<opId>/` 并在错误中给出路径与人工恢复说明；不得静默成功。
- 回滚成功后保留 operations 备份（受 GC 策略管理），便于审计/人工恢复。
- 回滚锁：同一工作区同时只允许一个回滚操作；进程崩溃遗留的锁按时间戳过期接管。

---

## 6. 接口与前端改动

### 6.1 领域契约（`theia-ext/src/common/agent`）

- `EngineCapabilities.revert`：`DSH_CAPABILITIES.revert = true`
- `EngineCapabilities.fileReview`：保持现状或后续随 `agentChangedPaths` 展示能力再启用（本方案不强制）
- `AgentEngine.revert` 扩展：

```ts
revert?(
  sessionId: string,
  messageId: string,
  partIdOrOptions?: string | {
    restoreContext?: boolean;  // 默认 true
    restoreFiles?: boolean;    // 默认 true
  }
): Promise<RevertResult>
```

- 新增类型（可置于 `contracts` 或 `common/agent/domain.ts`）：

```ts
export interface RevertResult {
  ok: boolean;
  mode: { context: boolean; files: boolean };
  removedMessageIds: string[];
  restoredFiles: Array<{
    path: string;
    action: 'restored' | 'deleted' | 'recreated' | 'conflict-skipped';
    reason?: string;
  }>;
  warnings?: string[];
}
```

- `AgentEvent` 新增：

```ts
| {
    type: 'session.reverted';
    sessionId: string;
    messageId: string;
    removedMessageIds: string[];
    restoredFiles?: RevertResult['restoredFiles'];
  }
```

### 6.2 网关（`theia-ext/src/node/agent/gateway.ts`）

- `POST /agent/sessions/:id/revert`
  - 请求体：`{ messageId: string, partId?: string, restoreContext?: boolean, restoreFiles?: boolean }`
  - 成功：`200 { ok: true, result: RevertResult }`（保持 `ok` 字段兼容）
  - 错误：
    - `409 { error, code: 'E_ROLLBACK_ACTIVE_SESSIONS' }`（有其他活跃会话或目标会话 busy）
    - `404 / 400`：会话或消息不存在、非用户消息
    - `409 E_ROLLBACK_UNAVAILABLE`：无轮次记录/检查点（旧会话）、`partId` 不支持
    - `500 E_ROLLBACK_FAILED`：执行失败且已回退到原状态（附原因）
- 可选（后续）：`POST /agent/sessions/:id/revert/preview` 返回将恢复/删除/冲突的文件清单，供确认弹窗使用。

### 6.3 前端（`theia-ext/src/browser`）

- `useAgentChatClient.ts` / `useAgentExploreClient.ts`：
  - `capabilities.rollback: true`
  - SSE 处理新增 `session.reverted`：当 `event.sessionId === currentSessionRef.current` 时，从消息列表移除 `removedMessageIds` 对应条目；同步清理 part 累积缓存；刷新会话列表/更新时间。
  - `sendRollback`：成功后展示结果（恢复/删除/跳过文件数与冲突文件列表）；失败时展示后端错误信息（如「有其他会话正在执行」），保留输入框回填内容与历史不变。
- `AIPanel`：保持现有「回滚前将目标用户消息文本回填输入框」逻辑；`revertDisabled={busy}` 可保留，其他会话活跃由后端拒绝兜底。
- 编辑器/文件面板：回滚成功后通过现有文件变更/刷新机制（或事件）刷新已打开文件的磁盘内容视图。

---

## 7. 代码模块与改动清单

| 位置 | 改动 |
|---|---|
| `theia-ext/src/node/agent/rollback/dsh-session-log.ts`（新） | DSH 会话日志定位（按 header id 校验）、zstd 帧扫描/解码/重写、按 `startSeq` 截断、投影缓存清理 |
| `theia-ext/src/node/agent/rollback/workspace-checkpoint.ts`（新） | 受管目录扫描、CAS blob 管理、manifest 生成与 diff、SQLite/JSON 索引一致性快照、文件原子恢复 |
| `theia-ext/src/node/agent/rollback/vds-state.ts`（新） | 受影响 artifact 的版本快照/设计文档模型恢复；索引按 artifact 选择性替换（SQLite 与 JSON 两种后端） |
| `theia-ext/src/node/agent/rollback/revert-coordinator.ts`（新） | 前置校验、工作区锁、备份/journal、事务执行与失败恢复 |
| `theia-ext/src/node/agent/adapters/dsh.ts` | prompt 前创建检查点与轮次记录、prompt 结束补全 post/turn 信息；实现 `revert`；活跃会话检查辅助；`DSH_CAPABILITIES.revert = true` |
| `theia-ext/src/common/agent/engine.ts` / `domain.ts` | 扩展 `revert` 签名、`RevertResult`、`session.reverted` 事件 |
| `theia-ext/src/node/agent/service.ts` / `gateway.ts` | 透传选项与结果、错误码映射、活跃会话检查入口（全 adapter 会话） |
| `theia-ext/src/browser/dataforge/agent/useAgentChatClient.ts` / `useAgentExploreClient.ts` | `capabilities.rollback`、处理 `session.reverted`、展示回滚结果/错误 |
| `contracts`（可选） | 共享回滚结果类型或受管目录常量，避免前后端/插件口径漂移 |
| 测试 | 见第 8 节 |

> `dsh-agent` 插件进程无需新增回滚协调通道（已确认采用停/重启 sidecar 路线）。

---

## 8. 测试计划

### 8.1 单元测试

- **DSH 日志截断**：多帧 zstd 样例日志解码；按 `rollbackThroughSeq`（前一轮 `turn/end` / 首轮输入入队 splice 之前）截断，确保前缀不含待消费的 `agent/inbox/spliced` 用户输入；重编码后 header 必须为独立首帧、其余事件帧带 checksum，再次解码与原文一致；明文日志同理；未知 format version 拒绝；非法边界（缺少对应 turn/start、前缀存在未闭合 turn）拒绝。
- **路径定位**：与 DSH `projectKey`/`encodeSegment` 规则一致的会话目录定位；缺失时按 header id 扫描兜底。
- **检查点与 manifest**：新增/修改/删除文件的 pre/post diff 计算；CAS 去重；权限保留；符号链接/越界路径拒绝。
- **冲突判定**：命中 agent 改动文件正常恢复；用户手改导致 hash 不匹配 → conflict 跳过且磁盘内容不变；未涉及文件不变。
- **VDS 选择性恢复**：SQLite 与 JSON 两种后端下按受影响 artifact 恢复版本链/设计文档模型/索引行，未受影响 artifact 记录保持不变。
- **事务恢复**：各阶段注入失败，验证从 operations 备份恢复原状。
- **前置检查**：目标会话 busy、其他会话 busy/retrying、存在待处理 permission/question 时拒绝；全部 idle 时通过。

### 8.2 适配器测试（沿用现有 mock ACP 测试框架）

- prompt 开始时生成检查点并写 `turns.json`；结束时补全 `post.agentChangedPaths`、`dshTurn`、`startSeq`。
- `revert` 在双会话场景（另一会话 idle）成功；另一会话 busy 时返回 `E_ROLLBACK_ACTIVE_SESSIONS` 且不调用 `stop/close`。
- 验证调用顺序：`session/close` → `stop` → 文件/日志恢复 → `start` → `session/resume`。
- resume 失败时触发恢复流程并返回 `E_ROLLBACK_FAILED`，原 transcript/日志/文件保持。
- 旧消息/无检查点消息/非 user 消息/带 partId 的调用被正确拒绝。
- 成功后 `TranscriptStore` 精确删除 M 及之后消息并发出 `session.reverted` 事件。

### 8.3 集成与手动验证

- 真实 DSH（bundled Harness）端到端：
  1. 新建会话，第一轮只读；第二轮通过工具修改文档与 SQL；第三轮继续修改。
  2. 回滚到第二轮消息：验证时间线与文件恢复到第二轮发送前（第一轮内容保留），第三轮及第二轮改动消失；第二轮的模型上下文里不再包含被删轮次。
  3. 回滚后继续发送新消息：DSH 能正常 resume、轮次编号连续、工具调用正常、文件写入/提交门禁正常。
  4. 重开应用后历史与会话继续可用。
- 冲突场景：回滚前手动修改 agent 改过的文件 → 该文件跳过并在前端提示，其余文件正常恢复，用户手改内容保留。
- 活跃会话场景：另一会话正在执行/等待权限 → 回滚按钮操作被拒绝并提示，界面处于回滚前状态。
- 界面：回滚后输入框回填原文、时间线移除对应消息与后续回复、已打开编辑器内容刷新。

### 8.4 回归风险检查

- 不启用回滚的普通对话路径：检查点创建失败、zstd 库不可用、旧会话无记录等情况下不能阻塞正常 prompt。
- `TranscriptStore` 持久化 flush 与 SSE 事件顺序：确保事件发出前内存消息已裁剪。
- 多窗口/多会话同时操作：锁与活跃会话检查兜底。

---

## 9. 边界条件与已知风险

| 风险/边界 | 处理方式 |
|---|---|
| DSH 会话日志格式/路径随 Harness 升级变化 | 路径按记录+header id 校验并兼容扫描；版本号白名单校验（当前 v4）；未知结构直接拒绝并提示，不尝试猜测；随 Harness 版本维护适配测试 |
| zstd 帧重写兼容性 | 使用与 DSH 相同的 Node zlib zstd 能力与 checksum 帧格式，按帧结构扫描而非硬编码字节偏移；集成测试用真实 DSH resume 验证 |
| 停/重启 sidecar | D3 保证无活跃会话；其他空闲会话保留 `engineSessionId` 与日志，下次 prompt 自动 resume；回滚失败时恢复原状态并重启 |
| SQLite 索引在线快照一致性 | 只读连接在线备份并重试；失败降级为 `checkpointStatus: degraded`（仅上下文回滚），不产生半截索引 |
| 客户端手动编辑与回滚竞争 | 冲突判定不匹配即跳过并在结果中列出；回滚前整体备份 |
| 旧会话/旧消息无检查点 | 返回 `E_ROLLBACK_UNAVAILABLE`，不修改任何状态 |
| 磁盘占用 | CAS 去重；按保留策略 GC（会话删除清理 / 最大保留量与天数），仅清理无引用的 blob 与已删除会话的检查点 |
| 外部副作用 | 后端 API 写入/远端发布等不可回滚，属已知限制，文档与提示中说明 |
| 检查点耗时 | 只扫描受管目录；按文件 size/mtime 复用上次 hash；新内容块级去重；降低每轮开销 |

---

## 10. 实施顺序

1. **Phase 1：上下文回滚基础设施**
   - 领域类型/事件、`turns.json` 记录、DSH 日志定位与截断模块、备份/journal、adapter `revert`（先支持 `restoreFiles` 关闭）、TranscriptStore 截断、gateway 错误码、SSE 事件、前端能力与消息移除处理。
2. **Phase 2：文件检查点与恢复**
   - 每轮 pre/post manifest 与 CAS、冲突判定、文件恢复、`.vds` 选择性状态/索引恢复、`restoreFiles` 默认开启、前端结果提示。
3. **Phase 3：完善（待后续实施）**
   - `revert/preview` 与确认弹窗、GC/保留策略、撤销回滚、可观测日志与指标。

> 实施记录：Phase 1/2 已落地，新增 `theia-ext/src/node/agent/rollback/`（`dsh-session-log`、`workspace-checkpoint`、`vds-state`、`rollback-store`、`turn-checkpoints`、`revert-coordinator`），接入 `DshAdapter.prompt/revert/deleteSession`、网关错误码与 `session.reverted` SSE、前端 `capabilities.rollback` 与结果提示；单测见 `agent-rollback-session-log.test.ts`、`agent-rollback-workspace.test.ts`、`agent-rollback-coordinator.test.ts`、`agent-dsh-revert.test.ts`、`agent-revert-gateway.test.ts`。

---

## 11. 决策摘要（供评审记录）

1. 回滚默认**同时**处理对话上下文与文件变更。
2. 文件回滚**只恢复 agent 改动的文件**，当前内容与预期终态不一致的文件**冲突跳过**并提示，不覆盖用户手改。
3. 回滚前检查引擎下**所有会话**，存在任何活跃会话（busy/retrying/运行中/待权限或提问）直接拒绝，不执行任何修改。
4. 采用**停止并重启 DSH sidecar** 的执行方式（以前置检查为前提），不引入插件跨进程回滚协调协议；日志截断、文件恢复与备份保证可回退。
