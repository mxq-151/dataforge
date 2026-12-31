# DataForge 开发助手

面向数据仓库开发者的 AI 工作台：在 IDE 内把 **需求文档 → 数仓设计 → 代码开发 → 编译 → 调度提交 → 任务诊断 → 数据分析** 串成一条完整链路，覆盖指标、语义管理、数据集成、血缘、资产与系统管理。桌面端基于 Eclipse Theia + Electron，业务数据由配套的 `dataforge-server` 提供，AI 能力由本地 DeepSeek Harness（dsh）提供。

---

## 一、环境准备

| 依赖 | 要求 |
|---|---|
| Node.js | **22.x**（Theia 1.77 构建链在更高版本上不稳定） |
| JDK | **17**（Java 语言服务与 Maven 编译） |
| Maven | 3.9.x（编译 Java/Scala 工程） |
| Windows 额外依赖 | Git Bash、Visual Studio C++ 构建工具（原生模块编译） |
| `dataforge-server` | 默认 `http://localhost:8082`（本仓库不包含，需单独启动） |
| DeepSeek Harness（dsh） | AI 运行时，见「快速开始」 |
| 网络 | 安装依赖、下载语言插件与模型调用需联网 |

---

## 二、如何编译

在项目根目录执行（Windows 请使用 Git Bash，构建与启动脚本依赖 bash）：

```bash
# 1. 安装依赖（必须带 --legacy-peer-deps；postinstall 会自动编译原生模块）
npm install --legacy-peer-deps

# 2. 下载 Java / Scala / Python 语言插件到 electron-app/plugins/
npm run download:plugins --prefix electron-app

# 3. 编译桌面端（自动先构建 dsh-agent 插件，再构建 theia-ext 与 electron-app）
npm run build

# 或编译浏览器端（theia-ext + browser-app）
npm run build:web
```

打安装包：

```bash
npm run build:prod --prefix electron-app
npm run package:win --prefix electron-app   # Windows；macOS 用 package:mac，Linux 用 package:linux
```

> 打包前还需要本地 DeepSeek Harness 运行时（`electron-app/harness-runtime`，已 gitignore）：Windows 执行 `bash scripts/prepare-harness-win.sh <安装包.exe>`，macOS 执行 `bash scripts/prepare-harness-mac.sh <安装包.dmg>`，Linux 执行 `bash scripts/prepare-harness-linux.sh <安装包>` 自动解包就位。原生模块与安装包均按平台构建，Windows / macOS / Linux 需在各自平台上重新编译打包。

---

## 三、快速开始

1. **启动后端**：拉起 `dataforge-server`（默认 8082，本地开发常用 8083）。
2. **准备 AI 运行时**：
   - 三个平台统一使用随包内置的 DeepSeek Harness runtime（`electron-app/harness-runtime`）：
     - Windows：`bash scripts/prepare-harness-win.sh <安装包.exe>`
     - macOS：`bash scripts/prepare-harness-mac.sh <安装包.dmg>`
     - Linux：`bash scripts/prepare-harness-linux.sh <安装包>`
   - 开发期同样从 `electron-app/harness-runtime` 启动，无需单独安装 DeepSeek Harness。
3. **启动桌面端**（会自动检查构建、按需补装语言插件并打开窗口）：

   ```bash
   npm run start
   ```

   想更快验证界面，也可以启动浏览器版：

   ```bash
   npm run build:web && npm run start:web   # http://127.0.0.1:3100
   ```

4. **登录并配置**：在登录页填写后端地址与账号密码；进入后在「设置」里填入 DeepSeek 模型 API Key，即可开始使用开发助手、数据探索等模块。

若提示「未探测到 dataforge-server」或业务模块为空，说明后端未启动或地址不匹配，先在登录页确认后端地址（8082 / 8083）。

---

## 四、与本体建模相比的优势

### 4.1 本项目的理念：开发即治理

传统本体建模把「治理」和「开发」拆成前后两个阶段：先由建模团队抽象业务概念、实体关系与口径公理，形成独立的本体库；开发团队再照着本体去建表、写 ETL、配调度。这两条线天然容易分叉——本体改了代码没跟，代码改了本体没回写，口径写在文档里却不被跑数逻辑执行，最终变成「建完就束之高阁」的静态模型。

DataForge 的核心理念是 **开发即治理**：不另设一个脱离研发的建模阶段，而是让开发过程中的每一次设计、编码、编译、提交、发布动作，本身就在产出并校验治理资产。它不是「先建好治理再开发」，而是**治理作为开发流水线的自然副产品持续沉淀**。

这个理念由四环相扣的机制落地：

1. **在设计里定口径——文档即模型**。`docs/<域>/<域>_数仓设计.md` 是分层、物理表映射、指标口径、清洗规则、质检规则、物理实现映射的唯一持久事实源；模型按需从 Markdown 解析，不维护第二份 JSON 副本。人直接评审和手改 Markdown，AI 按模块审查、按行修订，两者走同一条路径，配合版本快照、行级 provenance、user 行保护与回滚。
2. **在代码里落口径——语义与实现双向绑定**。DDL / SQL 中的 `@metric`、`@cleaning`、`@quality` 等锚点与设计文档章节相互对应，设计期声明的规则在实现期有明确落点；右键「回写语义规约」把设计文档与 DDL / SQL 一起交给后端解析、审批、发布为语义资产，治理结果不是纸面模型，而是与真实代码同源的可执行资产。
3. **在校验中守口径——质量门禁前移**。文档定稿前、代码落盘与提交前就跑本地静态检查、文档 preflight 与后端语料 dry-run 预检；代码提交需要编译/校验证据齐备，把口径漂移、命名违规、锚点错误挡在上线之前，而不是等回写或跑数失败才暴露。
4. **在用数里用口径——治理直接反哺查询**。发布后的指标、清洗/质检规则与表本体等语义资产被智能问数复用：按规范业务词汇检索、按 ADS → DWS → DIM → ODS 分层优先级选表（DWD 明细层禁止访问，检索、表上下文与 SQL 校验门禁全链路阻断），拿不出高层能力证据就必须给出降层证明，SQL 经校验通过后才执行。治理过的口径真正约束了每一次出数。

连起来就是一条闭环：**设计里定口径 → 代码里落口径 → 校验中守口径 → 用数里用口径**。

### 4.2 逐项对比

| 维度 | 传统本体建模 | DataForge（开发即治理） |
|---|---|---|
| 工作起点 | 先投入大量人力梳理概念、关系与公理，建模完成才能进入开发与消费，前期投入大、见效慢 | 从需求与开发任务直接切入，写设计文档即可生成 DDL / SQL、编译、提交调度，语义资产随开发过程回写发布，边做边治理 |
| 事实来源 | 本体库与库表、ETL 代码是两套独立资产，各自演进，容易产生「模型与实现两张皮」 | 单一事实源是 Markdown 设计文档，文档即模型；人改与 AI 修订同一路径，配合版本链与行级 provenance，天然不漂移 |
| 模型约束力 | 本体偏描述与推理，不直接约束代码怎么写、任务怎么跑，规则容易停留在文档层 | 指标/清洗/质检规则在文档与 SQL 锚点中双向对齐，回写后成为后端语义资产；问数与校验直接消费这些资产，规则必须真实生效 |
| 错误发现时机 | 往往在模型发布、数据产出或业务发现口径不一致时才暴露，修正成本高 | 静态检查 + 文档 preflight + 语料 dry-run 预检 + 提交门禁，把语义、命名、语法与映射错误前移到落盘和提交阶段 |
| 演进与追溯 | 本体版本与代码版本分别管理，难以回答「某个口径是哪次改动、由谁引入的」 | 每次受管写入追加版本快照与行级 provenance，支持回滚和「静默改口径」告警，设计与代码的演进可逐行追溯 |
| 用数闭环 | 本体建好后常被业务查询绕开，模型与真实问数脱节 | 发布的语义资产驱动智能问数，规范词汇检索、分层优先级与降层证明、SQL 校验贯穿出数全过程，保证「建的数仓能被正确查到」 |
| 参与门槛 | 需要掌握本体建模语言与建模规范，业务人员难以直接参与评审 | 业务人员读懂 Markdown 表格即可评审口径，开发者在熟悉的 IDE 内用对话完成设计与编码 |

### 4.3 与本体建模的关系

DataForge 并不否定本体与语义资产的价值，而是**改变了本体产生与维护的方式**：把本体从「开发前必须完成的前置工程」，变成「开发过程中持续回写、始终与代码同步的治理产出」。这样既保留了统一口径、资产复用、血缘追溯等治理收益，又避免了先建模带来的长周期、高维护成本以及模型与实现脱节的风险。

一句话概括：**本体建模回答「业务概念是什么」，开发即治理进一步保证「这些概念如何落地成可运行、可校验、可调度、可正确查询的数仓」，且两者始终一致。**
