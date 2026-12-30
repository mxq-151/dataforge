# Demo：新增派生字段与指标并修改表结构，走通「设计 → 代码上线提醒 → 问数生效」

> 一句话定位：以 `~/.dataforge/localhost_8082/warehouse/postgresql/` 中的 olist 数仓为例，新增派生字段 `delivery_vs_estimate_days` 与指标 `olist_avg_delivery_vs_estimate_days`（平均签收偏差天数），完整走一遍「与智能体对话改设计/改表结构 → 代码上线前提醒同步 ETL SQL → 回写审批发布 → 智能问数立刻查到新指标」。前置环境见 [快速开始](../tutorials/quickstart.md)，启动与编译见根目录 [README.md](../../README.md)。

　　示例项目的真实基线：项目编码 `postgresql`、项目名称 `demo`、引擎 PostgreSQL、设计文档 `docs/olist/olist_数仓设计.md`；当前有 36 个指标、41 条清洗规则、14 条质检规则，示例环境当前发布版为 v5（以「语义管理 → 发布历史」实际显示为准）。本次新增后为 37 个指标、42 条清洗规则。

## 0. 先看全貌

　　选这个例子的原因：它不是用现有列算一个比率，而是**需要修改表结构**——先在明细层新增派生字段，再在应用层新增指标列，最后才能被问数查询。没有这次建模和改表结构，问数既没有这个指标定义，也查不到对应字段，无法凭空生成同口径 SQL。

| 对象 | 本次变更 | 说明 |
| --- | --- | --- |
| 设计文档 2.3 | 新增清洗规则 `cln_delivery_vs_estimate_derive` | 在 `dwd_olist_order_delivery_d` 派生 `delivery_vs_estimate_days`（签收日期 − 预计送达日期，正数延迟、负数提前；未送达或日期为空置空） |
| 设计文档 2.2 | 新增指标 `olist_avg_delivery_vs_estimate_days`（平均签收偏差天数） | 来源表 `olist_dwd.dwd_olist_order_delivery_d`，目标表 `olist_ads.ads_olist_cust_state_delivery_ops_m` |
| 设计文档 2.1 / 1.4 | 同步映射与交付对象 | 2.1 `TM_25` 的物化指标、1.4 `do_regional_delivery` 的承载指标追加该指标 |
| DDL | 两张表加列 | `dwd_olist_order_delivery_d` 加 `delivery_vs_estimate_days`；`ads_olist_cust_state_delivery_ops_m` 加 `avg_delivery_vs_estimate_days` |
| ETL SQL | 由 code-agent 同步 | DWD 加派生列与 `-- @cleaning` 锚点；ADS 加聚合列与 `-- @metric` 锚点 |

```text
① 与 docs-agent 对话提出需求 → 智能体改设计文档与 DDL 并校验，提醒设计文档已变更、需用 code-agent 同步 ETL SQL
        │
        ├─ ② 切到「数据开发」（code-agent）：识别受影响表，提醒并同步 ETL SQL
        │
        └─ ③ 右键回写语义规约 → 资产审批 → 全局发布（v5 → v6）
                    │
                    └─ ④ 应用表结构变更并运行 ETL → 数据探索问数：口径段命中新指标
```

## 一、前置准备

1. **打开项目与工作区**：登录后端（示例为 `http://localhost:8082`），在「开发助手」项目列表选择项目 `postgresql`（项目名 `demo`）。工作区根目录即 `~/.dataforge/localhost_8082/warehouse/postgresql/`。
2. **准备数据源**：在「数据探索」顶部准备可访问 olist 数仓的 PostgreSQL 数据源；本示例需要包含完整 olist 分层数据（至少 DWD 与 ADS 表），若使用精简样例需先补齐或运行 ETL。
3. **确认发布基线**：打开「语义管理 → 发布历史」，确认当前版本（示例环境为 v5，36 个指标、41 条清洗规则）。完成本 Demo 后会新增版本（示例环境为 v6，37 个指标、42 条清洗规则）。
4. **已知历史预检错误（与本次无关）**：示例项目当前预检里有两条既有质检规则错误——`qol_order_item_id_not_null`、`qol_item_price_range` 为多字段规则（提示 `quality-multi-field-not-allowed`）。它们不是本次新增引入的，按 issues 中的 `relatedCode`/`itemRef` 定位即可（或 `docs_designDoc validate` 传 `section=2.4` 只看该章节）；若要 `finalize` 严格通过，可先拆成单字段规则。

## 二、设计里定口径：和 docs-agent 对话

　　在「开发助手」选择任务类型「**数仓设计**」（docs-agent），直接用业务语言描述需求，智能体会自动修改设计文档与目标表 DDL，不需要你手改表格或记锚点格式；修改完成后会提醒你设计文档已变更，需要切到「数据开发」用 code-agent 同步 ETL SQL：

```text
请在 docs/olist/olist_数仓设计.md 新增指标：平均签收偏差天数（olist_avg_delivery_vs_estimate_days）。
定义：按客户州统计已送达订单的客户签收日期相对预计送达日期的平均偏差天数
（自然日，正数表示晚于承诺送达，负数表示提前），单位天，保留 2 位小数。
```

　　对话完成后应能看到：

- 2.2 新增指标 `olist_avg_delivery_vs_estimate_days`（平均签收偏差天数）；
- 智能体会根据指标定义自动补齐所需的派生字段、表结构（DDL）与 2.1/1.4 映射，并在回复中提醒「设计文档已变更，请切换到『数据开发』（code-agent）同步 ETL SQL」；
- 文档解析为 37 个指标、42 条清洗规则、0 个解析 issue；语料预检会提示 ETL SQL 尚未同步（如缺指标/清洗锚点），这是预期的——docs-agent 不改 `sql/` 下的 ETL SQL，按提示进入下一步用 code-agent 同步即可。

　　如果智能体漏改了某处（例如只改设计文档没改 DDL，或漏了 2.1/1.4 引用），直接在对话里指出让它补齐并重新校验即可。

## 三、代码上线前：智能体提醒并同步表结构与 ETL SQL

　　收到设计文档变更的提醒后，在「开发助手」把任务类型切到「**数据开发**」（code-agent），输入设计文档路径 `docs/olist/olist_数仓设计.md`，并说明「按最新设计文档同步本次派生字段与指标，检查 DDL 与 ETL SQL 是否需要同步修改」。

　　智能体会先对比设计文档修改前基线与当前版本，给出变更摘要：新增清洗规则 `cln_delivery_vs_estimate_derive`、新增指标 `olist_avg_delivery_vs_estimate_days`，受影响表为 `dwd_olist_order_delivery_d`（派生字段）与 `ads_olist_cust_state_delivery_ops_m`（指标列），并据此提醒需要同步修改两张表的 DDL 与 ETL SQL。未同步时，语料预检会以缺清洗/指标锚点等阻断级诊断拦住。

　　随后智能体会自动完成：

- `ddl/postgresql/olist_dwd/dwd_olist_order_delivery_d.sql` 新增 `delivery_vs_estimate_days INTEGER` 列及注释，ETL SQL 增加派生表达式与 `-- @cleaning: cln_delivery_vs_estimate_derive ...` 锚点；
- `ddl/postgresql/olist_ads/ads_olist_cust_state_delivery_ops_m.sql` 新增 `avg_delivery_vs_estimate_days NUMERIC(10,2)` 列及注释，ETL SQL 增加聚合列与 `-- @metric: olist_avg_delivery_vs_estimate_days` / `-- @metric-time: field=order_purchase_timestamp, grain=day, role=order, required_filter=true` 锚点；
- 重新运行预检，与本次相关的 error 清零。

　　预检通过后，将 DDL 变更应用到数据源并运行/提交调度上线 ETL，使两张表的新列真正落数据；之后才进入问数验证。提交调度时会对比上次成功提交时记录的「设计文档 MD5 + 代码 MD5」快照（保存在工作区 `.vds/design-code-md5.json`）：如果设计文档 MD5 发生变化，会提示先校验代码是否需要同步修改，确认后再继续提交。

## 四、回写语义规约、审批与发布

1. 在文件浏览器或编辑器中右键 `docs/olist/olist_数仓设计.md`，选择「**回写语义规约**」，在确认框（batchId 为 `demo_olist_数仓设计.md`）中确认写入草稿。
2. 进入「**语义管理 → 资产审批**」审批本次变更；再进入「**语义管理 → 发布历史**」执行「**全局发布**」。示例环境会从 v5 升到 v6，指标 36 → 37、清洗规则 41 → 42。
3. 此时只是草稿到发布的流程，智能体不会自动审批或全局发布；如问数检索未命中业务词，可在「**语义管理 → 术语词典**」补充同义词后再发布。

## 五、智能体问数：立刻查到新指标

　　进入「**数据探索**」，选择指向 olist 数仓的 PostgreSQL 数据源，任务类型为「智能问数」，提问：

- **「各客户州平均签收偏差天数是多少？」**
- **「平均签收偏差天数最大的客户州是哪里？」**

　　预期结果：口径段显示 `publishVersion` 为新发布的版本（示例环境 v6），命中标准指标「平均签收偏差天数」（`olist_avg_delivery_vs_estimate_days`），说明只统计已送达且日期非空的订单、正数表示延迟、负数表示提前；结果按客户州返回（以完整 olist 数据为例：全量平均约 **-11.88 天**，其中 AC 约 -20.73 天、SP 约 -11.08 天、AL 约 -8.71 天；负值表示平均提前签收，换用其他数据源时以实际执行结果为准）。

　　发布前后对比：发布前（v5）既没有 `delivery_vs_estimate_days` 字段，也没有 `olist_avg_delivery_vs_estimate_days` 指标定义，问数无法按该口径查询；发布后（v6）口径段直接命中新指标，SQL 基于新增的 ADS 列计算并返回结果。

## 六、验收清单

- [ ] **对话改设计**：docs-agent 自动新增 2.3 清洗规则与 2.2 指标，同步 2.1 `TM_25`、1.4 `do_regional_delivery`，文档解析 37 个指标、42 条清洗规则、0 issue，并提醒设计文档已变更、需用 code-agent 同步 ETL SQL。
- [ ] **表结构变更**：DWD 表新增 `delivery_vs_estimate_days` 列，ADS 表新增 `avg_delivery_vs_estimate_days` 列；对应 DDL 与 ETL SQL 均已同步。
- [ ] **变更提醒**：未同步 SQL 时预检报缺锚点/清洗规则诊断；数据开发侧智能体提示受影响的两张表。
- [ ] **回写发布**：回写语义规约生成草稿，审批后全局发布 v6（指标 36 → 37，清洗规则 41 → 42）。
- [ ] **问数生效**：问「各客户州平均签收偏差天数」返回结果（完整 olist 数据下全量平均约 -11.88 天），口径段显示 `publishVersion=v6` 并命中标准指标。

## 七、常见问题

| 现象 | 排查方向 |
| --- | --- |
| 数据开发侧没识别到设计文档变更 | 确保设计文档是通过 docs-agent 修改的（会建立 VDS 版本基线）；若手改 Markdown，先让 docs-agent 读取/校验一次再改 |
| 预检报缺锚点 / 清洗规则诊断 | DWD/ADS 的 ETL SQL 未补 `-- @cleaning` / `-- @metric` 锚点，或 2.1 物化指标未同步；让 code-agent 按最新设计文档同步 ETL SQL（DDL 由 docs-agent 维护） |
| 问数查不到新列 | DDL 变更是否已应用到数据源、ETL 是否已运行/上线生成新列数据；是否已完成审批与全局发布 |
| 预检里还有 `quality-multi-field-not-allowed` | 示例项目既有的两条多字段质检规则问题，与本次无关；按 issues 的 `relatedCode`/`itemRef` 定位（或 validate 传 `section=2.4`），也可先拆成单字段规则 |
| 回写后资产审批看不到变更 | 确认设计文档已保存、路径正确，按 batchId `demo_olist_数仓设计.md` 查看；回写只生成草稿，需人工审批后全局发布 |

## 八、优势落点：这次 Demo 的可观察证据

| 对比文档中的优势 | 本 Demo 中的具体证据 |
| --- | --- |
| 文档即模型，不养第二套资产 | 通过对话让 docs-agent 在 `docs/olist/olist_数仓设计.md` 完成清洗规则、指标与映射修改，并联动 DDL；ETL SQL 由 code-agent 按设计变更提醒同步；无 JSON 模型副本、无独立本体库 |
| 对话式建模，业务人员读表格即可评审 | 用一段业务需求描述即可让智能体完成 2.3/2.2/2.1/1.4 修订并校验；业务方直接读 2.2 的业务定义列即可评审 |
| 语义与实现双向绑定 | 2.3 清洗规则与 DWD 的 `-- @cleaning` 锚点、2.2 指标与 ADS 的 `-- @metric` / `-- @metric-time` 锚点逐项对应；变更摘要与语料预检检查闭合 |
| 演进自动留痕 | 通过 docs-agent 写入会追加 VDS 版本与行级 provenance；数据开发侧的变更摘要基于修改前基线与当前模型的差集（同一轮多次写盘共享同一基线，code 侧消费后推进） |
| 校验前移，两级拦截 | 写盘前静态检查/文档 preflight 拦截格式与引用错误；定稿前后端语料预检报缺清洗/指标锚点，补齐后清零（后端不可用时默认降级为 warning，不阻断本地定稿） |
| 智能体生成草稿、人守关键节点 | 右键「回写语义规约」只生成待审批草稿，不自动审批、不自动全局发布；由人在「资产审批 → 发布历史」确认并发布 v6 |
| 治理资产强制驱动问数 | 发布 v6 并应用表结构变更后，问「各客户州平均签收偏差天数」口径段命中新指标并显示 `publishVersion=v6`，返回实际计算结果 |
