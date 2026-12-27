# 设计文档去 JSON 化改造方案：Markdown 单一事实源（A 方案）

- 状态：Phase 1/2/3 已实施（contracts parser/投影与字段收敛、dsh-agent 切换为 Markdown 按需解析、theia-ext 回滚去除 `.vds/design-docs` 依赖、脚本与文档收尾）；后端契约（2.2~2.7 列头、1.4/1.5/1.7 块格式）仍需与后端联调确认；用户工作区存量数据迁移脚本已提供（`scripts/migrate-design-doc-single-source.mjs`，默认 dry-run，`--apply` 需由用户按工作区执行）
- 范围：`contracts`、`dsh-agent`、`theia-ext`（含会话回滚）、`scripts`
- 核心原则：`docs/<域>/<域>_数仓设计.md` 是设计与结构化模型的**唯一持久事实**；`.vds/design-docs/*.json` 与 `*.issues.json` 彻底移除，`DesignDocModel` 仅在内存中按需解析

---

## 1. 背景与现状

### 1.1 当前双源结构

设计文档当前存在两份持久表示：

1. Markdown：`docs/<域>/<域>_数仓设计.md`（merged-v2：`## 1. 分析需求` + `## 2. 数仓设计`，下含 `### n.m` 固定章节）
2. JSON 模型：`.vds/design-docs/<域>.json`（`schemaVersion=design-doc/v1`，带 `documentHash`）及 `.vds/design-docs/<域>.issues.json`（校验问题基线）

两者通过以下机制强绑定：

- `docs_designDoc` 在内存中按模型投影出最终 Markdown 并写盘，随后再写 JSON 模型（`df-docs-mode/index.ts`），两份文件必须保持一致
- 每次读取都校验 `documentHash` 与投影一致性，不一致判 `E_DESIGN_DOC_STALE`（`dsh-agent/src/core/design-doc-model/store.ts`、`contracts/src/design-doc-model/verify.ts`）
- 模型 stale 时 `docs_designDoc` 的 upsert/design 拒绝执行（`df-docs-mode/index.ts`）
- 右键「回写语义规约」也以 JSON 模型 + 一致性校验作为门禁（`theia-ext/src/browser/dataforge/assets/assets-proposal-service.ts`）
- 只能靠补丁逻辑缓解：未手改文档自动重投影、`rebaseAgentDesignDocModel` 仅跟随 VDS patchLines 写路径、旧 merged-v1 自动迁移
- 会话回滚把 `.vds/design-docs/*.json` 纳入跟踪与恢复（`theia-ext/src/node/agent/rollback/workspace-checkpoint.ts`、`vds-state.ts`）

### 1.2 关键事实

- 后端并不使用这份 JSON：右键回写实际只采集 `docs/**/*.md`、`sql/{engine}/**/*.sql`、`ddl/{engine}/**/*.sql` 上传，由后端 `DesignDocContractParser` 自己解析 Markdown 表格（`collectCorpusFiles`）。JSON 只是 dsh-agent 本地为确定性校验、投影、记录门禁服务的中间表示。
- 用户初衷：智能体能**按模块审查校验 Markdown 文档，并按模块行修订文档**。引入 JSON 后出现"改 Markdown 就 stale、必须走模型工具"的额外负担，且两份数据天然存在不一致风险。
- 注意：后端不在本仓库，"后端契约不变"为外部前提，验收阶段需与后端联调确认（2.2~2.7 列头与 1.4/1.5/1.7 块格式不得变化，2.1/2.8 为说明性新增）。

### 1.3 `.vds` 状态分类（区分对待）

| 状态 | 作用 | 本次处置 |
|---|---|---|
| `.vds/versions/*` + `index.db` / `index.json` | 版本快照、行级 provenance、回滚校验 | **保留**（内容真值是文件本身，不构成"第二份当前事实"） |
| `.vds/design-docs/<域>.json`、`*.issues.json` | 结构化模型与校验基线 | **移除** |
| `.vds/sessions/*.publish.json` | 发布版本钉定 | 保留 |

---

## 2. 目标与非目标

### 2.1 目标

1. Markdown 成为唯一持久事实；`DesignDocModel` 是从 Markdown 当次解析出的内存视图。
2. 删除 `.vds/design-docs/*.json`、`*.issues.json` 及其读写、hash/投影/stale 校验。
3. `docs_designDoc` 保留工具名与 `upsert / design / validate / finalize / rebuild` 接口，但实现改为「读 md → 解析 → 合并 → 校验 → 投影 → 原子写 md」，不再落 JSON。
4. Agent 行级修订（`vds_patchLines` / `vds_patchCode`）与用户手改 Markdown 走同一条路径；单源后取消"托管章节禁止行级 patch"限制。
5. 提供按模块（章节）审查/校验/定位能力，服务"按模块审查 + 按模块行修订"的原始目标。
6. 后端契约不变：2.2~2.7 列头、1.4/1.5/1.7 块格式、SQL 锚点契约保持不变；2.1/2.8 为说明性章节，后端不解析。
7. 保留 VDS 版本链、行级 provenance、user 行保护、提交门禁、watcher 手改感知与回滚能力（不依赖模型 JSON）。

### 2.2 非目标

- 不修改后端 `DesignDocContractParser` 与 SQL 锚点（`@metric` / `@cleaning` / `@quality` 等）契约。
- 不保留 record-gate 的资产身份绑定字段（`assetId` / `proposedId` / `docRef`）与本地墓碑（`changeStatus=removed`）。
- 不新增显式"删除条目"的 `docs_designDoc` 操作（删除语义见 §3 决策 4）。
- 不做多文档拆分或新的文档格式（仍为 merged-v2，仅新增 2.8 章节、扩展 2.1 内容）。
- 不改动 `docs_writeTargetDdl` / `docs_readSourceDdl` 的 DDL 通道（仍走受管写入 + 版本链）。

---

## 3. 已确认决策

### 决策 1：版本号字段不落文档，升版改快照对比（告警）

- 2.2/2.3 表格不增加版本列（后端固定列头不可动）。
- 删除 `caliberVersion` / `cleaningVersion` / `predecessorCleaning` 及其强门禁（`E_VERSION_MISSING` / `E_VERSION_FORMAT` / `E_VERSION_NOT_BUMPED` / `E_PREDECESSOR_MISSING`）。
- 替代方案：解析当前模型与 `.vds/versions/<safeArtifactName(doc)>/v{n-1}.json`（快照 JSON 的 `text` 字段）上一快照解析出的模型按**模型级字段集合**对比，检出"静默改口径"并输出 **warning**（不阻断）：
  - 指标对比键：2.2 全部投影字段（`definition/unit/metricGrain/sourceTable/sourceSpec/targetTable/additivity/direction/rounding/derivation/windowSpec/drillPaths`）+ `design.metricDrills[metricCode].sliceableBy`。
  - 清洗规则对比键：2.3 字段（`meaning/exception/owner/remark`）+ 2.8.1 的 `sourceTable/targetTable`。
  - 质检规则对比键：2.4 字段（`meaning/severity/handling/trigger/acceptance/metricRef/owner/remark`）+ 2.8.2 的 `ruleType/targetTable/targetField`。
  - 原 `caliberFingerprint` / `cleaningFingerprint` 的键集合随之收敛/替换。
- 上一快照缺失时跳过该检查。
- 为保证快照链可比：设计文档的受管写入统一追加版本节点（见 §7.3）。`v1` 由 `docs_scaffold` 的 `ensureVersioned`（author=platform）唯一创建；其后每次 `docs_designDoc` 成功写盘以文本 diff 生成 patch 列表追加 `n+1` 版本（不使用空 `patches=[]`，否则 provenance 重放会失真）。

### 决策 2：2.1 扩展「物理表映射」表，承载 `tableMappings` 全字段

- 2.1「数仓分层」保留现有分层表；新增一张「物理表映射」表（2.1 为说明性章节，后端不解析）：

  | 列 | 对应模型字段 | 说明 |
  |---|---|---|
  | 映射编码 | `code` | 必填、唯一（与现有 design 参数一致） |
  | 交付对象 | `deliveryCode` | 可选；ads 表必填（预检既有规则不变） |
  | 分层 | `layer` | 必填，须已在 2.1 分层表声明（ods 除外） |
  | 物理表（库.表） | `database` + `table` | 必填，规范「库.表」，解析用 `parseTableReference` 拆分 |
  | 粒度 | `grain` | 可选，原有校验不变 |
  | 引擎 | `engine` | 可选（同时作为 2.5/2.6/2.7 字段引用 canonical 化的引擎来源） |
  | 物化指标 | `materializes` | 「、」分隔的指标编码列表，默认空 |
  | 来源 | `sources` | 「、」分隔的上游表「库.表」列表，可选 |

- 行排序（保证 round-trip 确定性）：按层顺序 `ods→dwd→dws→ads→dim→dqc→tmp`，同层按表名字典序（复用 `compareDesignMappings`）。
- 原有「本层物理表」列与「层名称/选层判据/本层表数」属于派生展示（`WAREHOUSE_LAYER_DEFINITIONS`），解析器忽略、不进入模型；分层表解析只取 `层编码` 与 `职责定义`。
- `design.grainVocabulary` 迁至 2.1 说明区：在分层表之后、映射表之前的可选「粒度词典」块：
  - 标题行 `#### 粒度词典`，下一行为 `json` 代码围栏（内容为 `{ "entities": [...], "rollups": [...] }` 的 JSON）。
  - 无 `grainVocabulary` 时不输出该块；块存在但 JSON 非法/字段不合法时返回 parse 诊断（error，带行号）。

### 决策 3：清洗/质检物理元数据放入 2.8 说明性章节（设计期权威），SQL 锚点做实现期交叉校验

**不采用"纯 SQL 锚点推导"**，原因：

1. docs-agent 在 design 轮定义映射，code-agent 之后才生成 SQL 锚点；`code_scaffold` 需要映射生成 `expectedQuality` 增量计划，`preflight` 需要在写 SQL 前校验映射闭合（目标表 ∈ tableMappings、`targetField` 存在于 DDL）。
2. 本地没有后端级 SQL AST 语义层，重新解析锚点会与后端分叉。
3. 设计文档应自洽可评审；清洗/质检物理落点本身就是「数仓设计」内容。
4. 2.8 为说明性章节、后端不解析，零后端契约改动；设计（2.8/2.3/2.4）与实现（SQL 锚点）的一致性继续由后端 corpus precheck 把关。

**2.8「物理实现映射」章节（投影托管章节，固定两张表）：**

- 2.8.1 清洗物理映射

  | 列 | 对应模型字段 | 格式约定 |
  |---|---|---|
  | 规则编码 | `ruleCode` | 必填，必须存在于 2.3 |
  | 源表 | `sourceTable` | 「库.表」列表，「、」分隔；可留空 |
  | 目标表 | `targetTable` | 必填，**不带库前缀的裸表名**（对齐现有 `design-spec` 规范：`normalizeDesignTableName`，带库前缀会触发 `noncanonical-table-ref` 告警） |

- 2.8.2 质检物理映射

  | 列 | 对应模型字段 | 格式约定 |
  |---|---|---|
  | 规则编码 | `ruleCode` | 必填，必须存在于 2.4 |
  | 规则类型 | `ruleType` | 必填，取 `normalizeQualityRuleType` 封闭词表（2.4 没有规则类型列，必须在此承载） |
  | 目标表 | `targetTable` | 必填，**裸表名** |
  | 目标字段 | `targetField` | 可选，**裸列名**（单字段规则如 NOT_NULL/VALUE_RANGE 必填，复用既有 `design-spec` 校验） |

- 两条 mapping 均以 `ruleCode` 为唯一键（一条规则只允许一条映射）：解析器按 `ruleCode` 判重（重复为 parse error）；**删除 mapping.code**（文档与 `operation=design` 入参均不再有映射编码），下游 `delta.ts` / `code_scaffold` 中 `mapping.code` 用法同步改为 `ruleCode`。
- `targetLayer` 不落文档：解析时由 `targetTable` 查 `tableMappings` 反推（查不到为空串）。
- **字段归属唯一化**：
  - 2.3 表（规则编码/规则名称/业务含义/异常处理说明/负责人/备注）是清洗业务字段唯一权威，删除 `cleaningMappings` 的 `meaning / owner / exception` 兜底。
  - 2.4 表（规则编码/规则名称/业务含义/严重级别/处置动作/触发方式/验收标准/metricRef/负责人/备注）是质检业务字段唯一权威，删除 `qualityMappings` 的 `severity / handling / trigger / acceptance / threshold / metricRef / meaning / owner`。
  - 清洗 `action / params / version` 与质检 `params` 由 SQL 锚点（`-- @cleaning` / `-- @quality`）承载，本地 preflight/projector 不消费，不再进入 2.8。
  - 文档/入参层面删除 mapping 字段：`code / engine / targetFields / targetLevel / params / priority / executionOrder / version / exception / meaning / owner / threshold / acceptance / metricRef / severity / handling / trigger`。
  - 校验层面调整：
    - `dsh-agent` 的 `preflight.ts` 删除 `cleaning-target-layer-mismatch`、`severity-downgraded`、`threshold-drift`、`handling-drift`（后三者是同一 JSON 模型内两处字段互相打架的产物）。
    - `contracts` 的 `design-spec.ts` 删除依赖 `targetLayer` 的清洗校验分支：`cleaning-target-layer-missing`、`invalid-mapping-layer`、`cleaning-target-layer-undeclared`、`invalid-table-ref-format`（清洗目标层相关部分）；同时把消息中已删除的 `mapping.code` 插值替换为 `ruleCode`。`duplicate-cleaning-mapping` / `duplicate-quality-mapping` 保留但按 `ruleCode` 判重。

**下游兼容（重要）**：

- **TypeScript 内存类型保留派生字段（optional），不做删除**：`WarehouseDesignCleaningMapping` 保留 `targetLayer? / meaning? / exception? / owner?`；`WarehouseDesignQualityMapping` 保留 `severity? / handling? / trigger? / acceptance? / threshold? / metricRef? / meaning? / owner?`。
- 由解析器在解析阶段从 2.3/2.4/2.1 派生回填这些字段（不落文档）：
  - 清洗 mapping：`targetLayer`（`tableMappings` 中 `targetTable` 对应层）、`meaning/exception/owner`（2.3 条目）
  - 质检 mapping：`metricRef`、`severity/handling/trigger/acceptance/meaning/owner`（2.4 条目）
- `preflightDesignDocModel`、`resolveQualityDesignFields` / `resolveQualityAcceptance`（`design-spec.ts`）、`code_scaffold`、`delta.ts` 保持现有字段读取方式；**唯一需要改的消费点是 `mapping.code` → `ruleCode`**（`delta.ts`、`df-code-mode`）。
- `normalizeQualityRuleType / normalizeQualitySeverity / normalizeQualityTrigger / normalizeQualityHandling / normalizeCleaningAction` 等导出保持不删（被 projector/design-spec 复用）。
- Zod schema 中 mapping 字段保持 optional（`.passthrough()` 现状），不落盘；`operation=design` 入参 schema 仅开放 2.8 定义的字段。

### 决策 4：删除 record-gate 身份绑定字段与本地墓碑

- 删除模型字段：`assetId`、`proposedId`、`docRef`、`changeStatus`、`contentHash`、`extra`（含 `sqlRuleValidation` 回执缓存）、`documentHash` 及 `DesignDocModel.extra`。
- TypeScript 与 Zod 删除上述字段；`schemaVersion` 保留为内存常量标识（或随实现升级），不再有 hash 字段。
- `contracts` 的 `record-gate.ts`：
  - 删除身份逻辑与对应导出：`ownId / dtoCode / assetIdTail / explicitAssetId / bindingPatch / baseRecord` 中依赖 `assetId/proposedId/docRef/changeStatus/extra` 的部分。
  - 删除对应 GateIssueCode：`missing-stable-id`、`missing-proposed-id`、`unsupported-cleaning-version` 中依赖 `cleaningVersion/assetId` 的判定、以及 R-CL2 `assetIdTail(proposedId) !== code` 的 `invalid-semantics` 判定；保留按 `code + fields` 的结构校验（如指标来源必需、清洗版本格式之外的结构约束）。
  - 保留 `normalizeQuality*` / `normalizeCleaningAction` 等被其他模块导入的导出。
- `dsh-agent` 的 `preflight.ts` 删除命名契约里的身份校验三项：`missing-identity-id`、`identity-prefix-mismatch`、`code-asset-id-mismatch`；保留 `code-format-invalid` 与表名规范校验。
- `verify.ts`：`designDocItemIdentity` 收敛为按 `item.code`（及 `fields.ruleCode/metricCode/qualityCode` 别名）；删除跨身份重复判定与 `E_DESIGN_DOC_ID_IMMUTABLE`（依赖 `previous`）。
- **删除条目语义**：删除行 = 删除条目，不再支持 `changeStatus=removed` 本地墓碑；资产删除由后端 `batchId` 机制处理。具体路径：
  - `upsert` 仅新增/归并条目，不支持删除；
  - `design` 整体替换会自动移除本轮未提交的 `layers/tableMappings/cleaningMappings/qualityMappings/valueDomains/metricDrills/fieldHierarchies/fieldAliases` 项（沿用现有整体替换告警）；
  - 指标/清洗规则/质检规则/交付对象/验收项的删除通过行级工具删除 Markdown 行（或手工删行）完成；
  - 修改 `code` 视为"删除旧条目 + 新增条目"，需同步删除旧行（否则重复/引用校验报错）。
- `changeStatus` 不再持久化：仅在 `code_taskPackage` 计算 delta 时，将"当前解析模型 vs 上一快照"的差集以内存临时字段注入模型副本（见 §4.4）。
- 所有 `item.changeStatus !== 'removed'` 的过滤可简化为直接读取（保留判空即可），涉及：`projector.ts`、`design-spec.ts`、`grain.ts`、`grain-support.ts`、`metric-lineage.ts`、`verify.ts`、`versioning.ts`、`record-gate.ts`、`dsh-agent` 的 `preflight.ts`、`mapping.ts`、`df-code-mode`、`df-docs-mode`。

### 附加收敛

- **指标粒度字段**：2.2 表只承载统计粒度 `fields.metricGrain`，不承载旧 JSON 独有、markdown 无法表达的指标 `fields.grain`；因此粒度契约（`designDocGrainIssues`）与粒度支撑检查（`designDocGrainSupportIssues`）对指标按 `fields.grain ?? fields.granularity ?? fields.metricGrain` 取值（前两者仅为旧模型测试/入参兼容），dsh-agent 不再做「复制 metricGrain 到 grain」的校验兜底。
- **值域枚举**：2.5 仅支持 `code=label（序号:n）`（后端 parser 事实限制）；`WarehouseDesignValueDomainValue` 收敛为 `code / label / ordinal`，删除 `description / aliases / parentCode`；同步删除 `design-spec.ts` 中值域扩展属性校验与 `parentByCode` 层级环检测（约 2097-2169 行）及 `diagnostic-codes.ts` 中对应映射。提示词同步删除扩展属性描述。有层级统一走 2.5 引用表 `parent_col` 模式。
- **2.5 枚举/引用表互斥**：`source=引用表` 时枚举值留空且 `sourceTable` 合法；`source=内嵌枚举` 时枚举值非空且 `sourceTable` 留空；冲突/缺失由解析/校验报错。
- **校验基线与相对摘要**：删除 `.vds/design-docs/<域>.issues.json`、`readIssueBaseline / writeIssueBaseline / issueBaselinePathForDocument` 及 `docs_designDoc validate/finalize` 的 `issueSplit / issueSummary` 输出（`issue-diff.ts` 及其测试移除）。
- **`cleaningWarnings`（清洗元数据变更提示）**：其引用 `caliberVersion` 已删除，且依赖字段大多不再持久，删除该提示。
- **模型清理**：删除 `DesignDocVerification.actualDocumentHash/expectedDocumentHash`、`DesignDocIssueCode` 中已废码（`E_DESIGN_DOC_DOC_HASH / E_DESIGN_DOC_PROJECTION_MISMATCH / E_VERSION_* / E_PREDECESSOR_MISSING`）、`DesignDocPathInfo.modelPath`、`path.ts` 的 `designDocModelRelativePath`、`itemContentHash / normalizeStoredHash / VerifiedModel`、`dsh-agent` 的 `sha256Text`（仅剩自检用途则内联或保留为私有工具）。
- **旧格式布局**（9 章 / merged-v1）：删除 JSON 前先用现有迁移能力（现有 JSON 模型 + 新版 projector）一次性规范化为 merged-v2（同时补齐 2.1 物理表映射 / 2.8 两表 / 粒度词典）；删 JSON 后 `parseDesignDocModel` 仅识别 merged-v2，遇到旧布局返回 `E_DESIGN_DOC_LAYOUT_LEGACY`。

---

## 4. 目标架构与数据流

### 4.1 读路径

```
docs/<域>/<域>_数仓设计.md
  └─ parseDesignDocModel(document)          （contracts，纯函数，无状态）
       ├─ layout: 'merged-v2' | 'legacy' | 'unknown'
       ├─ model: DesignDocModel             （内存视图，不落盘）
       └─ issues: DesignDocParseIssue[]     （severity + section / line 定位）
  └─ 下游校验复用（解析出的 model 直接传入，接口不变）
       ├─ preflightDesignDocModel(model, referenceContext)
       ├─ warehouseDesignSpecIssues(model)
       └─ runDocsCorpusPrecheck({ model, ... })
```

### 4.2 写路径（`docs_designDoc`）

```
读 md → parseDesignDocModel
     → 若存在 error 级 parse issue：拒绝写入（E_DESIGN_DOC_PARSE_FAILED，返回 issues）
     → 合并调用方 items / design（内存）
     → 结构校验（schema / 重复 code / 映射闭合 / 分层声明等）
     → projectDesignDocModel(model, 当前文档)     （规范化重投影）
     → 原子写 md（md 为唯一落盘文件）
     → store 追加版本节点（基于文本 diff 生成 patches；先并入未提交 staging）
     → store.noteSelfWrite
```

- 不写 `.vds/design-docs/*.json`。
- `validate / finalize`：parse → parse issues（error 视同阻断级问题）+ preflight + corpus dry-run；`finalize` 在存在阻断级错误时返回 `E_PREFLIGHT_FAILED` / `E_CORPUS_PRECHECK_FAILED`；不再有 stale 分支、自动重投影分支、hash 校验。
- **投影覆盖语义**：
  - 投影托管章节（1.4/1.5/1.7、2.1~2.8）每次成功写入都会以"解析模型 + 本次合并"重投影，未变更内容按规范格式还原（空白/占位符等格式可能被规范化）；非托管自由章节（1.1/1.2/1.3/1.6）保持不动。
  - 解析器对无法理解的内容（未知列头、列数不符、非法行格式、无法解析的清单）报 error（不静默丢弃），因此"存在不可表达手改"时写入会被 `E_DESIGN_DOC_PARSE_FAILED` 阻断，不会吞掉用户内容。
  - 需要精确局部修改时使用行级工具（`vds_patchLines`），不触发整节重投影。

### 4.3 行级修订路径（保留 VDS）

- `vds_patchLines / vds_patchCode` 机制不变：行区间 / 指纹 / 上下文锚点校验、降序应用、provenance=`user` 行保护、staging → `vds_commitVersion`。
- 删除设计文档"托管章节禁止行级 patch"的拦截（`dsh-agent/src/core/vds/store.ts` 中 merged-v2 托管小节与旧 9 章 5/6/7/9 章两个分支），删除 `rebaseDesignDocModelAfterAgentWrite` 及对设计文档模型 store 的依赖。
- 版本链/快照继续由 `VdsStore` 维护，与 JSON 模型无关。

### 4.4 code 侧

- `code_taskPackage` / `code_scaffold`：`designDoc` 参数的加载从 `loadVerifiedDesignDocModel` 改为 `parseDesignDocModel`；输出字段 `designDocModel`、`design`、`delta` 形状保持不变。
- **delta 基线定义**：取当前解析模型 vs `.vds/versions/<safeArtifactName(doc)>` 中**最近一次快照**解析出的模型（若有多个，取"当前 md 之前"的最后一个；若最近快照文本与当前 md 相同则取前一个）；差集包含 `added / changed / removed`（removed 由基线中存在而当前不存在的 code 得出），以内存临时字段注入模型副本后交给 `buildDesignDelta`。无基线快照或解析失败时 `hasChanges=false`、各项为空数组。基线按会话/快照语义可扩展，但不得持久化 `changeStatus`。

### 4.5 右键回写语义规约

- 不再读取/校验 `.vds/design-docs/*.json`；保留路径校验、编辑器脏检查、上传 `docs/**/*.md + sql + ddl`。
- 是否可上传由后端解析返回诊断决定（与现状后端行为一致）。

### 4.6 会话回滚

- `.vds/versions/*` 与 `index.db` 继续跟踪/恢复；`.vds/design-docs/*` 不再跟踪。
- 旧检查点 manifest 中若残留 `.vds/design-docs/*` 键，恢复时按缺失容忍跳过；这些旧 JSON 恢复后也不会被任何读路径使用（不会"复活"影响行为），可选由清理脚本删除。

---

## 5. Markdown 章节与表格规范变更

### 5.1 章节骨架（`contracts/src/design-doc-model/outline.ts`）

- 第 1 部分（分析需求）：1.1~1.7 不变（1.4/1.5/1.7 为投影托管）。
- 第 2 部分（数仓设计）：2.1~2.7 不变；**新增 `2.8 物理实现映射`（managed=true，投影托管）**。
- 总章节数由 14 增至 15（`docs_scaffold` 返回 `sections` 同步更新；现有返回值 `parts: 2, sections: 16` 按实际计数修正）。
- 各投影托管章节由 projector 生成；用户/Agent 手改合法，由解析器+校验工具处理，不再报 stale。
- 文档开头说明块删除"请勿手改托管表格"表述，改为说明列头规范与校验方式。

### 5.2 2.1 内容布局

- 无分层且无表映射时（空模型骨架）：输出 `（待设计轮定义：调用 docs_designDoc operation=design 提交 layers 与 tableMappings。）`（保持现状文案）。
- 否则依次输出：
  1. 分层表（现有列：层编码 | 层名称 | 职责定义 | 选层判据 | 本层表数 | 本层物理表）——解析器只读取 `层编码` 与 `职责定义`。
  2. 可选「粒度词典」块：`#### 粒度词典` + ```json 围栏——仅在 `grainVocabulary` 非空（`entities` 或 `rollups` 至少一项非空）时输出。
  3. `#### 物理表映射` 子标题 + 物理表映射表（决策 2 所列 8 列；按层顺序 + 表名字典序排序）；无映射时该子标题下输出 `（暂无物理表映射）`。
  4. 通用设计与覆盖原则（`WAREHOUSE_DESIGN_PRINCIPLES` 渲染的文本，解析器忽略、不进入模型）。

### 5.3 2.8 物理实现映射（新增）

- 2.8 章节内固定两个 H4 子节（与 1.4 的 `#### 业务交付对象` 风格一致，便于解析定位）：
  - `#### 2.8.1 清洗物理映射`：清洗物理映射表（规则编码 | 源表 | 目标表）；无数据时输出 `（暂无清洗物理映射）`。
  - `#### 2.8.2 质检物理映射`：质检物理映射表（规则编码 | 规则类型 | 目标表 | 目标字段）；无数据时输出 `（暂无质检物理映射）`。
- 行顺序：分别按 `design.cleaningMappings` / `design.qualityMappings` 数组顺序输出（解析不依赖顺序）；两张表列头为封闭规范，由 `WAREHOUSE_DESIGN_TABLE_SPECS` 新增条目定义并校验。
- 2.8.1 行的 `目标表` 取模型 `targetTable` 原值（模型约定为裸表名）；解析器保留原文（不静默改写，非规范写法交由 `design-spec` 告警）。

### 5.4 2.2 指标定义（16/18 列）反解析映射

| 列 | 模型落点 |
|---|---|
| 指标编码 | `item.code` |
| 指标名称 | `item.name`（不再写 `fields.name`；入参若带 `fields.name` 则归一为 `item.name`，两者冲突报校验错） |
| 指标别名 | `fields.aliases`（按「、」拆分后存 JSON 数组字符串） |
| 业务域/主题 | `fields.domain` |
| 业务定义 | `fields.definition`（历史 `caliber` 等字段已属 2.2 禁用 legacy 字段，不参与反解析；合并展示视为有损聚合） |
| 单位 | `fields.unit` |
| 统计粒度 | `fields.metricGrain` |
| 来源表 | 复用 `validateMetricSourceTable` / `parseMetricSourceSpecField` / `resolveMetricSourceSpec`：单来源无元数据 → `fields.sourceTable`；单来源带 `{...}` 元数据或多来源（UNION_*/FULL_OUTER）→ `fields.sourceSpec`（`combine` 正确、结构化 sources） |
| 目标表 | `fields.targetTable`（「、」分隔的「库.表」列表，原样规范化保存） |
| 可加性 | `fields.additivity` |
| 指标方向 | `fields.direction` |
| 舍入精度 | `fields.rounding` |
| 可下钻维度 | `design.metricDrills[]`：`{ metricCode, sliceableBy: [canonical SourceField ID] }`（三段式转 canonical，引擎取 2.1 物理表映射 `engine`，缺省 `hive`；空单元格不生成条目）。`fields.sliceableBy` 不再落盘；为兼容入参，写路径若收到 `items[].fields.sliceableBy` 则自动并入 `design.metricDrills` 对应条目（冲突时以 design 为准并提示） |
| 下钻路径 | `fields.drillPaths` |
| 负责人 | `fields.owner` |
| 备注 | `fields.remark` |
| 派生方式 / 窗口规格（18 列扩展） | `fields.derivation` / `fields.windowSpec`（16 列表头时缺省；18 列时非窗口指标可能显式写 `SINGLE_AGG`，解析保留该值） |

- 解析器接受 16 列与 18 列两种表头（按列头精确匹配判断），不合法列头/列数返回行级解析诊断。

### 5.5 2.3 / 2.4 / 2.5 / 2.6 / 2.7 反解析映射

- 2.3：`规则编码→code`、`规则名称→name`、`业务含义→fields.meaning`、`异常处理说明→fields.exception`、`负责人→fields.owner`、`备注→fields.remark`。
- 2.4：`规则编码→code`、`规则名称→name`、`业务含义→fields.meaning`、`严重级别→fields.severity`、`处置动作→fields.handling`、`触发方式→fields.trigger`、`验收标准→fields.acceptance`、`metricRef→fields.metricRef`、`负责人→fields.owner`、`备注→fields.remark`。
- 2.5：8 列 → `design.valueDomains[]`；枚举值按「；」拆条目、`code=label（序号:n）` 解析为 `{code,label,ordinal}`；`引用字段` 按「、」拆分三段式并转回 canonical SourceField ID（`toCanonicalSourceFieldId`，引擎取 2.1 物理表映射 `tableMappings[].engine`，缺省 `hive`）。强制 `source` 与 `values/sourceTable` 互斥。
- 2.6：`子字段/父字段/备注` → `design.fieldHierarchies[]`（三段式 → canonical，引擎来源同上）。
- 2.7：`字段/字段别名/备注` → `design.fieldAliases[]`（别名按「、」拆分，canonical 同 2.6）。

### 5.6 1.4 / 1.5 / 1.7 反解析

- 1.4 `#### 业务交付对象` 下条目 `- <code>：<名称>（粒度=<grain>；承载指标=<materializes>；面向=<audience>；场景=<scene>）`：
  - `deliveryObjects[]`：`{ code, name, fields: { grain, materializes, audience, scene } }`（空括号/缺省键省略）。
  - 解析规则：按前缀 `- ` 与第一个全角冒号 `：` 拆 code / 余文；尾部若存在成对全角括号 `（…）` 则其内按 `；` 拆 k=v，仅识别白名单键（粒度/承载指标/面向/场景）；无括号则整段为名称。白名单键之外的 `；`/`（）` 不切分；出现无法配对的括号或未知键形态报 parse error（不静默）。
- 1.5 `#### 验收项` 下条目 `- <code>：<名称>；验收标准=<criteria>`：`acceptanceItems[]`。
- 1.7 待确认问题表（问题编号 | 待确认问题 | 分类 | 是否阻断 | 影响 | 状态）：`openQuestions[]`（`affects` 按「、」拆分，`blocking` 由「是/否」还原；缺省分类/状态按投影默认值 `other` / `open`；`暂无待确认问题。` → 空数组）。

### 5.7 解析器通用约定（边界与确定性）

- **空占位符**：
  - 2.1 分层表为空（`（待设计轮定义：…）`）→ `layers=[]`、`tableMappings=[]`；2.1 物理表映射为空占位 `（暂无物理表映射）` → `tableMappings=[]`。
  - 2.2~2.7 章节为 `（暂无指标定义）` / `（暂无清洗规则）` / `（暂无质检规则）` / `（暂无值域定义）` / `（暂无字段层级）` / `（暂无字段别名）` → 对应集合为空（非错误）。
  - 2.8 两张表的空占位 `（暂无清洗物理映射）` / `（暂无质检物理映射）` → 映射为空；1.4/1.5 的 `- 暂无` → 空列表。
  - 除上述精确占位文本外，任何无法解析的行都报 error。
- 表格单元格反转义：`\\|` → `|`，`<br>` → 换行；空单元格视为未声明。
- 章节定位：按 `## <part>` / `### <no> <title>` 匹配 `MERGED_DOCUMENT_PARTS`；未知章节、缺失必需章节、未知列头、列数不符给出带 section/行号的解析诊断，不崩溃。
- **行号**：1 基；每个解析问题含 `{ code, severity: 'error' | 'warning', message, section?, line?, field? }`。
- **重复 code**：同一集合内重复 code 在 parse 阶段报 error（verify 保留对 upsert 入参的重复检查）。
- **排序/确定性**：
  - 2.2 指标、2.3 清洗、2.4 质检、2.6 字段层级按表内行序解析（顺序不参与语义）；
  - 2.5 值域按编码排序输出、2.7 字段别名按字段排序输出（projector 已排序，解析不依赖顺序）；
  - 2.1 分层按标准层序、物理表映射按层序+表名排序；2.8 按对应规则顺序；
  - round-trip 测试要求对 projector 输出逐字等价（`project(parse(project(doc))) === project(doc)`）。
- **canonical 化引擎**：2.2 可下钻维度 / 2.5 usedBy / 2.6 / 2.7 的三段式转 canonical 时，引擎取 2.1 物理表映射中该表 `engine`（2.7/2.6 表不存在映射时默认 `hive`）。
- **`1.4/1.5` 语法**：见 §5.6；带特殊字符的名称以投影器 `escapeCell` 转义为准，反转义后必须可还原。
- **校验工具 issue 归属**（按模块审查）：indicators→2.2、cleaningRules→2.3、qualityRules→2.4、deliveryObjects→1.4、acceptanceItems→1.5、openQuestions→1.7、layers/tableMappings→2.1、valueDomains→2.5、fieldHierarchies→2.6、fieldAliases→2.7、cleaningMappings/qualityMappings→2.8、metricDrills→2.2、grainVocabulary→2.1；解析问题按自身 `section` 归属；无法归属的 issue 仅在不过滤时返回。

---

## 6. `contracts` 改造

### 6.1 新增 `contracts/src/design-doc-model/parser.ts`

```ts
export interface DesignDocParseIssue {
  code: string;
  severity: 'error' | 'warning';
  message: string;
  section?: string;
  line?: number;
  field?: string;
}
export interface ParsedDesignDoc {
  layout: 'merged-v2' | 'legacy' | 'unknown';
  model: DesignDocModel;
  issues: DesignDocParseIssue[];
}
export function parseDesignDocModel(document: string): ParsedDesignDoc;
```

- 与 `projectDesignDocModel` 互为镜像；规范文档 round-trip 等价。
- 新增诊断码（`diagnostic-codes.ts`）：`E_DESIGN_DOC_LAYOUT_LEGACY`、`E_DESIGN_DOC_LAYOUT_UNKNOWN`、`E_DESIGN_DOC_SECTION_MISSING`、`E_DESIGN_DOC_SECTION_UNKNOWN`（warning）、`E_DESIGN_DOC_SECTION_TITLE_MISMATCH`（warning）、`E_DESIGN_DOC_TABLE_HEADER_INVALID`、`E_DESIGN_DOC_TABLE_ROW_INVALID`、`E_DESIGN_DOC_CELL_INVALID`、`E_DESIGN_DOC_ENTRY_INVALID`、`E_DESIGN_DOC_DUPLICATE`、`E_DESIGN_DOC_MAPPING_DUPLICATE`、`E_DESIGN_DOC_MAPPING_UNKNOWN_RULE`、`E_DESIGN_DOC_GRAIN_VOCAB_INVALID` 等；均带 `section/line`。解析码不映射后端诊断码，统一在 `DESIGN_DOC_PARSE_DIAGNOSTIC_CODES` 导出。
- 解析阶段完成必要的归一化（三段式→canonical、表引用拆分、值域/别名/列表拆分、mapping 派生字段回填、targetLayer 反推）。
- 遇到 legacy 布局：`layout='legacy'`、model 为空、附带 `E_DESIGN_DOC_LAYOUT_LEGACY` error（不尝试旧格式内容迁移）。

### 6.2 `verify.ts`

- 删除 `verifyDesignDocProjection` 与 `E_DESIGN_DOC_DOC_HASH` / `E_DESIGN_DOC_PROJECTION_MISMATCH`。
- `verifyDesignDocModel` 保留：schema 形状、code 格式与重复（按 code / ruleCode 别名去重）等纯内存校验；删除 `previous` 相关的不可变 ID 校验与 `E_DESIGN_DOC_ID_IMMUTABLE`。

### 6.3 `types.ts` / `schema.ts`

- `DesignDocItem`：删除 `assetId / proposedId / docRef / extra / changeStatus / contentHash`；保留 `code / name / fields`。
- `DesignDocModel`：删除 `documentHash` 与 `extra`。
- `WarehouseDesignCleaningMapping`：文档持久字段为 `ruleCode / sourceTable? / targetTable?`；`targetLayer? / meaning? / exception? / owner?` 保留为 **optional 内存派生字段**（不落文档、不参与 round-trip）。
- `WarehouseDesignQualityMapping`：文档持久字段为 `ruleCode / ruleType? / targetTable? / targetField?`；`severity? / handling? / trigger? / acceptance? / threshold? / metricRef? / meaning? / owner?` 保留为 optional 内存派生字段。
- `WarehouseDesignValueDomainValue`：删除 `description / aliases / parentCode`。
- 删除 `DesignDocVerification.actualDocumentHash/expectedDocumentHash`、`DesignDocIssueCode` 中已废码、`DesignDocPathInfo`（改为不含 `modelPath` 的路径信息）。
- Zod schema 同步收敛（注意原有 mapping/item schema 为 `.passthrough()`，删除字段后对未知键宽容策略保持不变；`operation=design` 入参 schema 在 docs-mode 单独收敛为 2.8 字段）。
- `warehouseDesignTableMappingSchema.code` 保留必填。

### 6.4 `record-gate.ts`

- 删除身份绑定与提案状态逻辑；保留按 `code`/`fields` 的条目结构校验（指标来源/状态、清洗/质检结构约束等）。
- 删除 GateIssueCode：`missing-stable-id`、`missing-proposed-id`、依赖 `cleaningVersion/assetId` 的 `unsupported-cleaning-version`、依赖 `assetIdTail(proposedId)` 的 `invalid-semantics`。
- `designDocItemIdentity` 收敛为 `code` 或 `fields.ruleCode/metricCode/qualityCode` 别名。
- 保留 `normalizeQualityRuleType / normalizeQualitySeverity / normalizeQualityTrigger / normalizeQualityHandling / normalizeCleaningAction` 等被其他模块引用的导出。

### 6.5 `versioning.ts`

- 删除 `designDocVersionIssues` 及版本字段强校验（`E_VERSION_MISSING / E_VERSION_FORMAT / E_VERSION_NOT_BUMPED / E_PREDECESSOR_MISSING`）。
- 新增 `designDocChangeWarnings(previous: DesignDocModel, current: DesignDocModel): DesignDocIssue[]`：按决策 1 的模型级字段集合比较（指标/清洗/质检 + design 对应映射/下钻），输出 warning（不阻断）。
- 未使用的 `CALIBER_KEYS / CLEANING_KEYS` 按新键集更新或移除。

### 6.6 `path.ts` 与调用点

- 删除 `DESIGN_DOC_MODEL_DIRECTORY`、`designDocModelPathForDoc`、`designDocModelRelativePath`、`DesignDocPathInfo.modelPath`。
- 保留/新增 `designDocPathInfo(docPath): { docPath, domain } | null`（用于文档路径白名单与域提取）。
- 更新调用点：`df-docs-mode`、`df-code-mode`、`theia-ext/assets-proposal-service.ts`、`theia-ext/file-browser-view.tsx`。

### 6.7 `design-spec.ts` / `projector.ts` / `outline.ts`

- `WAREHOUSE_DESIGN_TABLE_SPECS` 新增列规范：`physicalTableMappings`（2.1 物理表映射）、`cleaningPhysicalMappings`（2.8.1）、`qualityPhysicalMappings`（2.8.2）。原 `layers / metrics / cleaning / quality / valueDomains / fieldHierarchies / fieldAliases` 列头不变（`metrics` 16+2 扩展列逻辑保留）。
- `projector.ts`：
  - 2.1 输出分层表 + 可选粒度词典块 + 物理表映射表 + 原则。
  - 新增 2.8 输出（两张表 + 空占位）。
  - 删除 mapping 兜底读取（2.3 的 `exception/meaning/owner`、2.4 的 `severity/handling/trigger/acceptance/metricRef/meaning/owner` 改为只读 rule item）。
  - `resolveQualityDesignFields` 保留读取 `mapping.ruleType`（来自 2.8）与 rule item fallback。
  - 清理 `changeStatus === 'removed'` 过滤（保留为无效字段判断移除）。
- `outline.ts`：`DESIGN_SECTIONS` 追加 `2.8 物理实现映射`（managed=true）；更新 `MERGED_DOCUMENT_INTRO` 文案（去掉"请勿手改托管表格"）。
- `design-spec.ts` 校验调整（准确归属）：
  - 删除清洗校验中依赖 `targetLayer` 的分支：`cleaning-target-layer-missing`、`invalid-mapping-layer`、`cleaning-target-layer-undeclared`、依赖 `targetLayer` 的 `invalid-table-ref-format`；`cleaning-target-layer-mismatch` 在 `dsh-agent/preflight.ts` 删除。
  - `duplicate-cleaning-mapping / duplicate-quality-mapping` 按 `ruleCode` 判重；消息中的 `mapping.code` 改为 `ruleCode`。
  - 删除值域扩展属性校验（`description / aliases / parentCode` 及层级环检测）。
  - 其余 `warehouseDesignSpecIssues / designRuleColumnSpecIssues / metricSemspecSpecIssues` 等保留（输入由解析器提供）。
- 注：`severity-downgraded / threshold-drift / handling-drift / cleaning-target-layer-mismatch` 实际位于 `dsh-agent/src/core/design-doc-model/preflight.ts`，不在 `design-spec.ts`，删除工作落在 §7.5。

---

## 7. `dsh-agent` 改造

### 7.1 模型加载与存储（`core/design-doc-model/store.ts`）

- 保留：`emptyDesignDocModel`（纯内存构造，删除 `documentHash` 参数）；`sha256Text` 仅在文档内部自检需要时保留（可内联为私有函数）。
- 删除：`readDesignDocModel / writeDesignDocModel / loadVerifiedDesignDocModel / rebaseAgentDesignDocModel / modelPathForDocument / readIssueBaseline / writeIssueBaseline / issueBaselinePathForDocument / itemContentHash / normalizeStoredHash / VerifiedModel`。
- 新增：`readDesignDocDocument(workspace, docPath)` → 读取 md 文本并调用 `parseDesignDocModel`，返回 `{ document, parsed }`。
- `normalizeDesignDocModel(input)`：去掉 `documentHash` 与 `previous` 身份/状态计算，仅做字段归一化与旧 delivery 物理字段迁移（`migrateLegacyDeliveryToDesign` 保留，兼容旧入参）；不再计算 `contentHash/changeStatus`。
- `mapping.ts`：`mergeModelItems` 归并身份改为 `code`（及 `fields.ruleCode/metricCode/qualityCode` 别名）；删除 `assetId/proposedId/docRef/extra/sqlRuleValidation` 保留逻辑；`normalizeModelItemInput` 的身份键收敛（移除 `assetId/proposedId/docRef/changeStatus/contentHash`）；`STRUCTURED_FIELD_KEYS` 保留解析/校验仍消费的结构化键（如 `aliases / params / sourceSpec / windowSpec`）。

### 7.2 `df-docs-mode`

- 系统提示词更新：
  - 删除"托管章节禁止手改/禁止行级 patch"、hash/stale 相关描述；行级纪律改为"模块审查 → `vds_readOutline/vds_readBlock` 定位 → `vds_patchLines` 行级修改"。
  - operation=design 的入参按 2.1 物理表映射 / 2.8 物理实现映射裁剪（只接收 §3 决策 2/3 定义的字段）；2.3/2.4 业务字段通过 upsert items 提交；**质检 `ruleType` 只能经 `operation=design` 的 `qualityMappings[].ruleType` 提交**；upsert items 携带 `ruleType/type` 时返回 `E_DESIGN_DOC_FIELD_NOT_ALLOWED` 并提示改用 design。
  - 值域枚举不再描述 `parentCode/aliases/description` 扩展属性；2.5 说明引用字段/2.6/2.7 字段引用仍需「库.表.列」三段式（解析器自动转 canonical）。
  - 删除"caliberVersion/cleaningVersion 必填与升版纪律"硬约束表述与命名契约中 `assetId/proposedId` slug 要求（改为：`code` 即语义规约资产 ID 末段 slug；指标/清洗/质检 `^[a-z][a-z0-9_]*$`）。
  - 写入纪律：指标/清洗/质检/交付对象/验收项的删除通过行移除或 design 整体替换，无墓碑标记。
- `docs_scaffold`：生成骨架 md（含 2.1 含物理表映射占位、2.8 占位），写盘 + `noteSelfWrite` + `ensureVersioned`（创建 v1 快照，author=platform）；返回 `sections` 同步更新；不写 JSON。
- `docs_designDoc` 参数 schema 同步收敛：`items` 仍为通用 object（schema 层可保留），`design` 相关字段只保留新规范字段；新增可选 `section?: string` 仅用于 `validate`。
- 各 operation 行为：
  - `validate/finalize`：读 md → parse → 合并 `parseIssues`（error 计入阻断）+ `preflightDesignDocModel` + `runDocsCorpusPrecheck`；输出移除 `documentHash / issueSplit / issueSummary`；`finalize` 阻断失败码保持 `E_PREFLIGHT_FAILED` / `E_CORPUS_PRECHECK_FAILED`。若 `section` 提供：按 §5.7 归属规则仅返回归属该章节的 issues（含该章节的 parse issues；无归属 issue 不返回）。
  - `upsert`：parse（存在 error 级 parse issue → 返回 `ok:false, code:'E_DESIGN_DOC_PARSE_FAILED'` + issues，不写盘）→ `mergeModelItems` → 结构校验（schema/重复 code/禁用字段如 items.fields.ruleType）→ `normalizeDesignDocModel` → `projectDesignDocModel` → 写 md → 追加版本节点。删除 `canAutoReproject`、stale 分支、`E_DESIGN_DOC_ID_IMMUTABLE` 分支、`cleaningWarnings`。
  - `design`：parse（同上失败处理）→ 整体替换 `design` → 与解析出的旧 design 对比输出移除告警（沿用现有整体替换语义告警：表映射/值域/下钻/层级/别名/映射）→ 校验（分层声明、tableMappings/deliveryCode/materializes 引用、ruleCode 闭合、映射唯一等既有规则，按决策 3 收敛）→ 写 md → 追加版本节点。
  - `rebuild`：merged-v2 下等价于"解析当前 md → 规范化重投影重写"（用于修复排版/占位符等规范问题）；有 error 级 parse issue 时拒绝并返回 issues（不丢数据）；legacy/unknown 布局返回 `E_DESIGN_DOC_LAYOUT_LEGACY` / 解析错误。
- 删除 `docs_fixLoopGate` 的保留（与 JSON 无关，保留）；`reference-context.ts` 保留。
- 模块级能力（服务原始初衷）：
  - `parse-doc.ts` 支持 merged-v2：把 `### n.m` 章节视为模块（moduleId=`1.1`..`2.8`，带 part 归属与行区间），使 `vds_readOutline / vds_readBlock / vds_searchBlocks / vds_patchLines` 天然按章节工作；legacy 文档仍按 `## <moduleId>` 解析。
  - **blockId 变化**：merged-v2 文档的 blockId 将由 `artifact#<H2 module>#...` 变为按章节 `artifact#<n.m>#...`；`parse-doc.ts` 变化会改变 `index.db` 中 anchors 的旧 blockId/entityId 映射，实施时对受管文档执行一次 anchors 重建（或依赖 watcher refresh 全量重建），并补测试确认 provenance/user 行保护不依赖旧 blockId。

### 7.3 `core/vds/store.ts`

- 删除：设计文档托管小节的 patch 禁止逻辑（含 merged-v2 与旧 9 章分支）、`rebaseDesignDocModelAfterAgentWrite` 及其对设计文档模型 store 的依赖。
- 新增受管写入版本记录（供 `docs_scaffold` 之后的 `docs_designDoc` 使用）：
  - 接口建议：`appendManagedDocVersion(artifact, previousText, nextText, meta?)`，内部用 `diffLines(previousText, nextText)` + `diffToPatches(previousText, ops)` 生成 patches 列表，`writeSnapshot` 追加 `n+1` 版本节点（author=agent，contentHash=fingerprint(nextText)）。
  - **不变量**：禁止写入 `patches=[]` 的非首版本节点（否则 `provenance()` 重放不会更新行作者，user 行保护坐标会错位）。
  - **未提交 staging 处理**：若该 artifact 存在 run 暂存 patch 尚未 `commitVersion`，在其被 `docs_designDoc` 重投影前，先把其 patches 合并进本次版本记录并清空 staging（或先 `commitVersion` 落为独立版本），避免悬挂 / 重复。
  - `docs_scaffold` 仍通过 `ensureVersioned` 创建 v1（platform 基线），不调用 `appendManagedDocVersion`。
- `commitVersion`、行 patch 校验、provenance 重放、user 行保护、`noteSelfWrite`、watcher 逻辑保持不变。

### 7.4 `df-code-mode`

- `code_taskPackage` / `code_scaffold`：`designDoc` 加载改为 `readDesignDocDocument` + parse；输出 `designDocModel`、`design`、`delta` 结构不变。
- `buildDesignDelta` 基线：按 §4.4 规则从 `.vds/versions` 取上一快照对比，构造含 `changeStatus`（`added/changed/removed`）的内存模型副本后调用；无快照时返回空 delta。
- 将 `mapping.code` 用法改为 `mapping.ruleCode`（`code_scaffold` 中 `mapping.ruleCode ?? mapping.code` 改为 `mapping.ruleCode`）。
- `code_readDesignDoc` 路径白名单改用 `designDocPathInfo`。
- 既有 `changeStatus !== 'removed'` 过滤简化为直接读取。

### 7.5 `core/design-doc-model/preflight.ts` / `record-gate.ts` / `corpus-preflight.ts`

- `preflight.ts`：
  - 删除 `cleaning-target-layer-mismatch`、`severity-downgraded`、`threshold-drift`、`handling-drift`。
  - 删除身份校验：`missing-identity-id`、`identity-prefix-mismatch`、`code-asset-id-mismatch`（保留 `code-format-invalid` 与表名规范等）。
  - 映射校验保持按 `ruleCode` 唯一/闭合；`mapping.code` 相关消息改用 `ruleCode`。
  - `changeStatus` 过滤简化。
- `dsh-agent` 的 `record-gate.ts` 与 `contracts` 对齐（如仍存在包装）。
- `corpus-preflight.ts`：不依赖 `documentHash/changeStatus`，仅使用 model + docPath。

---

## 8. `theia-ext` 改造

### 8.1 右键回写语义规约

- `assets-proposal-service.ts`：
  - `loadVerifiedModel` 改为 `resolveDesignDocPath`（`designDocPathInfo`）+ 脏检查；删除 JSON 读取、`designDocModelSchema.parse`、`verifyDesignDocModel`。
  - `preview/submit` 继续上传 `docs/**/*.md + sql + ddl` 与 `designDocPath/batchId`；错误提示不再提"先由 docs-agent 通过 docs_designDoc 生成定稿"。
- `file-browser-view.tsx` 菜单显隐条件改用 `designDocPathInfo`。

### 8.2 会话回滚

- `workspace-checkpoint.ts`：`VDS_TRACKED_DIRS` 去掉 `.vds/design-docs`；删除 `.vds/design-docs/*.json(.issues.json)` 与设计文档的映射逻辑；旧 manifest 含该键时恢复阶段跳过缺失文件（不报错）。
- `vds-state.ts`：`listVdsKeysForArtifact` / 恢复逻辑移除 `.vds/design-docs` 相关键。
- `turn-checkpoints.ts` / `revert-coordinator.ts`：确认不依赖设计模型 JSON。
- 设计文档回滚继续通过 md 文件 + `.vds/versions` 快照完成。

### 8.3 其它

- `scripts/design-doc-to-semspec.mjs` 读取 `.vds/design-docs/*.json`（并提交 `valueDomains` 的 `description/aliases/parentCode`），改为调用 contracts parser 解析 md 并去除已删字段，或标注弃用并由后端替代。
- `docs/docs-agent-warehouse-naming-spec.md` 中关于 `cleaningMappings.sourceTable`、2.1/2.8 的说明同步更新（建议）；`README.md` 中 `documentHash` 相关说明同步清理（次要）。

---

## 9. 旧数据迁移与清理

**执行时机：Phase 2 切换（删除 JSON 读写路径）之前，作为 Phase 2 的 Step 0。** 此时旧 `loadVerifiedDesignDocModel` 与 JSON 文件仍在。

1. 新增独立脚本 `scripts/migrate-design-doc-single-source.mjs`（不依赖运行时启动副作用）：
   - 对每个 `docs/<域>/<域>_数仓设计.md`：用现有 JSON（旧 `designDocModelSchema` + `verifyDesignDocModel` 逻辑，脚本内保留旧 schema 副本，避免主代码删除后无法运行）读取模型；
   - 用新版 `projectDesignDocModel`（含 2.1 物理表映射、2.8 两表、粒度词典）重投影为 merged-v2；
   - 立即用新 `parseDesignDocModel` 反解析并做 `project(parse(projected)) === projected` 等价校验；
   - 校验失败：保留旧 JSON、输出差异报告，不删除、不覆盖原文（默认 dry-run，需显式 `--apply` 才写盘）。
2. 迁移成功后删除该域 `.vds/design-docs/<域>.json`、`<域>.issues.json`；全部迁移完成后可删除 `.vds/design-docs/` 目录。
3. 残留容忍：dsh-agent 读取路径不再访问 `.vds/design-docs`；回滚恢复旧检查点时容忍 `.vds/design-docs/*` 缺失，恢复出来的旧 JSON 不参与任何逻辑（可选清理脚本删除）。

---

## 10. 影响面清单

### 10.1 `contracts`

| 文件 | 变更 |
|---|---|
| `contracts/src/design-doc-model/parser.ts` | 新增（反解析器） |
| `contracts/src/design-doc-model/types.ts` | 删字段（documentHash/extra、身份/墓碑/extra；mapping 仅保留内存派生 optional；值域扩展属性） |
| `contracts/src/design-doc-model/schema.ts` | Zod schema 同步收敛（passthrough 行为保持） |
| `contracts/src/design-doc-model/verify.ts` | 删 hash/投影/不可变 ID 校验；身份判重收敛 |
| `contracts/src/design-doc-model/versioning.ts` | 删版本强校验；新增模型级变更告警函数；清理 key 集 |
| `contracts/src/design-doc-model/record-gate.ts` | 删身份绑定与相关 GateIssueCode；保留结构校验与 normalize* 导出 |
| `contracts/src/design-doc-model/path.ts` | 删模型路径 API/相对路径函数，保留 `designDocPathInfo` |
| `contracts/src/design-doc-model/design-spec.ts` | 新增 2.1/2.8 表规范；删 targetLayer 相关清洗校验/值域扩展属性校验/映射 code 插值；映射判重按 ruleCode |
| `contracts/src/design-doc-model/projector.ts` | 2.1 扩展表/粒度词典、2.8 输出、去 mapping 兜底、清墓碑过滤 |
| `contracts/src/design-doc-model/outline.ts` | 新增 2.8，文案更新 |
| `contracts/src/design-doc-model/diagnostic-codes.ts` | 新增 parse/layout 诊断码；删除值域扩展属性相关映射 |
| `contracts/src/design-doc-model/index.ts` | 导出 parser 及新类型 |
| `contracts/src/design-doc-model/metric-lineage.ts` | 清理 changeStatus 过滤 |
| `contracts/src/design-doc-model/grain.ts`、`grain-support.ts` | 清理 changeStatus 过滤（§10.1 补充项） |

### 10.2 `dsh-agent`

| 文件 | 变更 |
|---|---|
| `dsh-agent/src/core/design-doc-model/store.ts` | 重构为按需解析；删持久化/基线/rebase；保留纯内存 `emptyDesignDocModel` |
| `dsh-agent/src/core/design-doc-model/mapping.ts` | 归并身份简化、删身份键/回执处理 |
| `dsh-agent/src/core/design-doc-model/preflight.ts` | 删身份三项/漂移/墓碑/已删字段相关检查；消息改 ruleCode |
| `dsh-agent/src/core/design-doc-model/corpus-preflight.ts` | 去 documentHash/changeStatus 依赖（同步入清单） |
| `dsh-agent/src/core/design-doc-model/issue-diff.ts` | 移除（基线功能删除） |
| `dsh-agent/src/core/design-doc-model/record-gate.ts` | 与 contracts 对齐（若存在包装） |
| `dsh-agent/src/core/vds/store.ts` | 删托管章节 patch 禁止 + rebase；新增 diff 驱动的 `appendManagedDocVersion` 与 staging 处理 |
| `dsh-agent/src/core/vds/parse-doc.ts` | merged-v2 按 `### n.m` 章节解析为模块；blockId/anchors 重建说明 |
| `dsh-agent/src/plugins/df-docs-mode/index.ts` | 工具实现、提示词、validate/finalize、rebuild、section 过滤、入参 schema 收敛 |
| `dsh-agent/src/plugins/df-code-mode/index.ts` | 设计模型加载改 parse；`code_readDesignDoc` 路径校验；mapping.code → ruleCode |
| `dsh-agent/src/core/code/delta.ts` | 基线快照差集注入 changeStatus；mapping.code → ruleCode |

### 10.3 `theia-ext` 与脚本/文档

| 文件 | 变更 |
|---|---|
| `theia-ext/src/browser/dataforge/assets/assets-proposal-service.ts` | 去 JSON 门禁，改路径校验 |
| `theia-ext/src/browser/views/file-browser-view.tsx` | 改用 `designDocPathInfo` |
| `theia-ext/src/node/agent/rollback/workspace-checkpoint.ts` | 去 `.vds/design-docs` 跟踪/映射，旧 manifest 容忍 |
| `theia-ext/src/node/agent/rollback/vds-state.ts` | 去 design-docs 键 |
| `scripts/design-doc-to-semspec.mjs` | 改解析 md 并去已删字段，或弃用 |
| `scripts/migrate-design-doc-single-source.mjs` | 新增一次性迁移脚本 |
| `docs/docs-agent-warehouse-naming-spec.md` | 同步 2.1/2.8 说明（建议） |
| `README.md` | 清理 `documentHash` 相关描述（次要） |

---

## 11. 测试计划

### 11.1 新增测试

- 解析器测试落点：`contracts` 当前没有测试目录与测试脚本（仅 build/typecheck），设计文档相关契约测试集中在 `theia-ext/test`。**新增测试统一放 `theia-ext/test/design-doc-parser.test.ts`**（或本期为 contracts 新建 vitest 测试脚本，二者择一并在实施时固定）。
- parser round-trip：规范投影文档 → parse → project 等值（覆盖：空模型骨架、16 列指标、18 列扩展指标、单来源带元数据 sourceSpec、多来源 sourceSpec、窗口派生、2.3/2.4 全列、值域内嵌/引用表、字段层级/别名、1.4/1.5/1.7 块、2.1 分层+粒度词典+物理表映射、2.8 两张表、空表/占位符）。
- parser 容错：错误列头、列数不足、未知章节、非法单元格、重复 code、重复 ruleCode、转义 `\|` 与 `<br>`、1.4/1.5 名称含全角符号、手改非规范排版（额外空白、`—` 占位）→ 精确 section/line 诊断（error/warning）。
- 决策语义：2.3/2.4 权威字段解析；mapping 派生字段回填（targetLayer、metricRef、severity 等）；2.8 列格式校验（裸表名/裸列名/库.表源表）。
- `docs_designDoc`：五个 operation 全流程不产生 `.vds/design-docs` 文件；解析失败（构造坏列头）时 upsert/design/rebuild 返回 `E_DESIGN_DOC_PARSE_FAILED` 且不改写文件；手改 md 后再次 validate/upsert 无 stale 阻断；`section` 过滤仅返回归属章节 issues；`items.fields.ruleType` 被拒绝；`fields.sliceableBy` 自动并入 metricDrills。
- `vds_patchLines`：可 patch 2.1~2.8 章节；provenance/user 行保护在 `docs_designDoc` 写盘后仍正确（含未提交 staging 场景）；`docs_scaffold` 建 v1；docs_designDoc 追加 diff 版本节点；版本变更告警能检出"静默改口径"（warning）。
- code 侧：`code_taskPackage` / `code_scaffold` 从 md 解析获得 `design` 与 `delta`（有/无基线快照、含 removed 差集两种路径）；`mapping.ruleCode` 路径。
- 旧布局：`parseDesignDocModel` 对 legacy 文档返回 `E_DESIGN_DOC_LAYOUT_LEGACY`；迁移脚本 round-trip 成功/失败保留旧 JSON 两条路径。
- blockId/anchors：`parse-doc.ts` 改为章节模块后 anchors 重建与 `vds_readOutline/vds_readBlock` 定位测试。

### 11.2 需改造/删除的既有测试

- `dsh-agent/test/unit/`：`vds.test.ts`（托管章节禁 patch 用例）、`design-doc-preflight.test.ts`、`design-doc-record-gate.test.ts`、`design-doc-dedupe.test.ts`、`design-doc-diagnostics.test.ts`、`design-doc-issue-diff.test.ts`（删除基线相关）、`docs-corpus-preflight.test.ts`、`docs-naming-prompt.test.ts`、`landing-validation.test.ts`、`managed-tools.test.ts`、`corpus-precheck.test.ts`、`code-specs-incremental.test.ts`
- `dsh-agent/test/integration/`：`design-doc-workflow.test.ts`、`code-workflow.test.ts`、`session-isolation.test.ts`、`corpus-precheck.test.ts`、`m6.test.ts`、`watcher.test.ts`（如涉及 design-docs 路径）
- `theia-ext/test/`：`design-doc-projector.test.ts`、`agent-rollback-workspace.test.ts`、`agent-rollback-coordinator.test.ts`、`agent-dsh-revert.test.ts`、`design-doc-grain.test.ts`、`design-doc-metric-lineage.test.ts`、`design-doc-v130-spec.test.ts`、`design-doc-versioning.test.ts`
- 新增 theia-ext 回滚测试：旧 manifest 含 `.vds/design-docs/*` 键时不报错。

### 11.3 全量验收场景

1. docs-agent：scaffold → upsert 指标/清洗/质检 → design（含 2.1 物理表映射 / 2.8 两表）→ 写 DDL → validate → finalize 全通过；工作区不存在 `.vds/design-docs`。
2. 用户手改 md 任意章节（含 2.2 表格）→ validate 返回结构化问题（若有）而非 stale；再 upsert/design 正常。
3. Agent 用 `vds_readOutline` 看到 1.1~2.8 章节行区间 → `vds_patchLines` 修改 2.2 某行 → `docs_designDoc validate` 正确解析出修改，且行 provenance 仍标记为 agent/user 正确来源。
4. code-agent 以 `designDoc` 启动：`code_taskPackage` 返回 `design`（tableMappings/2.8 派生映射）与 delta（有/无基线两种）。
5. 右键回写：无 JSON 情况下 preview/submit 正常，上传 corpus 成功。
6. 会话回滚：恢复 md 与 `.vds/versions` 正常，无 `.vds/design-docs` 残留错误；旧 manifest 兼容。
7. 后端语料预检对同一份 md 的诊断结果与改造前一致（2.2~2.7 列头未变）——需与后端联调确认。

---

## 12. 分阶段实施

### Phase 1：contracts 反解析器与新增投影（严格增量，不改现有行为）

1. 新增 `parser.ts`、新增诊断码、新增 2.1 物理表映射/粒度词典/2.8 的列规范与 projector 输出（projector 新增输出兼容旧模型字段：旧 JSON 模型是超集，可直接渲染新表）。
2. **Phase 1 不删除** `documentHash`、身份字段、mapping 字段，不改 `verify.ts` 的 hash/投影校验，不删旧 store API，不收敛 schema——保证旧 JSON 读写与校验路径仍可运行。
3. 新增 parser round-trip / 容错测试（含用旧 JSON 模型经 projector 生成的夹具），放在 `theia-ext/test/design-doc-parser.test.ts`。
4. 验收：旧流程测试全绿 + 新 parser 测试全绿。

### Phase 2：迁移 + dsh-agent 切换为按需解析

- **Step 0 迁移**：运行 `scripts/migrate-design-doc-single-source.mjs`（dry-run → apply）把存量文档规范化并补齐 2.1/2.8，验证 round-trip 一致后再继续；失败则保留旧 JSON 并中止。
- **Step 1 切换**：
  1. 收敛 types/schema/verify/versioning/record-gate/path/design-spec/projector/outline/grain*；新增 `designDocChangeWarnings`。
  2. store 重构、docs-mode/code-mode/vds store 改造、preflight/corpus-preflight/delta 调整、提示词更新、入参 schema 收敛。
  3. 受管写入版本节点（diff patches + staging 处理）与 parser 接入后的双跑对比：对同一批工作区在新旧两条链路上运行 validate/finalize，确认 preflight/corpus 诊断一致或差异可解释。
  4. 清理 `.vds/design-docs` 残留（迁移已删）；更新/新增 dsh-agent 与 contracts 相关测试。
- 验收：§11.3 场景 1~4、7 通过。

### Phase 3：theia-ext 与收尾

1. `assets-proposal-service` / file-browser-view / 回滚相关改造与测试。
2. 删除遗留代码与测试（issue-diff、基线读写、路径旧 API、`rebase*`、托管章节拦截、旧字段引用）。
3. 文档同步（naming-spec / README）与全量回归（contracts build/typecheck、dsh-agent、theia-ext），按 §11.3 做端到端验收（含场景 5、6 及后端联调）。

---

## 13. 风险与对策

| 风险 | 对策 |
|---|---|
| 用户手改表格格式非规范（列头/列数/占位符破坏）导致解析失败 | 解析器严格返回带 section/line 的 error；写入工具遇 error 拒绝写盘（不吞用户内容）；`rebuild` 可规范化重写（仅 merged-v2） |
| `docs_designDoc` 整节重投影覆盖用户手改格式 | 明确语义：自由章节不动；托管章节按解析模型规范化重写并在文档/提示词说明；精确局部修改用行级工具；解析 error 阻断写入 |
| 整文件快照破坏行级 provenance | 版本节点由 `diffLines/diffToPatches` 生成 patches；禁止 `patches=[]` 的非首版本；`docs_designDoc` 写前处理未提交 staging |
| 旧文档（9 章 / merged-v1）无法直接解析 | Phase 2 Step 0 先迁移；之后仅识别 merged-v2 并给出 `E_DESIGN_DOC_LAYOUT_LEGACY` |
| 版本快照缺失导致变更告警不生效 | 受管写入统一追加快照；无快照仅跳过告警（非阻断） |
| `code` 修改/删除条目语义与旧墓碑不同 | 文档明确：删除 = 删行或 design 重提；改 code = 删旧建新；预检验证引用闭合 |
| 2.1/2.8 新增列头、ruleType 归属与现有 prompt/tests 不同步 | 决策 3 明确 ruleType 只走 design；upsert 带 ruleType 报错；Phase 2 同步提示词与测试 |
| 下游读取已删 mapping/identity 字段 | 列出全部删除字段与派生字段；内存类型保留 optional 派生字段，解析器回填；preflight 删除身份/漂移校验；`mapping.code` 消费点改 `ruleCode` |
| `parse-doc.ts` 模块粒度变化影响 anchors | 实施时重建 anchors 并补测试；blockId 变化写入迁移说明 |
| 迁移误删数据 | 先 dry-run + round-trip 校验，失败保留旧 JSON；apply 前备份 `.vds/design-docs` |
| 后端契约被误改 | 2.2~2.7 列头与 1.4/1.5/1.7 格式不得改动；2.1/2.8 仅说明性章节；Phase 2 与后端联调验证 corpus 结果一致 |

---

## 14. 验收标准（Checklist）

- [ ] 工作区不再产生 `.vds/design-docs/*.json` / `*.issues.json`
- [ ] `parseDesignDocModel` 对规范文档 round-trip 等价，诊断精确到 section/line/severity
- [ ] `docs_designDoc` 五个 operation 全部基于 md 解析实现，无 stale/hash 字段；parse error 时拒绝写盘
- [ ] 用户手改 md 后 validate/upsert/design/右键回写全链路无 stale 阻断
- [ ] `vds_patchLines` 可按章节修订 1.1~2.8，provenance/user 行保护在受管写入后仍正确
- [ ] 版本链：scaffold 建 v1，docs_designDoc 追加 diff 版本；静默改口径告警（warning）生效
- [ ] `code_taskPackage`/`code_scaffold` 正常运行，`delta` 由快照差集生成（含 removed）
- [ ] 2.3/2.4 为唯一业务字段权威，2.8 只承载物理落点；`ruleType` 仅经 design 写入；mapping 按 ruleCode 唯一
- [ ] 后端语料解析与预检结果不变（需后端联调确认）
- [ ] 回滚功能不依赖 `.vds/design-docs`，旧检查点兼容
- [ ] 迁移脚本 dry-run/apply/失败回退路径可用
- [ ] contracts build/typecheck、dsh-agent、theia-ext 全量测试通过
