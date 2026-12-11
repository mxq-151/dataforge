/** df-presets 插件壳：注册 docs / code / analyze 三个运行模式 preset（00 §3.3）。
 * preset = 插件集合；与本仓库 dist/plugins/* 的插件名一一对应，
 * 集成时由 dsh patch（dataforge.patch.yml）以 file:// 挂载同名插件后，preset 按 name 引用。
 */
import type { DshContext, DshPlugin } from "../../sdk/types"

interface PresetRegistry {
  register(definition: { id: string; name?: string; description?: string; plugins: Array<{ name: string; config?: Record<string, unknown> }> }): Promise<unknown>
}

const SHARED_CORE = ["df-vds", "df-ontology-gateway", "df-protocol-compiler"]
const SHARED_RUNTIME = ["df-diff-watcher", "df-orchestrator"]

const PRESETS = [
  {
    id: "dataforge-docs",
    name: "DataForge 文档设计",
    description: "docs-agent：数仓设计文档产出与本体草稿（vds + 网关写面 + 协议编译 + 手改感知）",
    plugins: [...SHARED_CORE, ...SHARED_RUNTIME, "df-docs-mode"],
  },
  {
    id: "dataforge-code",
    name: "DataForge 代码开发",
    description: "code-agent：以发布快照为基准的 ETL/DQC 开发（vds 代码侧 + 网关只读面 + 沙箱；物理无文档读/写面工具）",
    plugins: [...SHARED_CORE, ...SHARED_RUNTIME, "df-code-mode"],
  },
  {
    id: "dataforge-onto",
    name: "DataForge 业务本体建模",
    description: "onto-agent：实体类 → 属性 → 关系三阶段建模，DDL 确定性补全与自检（只读后端，不自动写库）",
    plugins: [...SHARED_CORE, ...SHARED_RUNTIME, "df-onto-mode"],
  },
  {
    id: "dataforge-analyze",
    name: "DataForge 事后分析",
    description: "analyze 模式：events.jsonl + 会话日志消费、回放对比（不参与文档/代码 run）",
    plugins: ["df-vds", "df-analyzer"],
  },
] as const

export const name = "df-presets"
export const inject: string[] = []

export function apply(ctx: DshContext): void {
  // ctx.get 不触发未注入属性的严格访问错误；ACP bundle 无此服务时直接跳过。
  const registry = typeof ctx.get === "function"
    ? ctx.get("agentPresets") as PresetRegistry | undefined
    : (ctx as unknown as Record<string, PresetRegistry | undefined>).agentPresets
  // DataForge ACP bundle 不包含 preset registry；可选注入缺失时直接跳过。
  if (!registry) return
  for (const preset of PRESETS) {
    void registry.register({
      id: preset.id,
      name: preset.name,
      description: preset.description,
      plugins: preset.plugins.map((pluginName) => ({ name: pluginName })),
    })
  }
}

const plugin: DshPlugin = { name, inject, apply }
export default plugin
