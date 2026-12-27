/** df-vds 全局工具白名单：data_* 为 data 模式受管工具，必须与既有受管前缀同等放行。 */
import { describe, expect, it } from "vitest"
import { isManagedTool } from "../../src/plugins/df-vds"

describe("DataForge 受管工具白名单", () => {
  it("放行 data 模式与既有受管前缀", () => {
    for (const name of ["data_run_sql", "data_validate_sql", "data_resolve_metrics", "data_get_table_context", "vds_readBlock", "df-x", "semspec_publishedList", "compile_renderDdl", "docs_readSourceDdl", "docs_writeTargetDdl", "code_readDesignDoc", "workspace_list", "workspace_read", "workspace_search"]) {
      expect(isManagedTool(name), name).toBe(true)
    }
  })

  it("拦截原生工具，避免绕过版本链与审计", () => {
    for (const name of ["bash", "read", "write", "edit", "run_sql", "sql_execute"]) {
      expect(isManagedTool(name), name).toBe(false)
    }
  })
})
