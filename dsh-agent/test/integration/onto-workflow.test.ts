/** onto-agent 三阶段集成测试：mock 建模后端 + 内存 dsh 宿主。
 *
 * 覆盖：实体类（表名）→ 属性（字段）→ 关系（外键/语义）→ 自检 → 提交，
 * 以及 unit 顺序门禁、确定性补全、结果落盘。
 */
import fs from "node:fs"
import nodeHttp from "node:http"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { AddressInfo } from "node:net"
import { writeOntoRunInput } from "../../src/core/onto/run-context"
import type { DdlContext, ModelSpec } from "../../src/core/onto/model-spec"
import { apply } from "../../src/plugins/df-onto-mode"
import { createHost, type TestHost } from "../support/host"

const MODEL_KEY = "mk_onto_fixture"
const DIGEST = "sha256:onto-fixture"

const DDL: DdlContext = {
  digest: DIGEST,
  datasourceId: 2,
  databaseName: "olist_ods",
  existingDomains: [
    { domainCode: "customer", name: "客户域" },
    { domainCode: "order", name: "交易域" },
    { domainCode: "product", name: "商品域" },
  ],
  tables: [
    {
      tableAssetId: "table:hive/olist_ods/olist_customers",
      databaseName: "olist_ods",
      tableName: "olist_customers",
      tableComment: "olist_customers 客户维度表",
      tableKind: "dim",
      businessDomains: ["customer"],
      columns: [
        { name: "customer_id", type: "string", comment: "客户订单ID", nullable: false, primaryKey: true, fieldAssetId: "table:hive/olist_ods/olist_customers/customer_id" },
        { name: "customer_unique_id", type: "string", comment: "客户自然ID", nullable: false, primaryKey: false, fieldAssetId: "table:hive/olist_ods/olist_customers/customer_unique_id" },
        { name: "customer_city", type: "string", comment: "客户所在城市", nullable: true, primaryKey: false, fieldAssetId: "table:hive/olist_ods/olist_customers/customer_city" },
        { name: "customer_state", type: "string", comment: "客户所在州", nullable: true, primaryKey: false, fieldAssetId: "table:hive/olist_ods/olist_customers/customer_state" },
      ],
      constraints: [{ type: "PRIMARY_KEY", name: "PRIMARY_KEY:customer_id", columns: ["customer_id"] }],
      existingEntities: [],
    },
    {
      tableAssetId: "table:hive/olist_ods/olist_orders",
      databaseName: "olist_ods",
      tableName: "olist_orders",
      tableComment: "olist_orders 订单主表",
      tableKind: "fact",
      businessDomains: ["order"],
      columns: [
        { name: "order_id", type: "string", comment: "订单ID", nullable: false, primaryKey: true, fieldAssetId: "table:hive/olist_ods/olist_orders/order_id" },
        { name: "customer_id", type: "string", comment: "下单客户ID", nullable: false, primaryKey: false, fieldAssetId: "table:hive/olist_ods/olist_orders/customer_id" },
        { name: "order_status", type: "string", comment: "订单状态：1=已创建,2=已支付,3=已发货,4=已完成", nullable: false, primaryKey: false, fieldAssetId: "table:hive/olist_ods/olist_orders/order_status" },
        { name: "order_purchase_timestamp", type: "timestamp", comment: "下单时间", nullable: true, primaryKey: false, fieldAssetId: "table:hive/olist_ods/olist_orders/order_purchase_timestamp" },
      ],
      constraints: [
        { type: "PRIMARY_KEY", name: "PRIMARY_KEY:order_id", columns: ["order_id"] },
        { type: "FOREIGN_KEY", name: "FOREIGN_KEY:customer_id", columns: ["customer_id"], refTable: "olist_customers", refColumns: ["customer_id"] },
      ],
      existingEntities: [],
    },
    {
      tableAssetId: "table:hive/olist_ods/olist_order_items",
      databaseName: "olist_ods",
      tableName: "olist_order_items",
      tableComment: "olist_order_items 订单明细表",
      tableKind: "fact",
      businessDomains: ["order", "product"],
      columns: [
        { name: "order_id", type: "string", comment: "订单ID", nullable: false, primaryKey: true, fieldAssetId: "table:hive/olist_ods/olist_order_items/order_id" },
        { name: "order_item_id", type: "bigint", comment: "订单内商品行号", nullable: false, primaryKey: true, fieldAssetId: "table:hive/olist_ods/olist_order_items/order_item_id" },
        { name: "product_id", type: "string", comment: "商品ID", nullable: false, primaryKey: false, fieldAssetId: "table:hive/olist_ods/olist_order_items/product_id" },
        { name: "price", type: "decimal(18,2)", comment: "商品单价（元）", nullable: false, primaryKey: false, fieldAssetId: "table:hive/olist_ods/olist_order_items/price" },
        { name: "freight_value", type: "decimal(18,2)", comment: "运费（元）", nullable: false, primaryKey: false, fieldAssetId: "table:hive/olist_ods/olist_order_items/freight_value" },
      ],
      constraints: [
        { type: "PRIMARY_KEY", name: "PRIMARY_KEY:order_id_order_item_id", columns: ["order_id", "order_item_id"] },
        { type: "FOREIGN_KEY", name: "FOREIGN_KEY:order_id", columns: ["order_id"], refTable: "olist_orders", refColumns: ["order_id"] },
        { type: "FOREIGN_KEY", name: "FOREIGN_KEY:product_id", columns: ["product_id"], refTable: "olist_products", refColumns: ["product_id"] },
      ],
      existingEntities: [],
    },
    {
      tableAssetId: "table:hive/olist_ods/olist_products",
      databaseName: "olist_ods",
      tableName: "olist_products",
      tableComment: "olist_products 商品维度表",
      tableKind: "dim",
      businessDomains: ["product"],
      columns: [
        { name: "product_id", type: "string", comment: "商品ID", nullable: false, primaryKey: true, fieldAssetId: "table:hive/olist_ods/olist_products/product_id" },
        { name: "product_category_name", type: "string", comment: "商品品类名称", nullable: true, primaryKey: false, fieldAssetId: "table:hive/olist_ods/olist_products/product_category_name" },
        { name: "price", type: "decimal(18,2)", comment: "商品标价（元）", nullable: true, primaryKey: false, fieldAssetId: "table:hive/olist_ods/olist_products/price" },
      ],
      constraints: [{ type: "PRIMARY_KEY", name: "PRIMARY_KEY:product_id", columns: ["product_id"] }],
      existingEntities: [],
    },
  ],
}

const EMPTY_MODEL: ModelSpec = {
  specVersion: "model-spec/v1",
  domains: [],
  entities: [],
  relations: [],
  concepts: [],
  openQuestions: [],
}

type ToolData = Record<string, unknown>

/** 模拟前端：每个阶段启动一轮，run.json 只声明本阶段与上一阶段模型。 */
function beginStage(workspace: string, stage: "entities" | "attributes" | "relations", currentModel: ModelSpec, runId = `run-${stage}`): void {
  writeOntoRunInput(workspace, {
    task: "model",
    stage,
    modelKey: MODEL_KEY,
    runId,
    ddlDigest: DIGEST,
    databaseName: "olist_ods",
    datasourceId: 2,
    currentModel,
  })
}

function dataOf(result: unknown): ToolData {
  const envelope = result as { ok?: boolean; data?: ToolData; error?: unknown }
  if (envelope?.ok !== true) throw new Error(`工具执行失败：${JSON.stringify(envelope)}`)
  return envelope.data ?? {}
}

describe("df-onto-mode 三阶段建模", () => {
  let server: nodeHttp.Server
  let baseUrl = ""
  let root = ""
  let host: TestHost

  beforeAll(async () => {
    server = nodeHttp.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1")
      const send = (data: unknown) => {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ code: 0, message: "ok", data }))
      }
      if (url.pathname === `/api/ontology/v2/modeling/table-contexts/${encodeURIComponent(DIGEST)}`) {
        send(DDL)
        return
      }
      if (url.pathname === `/api/ontology/v2/modeling/models/${encodeURIComponent(MODEL_KEY)}`) {
        send({
          modelKey: MODEL_KEY,
          modelName: "Onto Fixture",
          bmVersion: 1,
          bmStatus: 0,
          contentMd5: "sha256:record",
          tableJson: DDL,
          ontologyJson: EMPTY_MODEL,
        })
        return
      }
      if (url.pathname === "/api/ontology/v2/releases/current") {
        send({ publishVersion: 1, status: "published", assetCount: 0 })
        return
      }
      if (url.pathname === "/api/ontology/v2/assets/published") {
        send({ total: 0, publishVersion: 1, list: [] })
        return
      }
      res.writeHead(404, { "content-type": "application/json" })
      res.end(JSON.stringify({ code: 404, message: `not found: ${url.pathname}` }))
    })
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    const address = server.address() as AddressInfo
    baseUrl = `http://127.0.0.1:${address.port}`

    root = fs.mkdtempSync(path.join(os.tmpdir(), "df-onto-"))
    process.env.DATAFORGE_API_HOST = baseUrl
    process.env.DATAFORGE_AUTH_TOKEN = "test-token"
    delete process.env.DATAFORGE_DSH_BRIDGE_URL
    delete process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR

    host = createHost()
    apply(host, { workspaceRoot: root })

    writeOntoRunInput(root, {
      task: "model",
      stage: "entities",
      modelKey: MODEL_KEY,
      runId: "run-entities",
      ddlDigest: DIGEST,
      databaseName: "olist_ods",
      datasourceId: 2,
      currentModel: EMPTY_MODEL,
    })
  })

  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()))
    fs.rmSync(root, { recursive: true, force: true })
  })

  it("按 实体类 → 属性 → 关系 三阶段产出可提交 ModelSpec", async () => {
    // 1. 加载已有本体与草稿
    const loaded = dataOf(await host.call("onto_loadExisting", {}))
    expect(loaded.targetStage).toBe("entities")
    expect((loaded.draft as ToolData).available).toBe(true)

    // 2. 实体类：表名 → 实体
    const entityPlan = dataOf(await host.call("onto_stagePlan", { stage: "entities" }))
    expect((entityPlan.units as unknown[]).length).toBe(1)
    const entityCtx = dataOf(await host.call("onto_stageContext", { stage: "entities", unitIndex: 1 }))
    expect((entityCtx.suggestedEntities as unknown[]).length).toBe(4)

    // unit 顺序门禁：越序读取被拒绝
    const outOfOrder = dataOf(await host.call("onto_stageContext", { stage: "entities", unitIndex: 2 }))
    expect(outOfOrder.code).toBe("E_UNIT_ORDER")

    const mergedEntities = dataOf(await host.call("onto_mergeModel", {
      stage: "entities",
      unitIndex: 1,
      fragment: EMPTY_MODEL,
    }))
    // 表覆盖 4 个物理实体；语义种子可能额外产出身份归并等派生概念。
    expect(Number((mergedEntities.counts as ToolData).entities)).toBeGreaterThanOrEqual(4)
    expect(mergedEntities.stageComplete).toBe(true)
    const entityCheck = dataOf(await host.call("onto_checkModel", {}))
    expect(entityCheck.passed).toBe(true)
    const entityFinal = dataOf(await host.call("onto_finalize", { ok: true, stage: "entities" }))
    expect(((entityFinal.model as ModelSpec).provenance?.stages as string[])).toEqual(["entities"])

    // 3. 属性：字段 → 实体属性（新的一轮建模 run）
    beginStage(root, "attributes", entityFinal.model as ModelSpec)
    const attrPlan = dataOf(await host.call("onto_stagePlan", { stage: "attributes" }))
    expect((attrPlan.units as unknown[]).length).toBe(1)
    const attrCtx = dataOf(await host.call("onto_stageContext", { stage: "attributes", unitIndex: 1 }))
    expect((attrCtx.entities as unknown[]).length).toBeGreaterThanOrEqual(4)
    const mergedAttrs = dataOf(await host.call("onto_mergeModel", {
      stage: "attributes",
      unitIndex: 1,
      fragment: EMPTY_MODEL,
    }))
    expect(Number((mergedAttrs.counts as ToolData).attributes)).toBeGreaterThan(0)
    const attrModel = (dataOf(await host.call("onto_finalize", { ok: false, stage: "attributes" })) as ToolData)
    expect(attrModel.code).toBe("E_CHECK_NOT_PASSED")
    const attrCheck = dataOf(await host.call("onto_checkModel", {}))
    expect(attrCheck.passed).toBe(true)
    const attrFinal = dataOf(await host.call("onto_finalize", { ok: true, stage: "attributes" }))
    const attrEntities = (attrFinal.model as ModelSpec).entities
    const physicalEntities = attrEntities.filter(entity => entity.representedBy.length > 0)
    expect(physicalEntities.length).toBe(4)
    for (const entity of physicalEntities) {
      expect(entity.attributes.length).toBeGreaterThan(0)
      for (const attribute of entity.attributes) {
        expect(String(attribute.sourceFieldId ?? "")).toMatch(/^table:hive\/olist_ods\//)
      }
    }
    expect((attrFinal.model as ModelSpec).provenance?.stages).toEqual(["entities", "attributes"])

    // 4. 关系：外键 + 语义（新的一轮建模 run）
    beginStage(root, "relations", attrFinal.model as ModelSpec)
    const relPlan = dataOf(await host.call("onto_stagePlan", { stage: "relations" }))
    expect((relPlan.units as unknown[]).length).toBeGreaterThan(0)
    const relCtx = dataOf(await host.call("onto_stageContext", { stage: "relations", unitIndex: 1 }))
    expect((relCtx.suggestedRelations as unknown[]).length).toBeGreaterThan(0)
    await host.call("onto_mergeModel", { stage: "relations", unitIndex: 1, fragment: EMPTY_MODEL })
    const checked = dataOf(await host.call("onto_checkModel", {}))
    expect(checked.passed).toBe(true)
    expect(Number((checked.counts as ToolData).relations)).toBeGreaterThan(0)

    const final = dataOf(await host.call("onto_finalize", { ok: true, stage: "relations" }))
    const model = final.model as ModelSpec
    expect(model.entities.filter(entity => entity.representedBy.length > 0).length).toBe(4)
    expect(model.provenance?.stages).toEqual(["entities", "attributes", "relations"])
    // 外键正向外键证据：反向关系按设计不复制证据，因此只看带 evidence 的正向关系。
    const fkRelations = model.relations.filter(relation => relation.derivation === "declared_fk" && relation.evidence.length > 0)
    expect(fkRelations.length).toBeGreaterThanOrEqual(3)
    for (const relation of fkRelations) {
      expect(relation.evidence[0].tableAssetId).toMatch(/^table:hive\/olist_ods\//)
      expect(relation.evidence[0].fromColumns.length).toBeGreaterThan(0)
      expect(relation.evidence[0].toColumns.length).toBeGreaterThan(0)
    }
    // 反向关系成对出现
    const hasInverse = model.relations.some(relation => relation.inverseOf && model.relations.some(other => other.relationCode === relation.inverseOf))
    expect(hasInverse).toBe(true)

    // 5. 结果落盘供前端读取
    const resultFile = path.join(root, ".vds", "onto", `${MODEL_KEY}.model.json`)
    expect(fs.existsSync(resultFile)).toBe(true)
    const artifact = JSON.parse(fs.readFileSync(resultFile, "utf8")) as { model: ModelSpec; counts: Record<string, number> }
    expect(artifact.counts.entities).toBeGreaterThanOrEqual(4)
    expect(artifact.model.relations.length).toBeGreaterThan(0)
  })

  it("多 unit 合并时忽略旧 currentModel，重复 unit 幂等且新 run 才重置基线", async () => {
    const entityFinal = JSON.parse(fs.readFileSync(path.join(root, ".vds", "onto", `${MODEL_KEY}.model.json`), "utf8")) as { model: ModelSpec }
    const baseline = entityFinal.model
    const customer = baseline.entities.find(entity => entity.entityCode === "customer")!
    const order = baseline.entities.find(entity => entity.entityCode === "order")!
    beginStage(root, "attributes", baseline, "run-multi-unit")
    const plan = dataOf(await host.call("onto_stagePlan", {
      stage: "attributes",
      maxEntitiesPerUnit: 1,
    }))
    expect((plan.units as unknown[]).length).toBeGreaterThanOrEqual(4)

    const customerFragment = {
      ...EMPTY_MODEL,
      openQuestions: [{ question: "第一 unit 已合并标记", category: "test" }],
      entities: [{
        ...customer,
        attributes: [{
          attributeCode: "customer_id",
          name: "客户标识",
          sourceFieldId: "table:hive/olist_ods/olist_customers/customer_id",
          role: "natural_key",
          required: true,
        }],
      }],
    }
    const first = dataOf(await host.call("onto_mergeModel", {
      stage: "attributes",
      unitIndex: 1,
      fragment: customerFragment,
      // 故意回传阶段开始时的空模型；它不能覆盖会话态。
      currentModel: EMPTY_MODEL,
    }))
    expect(first.stageComplete).toBe(false)
    const hashAfterFirst = JSON.parse(fs.readFileSync(path.join(root, ".vds", "onto", `${MODEL_KEY}.state.json`), "utf8")).modelHash as string
    const duplicate = dataOf(await host.call("onto_mergeModel", {
      stage: "attributes",
      unitIndex: 1,
      // 模拟重试时模型重新生成了不同片段；已确认 unit 不得再次合并。
      fragment: {
        ...customerFragment,
        openQuestions: [{ question: "重试片段不应覆盖", category: "test" }],
        entities: [{ ...customer, name: "被重试覆盖的客户名", attributes: [] }],
      },
      currentModel: EMPTY_MODEL,
    }))
    expect(duplicate.duplicate).toBe(true)
    expect(duplicate.modelHash).toBe(hashAfterFirst)
    const afterDuplicate = JSON.parse(fs.readFileSync(path.join(root, ".vds", "onto", `${MODEL_KEY}.state.json`), "utf8")) as { modelHash: string; model: ModelSpec }
    expect(afterDuplicate.modelHash).toBe(hashAfterFirst)
    expect(afterDuplicate.model.entities.find(entity => entity.entityCode === "customer")?.name).toBe(customer.name)
    expect(afterDuplicate.model.openQuestions.some(question => question.question === "重试片段不应覆盖")).toBe(false)

    const orderFragment = {
      ...EMPTY_MODEL,
      entities: [{
        ...order,
        attributes: [{
          attributeCode: "order_id",
          name: "订单标识",
          sourceFieldId: "table:hive/olist_ods/olist_orders/order_id",
          role: "natural_key",
          required: true,
        }],
      }],
    }
    const second = dataOf(await host.call("onto_mergeModel", {
      stage: "attributes",
      unitIndex: 2,
      fragment: orderFragment,
      currentModel: EMPTY_MODEL,
    }))
    expect(second.ok).not.toBe(false)
    const afterSecond = dataOf(await host.call("onto_stageContext", { stage: "attributes", unitIndex: 3 }))
    expect(afterSecond.modelHash).toBeTruthy()
    const sessionFile = JSON.parse(fs.readFileSync(path.join(root, ".vds", "onto", `${MODEL_KEY}.state.json`), "utf8")) as { model: ModelSpec }
    expect(sessionFile.model.entities.find(entity => entity.entityCode === "customer")?.attributes.length).toBeGreaterThan(0)
    expect(sessionFile.model.entities.find(entity => entity.entityCode === "order")?.attributes.length).toBeGreaterThan(0)
    expect(sessionFile.model.openQuestions.some(question => question.question === "第一 unit 已合并标记")).toBe(true)

    // 同一 run 再次 loadExisting 不回退已合并结果。
    await host.call("onto_loadExisting", {})
    const afterReload = JSON.parse(fs.readFileSync(path.join(root, ".vds", "onto", `${MODEL_KEY}.state.json`), "utf8")) as { model: ModelSpec }
    expect(afterReload.model.entities.find(entity => entity.entityCode === "customer")?.attributes.length).toBeGreaterThan(0)

    // 新 run 明确使用宿主的新基线，并重置 unit 进度。
    const freshBaseline: ModelSpec = {
      ...baseline,
      openQuestions: [{ question: "新运行基线标记", category: "test" }],
    }
    beginStage(root, "attributes", freshBaseline, "run-regenerate")
    await host.call("onto_stagePlan", { stage: "attributes", maxEntitiesPerUnit: 1 })
    const reset = dataOf(await host.call("onto_stageContext", { stage: "attributes", unitIndex: 1 }))
    expect(reset.unit).toMatchObject({ index: 1 })
    const resetState = JSON.parse(fs.readFileSync(path.join(root, ".vds", "onto", `${MODEL_KEY}.state.json`), "utf8")) as { model: ModelSpec; runId: string }
    expect(resetState.runId).toBe("run-regenerate")
    expect(resetState.model.openQuestions.some(question => question.question === "新运行基线标记")).toBe(true)
  })
})
