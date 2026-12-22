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

/** 插件配置。 */
export interface PlatformConfig {
  workspaceRoot: string
  apiHost: string
  docsAuthToken?: string
  codeAuthToken?: string
  publishVersion?: number
}
