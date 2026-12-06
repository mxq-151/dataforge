import { describe, expect, it } from "vitest"
import { z } from "zod"
import { parseWithZod, zodToDshParameters, zodToDshJsonSchema } from "../../../dsh-kit/dataforge-docs/lib/schema"

describe("zodToDshParameters", () => {
  it("preserves required, nested object, array and defaults", () => {
    const schema = z.object({
      path: z.string().min(1).describe("document path"),
      section: z.number().int().min(1).max(9).optional(),
      files: z.array(z.object({ path: z.string(), content: z.string() })).default([]),
    })
    const parameters = zodToDshParameters(schema)
    expect(parameters.path.required).toBe(true)
    expect(parameters.path.type).toBe("string")
    expect(parameters.path.description).toContain("minLength")
    expect(parameters.section.required).toBeUndefined()
    expect(parameters.files.type).toBe("array")
    const item = parameters.files.items as Record<string, unknown>
    const properties = item.properties as Record<string, Record<string, unknown>>
    expect(properties.path.required).toBe(true)
    expect(properties.content.required).toBe(true)
  })

  it("downgrades record/any to json and unions to oneOf", () => {
    const schema = z.object({
      instruction: z.unknown().optional(),
      record: z.record(z.string(), z.number()).optional(),
      value: z.union([z.string(), z.number()]).optional(),
      nullable: z.string().nullable().optional(),
    })
    const parameters = zodToDshParameters(schema)
    expect(parameters.instruction.type).toBeUndefined()
    expect(parameters.record.type).toBeUndefined()
    expect(parameters.value.oneOf).toHaveLength(2)
    expect(parameters.nullable.oneOf).toHaveLength(2)
  })

  it("rejects roots that are not objects and unsupported refs", () => {
    expect(() => zodToDshParameters(z.string())).toThrow(/z\.object/)
    const node: z.ZodType = z.object({})
    const withDefs = z.toJSONSchema(node)
    expect(withDefs.type).toBe("object")
  })

  it("emits standard required arrays for raw ToolDefinition", () => {
    const schema = z.object({
      path: z.string().min(1),
      nested: z.object({ code: z.string(), optional: z.number().optional() }),
      optional: z.boolean().optional(),
    })
    const json = zodToDshJsonSchema(schema)
    expect(json.required).toEqual(["path", "nested"])
    const properties = json.properties as Record<string, Record<string, unknown>>
    expect(properties.path.required).toBeUndefined()
    expect((properties.nested as Record<string, unknown>).required).toEqual(["code"])
  })

  it("still validates and normalizes with the original zod schema", () => {
    const schema = z.object({ count: z.number().int().min(2), flags: z.array(z.string()).default(["a"]) })
    expect(parseWithZod(schema, { count: 2 })).toEqual({ count: 2, flags: ["a"] })
    expect(() => parseWithZod(schema, { count: 1 })).toThrow(/E_DSH_ARGS_INVALID/)
    expect(() => parseWithZod(schema, { count: "2" })).toThrow(/E_DSH_ARGS_INVALID/)
  })
})
