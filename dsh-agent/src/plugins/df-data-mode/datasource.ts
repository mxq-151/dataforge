import { sessionContextForAgent } from "../../sdk/session-context"
import type { AgentLike } from "../../sdk/execution"
import { ErrCodes, ToolFailure } from "../../shared/errors"

/**
 * 数据源唯一来源：DataForge 会话上下文里由数据探索页数据源选择框写入的当前选中项。
 * 工具参数不再接受 datasource/engineType 覆盖，也不读环境变量或从 validate 结果反取。
 */
export function requireSessionDatasource(agent?: AgentLike): { name: string; id?: number; engineType: string } {
  const selected = sessionContextForAgent(agent)?.datasource
  if (!selected?.name) {
    throw new ToolFailure(
      ErrCodes.E_ARGS,
      "E_SQL_DATASOURCE: 当前 data-agent 会话没有数据源上下文；请先在数据探索页的数据源选择框中选择数据源，再重新发送问题",
    )
  }
  if (!selected.engineType) {
    throw new ToolFailure(
      ErrCodes.E_ARGS,
      "E_SQL_ENGINE: 当前数据源缺少执行引擎类型；请先在数据探索页的数据源选择框中选择数据源（若仍失败，请检查该数据源的类型配置）",
    )
  }
  return selected
}
