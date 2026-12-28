# 项目管理 Git 代码管理规划

- 状态：**Phase 1 已实施**（2026-12-28 完成开发并通过类型检查 / lint / 单测；未做 UI 实机走查与打包验证）
- 范围：`theia-ext`（设置页 / 工作页 / 文件浏览器 / 本地控制端口后端）；不涉及 `dataforge-server` 后端改造（项目级字段为 Phase 2 扩展点）
- 一句话结论：一个共享远端 Git 仓库承载所有项目，每个项目对应分支 `project/{projectCode}`；每个项目目录是**该仓库的独立克隆**、检出自己的项目分支（分支树根即项目根）。由本地后端通过系统 `git` CLI 提供「进入项目自动就绪 + 状态可视 + 手动提交/推送/拉取 + 提交前检查」，智能体不直接执行 git 命令。

### 已确认决策（2026-12-28）

| 编号 | 决策 | 结论 |
|---|---|---|
| D1 | 仓库模型 | **单仓库**（一个共享远端仓库承载所有项目） |
| D2 | 分支策略 | **每个项目一个分支**：`project/{projectCode}` |
| D3 | 提交时机 | **手动提交**（不自动 commit / push） |
| D4 | `.vds/` 是否入库 | **保持忽略**（不影响本机回滚，见 §3.3） |
| D5 | HTTPS 凭据 | **系统 git credential helper**（Phase 1）；设置页令牌存系统钥匙串为后续增强 |
| D6 | 提交前检查强度 | **文件级拦截（密钥/大文件）+ 编译/校验仅提示** |
| D7 | 项目级 git 配置 | **Phase 2 再做**（首期全局一套配置） |
| D8 | 默认作者邮箱 | **`{username}@dataforge.local`** |

---

## 1. 现状盘点

### 1.1 已有能力

| 位置 | 现状 |
|---|---|
| 设置页（`views/settings/SettingsView.tsx`） | 已有「Git 仓库配置」分区：`gitRepoUrl`（HTTPS / SSH 地址，留空时提示本地初始化名为 `warehouse` 的仓库）、`gitSshKeyPath`（SSH 私钥路径）；存于 renderer `localStorage`（键 `dataforge_opencode_config`，见 `dataforge/config.ts`） |
| 工作区路径（`utils/projectWorkspace.ts`、`services/workspace-service.ts`） | 项目根 = `~/.dataforge/{backend_host}/{repoDir}/{projectCode}/`；`repoDir` 取 `gitRepoDirName`，否则由 `gitRepoUrl` 规范化（去协议/主机/`.git`，路径段以 `__` 连接），否则 `warehouse`。**只做 `mkdir`，没有任何 git 初始化/克隆** |
| 项目来源（`api/devProject.ts`） | 项目来自后端 `/api/development/project/*`（`id / projectCode / projectName / description / status` 等），无 git 字段 |
| 项目内容 | 项目根下 `docs/`、`ddl(s)/`、`sql/`、`sqls/`、`python/`、`spark-app/`、`flink-app/` 等产物 + `.vds/` 平台内部状态（版本快照、`index.db`、回滚存储等，见 `docs/dsh-rollback-plan.md`） |
| 代码写入 | 智能体通过受管工具（VDS / `code_scaffold` / docs 工具）写文件；DataForge profile 已禁用 `tool-fs` / `tool-bash`，**智能体没有 shell** |
| 本地后端通信 | `theia-ext/src/node/dataforge-backend-module.ts` 在 4097 端口提供带一次性 token（`X-DataForge-Token`）、Origin 校验的本地控制端口（现有 `/compile/*`、`/run/delivery-map`）；前端统一经 `services/control-client.ts` 调用 |
| 回滚能力 | `docs/dsh-rollback-plan.md` + `theia-ext/src/node/agent/rollback/`：数据在项目根 `.vds/rollback/`（blobs、turns.json、manifest）+ DSH 会话日志（`~/.dataforge/dsh-home/sessions/<projectKey(cwd)>/`）；是会话级文件检查点恢复，**不是 git 版本管理** |
| 提交调度 | 「提交调度」走代码区/分层/包名/编译校验门禁（`services/projectLayout.ts` 等），与 git 提交无关 |

### 1.2 缺口

- 无 `git init / clone / remote`：本地目录只是普通目录，代码没有任何版本历史；`gitRepoUrl` 实际未被使用。
- 无分支 / 变更 / 领先落后 / 冲突状态；无提交、推送、拉取、历史查看。
- 无凭据注入（SSH key）与远端鉴权失败处理；无提交前检查（密钥/大文件）。
- 无项目分支命名、每项目独立工作副本、并发互斥与冲突策略。

### 1.3 关键约束（设计必须遵守）

1. **配置在 renderer**：`gitRepoUrl / gitSshKeyPath` 存在浏览器 `localStorage`，后端进程读不到 → 前端调用 git 接口时携带上下文参数（只传路径/URL，不传密钥文件内容）。
2. **智能体无 shell**：git 操作集中在本地后端 `GitService`，不开放给智能体执行；受管写入 + 受管提交的边界不变。
3. **DSH 会话目录按 cwd 命名**：`~/.dataforge/dsh-home/sessions/<projectKey(cwd)>/`。**项目根路径不能变**（否则历史会话与依赖它的上下文回滚全部失联），这是下面目录布局的硬约束。
4. **与回滚正交**：DSH 回滚只恢复工作区文件，不改 git 历史；git 提交也不替代会话回滚。
5. **多后端环境隔离**：工作区按 `backend_host` 分目录，各环境下的项目仓库天然隔离。
6. **跨平台**：macOS arm64 + Windows x64（Electron 打包）；路径分隔符、引号、SSH 路径、换行符均需兼容。

---

## 2. 目标与非目标

### 2.1 目标

1. 进入项目即可用：按设置页仓库地址自动完成项目仓库初始化/克隆，**不丢失存量本地文件**，**不改项目根路径**。
2. 项目视角可见：当前分支（`project/{projectCode}`）、变更文件数、领先/落后提交数、远端同步状态。
3. 受控提交流程：变更检查、提交信息、作者、提交与推送均由用户触发并可见。
4. 安全的远端交互：SSH 私钥 / HTTPS credential 正确注入；无交互挂起、无凭据落盘、无命令注入。
5. 低耦合：不引入原生模块、不强依赖 Theia 自带 Git 扩展，不影响现有回滚与提交调度链路。

### 2.2 非目标（首期不做）

- 完整 Git 客户端：merge / rebase / cherry-pick / reset --hard / clean / force push / 子模块 / LFS / 标签管理。
- 跨项目分支合并（分支树根不同，无合并语义）；PR / MR 创建、自动建远端分支以外的建仓操作（Phase 3 视需要）。
- 多人实时协同、自动冲突解决；托管/修改远端仓库权限（由 Git 服务自身负责）。

---

## 3. 管理方式设计（核心）

### 3.1 仓库与工作副本模型

**单仓库 + 每项目独立分支 + 每项目独立克隆**：

```text
远端仓库（gitRepoUrl，例如 git@git.x.com:data/warehouse.git）
├── main                     # 默认分支，不承载项目代码（README/占位）
├── project/olist            # 项目 olist 的分支：树根 = olist 项目内容（docs/ sql/ spark-app/ ...）
└── project/sales_dw         # 项目 sales_dw 的分支：树根 = sales_dw 项目内容

本地：
~/.dataforge/{backend_host}/          # 按后端环境隔离（已有）
  {repoDir}/                          # 项目容器目录（gitRepoDirName / gitRepoUrl 规范化，默认 warehouse）
    olist/                            # ← 项目根 = 独立 git 仓库根，检出 project/olist
      .git/  .gitignore
      docs/  sql/  spark-app/  flink-app/  .vds/ ...
    sales_dw/                         # ← 另一个独立克隆，检出 project/sales_dw
      .git/  .gitignore
      docs/  sql/  ...
```

**为什么是「项目根 = 分支树根」且每项目独立克隆**：

1. **项目根路径不变**：仍为 `~/.dataforge/{host}/{repoDir}/{projectCode}/`，现有 `workspace-service`、文件浏览器、编译/调度路径规则全部复用；更重要的是 DSH 会话目录按 cwd 命名（约束 1.3-3），改路径会让历史会话与上下文回滚失效。
2. **分支真正隔离**：一个工作副本同一时刻只能检出一个分支；若多个项目共享 `{repoDir}` 一个克隆，切分支会改变/清空其他项目目录。每项目独立克隆后，各项目独占分支与工作区，拉取/提交互不影响。
3. **避免双层目录**：若每项目克隆完整仓库（分支含全部项目目录），项目根会变成 `{repoDir}/{projectCode}/{projectCode}/` 或必须改项目根规则，与第 1 条冲突。因此每个项目分支的树根直接是该项目内容。

**代价（明确接受）**：

- 各项目分支历史彼此独立、不能互相 merge；`main` 不作发布集成分支，只做仓库默认分支占位（团队如需汇总页/模板另设流程）。
- 每个项目目录各有一份 `.git` 对象库，磁盘占用高于共享克隆（换取隔离与路径稳定）。
- Git 托管平台上看不同分支像不同项目目录（`project/olist` 分支下只有 olist 的 `docs/`、`sql/` 等），属预期行为。

**不采用的方案**：每项目独立远端仓库（D1 已否）；共享主干 + 目录隔离（D2 已否）；单克隆多项目分支（切分支互相影响，不可行）。

分支命名：`project/{projectCode}`（`projectCode` 经 `safeSegment`；设置页可留分支前缀配置，默认 `project/`，首期不做）。

### 3.2 生命周期与状态机（ensure）

仓库 = 项目根 `~/.dataforge/{host}/{repoDir}/{projectCode}/`（现有 `resolveProjectWorkspace` 结果，不新增层级）。
状态：`not-initialized` / `initializing` / `no-remote` / `ready` / `unborn`（尚无提交）/ `branch-mismatch`（不在 `project/{code}` 分支）/ `detached` / `remote-mismatch`（origin 与设置不一致）/ `error`。

**进入项目时 `ensure` 流程**（在现有 `resolveProjectWorkspace` 之后异步执行，不阻塞进入页面）：

```text
读取设置（gitRepoUrl / gitSshKeyPath / repoDirName）+ projectCode → projectRoot
  ├─ projectRoot/.git 存在？
  │    是 → 校验 origin 与 gitRepoUrl 一致（不一致仅标 remote-mismatch，不自动改）
  │         → 校验当前分支是否 project/{code}（不一致仅标 branch-mismatch，不自动切）
  │         → 返回状态（不自动 fetch）
  └─ 否 → 项目根是否已有内容（除 .git 外的文件）？
       ├─ 否（新项目 / 新机器）：
       │     ├─ 配置了远端：
       │     │    ├─ ls-remote 检查 refs/heads/project/{code} 是否存在
       │     │    │    ├─ 存在 → git clone --single-branch --branch project/{code} <url> <projectRoot>
       │     │    │    │         → 成功 ready；克隆后确保 .gitignore 存在（缺失才补）
       │     │    │    └─ 不存在 → git init → remote add origin <url>
       │     │    │               → git switch --orphan project/{code}
       │     │    │               → 写基础 .gitignore → 初始提交（仅 .gitignore）
       │     │    │               → ready（首次推送由用户手动触发）
       │     │    └─ 远端不可达/鉴权失败/空仓库 → 回退 git init + remote add + orphan 分支 + 初始提交，
       │     │                                  状态带 error 提示（保留本地可用）
       │     └─ 未配置远端 → git init → orphan project/{code} → 基础 .gitignore → 初始提交；状态 no-remote
       └─ 是（存量目录，老用户已有文件）：
            → git init + remote add origin + git switch --orphan project/{code}
            → 补齐基础 .gitignore（不覆盖已有内容）→ 仅提交 .gitignore
            → 既有文件全部保持未跟踪，不动一行内容
            → 若远端已存在同分支：提示「远端已有同名分支，本地为独立初始化，请人工同步」，不自动拉取
```

- **唯一允许的自动提交**：初始化时创建只含 `.gitignore` 的初始提交（否则 orphan 分支是 unborn，无法建立 upstream/推送）；业务提交一律手动（D3）。
- 未配置远端：本地提交可用；推送/拉取入口提示去设置页配置。
- 不依赖远端默认分支（远端默认分支可能是 `main` 或空仓）；`project/{code}` 分支显式指定。
- 首次 `ls-remote` / clone 需要凭据：先校验 SSH 私钥文件存在；git 未安装或 < 2.30 → `error` + 安装指引；网络超时（ls-remote 15s、网络操作 60s、clone 最长 5min 且可取消）。
- 空目录先由现有 `resolveProjectWorkspace` 创建，`git clone` 允许克隆进空目录；`git init` 在已存在目录上执行。

### 3.3 提交边界、检查与 `.vds` 取舍

- **工作区即项目根**：整个仓库 = 当前项目，变更列表为全部非忽略变更；**用户可在面板中勾选要提交的文件**（默认全选），提交只纳入所选路径，未选中的变更保留在工作区保持未提交；不夹带操作前已暂存但未勾选的内容。
- **基础 `.gitignore`**（项目根；缺失项补齐，不覆盖用户已有内容）：
  `.vds/`、`sandbox/`、`target/`、`*.class`、`node_modules/`、`__pycache__/`、`*.pyc`、`.venv/`、`venv/`、`.idea/`、`*.iml`、`.DS_Store`、`Thumbs.db`、`*.log`、`*.tmp`
  文件浏览器中通过 `explorer/tree-visibility.ts` 隐藏 `.git` 目录（及 worktree/子模块下的 `.git` 文件）与 `.gitignore` 文件，避免纳入日常编辑视图；它们仍参与 git 操作与提交检查。
- **提交前检查**（不替代远端保护）：
  - 拦截：疑似密钥文件（`id_rsa*`、`*.pem`、`*.key`、`*.p12`、`.env*`）、超出阈值的大文件（默认 5MB，可配置）。
  - 警告：空提交信息；「尚未看到编译/校验证据」（首期仅提示，Phase 2 再评估联动）。
- **提交信息**：建议 `[<projectCode>] <摘要>`，可自动生成草稿、用户可改。
- **作者**：优先设置页 git 作者；否则登录用户（`realName || username`）+ `{username}@dataforge.local`；通过 `-c user.name=... -c user.email=...` 传入，不污染全局 git config。
- **手动提交 / 推送**（D3）；不自动 commit（初始化提交除外）、不自动 push。
- **不提供** force push / `reset --hard` / `clean` / 强制 checkout / 整项目丢弃改动；单文件还原（Phase 2）需二次确认。

#### 忽略 `.vds/` 与对话回滚的关系（已核实）

| 问题 | 结论 |
|---|---|
| 忽略 `.vds/` 会不会删/影响回滚数据？ | **不会**。`.gitignore` 只阻止提交；`.vds/rollback/`（`turns.json`、检查点 `manifest.json`、CAS `blobs/`）仍在项目根磁盘上，回滚读写不受影响 |
| 本机回滚依赖哪些数据？ | ① 项目根 `.vds/rollback/` 的检查点与轮次映射；② DSH 会话日志 `~/.dataforge/dsh-home/sessions/<projectKey(cwd)>/`；③ 消息记录。后两者在 `~/.dataforge` 下，本来就不在 `.vds`、也不在 git 中 |
| 换机 / 重新 clone 后还能回滚旧对话吗？ | **不能，且与 `.vds` 是否入库无关**：DSH 会话日志与消息记录都在本机 `~/.dataforge` 下、不随仓库走；即使把 `.vds/rollback` 提交进 git，也没有对话上下文可回滚 |
| 忽略 `.vds/` 的实际影响 | 新机器 clone 后没有平台内部状态（`.vds/versions` 版本快照、`index.db` 索引、回滚检查点）；这些会在本机使用中重新生成；文档/代码产物（`docs/`、`sql/` 等）完整在仓库中 |
| 为什么不把 `.vds/` 入 git？ | 含二进制 SQLite `index.db`、sessions/queue/events 等本机运行状态，跨机合并会冲突；回滚本身依赖本机 DSH 会话日志，入库也不产生跨机回滚收益 |
| 需要坚持的实现纪律 | 平台不执行 `git clean`、`git reset --hard`、强制 checkout 等会删改未跟踪文件的操作（见 §3.4），`.vds/` 与未跟踪文件因此始终安全 |

> 结论：**保持 `.vds/` 忽略**，不影响本机对话回滚（含文件变更回滚）。

### 3.4 同步策略

| 动作 | 规则 |
|---|---|
| 状态刷新 | 进入项目 / 操作完成后 `status`（项目根）；文件变化时防抖刷新（500ms~1s）；只读本地，不联网 |
| 拉取（pull） | 仅在工作区干净时允许；`git pull --ff-only origin project/{code}` 快进。有未提交改动 → 拒绝并提示先提交；本地与远端分叉 → 不自动 merge/rebase，提示人工处理；冲突 → 中止并列出冲突文件 |
| 推送（push） | `git push -u origin HEAD:project/{code}`（首次建 upstream）；被拒绝（远端有新提交）→ 提示先拉取，不自动 force |
| 默认不自动 fetch | 网络操作只在用户显式动作（或 Phase 2 可选开启「进入项目检查远端」）时发起，带超时（本地 15s / 网络 60s / clone 5min 可取消） |
| 并发 | 同一项目仓库的操作串行互斥；每项目独立仓库，不同项目天然互不影响；遇到外部进程 `index.lock` 冲突 → 提示重试；操作中 UI 禁用按钮 |
| 分支/远端不一致 | 不自动切分支、不自动改 origin；`branch-mismatch` / `remote-mismatch` 只提示，用户确认后提供「切回项目分支」/「更新 origin」修复动作（Phase 2） |
| 破坏性保护 | 禁用 `clean`、`reset --hard`、强制 checkout、force push；仅允许显式文件级还原（Phase 2，二次确认） |

### 3.5 凭据与连接安全

- **SSH**：设置页 `gitSshKeyPath` → 传给 git 子进程（`GIT_SSH_COMMAND` / `-c core.sshCommand`，按平台处理引号与路径空格）；`-o IdentitiesOnly=yes`；首次连接 `StrictHostKeyChecking=accept-new`。使用前校验文件存在；POSIX 下权限过宽给出提醒（不强制改权限）。
- **HTTPS**：不落盘明文。首期复用系统 git credential helper（与设置页现有提示一致）；后续可在设置页加「访问令牌」，存系统钥匙串（项目已有 keytar 打包链路），经 `GIT_ASKPASS` 临时注入；绝不把 token 拼进 remote URL 或 `.git/config`。
- **子进程**：`GIT_TERMINAL_PROMPT=0`，标准输入关闭，避免交互挂起；`-c protocol.ext.allow=never -c protocol.file.allow=never` 禁危险协议；remote URL 只接受 `https://`、`http://`、`ssh://`、`git@host:path`；超时与输出上限；参数数组传递，不经 shell。
- **路径安全**：所有 `projectRoot` 必须位于 `~/.dataforge` 之下（规范化后校验）；`projectCode` 走现有 `safeSegment`；`hash` 参数校验为合法 SHA（`^[0-9a-f]{7,40}$`）、`path` 校验为仓库内相对路径；路由不接受任意 git 参数，只接受预定义动作。
- **日志**：记录动作、项目、分支、commit hash、结果；不记录凭据内容。

### 3.6 配置层级

| 层级 | 内容 | 存储 |
|---|---|---|
| 全局（Phase 1） | `gitRepoUrl`（共享远端仓库地址）、`gitSshKeyPath`、`gitRepoDirName`（项目容器目录名）、作者 | 设置页（现有 localStorage 配置，扩展字段） |
| 全局（Phase 2 增补） | 「进入项目检查远端」开关 | 同上 |
| 项目级（Phase 2，预留） | `repoUrl / branch / gitEnabled` 覆盖 | 优先 `dataforge-server` 项目扩展字段（多机共享）；本地兜底 `{repoDir}/.dataforge/git-projects.json`（不入库） |

- 设置页文案同步更新：原「留空时在本地初始化名为 warehouse 的仓库」→「配置为所有项目共享的代码仓库，每个项目使用 `project/{项目编码}` 分支；留空时仅本地初始化、无远端」。
- 分支前缀默认 `project/`，首期固定；如团队有命名要求，留设置项扩展。

### 3.7 权限与审计

- 客户端门禁不能阻止命令行操作，**真正的权限与分支保护在远端 Git 服务**：建议仓库侧对 `main` 与 `project/*` 启用保护（禁止直接推送/要求 MR），平台端只控制 UI 可见性与操作入口（沿用登录用户 + 项目访问权限）。
- 提交作者取平台登录用户；后续可把 git 操作摘要接入平台审计/本地操作日志。
- 删除项目仍只删后端记录（现有行为），**不删远端分支**、不自动删本地目录；UI 提示需人工清理。

---

## 4. 交互入口

1. **工作页顶部 header**（`shell-chrome.ts` 注入的 `.df-workspace-header`，项目名/编码旁）：`project/xxx` 分支徽标 + `↑n ↓m` + `● 变更数`，点击打开「版本管理」面板；未初始化 / 无远端显示引导态。
2. **版本管理面板**（模态/抽屉，复用现有 `.df-modal` 样式）：
   - 顶部：分支（`project/{code}`）、远端、同步状态；按钮：刷新、拉取、推送。
   - 变更列表：每行**复选框（默认全选）** + 状态徽标（M/A/D/R/?）、路径、单文件文本 diff；支持全选/清空、按状态筛选；点击文件查看「工作区 vs HEAD」diff。
   - 提交区：提交信息（预填建议）、「仅提交」/「提交并推送」（未勾选任何文件时禁用）。
   - 历史区：最近提交列表（hash、时间、作者、提交信息）；点击某条进入「提交详情」，可在历史列表中勾选两个提交做对比（默认与父提交比）。
3. **提交确认弹窗**（点击「仅提交 / 提交并推送」后弹出）：
   - 「将提交的 N 个文件」清单（可在此再次勾选/取消勾选，点击文件名可查看 diff）；未选中的文件保留在工作区、继续显示为未提交。
   - 提交信息输入（预填建议，可修改）；作者展示（可覆盖，Phase 1 只读）。
   - 提交前检查结果：拦截项（疑似密钥/大文件）阻止提交并高亮对应文件；警告项（空信息/缺编译校验证据）仅提示。
   - 「确认提交」/「确认并推送」/「取消」；成功后可选择继续推送（若上方按钮为「仅提交」）。
   - 只提交所选文件：不夹带未选中的变更，也不夹带操作前用户已暂存但未勾选的内容。
4. **提交详情与变更对比**：
   - **单提交对比（默认）**：选中一次提交 → 与其父提交对比（根提交对比空树）；展示提交元信息（hash、作者、时间、信息）、变更文件列表（状态 A/M/D/R、+/- 行数）与单文件 diff。
   - **任意两提交对比**：在历史列表勾选两个提交（或选择 base / target）→ 文件变更列表与 diff（`git diff <base> <target>`）。
   - **与当前工作区对比**：把「工作区（未提交改动）」作为对比一极（如与 HEAD 对比即查看全部未提交变更）；提交确认弹窗中的 diff 与此共用同一渲染组件。
   - 限制：二进制文件提示「不支持文本对比」；超长 diff 截断并提示；大提交懒加载（先出文件列表与统计，点文件再取 diff）；重命名检测开启（R 状态同时展示旧路径 → 新路径）。
5. **设置页 Git 分区补充**：`测试连接`（`ls-remote` 验证地址/私钥与仓库可达）、作者；现有两项提示按 §3.6 更新。
6. **项目列表卡片（Phase 2）**：分支、最近提交时间、未提交标记（只读 `.git/HEAD` 与本地记录，不跑全量 `status`）。
7. **文件树右键（Phase 2）**：查看历史、还原此文件到最近提交。
8. **错误提示**：统一「原因 + 下一步」（未安装 git → 安装指引；SSH 失败 → 检查私钥路径/权限；无凭据 → 配置 credential / 改用 SSH；分支不一致 → 人工确认修复）。

---

## 5. 技术架构

### 5.1 分层

| 层 | 新增/修改 | 职责 |
|---|---|---|
| 后端 `theia-ext/src/node/git/git-runner.ts` | 新增 | `execFile('git', args)` 封装：环境清洗（`GIT_TERMINAL_PROMPT=0` 等）、超时、输出上限、错误归一、git 可用性/版本检测 |
| 后端 `theia-ext/src/node/git/git-service.ts` | 新增 | 领域操作：`ensureProjectRepo / status / commit / push / pull / log / commitDetail / diff / init / testConnection`；按项目根互斥锁；状态缓存与事件 |
| 后端 `theia-ext/src/node/git/git-routes.ts` | 新增 | 挂到本地控制端口（沿用 4097 + `X-DataForge-Token` + Origin 校验 + JSON 限制），提供 `/git/*` 动作 |
| 共享类型 `theia-ext/src/common/git-types.ts` | 新增 | 请求/响应、`GitStatus / GitChange / GitCommitSummary` |
| 前端 `theia-ext/src/browser/dataforge/git/` | 新增 | REST client（`controlFetch`）、状态 hook、操作编排 |
| 工作页 header / 版本管理面板 | 新增组件 + 修改 `shell-chrome.ts` | 状态徽标、面板交互 |
| 设置页 `SettingsView.tsx` | 扩展 | Git 分区新增字段 + 测试连接 |
| `workspace-service.ts` / `page-navigator.ts` | 修改 | 进入项目后触发 `ensure` 与状态刷新；切换项目清空 git 状态 |
| `file-browser-widget.tsx` | 修改（订阅） | 文件树刷新/操作后重拉状态 |

**为什么用系统 `git` CLI 而不是 simple-git / nodegit**：与用户本机 git 配置、credential helper、SSH 行为完全一致；不引入原生模块（避开跨平台 `.node` 打包链路）；`child_process.execFile` 数组传参可控、防注入；`simple-git` 本质也是 CLI 封装，直接手写更少依赖、更易做超时与环境隔离。

**为什么不用共享克隆 + worktree / sparse-checkout**：worktree 工作区根必须是仓库根，无法让 `{repoDir}/{projectCode}` 直接作为工作树根；sparse-checkout 也保留原路径层级，会产生双层目录或改变项目根（违反 1.3-3）。每项目独立克隆是同时满足「路径不变 + 分支隔离 + 现有代码零迁移」的最简方案。

### 5.2 接口草案（本地控制端口，JSON）

| 动作 | 请求要点 | 返回 |
|---|---|---|
| `POST /git/ensure` | `{ projectRoot, projectCode, repoUrl, sshKeyPath, branchPrefix? }` | 仓库状态 + 是否新初始化/克隆 + 提示 |
| `POST /git/status` | `{ projectRoot, projectCode }` | `GitStatus` |
| `POST /git/pull` | `{ projectRoot, projectCode, sshKeyPath }` | `{ ok, updated, conflicts?, message }` |
| `POST /git/commit` | `{ projectRoot, projectCode, message, files?, push?, author? }` | `{ hash, pushed, warnings }`；`files` 为相对项目根的路径数组，缺省=全部变更；后端用临时 index（`GIT_INDEX_FILE`）按所选路径构建提交，不改动/不夹带原有暂存内容，未选文件留在工作区 |
| `POST /git/push` | `{ projectRoot, projectCode, sshKeyPath }` | `{ ok, rejected?, message }` |
| `POST /git/log` | `{ projectRoot, limit? }` | 提交列表（hash、parents、作者、时间、信息） |
| `POST /git/commit-detail` | `{ projectRoot, hash, base? }` | 提交元信息 + 变更文件列表（状态 A/M/D/R、additions/deletions、重命名旧路径）；`base` 缺省为父提交（根提交为空树），可传另一提交 hash 做两提交对比 |
| `POST /git/diff` | `{ projectRoot, from?, to?, path? }` | 文本 diff（上限截断）；`from` 默认 `HEAD`、`to` 默认工作区（`WORKTREE`），两端均可为提交 hash 或 `WORKTREE`，用于单文件/两提交/与工作区对比；二进制返回 `binary: true` |
| `POST /git/test-connection` | `{ repoUrl, sshKeyPath, branch? }` | `ls-remote` 结果（可检查分支是否存在） |

`GitStatus` 示例：

```json
{
  "state": "ready",
  "branch": "project/olist",
  "upstream": "origin/project/olist",
  "ahead": 1,
  "behind": 0,
  "changes": [{ "path": "sql/hive/olist_dwd/dwd_olist_order_detail_d.sql", "status": "M", "staged": false }],
  "conflicts": [],
  "operation": null,
  "lastCheckedAt": "2026-12-28T03:50:00.000Z"
}
```

### 5.3 配置传递与校验

- 前端每次调用携带 `gitContext`（`repoUrl / sshKeyPath / projectCode / repoDirName`）；后端据此计算 `projectRoot`（复用现有 `projectWorkspace` 规则），**不信任调用方直接给的任意目录**（同时校验结果仍在 `~/.dataforge` 下）。
- 后端不持久化仓库地址与私钥路径（除本地操作日志外），不缓存凭据。
- 前后端类型放 `common/git-types.ts`，路由实现复用现有 `dataforge-backend-module.ts` 的路由风格与访问控制。

---

## 6. 与其他能力的关系

| 能力 | 关系与约定 |
|---|---|
| DSH 会话回滚（`docs/dsh-rollback-plan.md`） | 正交：回滚只恢复工作区文件，**不执行 git reset/revert**；回滚完成后刷新 git 状态。已提交的内容不会被回滚自动撤回；忽略 `.vds/` 不影响回滚（详见 §3.3） |
| 智能体 | 不开放写 git 命令，保持「受管工具写文件」边界；Phase 3 可提供只读工具（`git_status / git_diff / git_log`）；提交信息可由智能体草拟、用户确认后才提交 |
| 提交调度（DolphinScheduler） | 保持独立：git 提交不触发调度校验，调度门禁不强制要求 git 干净。Phase 3 在提交调度前对未提交改动给出提示 |
| 文件浏览器 / 编辑器 | 文件增删改后防抖刷新 git 状态；Phase 2 右键「查看历史 / 还原此文件」 |
| 项目创建 / 删除 | 进入项目时统一初始化项目分支；创建项目不自动在远端建分支（首次推送时建立）；删除项目不动 git 历史，不自动删本地目录与远端分支 |
| 编译（`/compile/*`） | 无直接耦合；Phase 2 可把最近编译结果作为提交前提示 |

---

## 7. 分阶段路线

### Phase 1：基础可用（首期开发范围）

- `git-runner` + `git-service` + `/git/*` 路由（ensure/status/pull/commit/push/log/diff/test-connection）+ 互斥锁。
- 进入项目自动 `ensure`：每项目独立克隆（`--single-branch --branch project/{code}`）、新建项目 orphan 分支 + 初始提交、存量目录降级（init + 不动文件）、远端分支存在性检测、分支/远端一致性告警。
- 基础 `.gitignore` 模板；提交前密钥/大文件拦截。
- 工作页 header 状态徽标 + 版本管理面板（变更列表勾选文件、提交确认弹窗、提交并推送、拉取、历史、工作区 diff、**提交详情与变更对比：单提交 vs 父提交、两提交对比、与工作区对比**）。
- 设置页 Git 分区补「测试连接」；凭据注入（SSH；HTTPS 走系统 credential helper）。
- 验收：新机器配置同一仓库后进入项目能 clone 到 `project/{code}` 分支；两个项目互不影响（可分别在不同分支提交/拉取）；存量目录不丢文件；分支/远端不一致有提示且不自动改；冲突/分叉明确提示且不破坏工作区；macOS 与 Windows 均可用。

### Phase 2：协作增强

- 项目级 `repoUrl / branch` 覆盖（后端字段 + 本地兜底）；「进入项目检查远端」选项；项目列表卡片状态。
- 分支/远端不一致的修复动作（切回项目分支、更新 origin）；历史增强（查看提交涉及文件、单文件还原，二次确认）；操作日志/审计。
- 提交前检查增强：大文件阈值、密钥规则可配置；与编译/校验结果联动提示。
- 每项目独立仓库模式评估（如团队后续改变 D1 再实施）。

### Phase 3：生态联动（按需）

- 智能体只读 git 工具与提交信息草拟；提交调度前未提交提醒；MR/PR 创建（对接公司 GitLab/Gitee API，目标分支 `project/{code}`）；令牌存钥匙串。

---

## 8. 测试要点

- 单测：git 参数与环境构造（SSH key 引号、禁用协议、超时、orphan 流程）、`porcelain` 状态解析（重命名/冲突/untracked/中文路径）、`.gitignore` 合并、敏感/大文件检查、部分提交的临时 index 构建（仅所选文件、未选保留工作区、不夹带原暂存区）、提交详情/diff 解析（根提交、重命名、二进制、截断）与 hash/path 参数校验。
- 集成（临时目录自建裸远端 + 真实 git）：
  - 远端无 `project/{code}` 分支 → init + orphan + 初始提交 + 手动 push 建远端分支；
  - 远端已有分支 → `clone --single-branch --branch`；
  - 两个项目同时存在、分别检出各自分支、互不影响；
  - 空仓库 / 远端默认分支非 main / 存量非 git 目录 / 远端已有同名分支但本地为存量目录；
  - `pull --ff-only`、分叉拒绝、冲突列表、`index.lock` 并发；`.vds/` 不被提交也不被任何 git 操作删除。
- 手工清单：未安装 git、未配置远端、SSH 失败、HTTPS 无凭据、断网、大分支首次 clone。

## 9. 风险与缓解

| 风险 | 影响 | 缓解 |
|---|---|---|
| 各项目分支树根不同、不能互相合并 | 无法用一个分支汇总全部项目 | 明确 `main` 仅占位；需要汇总/发布时另设流程或改 D1；首期不做合并语义 |
| Git 平台按分支浏览像"不同项目" | 团队认知差异 | 文档 + 设置页文案说明"一仓库一分支一项目"；分支命名统一 `project/{code}` |
| 每项目独立对象库占磁盘 | 磁盘占用 | 使用 `--single-branch` 限制拉取范围；可接受现状，后续再评估共享对象（`--reference`） |
| 存量非 git 目录首次初始化 | 误覆盖本地文件 | 只 `init + remote add + orphan + 仅提交 .gitignore`，绝不自动 checkout/拉取；同步由用户确认 |
| 凭据泄露 / 误提交密钥 | 安全事故 | 不落盘明文；提交前密钥文件拦截；子进程禁交互与危险协议；日志脱敏；不执行会删未跟踪文件的 git 操作 |
| 远端服务差异（GitLab/Gitee/自建） | 鉴权/分支保护差异 | 以标准 git 协议为准；不依赖默认分支；测试连接暴露具体 stderr |

---

## 10. 决策状态

| 编号 | 决策 | 状态 | 结论 |
|---|---|---|---|
| D1 | 仓库模型 | **已确认** | 单仓库 |
| D2 | 分支策略 | **已确认** | 每个项目一个分支 `project/{projectCode}`（落地为每项目独立克隆，分支树根 = 项目根，见 §3.1） |
| D3 | 提交时机 | **已确认** | 手动提交/推送；唯一自动提交是初始化仅含 `.gitignore` 的初始提交 |
| D4 | `.vds/` 是否入库 | **已确认** | **保持忽略**：已核实不影响本机对话回滚（§3.3），且入库无跨机回滚收益、会引入 SQLite/sessions 冲突 |
| D5 | HTTPS 凭据 | **已确认** | Phase 1 复用系统 git credential helper（不做 token 输入）；设置页访问令牌存系统钥匙串为后续增强（Phase 3），不把 token 写入仓库或 remote URL |
| D6 | 提交前检查强度 | **已确认** | 文件级拦截：疑似密钥文件 + 大文件（默认 5MB，可配置）；编译/校验证据仅提示、不阻断提交 |
| D7 | 项目级 git 配置 | **已确认** | Phase 2 再做（后端项目字段优先 + 本地兜底）；Phase 1 只有全局配置 |
| D8 | 默认作者邮箱 | **已确认** | 未配置作者时用 `{username}@dataforge.local`；设置页可覆盖作者名/邮箱 |

---

## 11. Phase 1 实施记录（2026-12-28）

### 代码落位

| 模块 | 文件 |
|---|---|
| 共享契约 | `theia-ext/src/common/git-types.ts` |
| 后端 | `theia-ext/src/node/git/git-runner.ts`、`git-service.ts`、`git-routes.ts`；`dataforge-backend-module.ts` 挂载 `/git/*` |
| 前端数据层 | `theia-ext/src/browser/dataforge/git/git-client.ts`、`git-context.ts`、`git-format.ts`、`git-store.ts`、`use-git-store.ts`、`panel-mount.tsx` |
| 前端 UI | `theia-ext/src/browser/dataforge/views/git/GitPanel.tsx`、`GitPanelHost.tsx`、`GitCommitDialog.tsx`、`GitCommitDetailView.tsx`、`GitDiffView.tsx`、`GitPanel.css` |
| 集成与设置 | `shell-chrome.ts`（header 徽标）、`dataforge-service.ts`、`page-navigator.ts`、`SettingsView.tsx`（作者/测试连接/文案）、`types/agent-backend.ts`（`gitAuthorName`/`gitAuthorEmail`）、`style/dataforge.css` |
| 测试 | `theia-ext/test/git-runner.test.ts`、`git-service.test.ts`、`git-routes.test.ts`、`git-frontend-format.test.ts` |

### 实施中的实现约定（与规划细化的点）

- `git commit` 使用临时 index（`GIT_INDEX_FILE`）按所选文件构建提交；提交后对本次 pathspec 执行 `git reset -q HEAD -- <paths>` 同步真实 index（已提交文件不再显示为已暂存，其他暂存内容不受影响）。
- `push` / `pull` 在当前分支与 `project/{projectCode}` 不一致时直接拒绝并提示先切回项目分支。
- `ensure` 克隆既有分支后，`.gitignore` 仅在缺失时补写且不自动提交（会以未跟踪状态出现在变更列表，由用户手动提交）。
- 根提交（无父提交）的提交详情：前端与 git 空树 hash（`4b825dc…`）对比展示文件级 diff。
- 提交确认弹窗内重做一次提交前检查（`/git/check`），拦截项会阻止确认。
- 初始 ensure 的初始提交作者取设置页作者或 `DataForge <dataforge@local>`（此时未带登录用户）；业务提交由面板用 `useAuth()` 用户 + D8 规则解析作者。

### 验证结果

- `npx tsc -b --pretty false`（theia-ext）：0 错误；`node scripts/run-npm.mjs run build --prefix theia-ext` 成功。
- `npm run lint`：0 error（36 个既有 warning，本次新增/修改文件无 warning）。
- Git 相关单测/集成测试 58/58 通过（runner/service/routes/前端纯函数）。
- theia-ext 全量测试 827 项：826 通过，1 项失败为既有无关用例（`publish-history-model` →「资源类型清单」期望包含 `CleaningVersion`，相关文件本次未改动）。
- 尚未进行：浏览器/Electron 内实际界面走查、打包安装包验证（Phase 1 后续验收项）。
