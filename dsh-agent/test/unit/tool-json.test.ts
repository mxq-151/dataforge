import { describe, expect, it } from "vitest"
import { defineTool, objSchema } from "../../src/sdk/define-tool"
import { createHost } from "../support/host"

describe("defineTool lossless JSON 边界", () => {
  it("清除可选字段 undefined 及非有限数字，保留正常业务数据", async () => {
    const tool = defineTool<Record<string, never>>({
      name: "ontology_schemaLatest",
      description: "test",
      parameters: objSchema({}),
      execute: async () => ({
        ok: true,
        data: {
          releaseVersion: undefined,
          publishVersion: undefined,
          entityType: null,
          total: 0,
          ratio: Number.NaN,
          infinite: Number.POSITIVE_INFINITY,
          negativeZero: -0,
          list: [{ name: "Metric", optional: undefined }],
        },
      }),
    })
    const host = createHost()
    host.tools.register(tool)
    const output = await host.call("ontology_schemaLatest", {})
    expect(output).toEqual({
      ok: true,
      data: {
        entityType: null,
        total: 0,
        ratio: null,
        infinite: null,
        negativeZero: 0,
        list: [{ name: "Metric" }],
      },
    })
    expect(() => JSON.parse(JSON.stringify(output))).not.toThrow()
  })
})
