# req-doc 本体方案 v4 复核问题清单（待处理）

> 对象：`docs/req-doc-ontology-design.md`（v4，2026-11-24）。
> 来源：2026-11-24 对 v4 的独立只读复核；本文件只登记问题，不修改设计文档本体。
> 读法：每条含 **位置 / 问题 / 为什么能判定为问题 / 建议改法 / 状态**。位置链接直接跳到设计文档对应行；若后续行号偏移，按章节标题定位。
> 总计 **27 条**：严重 1 条（F1）、中等 16 条（F2–F17）、轻微 10 条（C1–C10）。其中 **计划 v4.1** 处理 8 条：F1、F2、F3、F4、F9、F11、F12、F17。

---

## 一、汇总表

| 编号 | 严重度 | 一句话摘要 | 计划版本 |
|---|---|---|---|
| F1 | 严重 | G9 的 `V(D)` 两端未定义：`shares` 无准入规则、`Dimension`/`QualityRule` 无域归属、`derivedFrom` 未纳入，闭包不可判定 | 计划 v4.1 |
| F2 | 中等 | 字段归属存在 `hasField`/`columnCount`/`fullColumnIndex` 三套表示且互不一致；1..n 强制与“字段 `unknown`”论证冲突 | 计划 v4.1 |
| F3 | 中等 | G9 声称能“防止事后改写归属”，但交付单位可选、`inDomain` 可变、G9 不读 revision，反例②不是真反例 | 计划 v4.1 |
| F4 | 中等 | `SourceField` 仍存“库.表.列展示名”，evidence 用 display/表名字符串，破坏 id/display 分离与“不解析字符串” | 计划 v4.1 |
| F5 | 中等 | G2 的“未绑定 `库.表.列` 字面量”缺词法定义，规则不可确定性执行 | 待处理 |
| F6 | 中等 | `Dimension.type` 是开放列举，G3 直接比较字面“时间”，无 `dimensionTypes` 词表 | 待处理 |
| F7 | 中等 | `min-tables` 写“不阻断”，weak 域又“不得出文档”；G13 硬规则与 weak 标记混写，且无渲染闸门 | 待处理 |
| F8 | 中等 | `refreshFrequencies`/`unit`/`nullHandling` 缺 code 或词表登记，形状档无法校验取值 | 待处理 |
| F9 | 中等 | 指标 1/2 的 `validity` 断言与 `filterExpr=op=true` 冲突；已登记 `OpenQuestion` 的分类/阻断性与 §3.1 规定不符 | 计划 v4.1 |
| F10 | 中等 | 派生指标 `formula` 用指标中文名文本表达依赖，与 `derivedFrom` 无一致性规则 | 待处理 |
| F11 | 中等 | MVP 无 `derivedFrom`/`Dimension`，却要从 §3.4 取 3 条指标；示例是 2 非派生 + 1 派生 | 计划 v4.1 |
| F12 | 中等 | §3.4.1 `contains` 只列 8 张，正文与 §10.1 声称 11 张，`V(D)` 示例不完整 | 计划 v4.1 |
| F13 | 中等 | 历史文档归档为运行级 `EvidenceArtifact`，与“运行级不进跨 run 基线”冲突 | 待处理 |
| F14 | 中等 | §6.2“引用外部指标 → 派生 Metric”与 G1 冲突；`basedOnExternal` 仍是死边，“避免孤岛”未达成 | 待处理 |
| F15 | 中等 | `AnalyticScene.dimensions` 是属性，绕过关系白名单、目标存在性与 G9/G10 检查 | 待处理 |
| F16 | 中等 | `dedupRule` 与 `caliber.counting` 重复表达同一事实，无一致性规则 | 待处理 |
| F17 | 中等（格式） | §3.4.1 多一个代码围栏，导致 L330 之后所有围栏开合反转 | 计划 v4.1 |
| C1 | 轻微 | §5.1 的 `json` 块并列 7 个对象，不是单个可解析 JSON | 待处理 |
| C2 | 轻微 | L141“三者都参与 `affects`/`affectsAttribute`”不实，只有 `OpenQuestion` 有这两条边 | 待处理 |
| C3 | 轻微 | evidence 豁免判据写“事实层确定性映射实体”，但 `ExternalIndicator` 同类却不豁免 | 待处理 |
| C4 | 轻微 | `questionCategories` 写“9 类基线 + `scope`（v3 新增）”，与现有 9 类已含 `scope` 冲突 | 待处理 |
| C5 | 轻微 | v4 文档仍残留“不参与 v3 规则编号”“旧规则到 v3 落点” | 待处理 |
| C6 | 轻微 | `kitVersion` 只出现一次且无定义，是旧 agent 套件残留 | 待处理 |
| C7 | 轻微 | 示例未覆盖声明的关键属性；`catalog_returns` 的 `hasField` 未给出，指标 2 目标存在性无法验证 | 待处理 |
| C8 | 轻微 | `fullColumnIndex` 的来源清楚，但 P6 切换点、冲突仲裁、`tableKind` 双产出权威未定 | 待处理 |
| C9 | 轻微 | `contains` 缺“每张表恰属一个域”的反向唯一性，G13 表数可能重复计数 | 待处理 |
| C10 | 轻微 | G10“已注册维度表”未定义 | 待处理 |

---

## 二、严重（1 条）

### F1 严重｜G9 的 `V(D)` 两端未定义，闭包无法执行

- **位置**：[§5.2 G9 L717-728](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L717-L728)、[§5.4 L831](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L831)、[§3.2 L226](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L226)、[§6.1 L846](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L846)。
- **问题**：`V(D) = contains(D) ∪ 全局 shares` 的两端都没有可判定的定义。
  1. `shares` 只说“任一域声明即对全部域可见”，没有生成/准入规则；§6.1 只说 E1 生成，没有说按什么条件生成。
  2. `Dimension` / `QualityRule` 没有域归属关系；G9 说“按它出现的本次交付判定”，又明确禁止按“它指向的表属于哪个域”反推。但“出现”由渲染器选择决定，文档没有定义渲染器如何为这两个实体选域。
  3. `onto_commit(entityIds[])` 没有 domain 参数，“同一交付”在提交复核时没有落点。
  4. G9 的引用清单不含 `Metric.derivedFrom`，跨域派生指标不会被拦截。
- **为什么能判定为问题**：G9 是 v4 的核心修订。按现文实现，多域实例下同一条 `QualityRule` 会在每个域交付里各自被判定，结果取决于渲染器选了什么；任何域只要把客户表声明成 `shares`，闭包立即失效；派生指标可以跨域取数而“一次交付内所有事实同源”的承诺不成立。这不是“实现时再定”的细节，而是规则输入未定义。
- **建议改法**：给 `Dimension` / `QualityRule` 增加显式域归属（如 `inDomain` 或 `SubjectDomain --uses-->`）；把 `shares` 的准入写成确定性规则（例如仅 `tableKind=dim` 且被 ≥2 个域引用，或用户确认清单），并禁止模型写 `shares`；把 `derivedFrom` 纳入“被依赖指标须同域”，或显式声明允许跨域并说明渲染方式；`onto_commit` 增加 domain 作用域，或删掉提交阶段的“交付”措辞。
- **状态**：计划 v4.1。

---

## 三、中等（16 条）

### F2 中等｜字段归属有三套表示，且 1..n 与“字段 unknown”冲突

- **位置**：[§3.1 L131](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L131)、[§3.2 L241-244](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L241-L244)、[§3.4.1 L321-329](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L321-L329)、[§4.4 L592](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L592)。
- **问题**：字段清单/归属存在三套表示：`hasField`（强制 1..n）、`SourceEntity.columnCount`、`fullColumnIndex`。三者没有一致性约束；示例本身就是 `columnCount=34`，但 `hasField` 只列 4 列。§3.2 论证关系优于 `tableId` 属性的第三条理由是“表存在、字段 `unknown`”，但 1..n 强制使这种表直接成为形状错误；§4.4 又要求索引缺失时给 `unknown` 而不是 `error`。
- **为什么能判定为问题**：“列清单可以未知”与“每张表至少 1 个字段”不能同时成立；`columnCount` 是 `hasField` 可直接派生的第二份副本，正是文档自己反对的漂移源。按现文实现，要么强制补全 34 列（示例不合法），要么在列未取到时误报形状错误。另：`hasField` 没有“每个 `SourceField` 恰属一张表”的反向唯一性，示例之外的导入实例可让同一字段挂在两张表下。
- **建议改法**：把基数改为 `0..n`，增加 `columnInventory: complete|partial|unknown`，1..n 只在 `complete` 时强制；`columnCount` 要么删除，要么加 `columnCount == count(hasField)` 的 `attribute-agreement`；明确 `SourceField` 实体集与 `fullColumnIndex` 的覆盖关系（索引可多于实体，但 `fromField` 目标必须是实体）；补 `hasField` 反向唯一性。
- **状态**：计划 v4.1。

### F3 中等｜G9“防止事后改写归属”没有判定依据，反例②不是真反例

- **位置**：[§5.2 反例② L722](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L722)、[§5.4 L831](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L831)。
- **问题**：§5.4 声称 G9 的提交复核能“防止通过事后改写归属把跨域引用拆散成多次判定”。但交付单位是一次 `onto_render`，`inDomain` 可变，G9 不读 `entityRevision` 历史；把 B 的 `inDomain` 改成客户域并真正分两次渲染，两次都合法。反例②描述的是一个 `inDomain` 标注错误，文档自己给出的合法出路就是“先改 `inDomain` 并把交付拆成两次”。
- **为什么能判定为问题**：G9 的机制只能保证“同一次渲染内所有引用共用一个 `V(D)`”；它无法区分“原本想跨域”与“本来就属于另一个域”。文档把“必须先改归属再拆分”写成规则能力，但这不是 G9 检出的，而是流程约定。
- **建议改法**：要么把交付定义为“项目级一次 render 全部域”（这样拆分即不可能），要么删掉“防止事后改写归属”的承诺，改为“`inDomain` 变更需留 revision，并由 M9 run-diff 标记”。
- **状态**：计划 v4.1。

### F4 中等｜`SourceField` 仍自带表名，evidence 用 display 字符串

- **位置**：[§3.1 L131](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L131)、[§3.3 L260-262](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L260-L262)、[§3.4.1 L311](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L311)、[§3.4.2 L415](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L415)。
- **问题**：
  1. `SourceField` 的关键属性仍是“库.表.列展示名”，表限定又由 `hasField` 拥有，没有一致性规则；
  2. `evidence` 的 `ref` 用 `test_db.catalog_sales`、`test_db.catalog_sales.cs_ext_sales_price` 这类 display/表名字符串，而 `SourceEntity`/`SourceField` 的身份是 `table:...`/`f_...`；
  3. `FieldRef {id, display}` 在实例中从未以对象出现（`fieldRefs` 值、`timeField` 都是裸 id），“导入时显式带 display”的场景没有落点。
- **为什么能判定为问题**：G2/G3/G9 都声明“按 id 查索引、不解析字符串”，但证据存在性校验只能靠解析 display；这与字段引用 id/display 分离的定稿决策直接冲突，也让“证据不存在直接拒绝”无法确定性执行。
- **建议改法**：`SourceField` 只存列名，`display` 由 `hasField` 父表 + 列名渲染；`evidence.ref` 统一用实体/字段 id（或 `EvidenceArtifact.id`）；`FieldRef` 要么删除值对象定义，要么让 `fieldRefs` 真正存 `{id}` 对象。
- **状态**：计划 v4.1。

### F5 中等｜G2 的“未绑定字面量”缺词法定义

- **位置**：[§5.2 G2 L718](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L718)、[§3.3 L260](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L260)。
- **问题**：G2 要求 `template` 内“不得出现未绑定的 `库.表.列` 字面量”，但没定义什么算字面量（反引号？三段点号？任意 `\w+\.\w+\.\w+`？）。示例里“拼错的 `cs_ext_sales_prise` 会被检出”依赖这个未定义的词法。
- **为什么能判定为问题**：模板里本来就有 `T+1 08:00`、中文括号等含点/冒号的文本；没有词法规则，G2 无法确定性执行，只能“实现时再定”。
- **建议改法**：把字面量限定为反引号包裹的三段式并给出正则；或删掉字面量检测，只保留占位符/`fieldRefs`/`filterExpr` 的 id 解析。
- **状态**：待处理。

### F6 中等｜`Dimension.type` 开放列举，G3 依赖字面“时间”

- **位置**：[§3.1 L129](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L129)、[§3.3 L267](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L267)、[§5.2 G3 L719](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L719)。
- **问题**：`Dimension.type` 写成“时间/地理/商品/客户…”，是开放列举；G3 分支②直接比较字面 `Dimension.type=时间`，§3.1.2 没有 `dimensionTypes` 词表。
- **为什么能判定为问题**：模型写“日期”或 `date` 时 G3 静默不命中，时间字段会被判成不可用；规则无法仅凭文档声明判定。
- **建议改法**：新增 `dimensionTypes` 词表（如 `{code:"time", label:"时间"}`），G3 比较 `code`；`type` 属性只允许词表值。
- **状态**：待处理。

### F7 中等｜weak 域处置自相矛盾，且没有渲染闸门

- **位置**：[§3.1.2 L198-212](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L198-L212)、[§5.2 G13 L725](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L725)、[§4.5 L606-607](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L606-L607)。
- **问题**：`min-tables` 标 weak 时写“不阻断”，但同一节又说 weak 域“不得作为正常业务域出文档”；G13 把“contains 非空、表存在、至少一张 fact、weak 判定”混在一条规则里，没写哪些是 error、哪些只是标记；“weak 域不得出文档”在 M5/`onto_render` 没有任何闸门。
- **为什么能判定为问题**：同一域会同时得到“可继续”与“不得出文档”两个相反结论；实现者无法决定 G13 是拒绝还是告警，也无法决定 weak 域能否渲染。
- **建议改法**：G13 拆成硬规则（成员存在、`contains` 非空）与 weak 标记（表数、fact、fallback）两部分并写严重级；在 §4.5/§5.4 增加 `onto_render` 前置条件 `E_WEAK_DOMAIN`（或显式用户覆盖）。
- **状态**：待处理。

### F8 中等｜三个枚举缺 code 或词表登记

- **位置**：[§3.1.2 L201](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L201)、[§3.4.3 L523](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L523)、[§3.3 L257](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L257)、[§3.4.2 L401](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L401)。
- **问题**：`refreshFrequencies` 只列中文“实时/小时/日/周/月”，但实例用 `refreshFrequency:"day"` 并称“引用 `.code`”；`unit` 的枚举只内联在 §3.3，S-METRIC-01 只校验必填，不校验取值；`nullHandling` 的 `zero/exclude/keep_null` 未进入 §3.1.2 词表。
- **为什么能判定为问题**：示例里 `"day"` 无法证明是 `refreshFrequencies` 的合法值；单位与空值处理没有枚举规则，形状档可接受任意字符串。
- **建议改法**：三项都发布为 `{code,label}` 词表并补对应 `S-METRIC-*` 枚举规则；明确 `TimeGrain` 与 `refreshFrequencies` 是两套 code，不复用字面值。
- **状态**：待处理。

### F9 中等｜示例 `validity` 与 `filterExpr` 冲突，`OpenQuestion` 分类不符规定

- **位置**：[§3.4.2 L399/L422](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L399-L422)、[§3.4.2 L437/L459](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L437-L459)、[§3.4.3 L517](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L517)、[§3.1 L162](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L162)、[§3.3 L275](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L275)。
- **问题**：指标 1 的 `validity` 写“排除销售日期为空的记录”，但 `filterExpr` 是 `op=true`；指标 2 的 `validity` 写“只统计状态为已完成的退货（判定列待确认）”，`fieldRefs={}` 且 `filterExpr` 仍 `op=true`，登记的 `OpenQuestion` 是 `data-availability/blocking=false`。而 §3.1 明确要求：过滤条件待确认时不得用 `op=true` 混过，必须 `category=caliber`、`blocking=true` 并停在 `draft`；§3.3 也禁止“正文出现图里没有的断言”。
- **为什么能判定为问题**：这两个是文档自己举的“合法实例”，却正好违反自己刚写下的规则；G2 只校验占位符，`filterExpr` 为空不会被任何规则发现。
- **建议改法**：把这两个条件落进 `filterExpr`（`not_null` / 等值谓词），或按 §3.1 登记 `caliber` + `blocking=true` 并说明列待确认；同时明确 `validity` 文本与 `filterExpr` 的一致性由哪条规则承担（目前没有）。
- **状态**：计划 v4.1。

### F10 中等｜派生 `formula` 与 `derivedFrom` 无一致性规则

- **位置**：[§3.1 L127](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L127)、[§3.4.2 L480](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L480)、[§5.2 G1 L717](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L717)。
- **问题**：派生指标的 `formula` 用指标中文名文本表达依赖（“目录渠道退货金额 / 目录渠道销售额”），`derivedFrom` 又用 id 表达同一依赖；两者无一致性规则，G1 只校验 `formula` 非空。
- **为什么能判定为问题**：改名后 `formula` 静默漂移，正是“同一事实写两处”的典型；语义档也声明“不承诺解析 AST”，所以没有任何一层能发现。
- **建议改法**：`formula` 由 `derivedFrom` + 运算符渲染；或加 `attribute-agreement`：`formula` 中出现的每个指标名必须与 `derivedFrom` 一一对应且数量一致。
- **状态**：待处理。

### F11 中等｜MVP 范围与 §3.4 的 3 条指标不匹配

- **位置**：[§10.1 L1035](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L1035)、[§10.1 L1040-1042](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L1040-L1042)、[§3.4.2 L467-501](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L467-L501)。
- **问题**：MVP 范围明确不实现 `derivedFrom`、G1 只做 `fromField` 部分、也不实现 `Dimension`/`hasDimension`；但 §10.1 说从 §3.4“取 3 条指标”，而 §3.4 实际是 2 条非派生 + 1 条派生，且分属两个场景，指标还带 `hasDimension`。
- **为什么能判定为问题**：按现文，MVP 无法从示例直接取到 3 条合法指标；第 3 章又会渲染不存在的维度实体。所谓“三条指标都服务该场景”需要改写示例的 `serves` 并另造第三条非派生指标，文档没有说明。
- **建议改法**：明确 MVP 用“3 条非派生指标”并给出这 3 条；或把 `derivedFrom` 与 `Dimension` 纳入 MVP，并同步 8 条关系/5 条规则的计数。
- **状态**：计划 v4.1。

### F12 中等｜`contains` 只列 8 张，正文声称 11 张

- **位置**：[§3.4 L279](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L279)、[§3.4.1 L307](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L307)、[§10.1 L1039](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L1039)。
- **问题**：正文说销售渠道域 11 张表，`contains` 只列 8 张。真实产物（`verify_retail` 的 `domains.json`）11 张里还有 `store`（门店维度表）、`web_page`（网页维度表）、`web_site`（网站维度表）。该节标题虽写“节选”，但 `hasField` 明确标注“只列节选”，`contains` 没有标注，而 `V(D)` 正是由 `contains` 定义。
- **为什么能判定为问题**：读者/实现者会把 8 张当作 `V(D)`；引用这 3 张维表的指标在示例里会被 G9 误判为越界，正反例无法复现。
- **建议改法**：补全 11 张，或明确写“本节 `V(D)` 为节选，完整清单见 inventory”，并说明节选不影响 G9 示例的判定。
- **状态**：计划 v4.1。

### F13 中等｜历史文档归档为运行级 `EvidenceArtifact`

- **位置**：[§3.1 L138-141](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L138-L141)、[§10.3 L1076](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L1076)。
- **问题**：`EvidenceArtifact` 被定义为运行级（“本次 run 采集的证据”，不进跨 run 基线），但 §10.3 把“历史文档”归档为 `EvidenceArtifact` + 视图快照，这是项目级资产。
- **为什么能判定为问题**：同一实体不能同时是运行级和项目级归档；迁移产物没有可承载的实体。
- **建议改法**：新增项目级 `HistoricalDoc`/`ArchiveArtifact`，或把 `EvidenceArtifact` 提升为项目级并加 `runId` 属性，明确哪些类型跨 run 保留。
- **状态**：待处理。

### F14 中等｜`basedOnExternal` 与 G1 冲突，仍是死边

- **位置**：[§6.2 L863](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L863)、[§3.2 L246](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L246)、[§5.2 G1 L717](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L717)。
- **问题**：§3.2 明确“引用外部指标不能替代源字段”，G1 仍要求 `fromField`/`derivedFrom`；但 §6.2 说“模型选择引用某个外部指标后，才派生出一个 Metric，链路落点是 `basedOnExternal`”，读起来像是外部指标足以支撑该 Metric。同时没有任何规则要求“引用了外部指标就必须有 `basedOnExternal`”。
- **为什么能判定为问题**：按 §6.2 生成的 Metric 会因缺 `fromField` 被 G1 判为不可落数，§6.2 的链路落不到合法实例；所谓“避免 `ExternalIndicator` 成为零关系孤岛”的目的也没有任何规则保障。
- **建议改法**：§6.2 明确“该 Metric 仍须满足 G1，`basedOnExternal` 只表来源”；P1 若要保留这条边，补一条“声明引用外部指标 ⇒ 必须存在该边”的规则，否则删除该边。
- **状态**：待处理。

### F15 中等｜`AnalyticScene.dimensions` 绕过关系模型

- **位置**：[§3.1 L126](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L126)、[§3.4.1 L364](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L364)。
- **问题**：`AnalyticScene.dimensions` 是属性里的 Dimension id 列表，§3.2 没有“场景使用维度”的关系；它绕过了“关系目标必须存在”（M2）和 G9/G10 的检查。
- **为什么能判定为问题**：场景可以引用一个不存在的 `dim:*` 而没有任何规则报错；这与“跨实体事实放关系”（§3.1 L164）和关系白名单封闭的原则冲突。
- **建议改法**：声明 `AnalyticScene --usesDimension--> Dimension`（1..n），删除属性列表；G6 或新增规则校验目标存在。
- **状态**：待处理。

### F16 中等｜`dedupRule` 与 `caliber.counting` 重复表达同一事实

- **位置**：[§3.1 L127](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L127)、[§3.4.2 L440](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L440)、[§3.4.2 L457](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L457)、[§2.2 L103](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L103)。
- **问题**：`MeasureCaliber` 的“计数与去重”已经承载去重语义，`Metric.dedupRule` 又单独存一份文本，两者没有一致性规则。指标 2 的 `counting` 模板和 `dedupRule` 把“按退货单号 + 商品代理键去重”写了两遍；指标 1 的“不去重”也写了两遍。
- **为什么能判定为问题**：这正是文档要消除的“同一事实两处各写一套”；改口径时必然漂移，且没有规则能发现。
- **建议改法**：`dedupRule` 由 `caliber.counting` 派生渲染，或加 `attribute-agreement`；同样处理 `definition` 与 `objectScope`/`attribution` 的重叠。
- **状态**：待处理。

### F17 中等（格式）｜§3.4.1 多一个代码围栏，导致后续围栏全部反转

- **位置**：[L330](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L330)。
- **问题**：§3.4.1 的 `SourceEntity` JSON 块在 L327 已闭合，L330 多了一个孤立的 ```。
- **为什么能判定为问题**：围栏奇偶校验和逐块 JSON 解析都验证过：从 L330 起所有围栏开合反转，L351 的 ```json 被当作闭合，后续实例块与变更记录会整体渲染成代码块。
- **建议改法**：删除 L330 这一行。
- **状态**：计划 v4.1。

---

## 四、轻微（10 条）

### C1 轻微｜§5.1 的 `json` 块不是单个 JSON

- **位置**：[§5.1 L692-705](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L692-L705)。
- **问题**：```json 块里并列 7 个约束对象。
- **为什么能判定为问题**：`json.loads` 直接报 `Extra data`，不能作为一个 JSON 文档消费或做契约快照。
- **建议改法**：改为 JSONL，或放进一个数组。
- **状态**：待处理。

### C2 轻微｜运行级实体的关系描述不实

- **位置**：[§3.1 L141](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L141)。
- **问题**：写“三者都参与实体计数与关系（`affects`/`affectsAttribute`）”。
- **为什么能判定为问题**：`EvidenceArtifact` 与 `ReviewFinding` 在 §3.2 没有任何关系边，只有 `OpenQuestion` 有 `affects`/`affectsAttribute`。
- **建议改法**：改为“`OpenQuestion` 参与 `affects`/`affectsAttribute`；三者都参与实体计数”。
- **状态**：待处理。

### C3 轻微｜evidence 豁免判据比豁免清单宽

- **位置**：[§4.6 L613](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L613)、[§3.1 L128](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L128)。
- **问题**：豁免判据写“事实层确定性映射产生的实体”，但 `ExternalIndicator` 同样是代码写的事实层映射，却不在豁免名单；`SubjectDomain` 也是 E1 确定性生成，却要求逐条 `evidence`。
- **为什么能判定为问题**：按字面判据，`ExternalIndicator` 也应豁免；按清单，它又必须带证据。两种读法给出不同写入门槛。
- **建议改法**：把判据改为“以整份 run 证据快照为证据的实体”，并显式列名单。
- **状态**：待处理。

### C4 轻微｜`questionCategories` 的 `scope` 与现有基线重复

- **位置**：[§3.1.2 L199](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L199)。
- **问题**：写“9 类基线 + `quality-gap` / `scope`（v3 新增）”。
- **为什么能判定为问题**：仓库现有 `QUESTION_CATEGORIES`（`agentkit/req-doc/lib/schema.ts`）的 9 类已经包含 `scope`；再把它标为新增会重复计数，且基线 9 类没有在文档中列出，无法判断总数是 10 还是 11。
- **建议改法**：列出基线 9 类，明确新增只有 `quality-gap`，总数为 10。
- **状态**：待处理。

### C5 轻微｜v4 文档残留 v3 版本引用

- **位置**：[L45](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L45)、[L1077](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L1077)、[L1082-1084](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L1082-L1084)。
- **问题**：仍写“不参与 v3 规则编号”“旧规则到 v3 落点的映射”“v3 落点”。
- **为什么能判定为问题**：文首声明当前版本为 v4，规则体系也是 v4 的落点；继续写 v3 会让读者误以为映射表只适用于上一版。
- **建议改法**：改为“目标规则集”或 v4。
- **状态**：待处理。

### C6 轻微｜`kitVersion` 孤立无定义

- **位置**：[L967](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L967)。
- **问题**：`kitVersion`（agent 套件）只在版本表出现一次，文档其他位置没有“agent 套件”这一发布物。
- **为什么能判定为问题**：这是旧 agent 实现的版本概念；新方案的发布物是 `ontologyVersion` + 约束包，`kitVersion` 没有承载对象，属于无引用残留。
- **建议改法**：删除；若确实需要，先定义它对应哪份发布物。
- **状态**：待处理。

### C7 轻微｜示例未覆盖声明的关键属性，部分目标无法验证

- **位置**：[§3.4.1 L351-357](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L351-L357)、[§3.4.2 L467-501](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L467-L501)。
- **问题**：`BusinessGoal` 缺“使用对象/决策场景/期望价值”，指标 3 缺 `owner`/`sla`；文档没有 required 清单。`catalog_returns` 的 `hasField` 未给出，指标 2 的 `fromField`/`timeField` 目标存在性只能靠“同构”推断。
- **为什么能判定为问题**：无法判断这些示例是否满足必填属性；“同构”不是可执行的断言，G1/G9 的目标存在性在示例层面不可验证。
- **建议改法**：明确哪些属性必填；补全 `catalog_returns` 的 `hasField` 或标注“省略部分不参与本节校验”。
- **状态**：待处理。

### C8 轻微｜`fullColumnIndex` 的刷新/权威未闭合

- **位置**：[§4.4 L592](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L592)、[§4.8 L652](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L652)。
- **问题**：本地索引来源与生成时机已写清，但 P6 切换是 run 开始还是中途、M8 与本地索引冲突以谁为准、`tableKind` 由 E1 与 M8 双产出谁是权威，都未写。
- **为什么能判定为问题**：§4.8 只说两者“必须同构”，没有冲突仲裁；实现者无法决定 P6 后是否还保留本地索引。
- **建议改法**：明确“run 内索引不可变；P6 起整份替换、不合并；`tableKind` 只由 E1 写”。
- **状态**：待处理。

### C9 轻微｜`contains` 缺反向唯一性

- **位置**：[§3.2 L225](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L225)。
- **问题**：`contains` 只有域侧 1..n，没有“每张表恰属一个域”的约束。
- **为什么能判定为问题**：导入实例可让一张表进多个 `contains`；G13 的表数会重复计数，`V(D)` 会交叠，而 `shares` 本来才是多域可见机制。
- **建议改法**：加“每个 `SourceEntity` 恰有一个 `contains` 父域”的 `unique` 约束。
- **状态**：待处理。

### C10 轻微｜G10“已注册维度表”未定义

- **位置**：[§5.2 G10 L723](file:///Users/mxq/Desktop/dataforge-new/docs/req-doc-ontology-design.md#L723)。
- **问题**：写“维度必须解析到真实列或已注册维度表”，但“已注册”没有定义。
- **为什么能判定为问题**：`resolvesTo` 可以指向 `SourceField` 或 `SourceEntity`；指向表时，判定条件没有说明（`tableKind=dim`？存在 `referencesDimension`？），规则不可确定性执行。
- **建议改法**：明确为“目标为 `SourceField`，或目标 `SourceEntity` 满足 `tableKind=dim` 且存在维度边”。
- **状态**：待处理。

---

## 五、v4.1 收口范围

### 5.1 本版必须处理（8 条）

| 编号 | 为什么必须在 v4.1 |
|---|---|
| F1 | G9 是 v4 的核心修订；`V(D)` 两端未定义会让全量模型的闭包判定无法实现，属于阻塞项 |
| F2 | 字段清单三套表示互相矛盾，示例本身已违反；不先定清，G1/G9/G14 的“字段存在/归属”判定都会建在流沙上 |
| F3 | §5.4 对 G9 的能力承诺与规则机制不符，属于对上一轮定稿决策的错误描述，需与 F1 同批改口径 |
| F4 | 破坏“字段引用 id/display 分离”这条已定稿基线；evidence 身份不统一会让“无证据拒绝”无法确定性执行 |
| F9 | 文档自举的两个合法指标示例违反了自家 §3.1/§3.3 规则，必须先让示例自洽，否则无法作为实现验收基准 |
| F11 | MVP 的范围声明与 §3.4 示例不匹配，按现文无法落地“3 条指标”，属于落地路径阻塞 |
| F12 | `contains` 是 `V(D)` 的定义；示例少 3 张表会让 G9 的正反例无法复现 |
| F17 | 纯格式修复，成本一行；且它导致 L330 之后整份文档渲染错乱，应随 v4.1 一起修掉 |

### 5.2 排到后续项的理由

- **F5、F6、F10、F15**：属于规则精度/建模补全。F5 需要先定“字面量”词法，F6 需要新增 `dimensionTypes` 词表，F10/F15 需要新增一致性规则或关系。它们不改变 v4.1 的模型骨架，可放到规则细化批次（建议 v4.2）与对应 G 规则一起做，避免 v4.1 同时改模型和改规则语法。
- **F7、F8**：需要产品先确认 weak 域的处置（拒绝渲染还是仅告警）以及 `refreshFrequencies`/`unit`/`nullHandling` 的正式词表。属产品口径决策，不宜在纯文档修订里替产品拍板。
- **F13**：历史文档归档涉及迁移设计，当前只需承认“缺项目级归档实体”，具体实体与字段留到迁移方案定稿时一起做。
- **F14**：`basedOnExternal` 本身不进 MVP；v4.1 只需在 §6.2 改一句“仍须满足 G1”即可消除矛盾，真正的强制规则留到 P1 按真实缺陷决定。
- **F16**：`dedupRule` 与 `caliber.counting` 的收敛会牵动 §3.1 属性表、示例与渲染模板；当前不影响闭环判定，放到 P1 前与指标属性收敛一起做。
- **C1–C10**：均为文案、计数、定义补全或孤立概念清理，不改变任何规则的判定结果。可在 v4.1 顺手修，但不作为本版收口门槛；其中 C3/C4 建议与 F4/F8 同批顺手改，避免词表/证据两处口径再次分叉。

### 5.3 收口后的验收建议

1. F1 修完后，用“多域实例 + 同一 `QualityRule` + 跨域 `derivedFrom` + 人为 `shares`”四个用例验证 G9 能给出确定结论。
2. F2 修完后，用 `columnInventory=unknown` 的表验证不报形状错误，用 `columnInventory=complete` 的表验证 `columnCount == count(hasField)`。
3. F4 修完后，用一条指向不存在字段 id 的 evidence 验证能被拒绝，且不需要解析 display 字符串。
4. F11/F12 修完后，按 §10.1 的 3 条指标逐条跑 G1/G2/G6/G8/G9，确认示例本身全部通过。
5. F17 修完后，用围栏奇偶校验与逐块 JSON 解析确认全文 37 个围栏成对、所有 `json` 块可解析。
