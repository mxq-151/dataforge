/**
 * modelContextLimit — 模型 context 窗口上限的解析（纯函数，无 React 依赖）
 *
 * 从 legacy opencode hooks 抽出：模型窗口判定属于产品配置，与引擎无关。
 */

/** 完全未知模型时的兜底值（与多数 OpenAI 兼容端点默认窗口一致） */
export const DEFAULT_CONTEXT_LIMIT = 128_000;

/** DeepSeek V4 家族（v4 / v4.1 / flash / pro / vision-exp）官方窗口 */
export const DEEPSEEK_V4_CONTEXT_LIMIT = 1_000_000;

/**
 * 已知模型的官方 context 窗口（硬编码表）。
 *
 * 用途：
 * 1. API 不可用（冷实例 / 接口失败 / 模型未登记）时的 fallback
 * 2. API 返回值低估时的下限保护（见 resolveContextLimit）
 */
export function getHardcodedContextLimit(modelID: string): number {
  const model = (modelID || '').toLowerCase();

  // ── OpenAI ──
  if (model.includes('gpt-4o') || model.includes('gpt-4-turbo') || model.includes('gpt-4.1')) {
    return 128_000;
  }
  if (model.includes('gpt-4')) return 8_192;
  if (model.includes('gpt-3.5')) return 16_385;

  // ── Anthropic ──
  if (model.includes('claude')) return 200_000;

  // ── DeepSeek ──
  // V4 家族判定必须放在下面的泛化 `deepseek` 之前。
  if (model.includes('deepseek-v4') || model.includes('deepseek-flash') || model.includes('deepseek-v4.1')) {
    return DEEPSEEK_V4_CONTEXT_LIMIT;
  }
  if (model.includes('deepseek')) return 128_000;

  // ── 阿里云通义 ──
  if (model.includes('qwen')) return 32_000;

  // ── Google ──
  if (model.includes('gemini-1.5-pro') || model.includes('gemini-2')) return 1_000_000;
  if (model.includes('gemini')) return 32_000;

  return DEFAULT_CONTEXT_LIMIT;
}

/**
 * 合并 API 返回值与硬编码值：取两者较大值。
 * API 准确时用它；API 未登记/低估时用硬编码下限兜住。
 */
export function resolveContextLimit(apiLimit: number | null | undefined, modelID: string): number {
  const hardcoded = getHardcodedContextLimit(modelID);
  if (typeof apiLimit !== 'number' || !Number.isFinite(apiLimit) || apiLimit <= 0) {
    return hardcoded;
  }
  return Math.max(apiLimit, hardcoded);
}
