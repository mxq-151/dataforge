/**
 * onto-merge-model：把当前阶段的片段并入累积模型（确定性合并，不再调模型）。
 *
 * - entities  ：片段是实体类定义；保留已经回填的属性/关系；
 * - attributes：把属性/自然键/枚举个体回填到已有实体，不重复造实体；
 * - relations ：沿外键链路追加/覆盖关系，实体与属性保持不变。
 */
import { tool } from "../../shared/lib/opencode"
import { z } from "zod"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { mergeModelSpec } from "../lib/merge"

const def = tool({
  description:
    "把当前阶段产出的 ModelSpec 片段并入截至上一阶段的累积模型。stage=entities 更新实体类定义并保留已有属性；stage=attributes 把属性/自然键/枚举个体回填到同编码实体；stage=relations 追加关系并按编码覆盖重跑结果。返回合并后的完整 ModelSpec；最终输出必须是它的结果，不要手工拼。",
  args: {
    currentModel: z.any().describe("截至上一阶段的完整 ModelSpec；第一阶段传空模型"),
    fragment: z.any().describe("当前阶段 Agent 产出的 ModelSpec 片段"),
    stage: z
      .enum(["entities", "attributes", "relations"])
      .optional()
      .describe("当前建模阶段；缺省按历史全量合并规则"),
  },
  async execute(args) {
    try {
      const isModel = (value: unknown): boolean =>
        !!value && typeof value === "object" && !Array.isArray(value)
      if (!isModel(args.currentModel) || !isModel(args.fragment)) {
        return toolFail("E_MODEL_INVALID", "currentModel 与 fragment 都必须是 ModelSpec JSON 对象")
      }
      const model = mergeModelSpec(args.currentModel as never, args.fragment as never, {
        stage: args.stage,
      })
      return toolOk(
        {
          model,
          counts: {
            domains: model.domains.length,
            entities: model.entities.length,
            relations: model.relations.length,
            terms: model.terms.length,
            openQuestions: model.openQuestions.length,
          },
        },
        { maxBytes: 1024 * 1024 },
      )
    } catch (error) {
      return toolError(error)
    }
  },
})

export default def
