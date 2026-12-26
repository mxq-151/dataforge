/** 工作区目录布局（00 文档 §4）与插件配置解析。 */
import path from "node:path"
import fs from "node:fs"
import { assertSafeWorkspaceDirectory } from "../shared/workspace-paths"

/** 引擎权威值与层枚举（00 §4 / 03 §5.4）。 */
export const ENGINES = ["hive", "doris", "starrocks", "spark", "flink", "clickhouse", "mysql", "pg"] as const
export type Engine = (typeof ENGINES)[number]

export const LAYERS = ["ods", "dwd", "dws", "ads", "dim", "dqc", "tmp"] as const
export type Layer = (typeof LAYERS)[number]

/** 归一化层编码；非法/空返回 undefined（大小写不敏感）。 */
export function normalizeLayerCode(value: string | undefined | null): Layer | undefined {
  const normalized = String(value ?? "").trim().toLowerCase()
  return (LAYERS as readonly string[]).includes(normalized) ? normalized as Layer : undefined
}

/** 从表名（可带库前缀）解析层前缀；没有已知层前缀返回 undefined。 */
export function layerPrefixOfTable(tableName: string | undefined | null): Layer | undefined {
  const raw = String(tableName ?? "").trim()
  if (!raw) return undefined
  const bare = raw.includes(".") ? raw.slice(raw.lastIndexOf(".") + 1) : raw
  const prefix = bare.split("_")[0] ?? ""
  return normalizeLayerCode(prefix)
}

/** 从数据库名解析分层（兼容 olist_dwd 的后缀与 dwd_olist_prod 的前缀；无已知分层返回 undefined）。 */
export function layerOfDatabase(database: string | undefined | null): Layer | undefined {
  const tokens = String(database ?? "").trim().toLowerCase().split(/[_-]+/).filter(Boolean)
  for (const token of [tokens[tokens.length - 1], tokens[0]]) {
    const layer = normalizeLayerCode(token)
    if (layer) return layer
  }
  return undefined
}

/** 质检 SQL 目录：{业务}_quality（如 olist_quality）；单独 quality 为已废弃旧目录。 */
export function isQualityDirectoryName(name: string | undefined | null): boolean {
  const normalized = String(name ?? "").trim().toLowerCase()
  return /^[a-z0-9][a-z0-9_-]*_quality$/.test(normalized)
}

export interface SqlPathInfo {
  database: string
  dbLayer?: Layer
}

/** 解析 SQL 路径 sql/{engine}/{db}/<表名>.sql 的库目录与库分层；质检目录/非标准路径返回 undefined。 */
export function sqlPathInfoOf(filePath: string | undefined | null): SqlPathInfo | undefined {
  const parts = String(filePath ?? "").replaceAll("\\", "/").split("/").filter(Boolean)
  let sqlIndex = -1
  for (let i = parts.length - 4; i >= 0; i -= 1) {
    if ((parts[i] ?? "").toLowerCase() === "sql") {
      sqlIndex = i
      break
    }
  }
  if (sqlIndex < 0) return undefined
  const dir = (parts[sqlIndex + 2] ?? "").toLowerCase()
  if (!dir || isQualityDirectoryName(dir)) return undefined
  const dbLayer = layerOfDatabase(dir)
  return { database: dir, ...(dbLayer ? { dbLayer } : {}) }
}

export function sqlPathDirectoryOf(filePath: string | undefined | null): string | undefined {
  const parts = String(filePath ?? "").replaceAll("\\", "/").split("/").filter(Boolean)
  for (let i = parts.length - 4; i >= 0; i -= 1) {
    if ((parts[i] ?? "").toLowerCase() === "sql") {
      const dir = (parts[i + 2] ?? "").toLowerCase()
      return dir || undefined
    }
  }
  return undefined
}

export function isQualitySqlPath(filePath: string | undefined | null): boolean {
  return isQualityDirectoryName(sqlPathDirectoryOf(filePath))
}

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
  semspecCache: string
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
    semspecCache: p(".semspec-cache"),
  }
}

export function ensureWorkspace(root: string): WorkspaceLayout {
  const layout = workspaceLayout(root)
  fs.mkdirSync(layout.root, { recursive: true })
  const directories = [
    "docs", "ddl", "sql", "spark-app", "flink-app", "sandbox/fixtures",
    "sandbox/scratch", ".vds", ".semspec-cache",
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
