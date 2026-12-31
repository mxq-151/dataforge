# 设计文档 / DDL / ETL SQL 变更一致性审查方案（git diff + 智能体判定）

> 状态：草案（已按子 agent 评审意见修订）
> 适用范围：数仓设计文档与 DDL / ETL SQL / 质检 SQL 之间的变更一致性审查
> 替换对象：提交调度前的文件级 MD5 对比（`theia-ext/src/browser/dataforge/schedule/design-code-md5.ts` / `design-code-sync.ts`）

---

## 1. 背景与目标

### 1.1 现状问题

当前在提交调度前用文件 MD5 对比设计文档与代码（`docs/*_数仓设计.md`、`sql/`、`ddl/`、`spark-app/`、`flink-app/`），只能弹出一句「设计文档已变更，请校验代码」。存在以下问题：

- 只能回答「变没变」，不能回答「变了什么、对侧要不要改、改哪里」；
- 只覆盖「设计 → 代码」单向，SQL / DDL 变更不会触发对设计文档的反向核对；
- 注释、空白、格式变化同样告警，无法区分语义变更与无影响变更；
- 基线记录在「提交调度成功」之后，时机与一致性本身无关；
- 结论停留在文件级，无法定位到指标 / 表 / 列 / 锚点。

### 1.2 目标

1. 用 **git diff** 识别本次相对基线的变更文件与具体差异；
2. 由 **智能体** 基于变更内容与关联上下文，判断对侧产物（设计文档 / DDL / ETL SQL / 质检 SQL）是否必须同步变更，并给出具体位置、证据与动作；
3. 用户可将判定结果交给对应模式智能体按清单修复，或手动修改，修改后自动复审直至一致；无法判定或反复不收敛时转人工；
4. 最终放行仍由现有确定性预检兜底（本地设计文档 preflight / 代码 L1 staticLint、后端 `/api/semspec/binding/corpus/precheck`）。

### 1.3 审查范围

| 桶 | 路径模式 | 是否审查 |
| --- | --- | --- |
| 设计文档 | `docs/**/*_数仓设计.md` | 是 |
| DDL | `ddl/{engine}/{db}/{table}.sql` | 是（`*_ods.sql` 源表 DDL 仅作只读参考，不参与修复） |
| ETL SQL | `sql/{engine}/{db}/{table}.sql`（排除质检目录） | 是 |
| 质检 SQL | `sql/{engine}/{业务}_quality/{ruleCode}.sql` | 是 |
| 其他 | `.vds/**`、`sandbox/**`、`spark-app/**`、`flink-app/**`、项目配置等 | MVP 仅列出、不判定（后续可选纳入） |

### 1.4 非目标

- 不替代设计文档定稿 preflight、代码 L1 staticLint / L2 precheck、发布语料校验；
- 不改变既有权威关系（设计文档语义权威、DDL 列结构权威、SQL 对齐二者）；
- 不改变 VDS 受管写入机制，不引入手改文档旁路；
- 不使用 MD5 作为一致性判定依据；指纹仅用于缓存、豁免绑定与并发保护。

---

## 2. 总体原则

1. **三方分工**：git 负责「哪个文件变了、变成什么样」；智能体负责「对侧要不要改、改哪里」；确定性预检负责「能不能放行」。
2. **状态型判定**：审查对象是「当前工作区相对基线的净差异是否让三方产物不一致」，不是「谁改了所以另一方必须改」。同一变更窗口内两侧都改且已对齐时，判定 `consistent`，不再重复要求修改。
3. **单向权威**：设计文档第 2 部分是指标口径 / 清洗 / 质检 / 表映射 / 表间关联 / 时间绑定的语义权威；SQL 必须向设计对齐。SQL → 设计/DDL 的更新只生成提案，**必须用户显式确认**后才由 docs 模式落地，不自动派发，避免来回翻转。
4. **受管写入保证 diff 聚焦**：代码修改经 `vds_patchCode` 定点 patch，设计文档经 `docs_designDoc` 确定性投影写回；未变更条目的文本保持稳定，git diff 聚焦于变更条目所在行。如投影产生无意义格式差异，由智能体判定为 `no_impact`。
5. **证据约束**：每条判定必须引用任务包中可见的证据（diff 行、锚点编码、表格行 code、列名等）；上下文不足或无法判断时返回 `review_required`，禁止猜测。
6. **收敛可控**：修复按清单执行、轮次上限、指纹校验、同项复现与方向翻转检测、确定性预检兜底。
7. **失败降级**：审查失败 / 超时 / 模型不可用不崩溃、不静默阻断，降级为「未审查」提示，由用户选择重试或确认。

---

## 3. 一致性基线（git）

### 3.1 基线定义

多个项目共享同一个 git 仓库与共享分支 `main`：代码仓库根 = 项目目录的父目录（如 `warehouse/`），项目位于仓库根下的项目编码目录（如 `warehouse/test_project`）；已有 `/git/status`、`/git/diff`、`/git/log`、`/git/commit` 等接口（仅列举 / 提交当前项目目录内的变更），见 `theia-ext/src/common/git-types.ts`、`theia-ext/src/node/git/git-service.ts`。

审查基线为按项目隔离的 git 引用 **`refs/dataforge/baseline/<projectCode>`**，指向「最近一次已验收的项目工作区快照」。

- 不直接用 `HEAD` 的原因：智能体改工作区文件通常不自动 commit，用户也可能自行 commit；基线引用同时覆盖「已提交但未验收」和「未提交」的变更，且不污染用户分支历史。
- 回归顺序：`refs/dataforge/baseline/<projectCode>` → `HEAD` → 无 git 仓库 / unborn HEAD 时进入「全量审查」模式（§12）。
- 注意：现有 `GitService.diff` 的 `from` 只接受提交 hash / `HEAD`，不支持 `refs/dataforge/baseline/<projectCode>` 与「临时 index 快照树」语义，需要新增专用接口（§11）。

### 3.2 生成 / 推进基线

基线快照直接以「提交 → 树」方式保存，不依赖用户真实 index（未跟踪文件也纳入快照）：

```bash
tmpindex=$(mktemp)
GIT_INDEX_FILE=$tmpindex git read-tree HEAD 2>/dev/null || true   # 无 HEAD 时为空树
GIT_INDEX_FILE=$tmpindex git add -A
tree=$(GIT_INDEX_FILE=$tmpindex git write-tree)
GIT_AUTHOR_NAME=dataforge GIT_AUTHOR_EMAIL=dataforge@local \
GIT_COMMITTER_NAME=dataforge GIT_COMMITTER_EMAIL=dataforge@local \
commit=$(git commit-tree "$tree" -m "dataforge review baseline")
git update-ref refs/dataforge/baseline "$commit"
rm -f "$tmpindex"
```

（`commit-tree` 需显式提供 author/committer 环境变量，否则在未配置 git 用户信息的机器上失败。）

**推进时机**：

1. 提交调度或回写 / 发布成功，且此前审查结论为以下之一：
   - `consistent` / `no_impact`；
   - 已按清单修复并复审通过；
   - 已豁免（waiver）；
   - 用户显式确认继续（`suggestion`、`review_required`、未审查手动确认，均记入 `decisions`，`action: 'confirmed'`）。
2. 用户在手动审查时显式点击「确认一致并推进基线」。

**推进前校验**：当前 `diffFingerprint` 必须等于用户验收时的指纹；不一致（验收期间文件又被改）则拒绝推进并重新审查。审查行为本身不推进基线；基线推进时清空审查缓存、已关闭项、豁免与轮次计数（审计历史保留，见 §10）。

### 3.3 git 前置条件

| 情况 | 处理 |
| --- | --- |
| 仓库未初始化 | 尝试现有 `/git/ensure` 初始化；失败则进入「全量审查」模式并标注 |
| merge / rebase / cherry-pick 进行中 | 中止审查，提示先解决冲突 |
| 无基线且工作区历史堆积大量变更 | 提示用户可「接受当前现状为基线」或按域拆分审查 |

---

## 4. 变更采集（纯确定性，不调模型）

### 4.1 关键实现：始终用「两棵树」比较

不能直接 `git diff refs/dataforge/baseline`：基线快照包含当时未跟踪的文件，而用户真实 index 中并没有它们，直接 diff 会把这类文件误报为 `D`，且后续修改完全检测不到（已实测复现）。正确做法是每次采集都把当前工作区重新做成快照树，再比较两棵树：

```bash
# 1) 当前工作区快照树（临时 index，不碰用户 index / worktree）
tmpindex=$(mktemp)
GIT_INDEX_FILE=$tmpindex git read-tree refs/dataforge/baseline 2>/dev/null || true
GIT_INDEX_FILE=$tmpindex git add -A
CUR_TREE=$(GIT_INDEX_FILE=$tmpindex git write-tree)
rm -f "$tmpindex"

# 2) 文件清单（-z 避免中文路径转义，-c core.quotepath=false 便于展示）
git -c core.quotepath=false diff --name-status -M -z refs/dataforge/baseline "$CUR_TREE" --

# 3) 单文件 diff（快照树 vs 快照树，含未跟踪与新增文件）
git -c core.quotepath=false diff --no-color --unified=3 refs/dataforge/baseline "$CUR_TREE" -- <path>
```

- 无 `refs/dataforge/baseline` 时回退用 `HEAD` 作为基线提交；无 `HEAD` 时走「全量审查」模式（§12）；
- 此方式下 A（新增）/ M（修改）/ D（删除）/ R（改名）/ C（复制）都统一由同一条 diff 命令产出，不再需要单独 `ls-files --others`。

### 4.2 差异内容与特殊状态

| 状态 | 提取方式 |
| --- | --- |
| M / A | 直接由步骤 3 的 hunk 给出 |
| R / C | diff 本身给出改名信息；必要时同时取旧路径内容 `git show refs/dataforge/baseline:<oldPath>` 与新内容 |
| D | `git show refs/dataforge/baseline:<path>` 取完整旧内容（或截断摘要）交给智能体，不能只给删掉的几行 |
| 二进制 / 超大未跟踪文件 | 现有 `buildUntrackedDiff` 对超大文件会退化为 binary 空 diff；此类文件标记 `binary: true`，按异常处理（§12） |

- **截断保护**：单文件 hunk 行数 / 字节超过阈值（可配置）时截断并标记 `truncated: true`；单次审查文件数超限时按域 / 表分批；
- **噪音过滤仅限纯空白 / 换行变化**；SQL 中的注释可能承载锚点（`-- @metric` / `-- @cleaning` / `-- @quality` 等），**不得按「注释行变更」过滤**。

### 4.3 ChangeSet 输出

```ts
interface ChangeSet {
  baseline: { ref: string; commit?: string };
  /** 排序后的 (path, status, 规范化 diff 文本) 取 sha256；仅用于缓存、并发保护与验收指纹 */
  diffFingerprint: string;
  files: Array<{
    path: string;
    status: 'A' | 'M' | 'D' | 'R' | 'C';
    bucket: 'design' | 'ddl' | 'etl' | 'quality';
    origPath?: string;
    hunks: Array<{ oldRange: [number, number]; newRange: [number, number]; text: string }>;
    truncated: boolean;
    binary?: boolean;
  }>;
  ignored: string[];
}
```

- 若变更文件中**没有任何设计/DDL/SQL 桶文件**：直接判定无相关变更，放行且不调用模型。

---

## 5. 关联上下文组装（纯确定性）

目的：让智能体看到「对侧现在长什么样」，避免仅凭 diff 猜测。注意：`.vds/design-docs/*.json` 已废弃，不再读写；当前设计文档为 `merged-v2` 布局，仅含 2.1~2.7 章节（原 2.8 物理实现映射已并入 2.2/2.3/2.4 列）。设计模型解析应使用 `@dataforge/contracts/design-doc-model/parser` 的 `parseDesignDocModel(document)`（theia-ext 可直接引用 contracts 包），不要引用 dsh-agent 内部模块。

### 5.1 变更对象提取

| 变更桶 | 提取内容 |
| --- | --- |
| 设计文档 | hunk 所在章节（1.x / 2.x）+ 表格行首列 code（指标 / 清洗 / 质检 / 映射编码）；当前文档经 contracts 解析得到的映射与条目清单 |
| DDL | 库 / 表（路径 + `CREATE TABLE`）；对比基线与当前的列清单（增 / 删 / 改名 / 类型 / 顺序 / 主键 / 分区变化） |
| ETL SQL | `@entity`、`@layer`、`@引擎`；锚点（`@metric` / `@metric-use` / `@metric-time` / `@cleaning` / `@quality`）；输出列清单；FROM/JOIN 源表；GROUP BY 维度；`dt` 过滤 |
| 质检 SQL | `ruleCode`（文件名 + `@quality`）；目标表 / 字段 / 类型 / 参数 |

### 5.2 对侧候选查找

| 变更桶 | 候选对侧 |
| --- | --- |
| 设计文档 | 该域 `tableMappings`（2.1）名单表的 DDL 与 ETL SQL；各 `ruleCode` 对应的质检 SQL；全 `sql/**` 中锚点了变更条目 code 的文件 |
| DDL | 同表 ETL SQL；所属业务域设计文档（按 2.1 `tableMappings` 反查表 → 域）；可选：引用该表为来源的其他 SQL |
| ETL / 质检 SQL | 目标表 DDL；所属域设计文档（按目标表 / 锚点编码反查）；变更锚点对应条目在设计文档中的行（2.2 指标定义 / 2.3 数据清洗 / 2.4 质检规则） |

- 若按表 / code 无法唯一确定设计文档，列出全部设计文档并在任务包中标注歧义，由智能体判断或标记 `review_required`。

### 5.3 对侧摘要（放入任务包，不整文件塞入）

- SQL：`@entity`、锚点索引（code → 行号）、输出列清单、源表、关键条件（如 dt 过滤）；
- DDL：列清单、主键、分区列；
- 设计文档：变更所在章节片段 + 命中 code 的对应表格行；
- 可附带一次后端 precheck 诊断作为参考线索（不当作结论）。
- 所有上下文标注来源（文件 + 行号/范围）便于引用证据；`truncated` 文件提示可补读。

---

## 6. 审查任务包

将 ChangeSet 按「变更单元」分组（一个设计文档 + 其对侧候选为一组；同一张表的 SQL + DDL 为一组；同域可合理合并；超限拆分），每组生成一个任务包：

````markdown
# 数仓变更一致性审查任务
## 基本信息
项目 / 基线 commit / diffFingerprint / promptVersion / round
## 变更清单
| 文件 | 状态 | 分类 | 变更摘要 |
## 变更内容（按文件）
### <path> (M)
```diff
@@ ... @@
...
```
## 关联上下文
- 表映射：...
- DDL 列：...
- 锚点索引：...
- 设计条目：...
- 参考诊断（如有）：...
## 已确认项 / 已关闭项（如有）
- itemId / evidenceDigest ... 已关闭或已豁免，除非证据内容变化，否则不要重复报告
## 输出要求
仅输出 JSON，遵循 §7.3 schema
````

---

## 7. 智能体判定

### 7.1 会话形态

- 当前 `DshAgentMode` 只有 `docs` / `code` / `data`，没有审查模式：docs 模式带写工具、code 模式禁止读 markdown。**需要新增只读的 `review` 会话策略 / 工具白名单**（允许 `workspace_read`、`workspace_search`、`workspace_list`、`docs_readSourceDdl` 等只读工具，不持有任何写工具），并通过现有通道（`theia-ext/src/browser/dataforge/agent/client.ts` / `theia-ext/src/node/agent/service.ts` 的 `createSession` / `prompt`）创建**独立审查会话**，不写入用户聊天历史；
- 若暂不具备新增 review 模式的条件，降级方案是以一次性 prompt 调用（无工具），要求任务包自带完整上下文；文件 `truncated` 或上下文不足时模型只能返回 `review_required`；
- 固定 system prompt + 固定输出 schema（版本号 `promptVersion` 随审查结果记录）。

### 7.2 判定规则（system prompt 必含）

1. 角色：只做**变更影响判定**，不修改文件。
2. 权威关系：设计文档第 2 部分是语义权威；DDL 是列结构权威；ETL/质检 SQL 对齐二者。
3. **状态型判定**：对两侧同时变更的窗口，若对侧已改齐，判 `consistent`；只输出仍然存在的缺口。不得仅因对侧文件也在 diff 中就要求再次修改。
4. **证据强制**：每条结论必须引用任务包中可见证据；禁止编造输入中不存在的文件、编码、列、行号；上下文不足 → `review_required`。
5. 判断检查清单：
   - 设计文档变更：2.2 指标增删 / 口径 / 来源表 / 时间绑定 / 下钻；2.3 清洗规则 action/target/version/params（含清洗物理映射列）；2.4 质检规则类型 / 目标 / 参数（含质检物理映射列）；2.1 表映射（layer/database/table/engine/grain/materializes/sources）与表间关联；新增表 → DDL 与 SQL 文件是否都存在；删除条目 → 对侧是否残留锚点 / 文件 / 列；
   - DDL 变更：列增删改名换序 / 类型 / 主键 / 分区 → 同表 SQL 输出列、CAST、GROUP BY、`dt` 过滤；引用该表的其他 SQL（如上下文提供）；
   - SQL 变更：目标表 / 输出列变化 → DDL 是否已含；锚点新增或变化 → 设计 2.2/2.3/2.4 是否存在且一致；新增来源表 / JOIN → 设计 `sources` / 2.1 表间关联；GROUP BY 变化 → `grain` 与主键 / 分区；纯普通注释 / 空白变化 → `no_impact`（但新增或修改锚点注释属于语义变化，不属于无影响）；
   - 双向缺口按权威关系定方向：设计 vs SQL 冲突时以设计为准要求改 SQL；只有用户显式选择「以 SQL 现状为准」才生成设计变更提案。
6. 严重级别：`breaking`（不改会导致口径错误 / 列不匹配 / 缺表缺列 / 预检失败）、`suggestion`（建议同步）、`none`（`consistent` / `no_impact`）。
7. 只输出 JSON，不输出解释文字或代码块围栏。

### 7.3 输出契约

```ts
interface ReviewResult {
  overall: 'consistent' | 'no_impact' | 'need_update' | 'review_required';
  summary: string;
  items: Array<{
    /** 稳定语义键（行号不参与身份），例如：
     *  design:<域>:<code> | ddl:<engine>/<db>/<table>#<column|table>
     *  sql:<path>#<metric|cleaning|quality|column>:<code/列名> */
    changeKey: string;
    /** 展示用：文件 + 行范围，或条目 code（可漂移，不参与身份） */
    changeRef: string;
    direction: 'design→sql' | 'ddl→sql' | 'sql→design' | 'sql→ddl' | 'design→ddl' | 'ddl→design';
    changeSummary: string;
    /** 必须来自任务包（或审查会话受管只读工具回读到的内容） */
    evidence: string;
    conclusion: 'need_update' | 'consistent' | 'no_impact' | 'review_required';
    severity: 'breaking' | 'suggestion' | 'none';
    reason: string;
    counterparts: Array<{
      path: string;
      state: 'unchanged' | 'changed_within_window' | 'missing';
      target: string;            // 输出列 / 锚点 / 表格行 / DDL 列等
      requiredAction?: string;   // conclusion=need_update 时必填
      suggestion?: string;
    }>;
  }>;
  noImpactReasons: Array<{ changeRef: string; reason: string }>;
}
```

**系统侧归一化与校验**：

- **itemId 由系统计算**（不信任模型自报）：`itemId = sha1(normalize(changeKey) + '|' + direction + '|' + counterparts.map(c => c.path + '#' + c.target).sort().join('|'))`；
- **evidenceDigest**：由系统对 `evidence` 去空白/统一大小写后取 sha256，用于 closedItems / waiver 的跨指纹继承；
- **证据校验**：每条 `evidence` 需能在对应任务包文本中找到（去空白子串匹配）；若审查会话使用了只读工具补读，须在任务记录中保存回读片段并以 `file:<path>#Lx` 形式引用校验。校验失败则该项降级 `review_required`；
- **JSON schema 校验失败**：去除代码围栏重试一次 → 仍失败则整体降级 `review_required`；
- **overall 聚合**：任一项 `need_update` → `need_update`；否则任一项 `review_required` → `review_required`；否则若所有项均为 `no_impact` 或仅 `noImpactReasons` → `no_impact`；否则 `consistent`；
- **多批次聚合**：按 `itemId` 去重（冲突取 severity 高者）；任一批次调用/校验失败 → 追加一个 `review_required` 伪项（标明批次与原因），不静默丢失。

---

## 8. 结果展示与处置

### 8.1 分级展示

| 结论 | 级别 | 说明 | 后续动作 |
| --- | --- | --- | --- |
| `consistent` / `no_impact` | 绿 | 已对齐 / 无影响 | 可直接继续 |
| `need_update` + `suggestion` | 黄 | 建议同步 | 用户确认后可继续 |
| `need_update` + `breaking` | 红 | 必须同步 | 阻断，需修复或填写理由豁免 |
| `review_required` | 灰 | 无法判定 / 上下文不足 | 人工确认或补充上下文 |

每条结论可展开查看证据（引用的 diff 行、命中条目），供用户核对。

### 8.2 用户动作

1. **让智能体修复并复审**：按 `counterparts` 路由修复任务：
   - 设计文档 / 目标表 DDL → docs 模式的受管工具（`docs_designDoc`、`docs_writeTargetDdl`；注意 `docs_writeTargetDdl` 不支持覆盖 ODS 源表 `*_ods.sql`）；
   - ETL / 质检 SQL → code 模式的受管工具（`vds_patchCode` 等）；
   - 反向提案（SQL → 设计/DDL）必须在用户点击此按钮（显式确认）后才派发；
   - 修复任务只包含清单中 `requiredAction` 描述的动作，显式禁止新增清单外的指标 / 列 / 条目、重命名、重构。
2. **手动修改**：用户按清单修改后点击「重新检查」；
3. **忽略并继续**：必须填写理由，生成 waiver，绑定 `itemId + evidenceDigest`（另记当时 `diffFingerprint` 供审计）；同一项证据未变化时，其他文件修复导致 diff 变化不使其失效；该 item 证据内容变化（evidenceDigest 改变）则 waiver 失效并重新提示。

### 8.3 门禁策略

| 触发点 | `breaking` | `suggestion` | `review_required` | 审查失败 / 超时 |
| --- | --- | --- | --- | --- |
| 提交调度前 | 阻断（修复或豁免） | 确认可继续（记 `confirmed`） | 警告 + 确认可继续（记 `confirmed`） | 提示「未完成审查」，确认可继续（记 `confirmed`） |
| 回写 / 发布前 | 阻断 | 阻断（需确认或修复） | 阻断（需确认或豁免） | 提示并允许重试 / 手动确认（记 `confirmed`） |
| 手动检查 | 仅展示 | 仅展示 | 仅展示 | 提示重试 |

---

## 9. 修复、复审与防死循环

### 9.1 复审流程

1. 修复完成后，重新执行 §4 采集（相对同一基线），得到新的 `diffFingerprint`；
2. 若新指纹与修复前相同 → 判定「修复未生效」，停止自动流程并提示；
3. 否则 `round + 1`，将上轮未关闭项、已关闭项、本轮 diff、新的对侧上下文重新组包送审；
4. **确定性预检**（本地 preflight/staticLint + 后端 precheck）作为每次复审的前置条件与参考证据：预检存在 error 时不得判 `consistent` 放行；预检不可用时降级提示；
5. **缓存复用**：仅当当前 `diffFingerprint` 与已保存审查记录完全一致时才能复用历史结论（§10），不再调用模型；**不做「修复后跳过复审」的预检短路**，修复产生的新指纹必须重新审查。

### 9.2 收敛控制

- **轮次上限**：同一基线窗口（同一 baseline commit）最多 3 轮「自动修复 + 复审」（可配置）；超限则停止，剩余项标 `review_required` 交人工；基线推进后 `round` 重置为 0；
- **同项复现**：同一 `itemId` 连续两轮仍为 `need_update` 且 `requiredAction` 未变化 → 停止自动修复，转人工（修复不足或模型抖动）；
- **方向翻转**：同一 `changeKey` + 对侧 path 出现方向翻转（先 design→sql，后 sql→design）→ 立即停止自动流程，转人工；
- **已关闭项**：本轮判 `consistent` 的项写入 `closedItems`（含 `itemId`、`evidenceDigest`）；后续轮次任务包声明「除非证据内容变化，否则不要重复报告」；`closedItems` 跨指纹继承，仅当对应证据变化时失效；
- **范围锁定**：修复只允许改清单目标；若修复改动了清单外文件，复审将其作为新变更展示，但不自动继续修复；
- **用户随时可退出**：取消 / 豁免 / 手动处理均立即退出自动循环。

### 9.3 为什么不会无限循环

状态型判定 + 单向权威 + 按单修复，使正确修复下「缺口集合」单调收敛；有限缺口 + 轮次上限 + 同项复现 / 方向翻转检测，保证模型抖动或错误修复会在 2~3 轮内被截停转人工，不会出现设计文档 → SQL → 设计文档的无限来回。

---

## 10. 审查记录与缓存

位置：`.vds/change-review/review.json`（本地工作区状态，不参与发布语料）。

```ts
interface ChangeReviewRecord {
  version: 1;
  baseline: { ref: string; commit?: string };
  round: number;
  lastReview?: {
    diffFingerprint: string;
    overall: 'consistent' | 'no_impact' | 'need_update' | 'review_required';
    model: string;
    promptVersion: string;
    reviewedAt: string;
    items: ReviewResult['items'];
    noImpactReasons: ReviewResult['noImpactReasons'];
  };
  closedItems: Array<{
    itemId: string;
    changeKey: string;
    evidenceDigest: string;
    closedAtFingerprint: string;
  }>;
  waivers: Array<{
    itemId: string;
    changeKey: string;
    evidenceDigest: string;
    createdAtFingerprint: string;
    reason: string;
    by: string;
    at: string;
  }>;
  decisions: Array<{
    itemId?: string;
    changeRef: string;
    action: 'fixed_by_agent' | 'manual' | 'waived' | 'confirmed';
    reason?: string;
    by: string;
    at: string;
  }>;
}
```

- **缓存命中**：当前 `diffFingerprint` 与 `lastReview.diffFingerprint` 相同 → 直接复用结果，不调用模型；
- **并发保护**：发起审查时记录指纹，模型返回后重算指纹，不一致则结果标记过期并要求重审；
- **基线推进**：校验当前指纹等于验收指纹后，清空 `lastReview` / `closedItems` / `waivers` / `round`（审计历史另存 `history` 或独立文件）。

---

## 11. 触发点与改造点

| 现有 | 改造 |
| --- | --- |
| `theia-ext/src/browser/dataforge/schedule/design-code-md5.ts`、`design-code-sync.ts`、`theia-ext/test/design-code-md5.test.ts` | 移除；由变更审查模块替代 |
| `theia-ext/src/browser/dataforge/schedule/schedule-submit-service.tsx`（提交前 MD5 提示，约 L54-L70） | 替换为变更审查入口：展示变更清单与判定结果，按 §8.3 执行门禁 |
| `schedule-submit-service.tsx` 的 `recordSyncBaseline`（约 L133-L141） | 替换为成功后推进基线接口（需校验验收指纹） |
| `theia-ext/src/node/git/git-service.ts` / `git-routes.ts` | 新增接口：生成/重置 `refs/dataforge/baseline`、计算当前工作区快照树、按基线树与当前快照树输出变更清单与多文件 diff（现有 `diff` 不接受自定义 ref 且缺少未跟踪快照语义）；git 写操作需与项目 git 队列串行，避免与用户提交并发冲突 |
| 前端 Git 面板 / 命令面板 | 新增手动触发「检查设计-代码变更一致性」 |
| 回写 / 发布入口 | 接入同一审查流程（按 §8.3 门禁） |
| dsh-agent 会话模式（`theia-ext/src/browser/dataforge/agent/client.ts` / `theia-ext/src/node/agent/service.ts`） | 新增只读 `review` 会话策略与只读工具白名单（不改 docs/code/data 现有策略） |

建议新增 node 侧模块 `theia-ext/src/node/change-review/`（或扩展 git-routes 增加路由）：采集 diff、解析设计文档（`@dataforge/contracts/design-doc-model/parser`）、读取工作区上下文、落盘审查记录需要 node 能力；browser 侧只负责触发与弹窗 UI。

---

## 12. 异常与边界

| 场景 | 处理 |
| --- | --- |
| git 未初始化 / 无提交 | 尝试 `/git/ensure`；失败进入全量审查模式（范围内所有设计文档/DDL/SQL 作为变更，提供当前内容为「完整新增」diff，标注 `noBaseline: true`，按域分批与预算限制） |
| merge / rebase / cherry-pick 进行中 | 中止审查并提示先解决冲突 |
| 未跟踪 / 改名 / 删除文件 | 由「基线树 vs 当前快照树」统一产出；删除提供完整旧内容；改名/复制保留 `origPath` |
| 二进制 / 超大未跟踪文件 | 无法生成文本 diff → 标记 `binary: true`，该文件审查降级 `review_required`（不影响其他文本文件） |
| diff 过大 / 文件过多 | 截断并标记 `truncated`，允许补读；按域/表分批调用后汇总，批次失败按 §7.3 聚合 |
| 多个设计文档 / 多域同时变更 | 按域拆分任务并行，结果按 §7.3 聚合规则合并 |
| 智能体不可用 / 超时 / 非法 JSON | 重试一次后降级 `review_required` 或「未审查」，不静默放行 |
| 审查期间文件再次变化 | 指纹不一致 → 结果标记过期并重审 |
| 审查记录缓存损坏 | 删除缓存重跑，不阻断业务 |
| 修复未改变 diff 指纹 | 判定修复未生效，停止自动流程并提示 |
| 修复涉及 ODS 源表 DDL | `docs_writeTargetDdl` 不支持，标为人工处理并提示 |
| 仅 `.vds/`、`sandbox/` 等非审查桶文件变化 | 无相关变更，直接放行，不调用模型 |
| 无基线且历史变更堆积 | 引导「接受当前现状为基线」或按域拆分审查 |
| 上下文无法唯一定位设计文档 | 列出候选并标注歧义，由智能体判断或 `review_required` |

---

## 13. 分阶段实施

- **P1 最小闭环**：git 变更采集（基线暂用 `HEAD`，按 §4.1 双树比较）、分桶、关联上下文组装、独立审查会话判定、提交调度前弹窗展示与门禁、审查记录缓存；删除 MD5 逻辑；暂不做自动修复与基线 ref。
- **P2 基线与修复闭环**：`refs/dataforge/baseline` 推进、waiver 审计、回写/发布触发点、按清单派发 docs/code 智能体修复 + 自动复审 + 收敛控制。
- **P3 扩展**：可选纳入 `spark-app/`、`flink-app/`；更丰富的自动修复建议（如 DDL 补列草稿）；审查记录历史面板。

---

## 14. 验收用例

| # | 场景 | 预期判定 / 行为 |
| --- | --- | --- |
| 1 | 仅修改设计文档 2.2 某指标口径 | `need_update / breaking`，指向物化表对应 SQL 输出表达式与锚点；DDL 无需改 |
| 2 | 设计文档新增指标，SQL/DDL 均未改 | `need_update / breaking`，列出 SQL 锚点缺失，及按需 DDL 列 |
| 3 | 设计文档新增表映射，DDL 与 SQL 文件均缺失 | `need_update / breaking`，列出缺失的 DDL 与 SQL 文件 |
| 4 | 设计文档仅改解释性文案 / owner / remark | `no_impact`（附理由） |
| 5 | DDL 新增列，SQL 输出列未改 | `need_update / breaking`，指向 SQL 输出列缺失 |
| 6 | DDL 删除 / 改名 / 改类型某列 | `need_update / breaking`，指向 SQL 输出列、CAST、GROUP BY |
| 7 | SQL 新增输出列，DDL 未改 | `need_update / breaking`，要求 DDL 补列 |
| 8 | SQL 新增 `@metric` 锚点，设计 2.2 无此指标 | `need_update / breaking`，要求设计补条目（需用户确认后落地） |
| 9 | SQL 新增来源表 / JOIN，设计 `sources` 或 2.1 表间关联缺失 | `need_update / suggestion` 或 `breaking`（按是否影响口径） |
| 10 | SQL 仅普通注释 / 空白变化 | `no_impact` |
| 11 | 设计文档与 SQL 同窗口都改且已对齐 | `consistent`（不重复要求修改） |
| 12 | 设计文档变更 + 已按清单修 SQL，复审 | 第二轮重新审查（不短路），判定 `consistent`，流程结束 |
| 13 | 同一 itemId 连续两轮仍 `need_update` | 停止自动修复，转人工 `review_required` |
| 14 | 同一变更方向翻转（design→sql 后 sql→design） | 立即停止自动流程，转人工 |
| 15 | 豁免 A 项后修复 B 项导致 diff 变化 | A 项 waiver 因 evidenceDigest 未变继续有效；B 项重新审查 |
| 16 | 豁免或确认后提交调度成功 | 基线推进，清空审查缓存/已关闭项/豁免/轮次 |
| 17 | 基线生成后修改当时未跟踪的文件 | 双树比较正确识别为 M 并产出 diff（不得误报为 D） |
| 18 | 无 git 仓库 / 审查期间处于 merge 状态 | 全量审查模式 / 中止并提示 |
| 19 | diff 过大标记 `truncated` | 智能体补读或返回 `review_required`，不静默漏判 |
| 20 | 仅非审查桶文件变更（如 sandbox） | 直接放行，不调用模型 |
