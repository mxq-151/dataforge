# req-doc 本体方案 v3 修改点清单（施工单）

> 对象：`docs/req-doc-ontology-design.md`（下称“原方案”，v2，982 行）。
> 用途：供设计会话按本清单直接改写原方案；本文件不修改原方案正文。
> 读法：每条含 **位置 / 现状 / 改成什么 / 牵连范围**。位置用 v2 的章节号 + 行号；若行号已偏移，按章节标题定位。
> 本文件共 **21 条**：严重 5 条（H1–H5）、中等 10 条（M1–M10）、轻微 6 条（L1–L6）。另附不可判定规则处置表、遗漏实体/关系清单、执行顺序与重写范围。

---

## 一、严重（5 条）

### H1 字段引用：口径文本改为占位符模板，消除 `display` 第二副本

- **位置**：§3.3 L199；§3.1.1 L147；§3.4.2 L304 / L306 / L336 / L371；G2 L572；§10.1 L885。
- **现状**：v2 声明字段引用存为 `fieldRef:{id, display}`，`id` 是唯一身份，`display` 只在渲染时解析；但 §3.4.2 的 `caliber.counting.text`、`validity.text`、`timeBasis.text` 仍直接写死 `test_db.catalog_sales.cs_ext_sales_price` 这类 `库.表.列` 字面量。G2 只校验 `fieldRef.id`，不解析 `text`，因此：
  1. 把列名写成 `cs_ext_sales_prise` 只会出现在 `text` 里，G2 永远不会发现；
  2. `text` 里的 `display` 与 `fieldRefs` 里的 `id` 构成第二份副本，可能出现“正文改了、id 没改”或反向漂移；
  3. §3.1.1 写“存储只保留 id”，§3.3 又允许“外部导入显式带 display”，两处口径不一致。
- **改成什么（二选一，推荐 A）**：
  - **A（推荐）**：口径五项统一改为“占位符模板 + 引用表”，从结构上消除 `text` 内嵌 `display`。
    > `MeasureCaliber` 的五个属性统一存为 `{template, fieldRefs}`：
    > - `template`：只含占位符 `{ref0}`、`{ref1}`… 的文本；
    > - `fieldRefs`：`{ "ref0": "f_7c2a", ... }`，值为 `fieldRef.id`。
    >
    > 渲染时由 `SourceField.display` 替换占位符；`template` 中不得出现 `库.表.列` 字面量。
    >
    > G2 改为：口径 `template` 中的每个占位符都能在 `fieldRefs` 中解析到 `SourceField`；`template` 内不得出现未绑定的 `库.表.列` 字面量；若实例导入时显式带 `display`，必须与目标 `SourceField.display` 一致。
    >
    > G8 / S-METRIC-04 的路径 `caliber.timeBasis.fieldRefs` 保持不变；其形态由数组改为映射，取 `Object.values(caliber.timeBasis.fieldRefs)` 与 `{timeField}` 比较。
  - **B**：保留 `text` 内嵌 `display`，但 G2 增加“抽取 `text` 中所有 `库.表.列`，逐个与 `fieldRefs` 解析出的 `display` 对账”。此方案仍需解决“id 与 text 谁为准”，不推荐。
- **牵连范围**：§3.1.1 `FieldRef` 定义；§3.3 字段引用段；§3.4.2 全部三个指标示例；G2；§5.3 finding 的 `evidence` 定位；§10.1 验收 #3；§4.8 `displayColumns` 的渲染职责。

---

### H2 `supports` / `materializes` 在 MVP 与 P1 缺失，目标—场景闭环不成立

- **位置**：§3.2 L170（`supports` 强制）、L184（`materializes`）；§6.1 L688（E3 声明 `supports`）；§10.1 L875–876（MVP 6 实体含 `AnalyticScene`/`BusinessGoal`，6 关系无 `supports`）；§10.2 L896（P1 补齐清单无 `supports`、`materializes`）。
- **现状**：MVP 同时实现 `AnalyticScene` 与 `BusinessGoal`，§3.2 把 `supports` 标为强制，E3 也要求场景声明 `supports`，但 MVP 关系清单没有它，P1 也不补；`DeliveryObject --materializes--> Metric` 同样不在 P1。结果是目标—场景之间没有强制边、没有任何规则校验，P1“每个实体至少一条关系规则”的承诺对这两个实体不成立。
- **改成什么（二选一，推荐 A）**：
  - **A（推荐）**：把 `supports` 纳入 MVP，`materializes` 纳入 P1。
    > §10.1 关系改为 7 条：域包含表、域共享表、指标归属域、指标指向源字段（`fromField`）、指标服务场景（`serves`）、指标时间字段（`timeField`）、场景支撑目标（`supports`）。
    >
    > §10.2 P1 关系清单补 `materializes`（`supports` 已在 MVP，不再列）。
    >
    > §5.2 G6 扩展为：`Metric.serves` 非空；每个 `AnalyticScene` 至少被一个指标引用；且每个 `AnalyticScene` 至少有一条 `supports` 指向存在的 `BusinessGoal`。
  - **B**：MVP 不实现 `AnalyticScene` / `BusinessGoal`，实体数从 6 降为 4，目标—场景留到 P1。此方案会让 MVP 无法验证“场景覆盖”类缺陷，不推荐。
- **牵连范围**：§3.2；§6.1 E3；§10.1 范围与验收；§10.2 P1/P2；§5.2 G6；§11 对照表的场景覆盖行。

---

### H3 `Metric.filterExpr` 未声明，示例全缺，四要素“必须带齐”未落地

- **位置**：§3.3 L190（四要素必须带齐）、L197（`Metric.filterExpr`）；§3.1 L125（属性表只写“过滤条件”）；G2 L572；G9 L576；§3.4.2 L283–374（三个指标示例）。
- **现状**：§3.3 说指标四要素是“粒度、时间字段、单位、过滤条件”，但 §3.1 的 `Metric` 属性表没有 `filterExpr`，三个示例也都没有过滤条件，形状规则里也没有必填项。G2/G9 却把 `filterExpr` 当作已存在属性来校验，实际永远为空。指标缺过滤条件仍可提交，与“必须带齐”冲突。
- **改成什么**：
  > §3.1 `Metric` 属性增 `filterExpr`：
  > `filterExpr: { op: "and" | "or" | "true", clauses: [{ fieldRef: "f_xxx", operator: "=" | ">" | "<" | "in" | "not_null", value?: string }] }`。
  > 无过滤条件时必须显式写 `{ "op": "true", "clauses": [] }`，不得省略。
  >
  > §5.1 增形状规则：
  > `{ "id": "S-METRIC-05", "target": "Metric", "kind": "required", "path": "filterExpr", "message": "指标必须显式声明过滤条件（无过滤写 op=true）", "severity": "error" }`
  >
  > G2 / G9 中的 `filterExpr` 统一改为 `filterExpr.clauses[].fieldRef`。
- **牵连范围**：§3.1 `Metric` 属性表；§3.3 四要素表；§5.1 形状规则；§5.2 G2/G9；§3.4.2 三个指标示例；§10.1 验收 #3；§11 指标校验行。

---

### H4 G3 的“到已注册时间维的引用边”没有关系载体

- **位置**：§3.3 L201–207（分支②在 L204）；G3 L573；§3.2 L168–184（关系白名单）；§3.4.2 L297（`timeField:f_91c0` = `cs_sold_date_sk`，映射见 L222）。
- **现状**：§3.3 的时间字段解析顺序第②条要求“列名匹配 `*_date_sk` / `*_time_sk`，且存在到已注册时间维的引用边”。但 §3.2 没有任何“表/字段 → 维度”的关系，只有方向相反的 `Dimension --resolvesTo--> SourceField/SourceEntity`；“已注册时间维”也没有实体或属性承载“已注册”。示例 `catalog_sales.cs_sold_date_sk` 因此无法按该分支验证。
- **改成什么（二选一，推荐 A）**：
  - **A（推荐）**：补关系，保留 `*_date_sk` 分支。
    > §3.2 新增关系：
    > `SourceEntity --referencesDimension--> Dimension` | 0..n | 否 | 现值无此概念。
    >
    > 时间维的“已注册”定义为：存在 `Dimension` 实例且 `type=时间`。
    >
    > G3 改为：`Metric.timeField` 必须存在，且满足以下任一：
    > ① 列类型为 `date` / `timestamp` / `datetime`；
    > ② 列名匹配 `*_date_sk` / `*_time_sk`，且存在 `SourceEntity --referencesDimension--> Dimension`（目标 `Dimension.type=时间`）；
    > ③ 命中分区列 `dt` / `date`。
  - **B**：删除分支②，时间字段只认“日期类型列”或“分区列”。此方案会误杀真实数仓常见的 `*_date_sk` 代理键，不推荐。
- **牵连范围**：§3.2 关系表（本条 +1，15→16）；§3.3 解析顺序；G3；§3.4.2 示例需补 `catalog_sales --referencesDimension--> dim:test_db/date`；§9.2 关系计数（与 M3 叠加后最终为 17 条）；§10.2 P2；§12.2 确定性边界。

---

### H5 验收 #8 与 G8 的重复事实直接矛盾

- **位置**：§10.1 L890；G8 L575；§3.4.2 L305（`caliber.timeBasis.fieldRefs`）。
- **现状**：验收 #8 写“`unit` / `timeField` 由 `Metric` 单一属性派生……不存在第二处副本”；但 G8 的成立前提就是 `caliber.timeBasis.fieldRefs` 与 `Metric.timeField` 是两处、需要比对。同一条验收既要求“无副本”又依赖“两处一致”，无法同时满足；且 `timeField` 是关系，不是属性。
- **改成什么**：
  > 8. 渲染出的文档与交付映射中，同一指标的**条数、指标名集合**一致；`unit` 由 `Metric.unit` 单一来源；`timeField` 与 `caliber.timeBasis.fieldRefs` 是受 G8 约束的一对断言，二者一致即视为同一事实（不做跨文档文本比对）。
- **牵连范围**：§10.1 验收 #8；G8 文案；§3.3 四要素表；§3.4.2 示例；§2.2 “指标时间字段”行。

---

## 二、中等（10 条）

### M1 `shares` 可见范围未定，且与 M8 的 `shared` 布尔重复

- **位置**：§3.2 L176；§3.4.1 L244 / L273；G9 L576；§4.8 L513；§5.4 L671。
- **现状**：`shares` 挂在单个 `SubjectDomain` 上，但 §3.4.1 说 `date_dim` “通过 `shares` 对全部域可见”，G9 又说“本域 `contains` 表 ∪ 全部 `shares` 表”；M8 还输出每表一个 `shared` 布尔。三处对“共享是域级还是全局”没有统一答案，`shared` 与 `shares` 谁是事实源也不清楚，G9 结果会随解释变化。
- **改成什么（二选一，推荐 A）**：
  - **A（推荐）**：把 `shares` 定义为全局共享表注册。
    > `shares` 是全局共享表注册：任一 `SubjectDomain --shares--> SourceEntity` 声明即对全部域可见；`shared` 是本地 E1 从 `shares` 派生的标记（该表存在至少一条 `shares` 边），不由 M8 独立判定；M8 若输出 `shared`，只作为缓存提示，必须与本地 `shares` 一致。
    >
    > G9 改为：本域指标引用的全部字段必须落在「本域 `contains` 表 ∪ 全局 `shares` 表」内。
  - **B**：`shares` 保持域级，每个域必须各自声明才能看见共享表；同步修改 §3.4.1 “对全部域可见”的表述，并在 G9 写“本域 `shares`”。此方案与真实产物“一处声明、多域使用”的习惯不符，不推荐。
- **牵连范围**：§3.2 `shares` 行；§3.4.1 示例与说明；G9；§4.8 输出；§5.4 G9 的 entity-local 说明；§8.1 共享实体表。

---

### M2 `unclassified` 与「其他数据」兜底域自相矛盾

- **位置**：§3.1.2 L160–161；§1.1 L41；§6.2 L701；§3.4.1 L273；G13 L579；§10.3 L908。
- **现状**：一处说词表未命中的表标 `unclassified` 并进待确认，“不得回落成兜底域”；另一处保留 `domainFallbackName=其他数据`，又说“兜底域不得当作正常业务域出文档”；§3.4.1 同一句先说不得回落「其他数据」，又说 `date_dim` 属于「其他数据」。结果是：未命中表到底进 `unclassified` 还是进兜底域、`contains` 是否包含它们、G9 是否放行它们，都没有确定答案。
- **改成什么（二选一，推荐 A）**：
  - **A（推荐）**：保留兜底域，但固定标 `weak`，`unclassified` 只是表级标记。
    > 词表未命中的表标 `unclassified`，并入 `domainFallbackName`（默认「其他数据」）兜底域；该域固定标 `weak`，不得作为正常业务域出文档；每张 `unclassified` 表登记一条 `OpenQuestion`（`category=scope`）。不得既不归属任何域又静默丢弃。
  - **B**：删除 `domainFallbackName`，未命中表只进 `OpenQuestion`，不进入任何 `contains`。此方案会让这些表在图中不可见，G9 也无法判断它们能否被引用，不推荐。
- **牵连范围**：§1.1 L41；§3.1.2 `domainFallbackName` 行；§3.4.1 L273；§6.2 确定性段；G13；§10.3 迁移说明；§3.4.1 的 `date_dim` 说明。

---

### M3 `TimeRequirement` 实体在 §3.1 缺失，且 §6.5 又称“枚举”

- **位置**：§2.2 L100（写“`TimeRequirement` 实体”）；§3.1 L121–136（实体表无此行）；§6.5 L732（写“时效实体（枚举）”）；§3.1.2 L164（`refreshFrequencies` 词表）；§3.4.4 L399（交付映射包含“时效”）。
- **现状**：§2.2 声明 `TimeRequirement` 是实体，§3.1 实体表没有它，§6.5 又说它是“枚举”，§3.1.2 里只有刷新周期词表。第 5 章“数据时效要求”因此没有实体、没有关系、没有属性，无法查询或校验；交付映射中的“时效”也没有来源。
- **改成什么（二选一，推荐 A）**：
  - **A（推荐）**：补实体与关系，保持 §2.2 的“实体”表述。
    > §3.1 增实体 `TimeRequirement` 数据时效要求：刷新周期（引用 `refreshFrequencies.code`）、产出时限、证据。
    >
    > §3.2 增关系：`SubjectDomain --hasTimeRequirement--> TimeRequirement` | 1..n | 是（每域至少 1 条）。
    >
    > §6.5 第 5 章改为：`TimeRequirement` + `refreshFrequencies` 词表。
    >
    > `Metric.sla` 是指标级 SLA，`TimeRequirement.deadline` 是域级产出时限，二者不互相派生；第 5 章只渲染 `TimeRequirement`，指标表渲染 `Metric.sla`。
  - **B**：把 `TimeRequirement` 改为 `SubjectDomain` 的值对象，删除 §2.2 的“实体”说法，§6.5 改“值对象 + 词表”。此方案不新增实体，但第 5 章仍缺可查询的关系，不推荐。
- **牵连范围**：§2.2；§3.1 实体表；§3.2 关系表；§6.5；§3.1.2；§3.4.4 交付映射；§10.2 P1（若 A，P1 需补 `TimeRequirement`）；§10.1（MVP 不渲染第 5 章，不纳入 MVP）。

---

### M4 §5.4 规则作用域内部矛盾，G14 / G15 时机不可实现

- **位置**：§5.4 L668–669；§5.1 L558（S-METRIC-03 是形状唯一性）；G14 L580；G15 L581；§4.6 L484。
- **现状**：entity-local 写“全部形状约束”，global 又列 `S-METRIC-03`——而 `S-METRIC-03` 本身就是 §5.1 的形状唯一性规则，二者互斥。G14 要扫描域内全部 fact 表与规则覆盖，不是单实体提案能判定的；G15 是两次 run 的差异，`onto_commit` 在单 run 内没有历史。三处执行时机无法落地。
- **改成什么**：
  > §5.4 改为三档：
  >
  > | 作用域 | 规则 | 何时跑 |
  > |---|---|---|
  > | entity-local | 单实体形状（不含唯一性）、G1、G2、G3、G8、G10 | `onto_propose` |
  > | global | `S-METRIC-03`、G6、G11、G13、G14 | `onto_commit` / 域收口 |
  > | run-diff | G15 | M9 版本比对（不在 `onto_commit`） |
  >
  > 补充：G14 在“域收口”时执行，扫描该域全部 `tableKind=fact` 表与全部 `QualityRule` / `quality-gap` 的 `OpenQuestion`；G15 的输入是上一共享基线快照与本次实例快照，无历史基线时返回 `unknown`。
- **牵连范围**：§5.4；§5.1 对 `S-METRIC-03` 的说明；§4.6 `onto_commit`；§4.7 审查闭环；§4.9 M9；§8.3 版本语义；G14/G15 文案；§10.2 P2/P7。

---

### M5 §5.3 路径白名单未定义，finding 与 `affectsAttribute` 路径格式不一致

- **位置**：§5.3 L637（“必须落在已定义路径上”）、L651（finding 示例 `Metric#caliber.counting`）；§3.1.1 L148（`AttributeAssertion {entityId, path}`）；§3.4.3 L390（path 写 `caliber.validity`）；§4.7 L501（关闭凭据）。
- **现状**：§5.3 说“不在路径白名单内的 finding 视为无效”，但全文没有枚举“已定义路径”；finding 用 `实体#属性` 格式，`AttributeAssertion` 又不带实体前缀。结果：“无效 finding”无法判定，`affectsAttribute` 的路径无法校验，关闭门禁存在灰色地带。
- **改成什么**：
  > §5.3 增“属性路径白名单”，finding 的 `subject.path` 与 `AttributeAssertion.path` 共用：
  >
  > - 实体属性：`<Entity>#<attribute>`；
  > - 值对象子路径：`<Entity>#caliber.<objectScope|counting|timeBasis|validity|attribution>[.<fieldRefs>[.<占位符>]]`；
  > - 关系路径：只允许 §3.2 白名单中的关系名。
  >
  > `AttributeAssertion.path` 必须同格式，例如 `Metric#caliber.validity`，不得写 `caliber.validity`。
- **牵连范围**：§5.3；§3.1.1 `AttributeAssertion`；§3.4.3 示例；§4.7 关闭凭据；§8.3.1；§10.2 P5。

---

### M6 G9 未覆盖 `Dimension.resolvesTo` / `QualityRule.on`，跨域引用未闭合

- **位置**：G9 L576；§3.2 L181–182；§1.2 P9 L57；§10.1 L887（验收 #5）。
- **现状**：G9 只检查指标字段（`fromField`、`timeField`、`filterExpr`、`caliber.*.fieldRefs`），不检查 `Dimension.resolvesTo` 与 `QualityRule.on`。销售域指标可以挂一个解析到客户域表的维度，或质量规则指向客户域表，G9 仍通过；P9“同域只能用本域表 + 共享维表”只闭合了指标字段。
- **改成什么**：
  > G9 扩展为：本域实体引用的全部 `SourceEntity` / `SourceField`（含 `Metric.fromField`、`timeField`、`filterExpr.clauses[].fieldRef`、`caliber.*.fieldRefs` 的 values、`Dimension.resolvesTo`、`QualityRule.on`）必须落在「本域 `contains` 表 ∪ 全局 `shares` 表」内。
- **牵连范围**：G9；§3.2 `resolvesTo` / `on`；§1.2 P9；§5.4 G9 说明；§10.1 验收 #5；§11 指标校验/跨域冲突行。

---

### M7 §10.3 旧规则映射漏 5 条，且旧码仍出现在非迁移章节

- **位置**：§10.3 L911 / L916–925；§11 L958；§1.2 L52 / L62；`agentkit/req-doc/lib/constants.ts` L326–390。
- **现状**：代码中确有 R01–R21（已核对 `constants.ts`），但 §10.3 映射表只覆盖 16 条，缺 **R10、R11、R12、R16、R17**。同时 §10.3 L911 说“旧规则码只出现在迁移说明中”，但 §1.2、§11 仍出现 R11、R21、R01–R21。映射承诺不完整，与“只出现在迁移说明”也自相矛盾。
- **改成什么**：
  > §10.3 映射表补 5 行：
  >
  > | 旧规则 | v2 落点 |
  > |---|---|
  > | R10 外部引用占位合规 | `refreshFrequencies` / `qualityRuleTypes` 词表枚举 + 形状约束 |
  > | R11 下钻维度声明合法 | `Dimension` 实体 + G10（维度解析到列/表） |
  > | R12 单章 JSON schema 校验 | 形状档 + 渲染回读断言 |
  > | R16 落盘最终门禁 | E9 渲染闸门 + 回读断言（fail-close） |
  > | R17 非授权写入拦截 | `onto_render` 唯一写盘入口 + 工具面边界 |
  >
  > §10.3 L911 改为：旧规则码只作为“现值/迁移”引用，不作为 v2 规则编号；§1.2、§11 中的旧码保留“现值”限定，不参与新规则编号。
- **牵连范围**：§10.3；§11 对照表；§1.2 问题表；§12 结论第 5 点；§10.2 P1/P2 的规则落点。

---

### M8 G13 的“表必须来自语义视图”无 provenance 属性，且 §5.4 与 §6.1 对 `contains` 来源说法冲突

- **位置**：G13 L579；§3.1 L128；§5.4 L671；§6.1 L686；§4.8 L513。
- **现状**：G13 要求“域包含的表必须来自语义视图”，但 `SourceEntity` 没有“来源=语义视图”的属性，实例无法判定；§5.4 说 `contains` / `shares` 在 run 开始时由语义视图钉住，§6.1 E1 又说域聚类由代码（本地）完成。两处对 `contains` 的产生者说法冲突。
- **改成什么**：
  > G13 改为：`contains` 非空；`contains` 中每张表都必须存在于语义视图的 `fullColumnIndex`；至少一张 `tableKind=fact`，否则标 `weak`。
  >
  > §5.4 补一句：域聚类与 `contains` / `shares` 由 E1 本地确定性生成；语义视图只提供资产清单与全列索引，不提供域归属。
- **牵连范围**：G13；§3.1 `SourceEntity`；§5.4 G9/G13 说明；§6.1 E1；§4.8 M8；§9.3 补偿表。

---

### M9 G15 跨 run 无历史载体，应移出图一致性档

- **位置**：G15 L581；§5.2 L581；§5.4 L669；§4.2 L424；§10.2 L897 / L902。
- **现状**：G15 要求“同一指标在两次 run 之间口径变更必须显式记录”，但本地存储只有本次 run 的草稿与 revision，没有上一 run 的 `timeField` / `caliber` 快照；`onto_commit` 也不跨 run。规则没有输入、没有触发点。
- **改成什么（推荐移档）**：
  > G15 不属于图一致性档；改为 M9 的 `run-diff` 任务：
  > - 输入：上一共享基线的 `Metric` 快照 + 本次 `Metric` 快照；
  > - 输出：`caliber-change` finding；
  > - 无历史基线时返回 `unknown`，不得判通过。
  >
  > §5.2 删除 G15 行；§5.4 的 global 规则移除 G15，改列 run-diff；§10.2 P2 不再列 G15，P7 回写/冲突阶段增加 run-diff 验证。
- **牵连范围**：§5.2；§5.4；§4.9 M9；§8.3 版本语义；§10.2 P2/P7；§11 版本行；§12.2 确定性边界。

---

### M10 `weak` 双标准未说明，`minDomainTables` 与 G13 可能得出不同结论

- **位置**：§3.1.2 L161（`minDomainTables` 低于阈值标 `weak`）；G13 L579（无 `tableKind=fact` 标 `weak`）；§3.4.1 L273；§6.2 L701。
- **现状**：`weak` 有两个独立来源：表数低于 `minDomainTables`，或域内没有 fact 表；文档没有说明二者是“或”还是“且”，也没有规定同时命中时如何记录。同一域可能被一处判 weak、另一处判正常。
- **改成什么**：
  > `weak` 为“或”关系：域满足以下任一即标 `weak`，并在 `weakReasons[]` 中记录具体原因：
  > ① 表数 < `minDomainTables`；
  > ② `contains` 内无 `tableKind=fact`；
  > ③ 域为 `domainFallbackName` 兜底域。
  >
  > `weak` 域不得作为正常业务域出文档，但可进入待确认；`weakReasons` 必须随域实例存储并在报告中展示。
- **牵连范围**：§3.1.2；G13；§3.4.1；§6.2；§10.3 迁移；§10.4 风险表（如需）。

---

## 三、轻微（6 条，单独分组）

### L1 `Metric.formula` 未在 §3.1 声明，但示例使用且语义档依赖

- **位置**：§3.4.2 L358；§3.1 L125；§5.3 L631（`unit-semantics` 需要公式语义）；§10.1 L876（MVP 不实现派生指标）。
- **现状**：派生指标示例使用 `formula` 字段，§3.1 的 `Metric` 属性表没有它；`unit-semantics` 又说需要公式语义。属性未声明，形状校验无法覆盖。
- **改成什么**：
  > §3.1 `Metric` 属性增 `formula`：仅派生指标必填，文本公式；不承诺 AST。`unit-semantics` 只读文本，不要求可解析 AST。
- **牵连范围**：§3.1；§3.4.2；§5.3；G1；§10.2 P1。

---

### L2 §10.1 写“1 个场景”，与 §3.4.2 的两个场景不一致

- **位置**：§10.1 L870；§3.4.2 L299 / L332 / L365。
- **现状**：MVP 目标写“1 个目标、1 个场景”，但 §3.4.2 的指标分别服务 `trend` 与 `return_reason` 两个场景。若 §3.4.2 是完整模型示例，则与 MVP 范围不一致；若是 MVP 示例，则验收 #7 的“场景覆盖”只覆盖一个场景。
- **改成什么**：
  > §10.1 目标改为“1 个目标、至少 1 个场景”；并注明 §3.4 示例是完整模型示例，MVP 可只取其中一个场景。
- **牵连范围**：§10.1；§3.4.2；§10.2 P4。

---

### L3 §12.2 仍以 G7 指代“同名精确比对”

- **位置**：§12.2 L967；§5.3 L632；§9.3 L859。
- **现状**：G7 已从图档删除，降为语义档 `cross-domain-caliber`；§12.2 仍写“G7 只做同名精确比对”。同名精确比对实际属于 M9 冲突检测，不是 G7。
- **改成什么**：
  > §12.2 改为：G1、G6、G8、G9 可确定性检出；同名/同短名精确比对由 M9 冲突检测执行；跨域口径一致性属语义档 `cross-domain-caliber`，需多域产物，单域最小闭环不覆盖。
- **牵连范围**：§12.2；§9.3；§5.3。

---

### L4 §6.1 E1 写“质量→QualityRule 候选”由代码生成，与模型提案冲突

- **位置**：§6.1 L686；§3.1 L131；§3.4.3 L392。
- **现状**：E1 由代码做“质量→`QualityRule` 候选”，但 §3.1 说 `QualityRule` 是“模型提案 + 词表约束”，§3.4.3 说“质量规则只能由需求侧新建”。代码不应直接产出 `QualityRule`。
- **改成什么**：
  > E1 只产出“质量摘要证据”（`ruleCount`、最近运行状态、问题规则数），不产出 `QualityRule`；`QualityRule` 在 E5 由模型提案、代码校验。
- **牵连范围**：§6.1 E1；§3.1 `QualityRule`；§3.4.3；§4.8 M8 输入。

---

### L5 `TimeGrain` 词表含 `line` / `order`，与“时间粒度”命名不符

- **位置**：§3.1.1 L149；§5.1 L556（S-METRIC-02）；§3.4.2 L287（`granularity:"line"`）。
- **现状**：`TimeGrain` 词表包含 `line` / `order` / `day` / `week` / `month` / `quarter` / `year`，但 `line` / `order` 是行/单据粒度，不是时间粒度；S-METRIC-02 用 `timeGrainVocabulary` 校验 `Metric.granularity`，把非时间粒度也纳入时间词表。
- **改成什么（二选一，推荐 A）**：
  - **A（推荐）**：保留词表名，补类型区分。
    > `TimeGrain` 词表项为 `{code, label, kind: "time" | "row"}`；`line` / `order` 的 `kind=row`，其余 `kind=time`。S-METRIC-02 校验 `code` 存在；语义档再校验“时间字段粒度与 `kind=time` 的 code 相符”。
  - **B**：改名为 `GrainVocabulary`，同步所有引用。此方案改动面更大，不推荐。
- **牵连范围**：§3.1.1；§5.1 S-METRIC-02；§3.4.2 示例；§3.3 粒度行。

---

### L6 第 4 章“加工步骤”、第 6 章“使用方”无实体/属性

- **位置**：§6.5 L731（第 4 章“加工步骤”）、L733（第 6 章“使用方”）；§3.4.4 L398；§4.5 L462。
- **现状**：章节映射把“加工步骤”“使用方”列为主要内容，但 §3.1 没有对应实体或属性。若这两章必须从实例渲染，当前模型无法提供；若允许模板自由文本，又没有明确声明。
- **改成什么（推荐不新增实体）**：
  > §6.5 注明：第 4 章“加工步骤”与第 6 章“使用方”在 v2 中为模板自由文本字段，不由本体实体提供；若后续要求结构化，再新增 `ProcessingStep` / `Consumer` 实体，并纳入 P2 之后。
- **牵连范围**：§6.5；§3.4.4；§4.5 渲染边界；§10.2 扩展顺序。

---

## 四、附录 A：7 条不可判定规则的处置

| # | 规则 | 当前缺口 | 处置 | 对应条目 |
|---|---|---|---|---|
| 1 | G2 | `text` 内 `display` 不在校验范围，拼错无法检出；`id` 与 `text` 双副本 | **补依赖**：口径文本改 `{template, fieldRefs}`，G2 校验占位符 | H1 |
| 2 | G3 | 分支②“到已注册时间维的引用边”无关系载体 | **补依赖**：新增 `SourceEntity --referencesDimension--> Dimension` | H4 |
| 3 | G9 | `filterExpr` 未声明；`shares` 可见范围未定；不含维度/质量规则 | **补依赖**：声明 `filterExpr` + 明确全局 `shares` + 扩展覆盖范围 | H3 / M1 / M6 |
| 4 | G13 | “表必须来自语义视图”无 provenance 属性 | **改判定依据**：用 `fullColumnIndex` 成员判定，不新增来源属性 | M8 |
| 5 | G14 | 需要扫描域内全部 fact 表，无法 entity-local | **移档**：global / 域收口 | M4 |
| 6 | G15 | 跨 run 差异无历史快照 | **移档**：M9 `run-diff` | M9 |
| 7 | §5.3 finding 路径 | “已定义路径”未枚举；finding 与 `AttributeAssertion` 格式不一致 | **补依赖**：显式路径白名单并统一格式 | M5 |

> 结论：7 条中 5 条补依赖或改判定依据（G2、G3、G9、G13、§5.3），2 条移档（G14、G15）。

---

## 五、附录 B：遗漏实体、关系与新增模型元素

### B.1 遗漏实体

| 实体 | 现状 | 处置 | 是否进入 MVP |
|---|---|---|---|
| `TimeRequirement` 数据时效要求 | §2.2 声明为实体，§3.1 缺失；§6.5 又称枚举 | 按 M3 补实体 + `SubjectDomain --hasTimeRequirement--> TimeRequirement` | 否（MVP 不渲染第 5 章） |
| `ProcessingStep` 加工步骤 | 第 4 章需要，但未建模 | 按 L6 暂定为模板自由文本；若结构化则后续新增 | 否 |
| `Consumer` 使用方 | 第 6 章需要，但未建模 | 按 L6 暂定为模板自由文本；若结构化则后续新增 | 否 |

### B.2 遗漏关系

| 关系 | 现状 | 处置 | 是否进入 MVP |
|---|---|---|---|
| `SourceEntity --referencesDimension--> Dimension` | G3 分支②需要，§3.2 无 | 按 H4 新增 | 否（G3 不在 MVP） |
| `AnalyticScene --supports--> BusinessGoal` | §3.2 有，但 MVP/P1 均未实现 | 按 H2 纳入 MVP | **是**（MVP 关系 6→7） |
| `DeliveryObject --materializes--> Metric` | §3.2 有，P1 未列 | 按 H2 纳入 P1 | 否 |
| `SubjectDomain --hasTimeRequirement--> TimeRequirement` | 无 | 按 M3 新增 | 否 |

### B.3 遗漏属性

| 属性 | 现状 | 处置 | 是否进入 MVP |
|---|---|---|---|
| `Metric.filterExpr` | §3.3/G2/G9 使用，§3.1 未声明 | 按 H3 新增结构化属性 + S-METRIC-05 | **是**（MVP `Metric` 必须带） |
| `Metric.formula` | §3.4.2 示例使用，§3.1 未声明 | 按 L1 声明为派生指标文本属性 | 否（派生指标 P1） |
| `TimeGrain.kind` | 词表含行/时间两类粒度，无类型区分 | 按 L5 增加 `kind` | 否（词表级） |
| `SubjectDomain.weakReasons` | `weak` 有两个来源但无原因记录 | 按 M10 增加 `weakReasons[]` | 否（完整模型） |

### B.4 本次引入的新模型元素汇总（影响 MVP 范围）

1. **`Metric.filterExpr`**：新属性，MVP 的 `Metric` 必须实现（H3）。
2. **`SourceEntity --referencesDimension--> Dimension`**：新关系，G3 使用；G3 不在 MVP，故不改变 MVP 关系数（H4）。
3. **`TimeRequirement` 实体 + `SubjectDomain --hasTimeRequirement--> TimeRequirement`**：新实体+新关系，MVP 不渲染第 5 章，不进入 MVP（M3）。
4. **`Metric.formula`**：新属性，派生指标属 P1，不进入 MVP（L1）。
5. **`TimeGrain.kind`**：词表项新属性，不改变实体/关系（L5）。
6. **`SubjectDomain.weakReasons`**：新属性，记录 weak 原因；不进入 MVP（M10）。
7. **`supports` 纳入 MVP**：不是新关系，但 **MVP 关系数由 6 改为 7**（H2）。
8. **`materializes` 纳入 P1**：不是新关系，不改变 MVP（H2）。

> 因此，v3 之后完整模型的关系由 15 条增至 17 条（`referencesDimension`、`hasTimeRequirement`）；MVP 的实际变化是：`Metric` 增加 `filterExpr`，关系由 6 条增至 7 条（补 `supports`）。`TimeRequirement`、`referencesDimension`、`formula`、`weakReasons` 均属完整模型或 P1，不进入 MVP。

---

## 六、执行顺序（不按此顺序会返工）

1. **先定模型层**（决定实例形状与示例，后面所有规则依赖它）：
   - H1（口径文本 `{template, fieldRefs}`）
   - H3（`filterExpr`）
   - H4（`referencesDimension`）
   - M3（`TimeRequirement` + 关系）
   - M1（`shares` 全局语义）
   - H2（`supports` 进 MVP、`materializes` 进 P1）
   - M5（路径白名单）
   - L1（`formula`）、L5（`TimeGrain.kind`）
2. **再定规则层**（规则依赖上面的属性/关系）：
   - H2 的 G6 扩展
   - H4 的 G3 改写
   - H3 的 S-METRIC-05
   - M6 的 G9 扩展
   - M8 的 G13 改写
   - M9 的 G15 移档
   - M4 的三档作用域
   - H5 的验收 #8 改写
3. **再改示例与流程**（示例必须满足新规则）：
   - H1 / H3 / H4 的 §3.4.2 示例
   - M2 的聚类与兜底域说明
   - L2 的场景数量
   - L4 的 E1 职责
   - L6 的第 4/6 章说明
4. **最后做迁移与收尾**：
   - M7 的旧规则映射补 5 条
   - L3 的 §12.2 措辞
   - §9.2 关系数 15→17、§3.2 关系数、§10.1 关系数 6→7
   - 变更记录补 v3 条目

**硬依赖（必须先后）**：
- H1 必须先于 §3.4.2 示例、G2、验收 #3。
- H3 必须先于 G2/G9、S-METRIC-05、示例。
- H4 必须先于 G3、§3.2 计数、示例。
- M1 必须先于 G9、G13、§3.4.1。
- M3 必须先于第 5 章、交付映射、P1。
- H2 必须先于 MVP 范围、P1、G6。
- M4 必须在规则集合稳定后再做。
- M5 必须先于语义 finding 与关闭门禁。
- M7 最后做，避免旧码干扰新规则编号。

---

## 七、需整节重写的章节

| 章节 | 为什么要重写 |
|---|---|
| §3.1 实体类 | 增 `TimeRequirement`，`Metric` 增 `filterExpr` / `formula`，`SubjectDomain` 增 `weakReasons`，属性表需重排 |
| §3.2 必备关系 | 增 `referencesDimension`、`hasTimeRequirement`；`shares` 语义变化；关系数 15→17 |
| §3.3 指标四要素与字段引用 | 口径文本改 `{template, fieldRefs}`；`filterExpr` 进入四要素；时间字段解析分支改写 |
| §3.4 全部实例示例 | H1/H3/H4/H5 全部影响示例：口径、过滤条件、时间维引用边、验收口径 |
| §5.2 图规则表 | G3/G6/G9 改写，G15 移出；规则表行数与说明重排 |
| §5.4 规则作用域 | 改为 entity-local / global / run-diff 三档 |
| §6.5 9 章模板映射 | 第 5 章改 `TimeRequirement`；第 4/6 章注明模板自由文本 |
| §10.1 最小闭环 | 关系 6→7、`filterExpr`、验收 #8 重写 |
| §10.3 旧规则处置 | 补 5 条映射，改“旧码只出现于迁移说明”的表述 |
| §12.2 核心结论 | G7 措辞、G15 移档、确定性边界同步 |

---

## 八、统计

- 严重：5 条（H1–H5）
- 中等：10 条（M1–M10）
- 轻微：6 条（L1–L6）
- 合计：**21 条**
- 另：不可判定规则 7 条（附录 A）、遗漏实体 3 个、遗漏关系 4 条、遗漏属性 4 个（附录 B）。
- 新模型元素：`Metric.filterExpr`、`SourceEntity --referencesDimension--> Dimension`、`TimeRequirement` + `SubjectDomain --hasTimeRequirement--> TimeRequirement`、`Metric.formula`、`TimeGrain.kind`、`SubjectDomain.weakReasons`；MVP 范围变化为“`Metric` 增 `filterExpr`、关系 6→7（补 `supports`）”；完整模型关系 15→17。
