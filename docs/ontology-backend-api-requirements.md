# Ontology 工具能力与后端接口需求

> 状态：开发阶段接口需求（2026-12-05）。范围仅限 onto-agent 与本体建模工具链。
> 目标：ontology 对 agent 只保留四类能力——**查询/检索资源、推理、校验、建模上下文**；其余非必要接口不进入 agent 工具面。

## 1. 现有工具评估

| 现有工具 | 能力 | 是否满足 | 结论 |
|---|---|---|---|
| `onto-stage-plan` | 按阶段规划 unit | 基本满足 | 保留；已补充 modelHash 与空阶段推进 |
| `onto-stage-context` | 按 unit 取最小上下文 | 基本满足 | 保留；已加 unit 顺序硬校验 |
| `onto-merge-model` | 确定性合并片段 | 基本满足 | 保留；已改为会话态模型 + modelHash，不再回传整份模型 |
| `onto-check-model` | 本地确定性自检 | 不满足 | 已升级为“服务端权威校验 + 本地兜底”；服务端接口需补齐 |
| （缺失）加载已有本体 | 已发布本体/草稿/复用线索 | 不满足 | 新增 `onto-load-existing` |
| （缺失）资源检索 | 复用已有实体/指标/表 | 不满足 | 新增 `onto-search-resources` |
| （缺失）推理 | 关系路径/影响面/指标血缘 | 不满足 | 新增 `onto-infer` |

## 2. Agent 工具面保留范围

只保留：

1. **查询/检索**：`onto-load-existing`、`onto-search-resources`；
2. **推理**：`onto-infer`；
3. **校验**：`onto-check-model`；
4. **建模上下文**：`onto-stage-plan`、`onto-stage-context`、`onto-merge-model`、`onto-finalize`。

不再从 agent 暴露：发布/发布预检、需求创建与签核、问数目标/校验/执行、业务过程清单、图更新、dataset snapshot/state revision。后端可因其他模块保留这些接口，但 agent 不再依赖。

## 3. 复用的现有接口

| 能力 | 接口 | 用途 |
|---|---|---|
| 当前发布版 | `GET /api/ontology/v2/publish/current` | run 钉定 `publishVersion` |
| 资源清单/详情 | `GET /api/ontology/v2/assets` | 业务域/术语/候选资产 |
| 统一检索 | `POST /api/ontology/v2/retrieval/search` | `onto-search-resources` |
| 只读推理 | `POST /api/ontology/v2/reasoning/infer` | `onto-infer` |
| 只读图查询 | `POST /api/ontology/v2/graph/query` | 可选：复杂关系探查 |
| 图谱校验 | `POST /api/ontology/v2/graph/validate` | 已发布图谱/实例数据校验；不能替代建模草稿校验 |
| 服务端词表 | `GET /api/ontology/v2/schema-releases/latest` | 枚举/实体类/关系契约 |
| DDL 上下文 | `GET /api/ontology/v2/modeling/ddl-contexts/{digest}` | 建模表/字段/约束 |

## 4. 需要后端新增的接口

### 4.0 与 `/graph/validate` 的边界（重要）

现有 `POST /api/ontology/v2/graph/validate`（GraphController）**是已发布图谱/实例数据校验**：

- 入参是 `projectKey / releaseVersion / entityIds / entityTypes / domainCode / includeShared`；
- 返回 `GraphValidationVO`：`mode / resultState / violations / ruleViolations / requirements / notCovered`；
- 校验对象是已经物化的发布版图（RDF/实例/规则闭包），属于建议性、只读校验。

它不能替代建模草稿校验，原因：

1. **作用域不同**：草稿尚未发布，通常不在 `releaseVersion` 图里；`entityIds` 也拿不到未保存的实体；
2. **输入形态不同**：草稿需要校验 ModelSpec 的 `representedBy / naturalKey / sourceFieldId / derivationSources / evidence` 等结构，`/graph/validate` 不接受 ModelSpec 请求体；
3. **修复路由不同**：agent 需要 `issues[].stage/path` 回到 `entities/attributes/relations` 阶段，`GraphValidationVO` 不保证提供；
4. **业务语义不同**：草稿校验必须返回 HTTP 200 + `ok=false` 作为业务结论，且不写库；图谱校验是发布后/实例数据的建议性检查。

因此推荐保留两个入口：

| 入口 | 校验对象 | 使用者 |
|---|---|---|
| `POST /graph/validate` | 已发布图谱/实例数据 | 平台面板、发布后检查、可选 `onto-validate-published` |
| `POST /modeling/revisions/validate` | 未发布的 ModelSpec 草稿 | `onto-check-model` |

如果后端希望复用 GraphController，则必须扩展出 **draft 模式**：请求接受 `scope=draft + model`，响应提供 `issues[].stage/path`，不写库，并允许 `ok=false` 走 HTTP 200；否则请按 4.2 提供独立接口。

### 4.1 读取当前建模草稿

```http
GET /api/ontology/v2/modeling/revisions/current?projectKey={projectKey}
```

响应 `data`：

```json
{
  "revisionId": "rev_123",
  "modelHash": "sha256:...",
  "model": { "specVersion": "model-spec/v1", "domains": [], "entities": [], "relations": [], "terms": [], "openQuestions": [] },
  "updatedAt": "2026-12-05T10:00:00Z",
  "publishVersion": 12
}
```

要求：

- 无草稿返回 `404`（agent 按“没有草稿”处理，不报错）；
- `modelHash` 必须与 `model` 内容一致，便于恢复时校验；
- 不得回传内部版本号以外的凭据/连接串。

### 4.2 服务端权威校验

```http
POST /api/ontology/v2/modeling/revisions/validate
Content-Type: application/json

{ "projectKey": "sales", "model": { "...": "ModelSpec" } }
```

响应 `data`：

```json
{
  "ok": false,
  "issues": [
    {
      "code": "E_ENTITY_NO_REPRESENTED_BY",
      "severity": "error",
      "path": "/entities/0",
      "message": "实体「订单」没有承载表",
      "entityCode": "order",
      "stage": "entities"
    }
  ],
  "summary": { "errors": 1, "warnings": 0 },
  "modelHash": "sha256:..."
}
```

要求：

- **只校验、不落库**；`ok=false` 仍返回 HTTP 200，属于业务结论；
- `issues[].stage` 取 `entities/attributes/relations`，用于 agent 回到对应修复阶段；
- `code` 必须稳定，便于前端/agent 做修复提示；
- 校验规则至少覆盖现有 V1–V9：资产 id 来源、关系端点、关系证据、语义重复、承载表重复、自然键、领域、派生概念依据、覆盖检查。

### 4.3 已发布本体快照（建议）

```http
GET /api/ontology/v2/modeling/ontology-snapshot?publishVersion=12&domainCodes=sales&page=1&size=200
```

响应 `data`：

```json
{
  "publishVersion": 12,
  "contentHash": "sha256:...",
  "counts": { "domains": 3, "entities": 20, "attributes": 180, "relations": 35, "terms": 40 },
  "domains": [],
  "entities": [],
  "attributes": [],
  "relations": [],
  "terms": [],
  "evidence": [],
  "truncated": false
}
```

要求：

- 分页、按 domain/entity 收窄；单页 ≤200 条；
- 返回 `contentHash`，供恢复/失效判断；
- 若暂不实现，agent 用 `/assets` + `/retrieval/search` 组合，但请求数会明显增加。

### 4.4 复用候选（可选）

```http
POST /api/ontology/v2/modeling/reuse-candidates
{ "publishVersion": 12, "query": "订单", "entityCodes": ["order"], "tableAssetIds": ["t_orders"] }
```

响应候选实体/属性/关系及匹配依据（entityCode、representedBy、来源字段）。若暂不实现，agent 继续用 `/retrieval/search`。

### 4.5 DDL 上下文补充字段（建议）

现有 `GET /modeling/ddl-contexts/{digest}` 需保证：

- 返回 `digest` 与 `contentHash`，DDL 变化时 digest 必须变化；
- 大上下文支持分页或按表清单收窄（当前 agent 限制单次 ≤512KB）；
- 不返回发布版号、连接串、令牌等敏感字段。

## 5. 错误与降级约定

| 场景 | 后端行为 | Agent 行为 |
|---|---|---|
| 无草稿 | 404 | 按“无草稿”继续新建，不报错 |
| 校验接口未实现 | 404/501 或 `E_NOT_IMPLEMENTED` | 降级本地检查，附 warning，不伪造通过 |
| 发布版不存在 | 404 | 停止依赖发布版的加载/推理，明确提示 |
| 权限不足 | 401/403 | 明确提示，不重试盲猜 |
| 校验不通过 | HTTP 200 + `ok=false` | 按 `issues[].ownerStage/stage` 回退修复 |
| 网络/超时 | 5xx/超时 | 记录 warning，按 L0 失败策略有限重试 |

## 6. 验收清单

1. `onto-load-existing` 能同时返回已发布摘要、草稿 `modelHash`、复用线索，或明确说明缺失；
2. 草稿不存在时 404，不产生错误弹窗；
3. `onto-check-model` 在服务端可用时以服务端结论为准，本地检查只补充；
4. 服务端不可用时返回 `serverValidation.available=false` + warning，`passed` 不得因缺失接口变 true；
5. 校验 issues 带 `stage/path`，agent 能回到 `entities.plan/attributes.plan/relations.plan`；
6. 同一 ModelSpec 重复校验幂等，`modelHash` 稳定；
7. agent 工具面不再调用发布、需求、问数、图更新等非必要接口。
