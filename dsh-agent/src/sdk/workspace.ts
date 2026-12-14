/** 工作区目录布局（00 文档 §4）与插件配置解析。 */
import path from "node:path"
import fs from "node:fs"
import { assertSafeWorkspaceDirectory } from "../shared/workspace-paths"

/** 引擎权威值与层枚举（00 §4 / 03 §5.4）。 */
export const ENGINES = ["hive", "doris", "starrocks", "spark", "flink", "clickhouse", "mysql", "pg"] as const
export type Engine = (typeof ENGINES)[number]

export const LAYERS = ["ods", "dwd", "dws", "ads", "dim", "dqc", "tmp"] as const
export type Layer = (typeof LAYERS)[number]

export interface WorkspaceLayout {
  root: string
  docs: string
  ddl: string
  sql: string
  sparkApp: string
  flinkApp: string
  sandboxFixtures: string
  sandboxScratch: string
  vdsDir: string
  schemaCache: string
  ontologyCache: string
}

export function workspaceLayout(root: string): WorkspaceLayout {
  const p = (...parts: string[]) => path.join(root, ...parts)
  return {
    root,
    docs: p("docs"),
    ddl: p("ddl"),
    sql: p("sql"),
    sparkApp: p("spark-app"),
    flinkApp: p("flink-app"),
    sandboxFixtures: p("sandbox", "fixtures"),
    sandboxScratch: p("sandbox", "scratch"),
    vdsDir: p(".vds"),
    schemaCache: p(".schema-cache"),
    ontologyCache: p(".ontology-cache"),
  }
}

export function ensureWorkspace(root: string): WorkspaceLayout {
  const layout = workspaceLayout(root)
  fs.mkdirSync(layout.root, { recursive: true })
  const directories = [
    "docs", "ddl", "sql", "spark-app", "flink-app", "sandbox/fixtures",
    "sandbox/scratch", ".vds", ".schema-cache", ".ontology-cache",
  ]
  for (const relative of directories) {
    // 先验证已存在的每一级（尤其 .vds 等内部目录），再创建缺失尾部。
    assertSafeWorkspaceDirectory(layout.root, relative)
    fs.mkdirSync(path.join(layout.root, relative), { recursive: true })
    assertSafeWorkspaceDirectory(layout.root, relative)
  }
  for (const relative of [".vds/versions", ".vds/sessions", ".vds/queue"]) {
    fs.mkdirSync(path.join(layout.root, relative), { recursive: true })
    assertSafeWorkspaceDirectory(layout.root, relative)
  }
  return layout
}

/** 代码产物落位（00 §4 引擎维度对称；LLM 不选路径）。 */
export function sqlArtifactPath(layout: WorkspaceLayout, engine: Engine, layer: Layer, domain: string, purpose: string): string {
  return path.join("sql", engine, layer, `${layer}_${domain}_${purpose}.sql`)
}

export function ddlArtifactPath(layout: WorkspaceLayout, engine: Engine, layer: Layer, domain: string, subject: string): string {
  return path.join("ddl", engine, layer, `${layer}_${domain}_${subject}.ddl.sql`)
}

export function appArtifactPath(framework: "spark-app" | "flink-app", lang: "java" | "scala" | "python", groupId: string, layer: Layer, name: string): string {
  const ext = lang === "python" ? "py" : lang
  const rel = path.join(framework, "src", "main", lang, ...groupId.split("."), layer, `${name}.${ext}`)
  return rel
}

/** 插件配置：patch config → 环境变量兜底。 */
export interface PlatformConfig {
  workspaceRoot: string
  apiHost: string
  docsAuthToken?: string
  codeAuthToken?: string
  publishVersion?: number
}

export function resolveConfig(config: Record<string, unknown> | undefined): PlatformConfig {
  const get = (key: string, env: string, fallback?: string): string | undefined => {
    const value = config?.[key]
    if (typeof value === "string" && value !== "") return value
    const fromEnv = process.env[env]
    if (fromEnv !== undefined && fromEnv !== "") return fromEnv
    return fallback
  }
  const publishRaw = config?.publishVersion ?? process.env.DF_PUBLISH_VERSION
  return {
    workspaceRoot: get("workspaceRoot", "DF_WORKSPACE_ROOT", process.cwd())!,
    apiHost: get("apiHost", "DATAFORGE_API_HOST", "http://localhost:8082")!,
    docsAuthToken: get("docsAuthToken", "DF_DOCS_AGENT_TOKEN"),
    codeAuthToken: get("codeAuthToken", "DF_CODE_AGENT_TOKEN"),
    publishVersion: typeof publishRaw === "number" ? publishRaw : typeof publishRaw === "string" && publishRaw !== "" ? Number(publishRaw) : undefined,
  }
}
