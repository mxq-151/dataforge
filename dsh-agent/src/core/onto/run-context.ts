/**
 * 本轮建模输入（前端 → dsh 插件）。
 *
 * dsh ACP 的 prompt 只传文本，不保留结构化 input，因此前端在启动一轮建模前
 * 把 stage/modelKey/ddlDigest/currentModel 写到模型专属工作区；工具优先使用
 * 显式参数，其次读取本文件，保证模型即使漏传参数也能按正确阶段运行。
 */
import fs from "node:fs"
import path from "node:path"
import { normalizeModelSpec, type ModelSpec } from "./model-spec"
import type { ModelingStage } from "./stages"

export interface OntoRunInput {
  task?: "model"
  stage: ModelingStage
  modelKey: string
  /** 每次阶段执行/重新生成的稳定唯一标识；同一运行内多次工具调用保持不变。 */
  runId?: string
  ddlDigest: string
  databaseName?: string
  datasourceId?: number
  currentModel?: ModelSpec
  instruction?: string
  updatedAt?: string
}

export function ontoRunFile(workspace: string): string {
  return path.join(workspace, ".vds", "onto", "run.json")
}

export function writeOntoRunInput(workspace: string, input: OntoRunInput): string {
  const file = ontoRunFile(workspace)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify({ ...input, updatedAt: new Date().toISOString() }, null, 2)}\n`)
  fs.renameSync(tmp, file)
  return file
}

export function readOntoRunInput(workspace: string): OntoRunInput | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(ontoRunFile(workspace), "utf8")) as Partial<OntoRunInput>
    if (!raw || raw.task !== "model") return undefined
    if (raw.stage !== "entities" && raw.stage !== "attributes" && raw.stage !== "relations") return undefined
    if (typeof raw.modelKey !== "string" || !raw.modelKey) return undefined
    if (typeof raw.ddlDigest !== "string" || !raw.ddlDigest) return undefined
    return {
      task: "model",
      stage: raw.stage,
      modelKey: raw.modelKey,
      ...(typeof raw.runId === "string" && raw.runId.trim() ? { runId: raw.runId.trim() } : {}),
      ddlDigest: raw.ddlDigest,
      ...(typeof raw.databaseName === "string" ? { databaseName: raw.databaseName } : {}),
      ...(typeof raw.datasourceId === "number" ? { datasourceId: raw.datasourceId } : {}),
      ...(raw.currentModel && typeof raw.currentModel === "object" ? { currentModel: normalizeModelSpec(raw.currentModel) } : {}),
      ...(typeof raw.instruction === "string" && raw.instruction.trim() ? { instruction: raw.instruction.trim() } : {}),
      ...(typeof raw.updatedAt === "string" ? { updatedAt: raw.updatedAt } : {}),
    }
  } catch {
    return undefined
  }
}
