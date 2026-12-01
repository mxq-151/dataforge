/**
 * run 级发布版钉定（2026-11-30 后端把读控制下放给客户端）。
 *
 * 规则：
 * 1. 只有建 run（onto-retrieve）时解析一次当前发布版，之后整个 run 的所有读请求都显式携带
 *    同一个 publishVersion；工具层不再接受 LLM 传入版本号，也不再自行取「当前版本」。
 * 2. 版本号是本 run 的内部事实：不得出现在任何工具返回、文档、审查报告与 handoff 中，
 *    LLM 只能看到「本次运行固定使用开始时的发布版」这类语义描述。
 * 3. 服务端只保留最近 10 个发布版本；钉定版本被回收后读取会 404
 *    （E_PUBLISH_VERSION_NOT_FOUND / E_ASSET_NOT_IN_VERSION），此时必须停下来提示用户
 *    新建 run，绝不能静默切到最新版本——数据资源可能已经变化。
 */
import {
  getPublishCurrent,
  getPublishVersion,
  type PublishVersionVO,
} from "../../shared/lib/ontology"

/** 钉定版本已被服务端回收（超出保留窗口），无法继续读取。 */
export const PINNED_VERSION_EXPIRED = "E_PINNED_VERSION_EXPIRED"
/** 钉定版本元信息读取失败（非回收类，如网络/权限），本次无法确认资源可用。 */
export const PINNED_VERSION_UNVERIFIED = "E_PINNED_VERSION_UNKNOWN"

export type PinnedVersionInfo = {
  publishVersion: number
  contentHash?: string | null
  publishedAt?: string | null
  assetCount?: number | null
}

export type PinnedVersionResult =
  | { ok: true; info: PinnedVersionInfo }
  | { ok: false; code: string; message: string; retryable?: boolean }

/**
 * 固定版本不可用的统一提示：明确「发生了什么 / 为什么 / 需要用户确认什么」，
 * 不含版本号本身。
 */
export const VERSION_EXPIRED_MESSAGE =
  "本次运行固定使用的发布版已不可用：服务端只保留最近 10 个发布版本，该版本的数据资源已无法读取。" +
  "不能静默切换到最新版本（数据资源可能已经变化）。请确认是否新建一次运行，基于当前最新发布版重新装载并重新生成文档；" +
  "已产出的文档不会自动迁移。"

/** 后端表示「版本/资产不在该发布版」的错误码。 */
export function isVersionGone(code?: string): boolean {
  return (
    code === "E_PUBLISH_VERSION_NOT_FOUND" ||
    code === "E_ASSET_NOT_IN_VERSION" ||
    code === "E_PUBLISH_VERSION_GRAPH_EVICTED"
  )
}

/** 去掉消息里可能出现的版本号（后端错误信息常带「发布版 12」）。 */
export function sanitizeVersionText(message: string): string {
  return message
    .replace(/(publishVersion|modelVersion|version)\s*[=:：]?\s*\d+/gi, "$1")
    .replace(/发布版\s*\d+/g, "发布版")
    .replace(/\bE_PUBLISH_VERSION_NOT_FOUND：\d+/g, "E_PUBLISH_VERSION_NOT_FOUND")
}

function infoOf(vo: PublishVersionVO): PinnedVersionInfo {
  return {
    publishVersion: vo.publishVersion,
    contentHash: vo.contentHash ?? null,
    publishedAt: vo.publishedAt ?? null,
    assetCount: vo.assetCount ?? null,
  }
}

/** 建 run：解析一次当前成功发布版作为本 run 的固定版本。 */
export async function resolveCurrentPinnedVersion(): Promise<PinnedVersionResult> {
  const current = await getPublishCurrent()
  if (current.status !== "ok") {
    return {
      ok: false,
      code: current.code || "E_MODEL_UNAVAILABLE",
      message: `读取当前发布版本失败：${sanitizeVersionText(current.message)}。请确认后端可用且已在平台发布过本体。`,
      retryable: current.retryable,
    }
  }
  if (!current.data?.publishVersion) {
    return {
      ok: false,
      code: "E_MODEL_EMPTY",
      message: "后端还没有任何成功发布版本：请先补录库表/指标并在平台发布本体以固化清单。",
      retryable: false,
    }
  }
  return { ok: true, info: infoOf(current.data) }
}

/**
 * 重载：确认 run 钉定的版本仍可读。
 * 版本被回收（404）→ E_PINNED_VERSION_EXPIRED；其它失败按原错误上抛，避免把权限/网络问题误报成版本过期。
 */
export async function verifyPinnedVersion(publishVersion: number): Promise<PinnedVersionResult> {
  const result = await getPublishVersion(publishVersion)
  if (result.status !== "ok") {
    if (result.status === "not_found" || isVersionGone(result.code)) {
      return { ok: false, code: PINNED_VERSION_EXPIRED, message: VERSION_EXPIRED_MESSAGE, retryable: false }
    }
    return {
      ok: false,
      code: result.code || PINNED_VERSION_UNVERIFIED,
      message: `读取本次运行固定的发布版失败：${sanitizeVersionText(result.message)}`,
      retryable: result.retryable,
    }
  }
  const data = result.data
  // 非 SUCCESS 的版本没有快照可读（正常不会钉到，防御历史脏数据）。
  if (!data || (data.status && data.status !== "SUCCESS")) {
    return { ok: false, code: PINNED_VERSION_EXPIRED, message: VERSION_EXPIRED_MESSAGE, retryable: false }
  }
  return { ok: true, info: infoOf(data) }
}
