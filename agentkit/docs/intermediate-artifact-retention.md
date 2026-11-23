# req-doc 与 dw-dev 中间产物保留（现状）

> 本文描述**当前已生效**的目录布局与保留规则，不是迁移方案。
> 事实来源：`agentkit/shared/lib/procs.ts`、`agentkit/req-doc/lib/{constants,probes,retention}.ts`、
> `agentkit/req-doc/tool/{finalize-doc,req-retention}.ts`、`agentkit/dw-dev/lib/constants.ts`。
> 目录树取自真实运行 `test_project`（runId `20261123T003236-99efcb`）。

## 1. 机器级根

所有中间产物都在机器级根下，与项目工作区分离：

```text
~/.dataforge/{host}/procs/{projectCode}/
```

- `~/.dataforge`：可用 `DATAFORGE_HOME` 覆盖，默认 `homedir()/.dataforge`
  （`shared/lib/procs.ts` 的 `dataforgeHome()`）。
- `{host}`：`DATAFORGE_API_HOST` 经 `normalizeHost()` 归一，`http://localhost:8082 → localhost_8082`，
  不同端口/协议不会混到同一环境。
- `{projectCode}`：默认取项目根目录名；同一 host 下同名但 `projectRoot` 不同时，追加 6 位 sha1。
- `index.json`：每个项目一份导航索引，记录 `projectRoot`、`activeByKit` 与全部 `runs[]`。
  `activeByKit` 按 kit 分开，req-doc 与 dw-dev 各有自己的 active run，互不覆盖。

### 1.1 真实目录树

```text
~/.dataforge/localhost_8082/procs/test_project/
├── index.json
├── dw-dev/
│   ├── state.json                 # 全部 Gate/事件/产物/预算的决策日志
│   └── registry.json              # 当前命名注册表（不保留历史版本）
├── req-doc/
│   └── handoff.json               # 按域交付指针（v2）
├── probes/
│   └── probe-20261123T051544-a1b2c3/
│       ├── probe.json
│       └── evidence/data-inventory.json
└── runs/
    └── 20261123T003236-99efcb/
        ├── run.json               # runId / projectRoot / kits
        └── req-doc/
            ├── state.json
            ├── inputs/context.json
            ├── evidence/data-inventory.json
            ├── decisions/goals.json
            ├── decisions/goal-selection.json
            ├── chapters/sec1.json … sec9.json
            ├── revisions/sec1/0001.json …
            ├── reviews/review.json
            ├── reviews/goal-grounding.json
            ├── reviews/logic-errors.json
            ├── reviews/errors.json
            ├── budget/budget.json
            ├── child-results/chapter-writer.json
            ├── child-results/metrics-writer.json
            ├── events.ndjson
            └── outputs/
                ├── domains.json
                └── domains/{域}/delivery-map.json
```

dw-dev 运行时的报表、契约、代码等全部落在 `runs/<runId>/dw-dev/` 下
（`lib/constants.ts` 的 `kitRoot(root, runId, "dw-dev")`），与 req-doc 同一 run 目录并列不同 kit 子目录。

### 1.2 最终需求文档：按域合成

`procs` 之外，最终产物只写项目工作区的 `requirement-docs/{主题域}/`，一个域一份完整合成文档，01~09 章以 `## N. 标题` 内嵌：

```text
test_project/requirement-docs/
├── 销售渠道/     销售渠道_开发需求.md
├── 客户与会员/   客户与会员_开发需求.md
├── 商品与库存/   商品与库存_开发需求.md
└── 其他数据/     其他数据_开发需求.md
```

该目录**只放合成文档**：不放业务名索引、不放审查报告、不放交付映射。
旧版按章文件（`01_需求背景.md` …）在 finalize 时移入 run 的 `outputs/legacy-chapters/{domain}/`，只保留可追溯，不与新文档并存。
按域合并（`mergedFrom`）与弱域（`weak`）信息写在 `handoff.json` 里，不落到目录结构上。

## 2. 谁写、谁读

| 路径 | 内容 | 写入方 | 读取方 |
|---|---|---|---|
| `index.json` | active run、runs 索引 | `upsertIndexRun`（各 kit 登记 run 时） | 前端、排障 |
| `runs/<runId>/run.json` | runId、projectRoot、kits | `upsertRunMeta` | 各 kit 工具 |
| `req-doc/state.json` | 当前 run 与阶段 | `extract-context` 等 req-doc 工具 | req-doc 工具、`secPath/workPath` |
| `runs/<runId>/req-doc/inputs/context.json` | 输入快照（业务名、需求原文、文档现状） | S0 `extract-context` | S0.5/S0.6、finalize |
| `.../evidence/data-inventory.json` | 数据摸底证据 | S0.5 `data-inventory` | 目标候选、审查、章节 |
| `.../decisions/goal-selection.json` | 目标拍板依据 | `goal-candidates` | 门禁、章节 |
| `.../chapters/sec{N}.json` | 章节最新版 | `submit-chapter` / `patch-chapter` | 校验、审查、finalize |
| `.../revisions/sec{N}/NNNN.json` | 每次提交前的章节快照 | `submit-chapter` | 评审对比、retention |
| `.../reviews/review.json` | 审查结论（`findings[].refs` 为结构化引用） | `submit-review-findings` | 门禁、retention |
| `.../events.ndjson` | run 级事件（含 `retention.cleanup`） | 各工具 | retention 引用判定 |
| `.../budget/budget.json` | 预算与 `trail` 流水 | `req-budget`、S0 | 预算门禁、retention |
| `.../outputs/domains/{域}/delivery-map.json` | 指标口径与交付映射 | `finalize-doc` | dw-dev、交付映射查看器 |
| `.../outputs/domains.json` | 域清单与指针汇总 | `finalize-doc` | 排障、下游 |
| `req-doc/handoff.json` | 按域交付指针（v2） | `finalize-doc` | dw-dev G1、前端交付映射入口 |
| `.../dw-dev/state.json` | 全部 Gate/事件/产物/预算 | `dw_state` | dw-dev 全部工具、render |
| `.../dw-dev/registry.json` | 当前命名注册表 | `dw_naming` | 契约、命名校验 |

## 3. probes：临时探索目录

`probes/` 只承载「还没决定建 run」的摸底探索，不写 `runs/`、不改 `index.activeByKit`、
不生成任何交付文档。

- 目录形态：`probes/probe-<UTC时间戳>-<6位hex>/`，内含 `probe.json` 与
  `evidence/data-inventory.json`。
- TTL：`PROBE_TTL_DAYS = 7`，按 `probe.json.createdAt` 计算；缺失 `probe.json` 的孤儿目录
  按目录 mtime 计算，原因标记为 `orphan-ttl`。
- 数量上限：`MAX_PROBES = 20`。先按 TTL 淘汰，剩余按创建时间倒序只留最新 20 个，
  超出的标记为 `max`。
- 清理时机：创建新 probe 时触发；`req-retention` 每次执行也会顺带计算 probe 清理，
  即使当前没有业务 run 也能单独清理。
- 删除范围严格限制在 `probes/<probeId>/` 内。

## 4. handoff.json v2：按域指针

`req-doc/handoff.json` 是下游定位交付物的唯一入口，当前版本为 2：

```json
{
  "version": 2,
  "runId": "20261123T003236-99efcb",
  "businessName": "test_db 数据需求",
  "docDir": "requirement-docs",
  "domainMapPath": ".../runs/<runId>/req-doc/outputs/domains.json",
  "deliveryPath": null,
  "domains": [
    {
      "name": "销售渠道",
      "code": "domain1",
      "dir": "requirement-docs/销售渠道",
      "docPath": "requirement-docs/销售渠道/销售渠道_开发需求.md",
      "deliveryPath": ".../runs/<runId>/req-doc/outputs/domains/销售渠道/delivery-map.json",
      "reviewPath": ".../runs/<runId>/req-doc/reviews/review-report.md",
      "tableCount": 11
    }
  ],
  "finalizedAt": "2026-11-23T05:30:12.848Z"
}
```

规则：

- 每个域一条记录，`dir` 是工作区内的域目录，`docPath` 是该域合成文档，`deliveryPath` 是 procs 内的交付映射绝对路径。
- `deliveryPath` 可以为 `null`（该域没有可交付指标）；消费方必须按域判空，不能回退去猜路径。
- 顶层 `deliveryPath` 只在单域时给出，兼容旧消费方；多域时固定为 `null`。
- 合并域带 `mergedFrom`，弱域带 `weak/weakReason`，都只出现在 handoff，不改变目录名。
- dw-dev G1 只认本文件里的 `domains[].dir`；不扫描 `requirement-docs/` 猜测域。

## 5. retention：默认 dry-run

工具 `req-retention`（`tool/req-retention.ts`）是唯一清理入口：

- `dryRun` 缺省为 `true`，只返回 `willDelete / probeWillDelete / refs / keptCount`，不改任何文件。
- `dryRun=false` 才执行删除，并向 `events.ndjson` 追加一条 `retention.cleanup` 事件，
  事件里带 `refs`、`deleted`、`probeDeleted`、`summaries`。
- `windowDays` 默认 30 天，允许 1–365。

### 5.1 引用可达性规则

`collectRefs()` 汇总以下引用，命中即保留：

1. `reviews/review.json` 中每个 `findings[].refs[]` 的字符串；
2. `events.ndjson` 每行的 `refs[]`；
3. 固定保留项：`run.json`、`context.json`、`data-inventory.json`、
   `goal-selection.json`、`review.json`、`budget.json`。

判定为「被引用」的匹配方式是：与绝对路径一致、与文件 basename 一致，
或绝对路径以 `/{ref}` 结尾（`retention.ts` 的 `isReferenced()`）。

### 5.2 会删什么

- `revisions/sec{N}/NNNN.json`：每章按文件名倒序，**最近 3 个**保留；
  其余只有在「未被引用」且「超过 `windowDays`」时才删。
- `budget/budget.json` 的 `trail`：早于 `windowDays` 的逐次流水会被裁剪，
  `limits/usage/paused` 等状态字段保留。
- `probes/`：按第 3 节的 TTL 与数量上限删除。
- 删除范围有双重校验：章节 revision 只能删 `runDir` 内文件，probe 只能删 `probes/` 下的目录。

### 5.3 执行后产生什么

- `evidence/data-inventory.summary.json`：`data-inventory.json` 的摘要
  （stats、表/指标/质量/证据的引用级字段、gaps），原文件保留。
- `budget/budget.json` 的 `trail` 裁剪。
- `events.ndjson` 的 `retention.cleanup` 审计事件。
- 当前没有活跃业务 run 时，只清理 probes，不写业务事件。

## 6. 边界

- 交付物不搬进 procs：`requirement-docs/` 的合成文档留在工作区；
  `dw-dev` 的 `code/`、`ddl/`、`scheduling/`、`design-docs/` 留在 run 目录。
- `requirement-docs/` 只由 req-doc 的 finalize 写，且每域只写一份合成文档；
  交付映射、域清单、审查报告都在 procs 内。
- `registry.json` 只保留当前注册表，不做历史版本库。
- 失败证据保留到对应 Gate 关闭前，retention 不按业务名删除任何文件。
