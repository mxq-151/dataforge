/** dw-dev 的路径、命名与默认引擎常量（产物目录与 guard 的冻结规则对齐）。 */
import path from "node:path"
import { procsRoot } from "../../shared/lib/procs"

/** 契约落在工作区 contracts/ 下：guard 的 `contracts/**.json` 冻结规则只对这一层生效。 */
export const CONTRACT_DIR = "contracts"
export const DDL_DIR = "ddl"
export const CODE_DIR = "code"
export const DESIGN_DIR = "design-docs"
export const DOC_SUFFIX = "_数仓设计.md"

/** 本体没有声明物理引擎时的默认值；门禁以 warning 记录，不假装已验证。 */
export const DEFAULT_ENGINE = "hive"
export const DEFAULT_DATASOURCE = "dw_hive"

/** DDL/代码头必填键（与 guard.REQUIRED_HEADER_KEYS 一致）。 */
export const REQUIRED_HEADER_KEYS = ["@备注", "@引擎", "@依赖", "@数据源", "@产出表"] as const

/** 审计列：只在 DM 产出表追加，ODS 保持来源列原样。 */
export const AUDIT_COLUMNS = ["etl_time"] as const

export type StageId = "G1" | "G2" | "G3"
export const STAGE_TITLES: Record<StageId, string> = {
  G1: "数据集装载",
  G2: "交付契约",
  G3: "产物门禁（DDL / ETL / 设计文档）",
}

export function procsDwDevRoot(root: string): string {
  return path.join(procsRoot(root), "dw-dev")
}

/** 唯一状态文件：guard 的契约冻结判定固定读这里。 */
export function statePath(root: string): string {
  return path.join(procsDwDevRoot(root), "state.json")
}

/** req-doc 的 handoff v2：`--req requirement-docs/{domain}` 解析域码与数据版本的入口。 */
export function reqHandoffPath(root: string): string {
  return path.join(procsRoot(root), "req-doc", "handoff.json")
}

export function contractPath(root: string, dirName: string): string {
  return path.join(root, CONTRACT_DIR, dirName, "contract.json")
}

export function ddlDir(root: string, dirName: string): string {
  return path.join(root, DDL_DIR, dirName)
}

export function codeDir(root: string, dirName: string): string {
  return path.join(root, CODE_DIR, dirName)
}

export function designDocPath(root: string, dirName: string): string {
  return path.join(root, DESIGN_DIR, dirName, `${dirName}${DOC_SUFFIX}`)
}

/** 主题域目录名：与 req-doc 同规则，保证两边目录名一致。 */
export function safeDomainDirName(name: string | undefined | null): string {
  const cleaned = String(name ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\\/:*?"<>|]/g, "-")
    .replace(/\s+/g, " ")
    .replace(/-+/g, "-")
    .replace(/^[.\s-]+|[.\s-]+$/g, "")
    .trim()
  return (cleaned || "待定").slice(0, 40)
}

export function makeRunId(now = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, "0")
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(
    now.getMinutes(),
  )}${pad(now.getSeconds())}`
  const rand = Math.random().toString(36).slice(2, 6)
  return `dw-${stamp}-${rand}`
}

/** 物理标识符：只保留小写字母/数字/下划线，首字符非字母时补前缀。 */
export function safeIdent(raw: string, fallback = "col"): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
  if (cleaned === "") return fallback
  return /^[a-z]/.test(cleaned) ? cleaned : `${fallback}_${cleaned}`
}
