# DataForge 开发助手（Theia 版）

面向数据仓库开发者的桌面工作台：把 **需求文档 → 数仓设计 → 代码开发 → 编译 → 调度提交 → 任务诊断 → 数据分析** 串成一条链，AI 能力由 DeepSeek Harness（dsh）sidecar 提供；开发助手与数据探索走后端归一化 Agent 网关（4098），诊断与本体建模仍走 opencode v2 兼容桥（4096）。

技术底座是 [Eclipse Theia](https://theia-ide.org/) 1.77 + Electron 44，界面与交互对齐 VS Code。

---

## 1. 这是什么

| 组成 | 位置 | 说明 |
|---|---|---|
| Theia 扩展（产品主体） | `theia-ext/` | `@dataforge/dev-assistant`：登录门禁、活动栏、各业务模块、dsh 控制端口、Maven 编译服务 |
| 桌面端应用 | `electron-app/` | Theia electron target，打包成 dmg / zip |
| 浏览器端应用 | `browser-app/` | 同一套扩展跑在浏览器里，用于快速验证 UI |
| dsh-agent（智能体运行时） | `dsh-agent/` | docs/code/analyze 九个 DSH 插件、VDS、本体网关、协议编译、需求模型与测试；构建后产物在 `resources/dsh-plugins/` |
| 本地 sidecar | `scripts/dsh` | dsh 启动 wrapper（打包后落到 `Resources/binaries/dsh`）+ 协议桥，监听 `127.0.0.1:4096` |
| 业务后端 | 外部 | `dataforge-server`（默认 `http://localhost:8082`，JWT 鉴权），本仓库不含 |

Theia 应用只做「壳 + 业务 UI + 本地能力（进程、文件、编译）」，所有业务数据都来自 `dataforge-server`。

---

## 2. 功能一览

左侧 48px 图标栏的 11 个一级入口：

| 入口 | 主要能力 |
|---|---|
| 开发助手 | dsh 对话：会话/工具调用时间线、命令模板折叠、代码块操作 |
| 数据探索 | 自然语言对话 + 库表浏览、SQL 编辑器（Monaco）、表详情（每个会话独立工作目录） |
| 指标管理 | 指标定义与口径（`/api/metadata/indicators`） |
| 数据集成 | 集成任务列表、运行日志、明细抽屉 |
| 知识库 | 文档增删改查与检索 |
| 文件浏览器 | 真实磁盘目录树、IDEA 风格包名折叠、原地重命名、拖拽移动/复制、包改名联动 package/import；`.md` 打开为文档视图，效果预览 / 编辑（⌘S 保存、⌘⇧V 切换）同一标签内切换 |
| 调度管理 | 任务提交 / 回滚 / 诊断、DAG 画布、批量提交到 DolphinScheduler |
| 数据血缘 | 表级/字段级血缘图谱（Marquez） |
| 资产管理 | 资产概况、成本、质量规则覆盖、表详情（与数据探索共用组件） |
| 系统管理 | 用户 / 角色 / 租户 / 项目权限 / 审计 |
| 设置 | 模型与 provider、后端地址、Marquez、调度环境等配置 |

另外几个不在图标栏但已实现的能力：

- **登录门禁**：全屏覆盖层（`df-login-overlay`），账号密码走 `dataforge-server`；只持久化「主机 + 用户名」，**不落盘密码**。
- **本地编译**：`theia-ext/src/node/compile-service.ts`，按 Maven 模块整体编译 Java/Scala，产出 thin / fat jar，支持多入口一次打包。
- **语言支持**：全部用 Open VSX 上的标准 VS Code 扩展，不写自研 LSP 扩展 —— Java 用 `redhat.java`（自带 JDT.LS）、Python 用 `ms-pyright.pyright`（自带 server + typeshed）、Scala 用 `scalameta.metals`（语义）+ `scala-lang.scala`（语法，由 Metals 的 extensionPack 自动带入）。Metals 自带的两个活动栏视图容器（`metals-explorer` / `metals-find-in-files`）会在启动时从活动栏移除，见 `dataforge/shell/activity-views.ts`。
- **dsh 控制面**：后端在 `127.0.0.1:4097` 暴露本地 HTTP 控制端口，带一次性 token 与 Origin 校验。

---

## 3. 目录结构

```
dataforge-new/
├── theia-ext/                  # Theia 扩展（前端 UI + Node 侧服务）
│   ├── src/browser/            # 活动栏、各 widget、views/、api/、样式
│   ├── src/node/               # dsh 进程管理 + 协议桥、Maven 编译、AgentKit 物化
│   ├── src/electron-main/      # Electron 主进程补丁（发送守卫、插件目录）
│   └── test/                   # node:test 单测（esbuild 打包后跑）
├── electron-app/               # 桌面端 Theia 应用 + electron-builder 配置
│   ├── plugins/                # 下载的 VS Code 扩展（gitignore）
│   └── resources/binaries/     # dsh 启动 wrapper（打包产物）
├── browser-app/                # 浏览器端 Theia 应用
├── dsh-agent/                  # 智能体领域库、9 个 DSH 插件与 vitest 测试
├── resources/                  # 本地构建产物（dsh-plugins/：9 个 DSH 插件，不入库）
├── scripts/                    # start-electron.sh / start.sh / 构建与物化脚本
├── build/                      # 应用图标（icns / ico / png）
└── assets/task-icons/          # 调度画布的任务类型图标
```

---

## 4. 环境要求

| 依赖 | 版本 / 说明 |
|---|---|
| Node.js | **22.x**（Theia 1.77 构建链在 26 上不稳定）。脚本会优先用 `~/.local/node22/bin`，可用 `DATAFORGE_NODE22_BIN` 覆盖 |
| npm | 随 Node 22；工作区模式安装必须加 `--legacy-peer-deps` |
| JDK | **17**（JDT.LS 与 Maven 编译都要），`JAVA_HOME` 或 `DATAFORGE_JDK17_HOME` 指向它 |
| Apache Maven | 3.9.x。放在 `~/.dataforge/toolchain/apache-maven-*`、设 `MAVEN_HOME`，或用 PATH 里的 `mvn` |
| dataforge-server | 默认监听 8082，本地 mvn 起时常用 8083；两个端口都会被自动探测 |
| DeepSeek Harness | 已安装的 dsh 0.2.x（dmg 挂载或 PATH），见下文 |
| 网络 | Metals 首次激活要从 Maven 仓库下载服务端；Java/Python 插件本身自带服务端，离线可用 |

---

## 5. 快速开始

```bash
# 1) 安装依赖（工作区：theia-ext / browser-app / electron-app）
npm install --legacy-peer-deps

# 2) 下载 VS Code 语言插件（Java / Python / Scala），落到 electron-app/plugins/
npm run download:plugins --prefix electron-app

# 3) 准备 dsh（三选一）
#    a. 挂载 DeepSeek Harness dmg，scripts/dsh wrapper 会自动查找 /Volumes/DeepSeek Harness*
#    b. 设置 DATAFORGE_DSH_APP 指向 ".../DeepSeek Harness.app/Contents"
#    c. 设置 DATAFORGE_DSH_BIN 指向 dsh 可执行文件或 packaged cli.js（配合 DATAFORGE_DSH_APP）

# 4) 启动 dataforge-server（8082 或 8083），然后在登录页填后端地址与账号

# 5) 一条命令构建 + 启动桌面端
npm run start
```

`npm run start` 实际执行 `scripts/start-electron.sh`：选 Node 22 → 设 JDK17/JAVA_HOME → `npm run build` → 校验产物 → 缺插件时自动下载 → 启动 Electron 窗口。

浏览器版（调试 UI 更快）：

```bash
npm run build:web      # theia-ext + browser-app
npm run start:web      # http://127.0.0.1:3100
```

启动后如果提示「未探测到 dataforge-server」，说明 8082/8083 都没起来，业务模块会是空态——先把后端拉起来即可。

### 对话链路

```
开发助手 / 数据探索（领域视图模型，组件层不感知引擎）
        │  REST + SSE  · 127.0.0.1:4098（/agent/engine|sessions|events）
        ▼
theia-ext/src/node/agent/      ← AgentService（会话/切换/回滚）+ AgentGateway
        ├── DshAdapter      ── ACP stdio JSON-RPC ──► dsh --profile dataforge
        └── OpencodeAdapter ── REST + SSE ─────────► opencode serve
```

```
诊断 / 本体建模（仍用 @opencode-ai/sdk 作协议客户端）
        │  REST + SSE  · 127.0.0.1:4096
        ▼
theia-ext/src/node/dsh/bridge.ts   ← opencode v2 形状 ↔ ACP 形状互译（兼容层）
```

- 4098 网关：会话是唯一事实源（`~/.dataforge/agent-transcripts.json`），引擎按 `POST /agent/engine` 按需启动；切换失败自动回滚，旧引擎会话只读。
- 工作目录：开发助手固定项目根；数据探索每个会话一个 `individual/{timestamp}/` 目录。会话按目录隔离，SSE 也按目录过滤。
- 任务类型在归一化链路上映射成 **TaskProfile**（`browser/dataforge/agent/taskRouting.ts`）。ACP 每轮写入不含凭据的 v3 会话绑定（模式、工作区、DataForge 会话/轮次、上下文桥地址），dsh-agent 按 ACP session id 解析；后端 JWT 只经本机内存上下文桥按轮获取。
- 能力差异显式声明（`ClientCapabilities`）：dsh 下压缩、回退、文件审查、todo、提问入口禁用或隐藏，不假装支持。
- 登录后不再预启动 4096 sidecar；诊断 / 本体建模进入模块时才拉起，登录少等 2-5 秒、少一个常驻进程。
- 模型凭据来自设置页：`apiKey` → `DEEPSEEK_API_KEY`，`baseUrl` → `DEEPSEEK_BASE_URL`（自动归一化为 Anthropic 端点），`model` → patch 里的 `model`。
- 工具审批：设置页 `auto` 自动放行，`accept` 转成逐个确认，`reject` 全部拒绝。

**当前边界**：开发助手保留“需求/设计文档”“数仓编码”“通用对话”；数据探索和日志诊断使用通用分析，不再调用旧 `data-agent`/`task-agent` 专用工具。三阶段本体自动建模 Agent 尚未迁入，工作台保留从表生成初稿、手工编辑、校验和保存。新 docs 通过 `docs.requirementModel` 生成并投影现有 `requirement-model/v1`，经稳定 ID、documentHash、投影一致性和需求记录预检后才进入原有定稿/提交链路；code 任务必须提供已验证的需求文档模型并固定发布基线。

---

## 6. 常用脚本

根目录（`package.json`）：

| 命令 | 作用 |
|---|---|
| `npm run build` | 构建 `theia-ext` + `electron-app`（含 `prebuild` 的 9 个 dsh-agent 插件） |
| `npm run build:web` | 构建 `theia-ext` + `browser-app` |
| `npm run start` / `start:web` | 桌面端 / 浏览器端启动脚本（自带构建与依赖检查） |
| `npm run build:dsh-plugins` | 构建 `dsh-agent/` 的 9 个插件并复制到 `resources/dsh-plugins/` |
| `npm run typecheck:dsh-agent` | 新智能体运行时 TypeScript 检查 |
| `npm run lint` / `lint:fix` | ESLint（`theia-ext/src/**`） |
| `npm run format` / `format:check` | Prettier |
| `npm test` | 扩展单测（esbuild 打包后用 `node --test` 跑） |
| `npm run test:dsh-agent` | dsh-agent 单测与 mock 集成测试（构建后运行；真实后端默认跳过） |
| `npm run ci` | lint + 构建两端 + 两套测试 |

`electron-app/`：

| 命令 | 作用 |
|---|---|
| `npm run build:prod` | 生产构建（minify、无 sourcemap） |
| `npm run package:mac` / `:win` / `:linux` | electron-builder 打包 |

`theia-ext/`：`npm run build`（tsc）、`npm run watch`、`npm test`。

---

## 7. 发布打包

```bash
npm run build:dsh-plugins                  # 保证 resources/dsh-plugins 是最新智能体插件
npm run build:prod --prefix electron-app   # 生产 bundle（lib/）
npx electron-builder --mac --arm64 --config.directories.output=dist-mac
```

配置见 `electron-app/electron-builder.yml`：

- `asar: false`：后端会 spawn `lib/backend/main.js`、插件宿主再 spawn `plugin-host.js`，并按真实路径加载 `lib/backend/native/*.node`、`lib/prebuilds`；
- `extraResources`：四套 AgentKit → `Resources/<kit>`，`scripts/dsh` → `Resources/binaries`，与 `resolveAgentKitDir()` / `resolveDshLaunch()` 的查找路径对应；
- 打包态没有 `--plugins=local-dir:./plugins` 启动参数，改由 `dataforge-electron-main.ts` 写 `THEIA_DEFAULT_PLUGINS` 指向 `app/plugins`；
- target：mac（dmg/zip, arm64）、win（nsis/zip, x64）、linux（AppImage/deb, x64）。

**跨平台注意**：`lib/backend/native/*.node`、`lib/prebuilds` 是按平台/架构构建的。macOS 上只能产出可用的 macOS 包；Windows / Linux 需在各自平台或 CI 矩阵里重跑构建与打包。mac 产物未签名，首次打开要右键 →「打开」。

---

## 8. 环境变量

| 变量 | 用途 |
|---|---|
| `DATAFORGE_NODE22_BIN` | Node 22 目录（默认 `~/.local/node22/bin`） |
| `DATAFORGE_JDK17_HOME` | JDK 17 路径，启动脚本会转成 `JAVA_HOME` |
| `DATAFORGE_DSH_BIN` | dsh 可执行文件或 packaged `cli.js`（配合 `DATAFORGE_DSH_APP`），优先级最高 |
| `DATAFORGE_DSH_APP` | `DeepSeek Harness.app/Contents` 路径，用于 Electron-as-Node 启动 packaged CLI |
| `DATAFORGE_DSH_HOME` | 可写 DSH_HOME（默认 `~/.dataforge/dsh-home`，自动创建 `profiles/dataforge`） |
| `DATAFORGE_RESOURCES_DIR` | AgentKit 套件根目录（默认仓库 `resources/` 或打包后的 `Resources/`） |
| `DATAFORGE_PORT` | 浏览器端端口（默认 3100） |
| `MAVEN_HOME` | Maven 根目录 |
| `ELECTRON_MIRROR` | Electron 二进制镜像（国内建议 `https://npmmirror.com/mirrors/electron/`） |

---

## 9. 常见问题

**对话报 `Not Found (request_id: ...)`**
dsh 的 DeepSeek 适配器走 **Anthropic Messages**（`<base>/v1/messages`）。设置页 Base URL 留空即可（默认 `https://api.deepseek.com/anthropic`）；填 `https://api.deepseek.com` 或 `.../v1` 也会被自动归一化，不要填 OpenAI 的 `/chat/completions` 端点。模型 ID 用 `deepseek-flash`（V4.1 Flash）或 `deepseek-v4-pro`。改完设置需要重启应用，让 dsh 子进程用新路由重启。

**上下文进度条显示 128k 而不是 1M**
确认 `/api/model` 返回了当前模型；桥接层会返回 `limit.context = 1000000`（deepseek-flash / deepseek-v4 系）。若仍是 128k，检查模型 ID 是否拼写正确。

**`npm install` 报 `Cannot read properties of null (reading 'edgesOut')`**
npm 的 peer 解析问题，加 `--legacy-peer-deps` 重装。

**登录后各模块空态 / 控制台提示探测失败**
`dataforge-server` 没起来。启动后在登录页「后端服务地址」里改成实际地址（8082 / 8083），地址存在 `localStorage.dataforge_api_host`。

**编译报「未找到 Maven」**
按 `MAVEN_HOME` → `~/.dataforge/toolchain/apache-maven-*` → PATH 的顺序找，任选一个放好即可。

**Java 没有补全 / 跳转**
`electron-app/plugins/vscode-java` 是否存在（`npm run download:plugins --prefix electron-app`），以及机器上是否有 JDK 17；JDT.LS 直接跑在 `JAVA_HOME` 下。

**Python / Scala 的语义补全**
两者都是 Open VSX 标准扩展，不需要额外装 npm 包：

- Python：`ms-pyright.pyright` 1.1.402，VSIX 自带 `dist/server.js` 与 `typeshed-fallback`，打开 .py 即起 LSP，默认 `typeCheckingMode: standard`、`diagnosticMode: openFilesOnly`。
- Scala：`scalameta.metals` 1.72.0，`metals.serverVersion` 默认 1.6.9；首次在 Scala 工程上激活时它会用 coursier 下载 Metals 服务端并启动 Bloop（**需要 JDK 17 + 能访问外网**，第一次会比较慢）。语法高亮由它 extensionPack 里的 `scala-lang.scala` 提供，`download:plugins` 会自动拉取。

如果要换版本，改 `electron-app/package.json` 的 `theiaPlugins` 后重新 `download:plugins`（旧目录不会自动清理；注意 Theia 是按扩展 id 去重的）。

**智能体改了没生效**
`dsh-agent/src/` 是源码，运行期读的是 `resources/dsh-plugins/df-*/index.mjs`。改完跑 `npm run build:dsh-plugins` 并重启 dsh；启动脚本会根据 `dsh-agent/src` 的更新时间自动重建。会话工作区或模式绑定异常时，新建会话可重新建立 v3 绑定。

---

## 10. 已知限制

- Metals 首次激活需要联网下载服务端，离线环境下 Scala 只有语法高亮。
- 发布包未签名 / 未公证（macOS 首次打开需手动放行）。
- `asar` 关闭，安装包体积偏大；真正的 dsh 运行时由 DeepSeek Harness 单独提供，不随包分发。
- Theia 内置的资源管理器/搜索/SCM/调试/扩展视图在启动时被移出活动栏（业务侧用自己的文件浏览器替代）。
- Windows / Linux 产物需在目标平台重新构建，见「发布打包」。
