/**
 * 会话发布版本钉定的唯一优先级规则。
 * 显式会话锁定（实验/回放）> 已钉版本 > 本轮工具参数。
 */
export function resolveRequestedPublishVersion(input: {
  lockedVersion?: number
  pinnedVersion?: number
  argumentVersion?: number
}): number | undefined {
  return input.lockedVersion ?? input.pinnedVersion ?? input.argumentVersion
}

/** 已锁定/已钉定版本优先；只有首次尚未钉版时才采用后端返回版本。 */
export function resolveDiscoveredPublishVersion(input: {
  lockedVersion?: number
  currentVersion?: number
  backendVersion?: number | null
}): number | undefined {
  return input.lockedVersion ?? input.currentVersion ?? input.backendVersion ?? undefined
}

export function assertPublishVersionUnchanged(input: {
  lockedVersion?: number
  requestedVersion?: number
}): void {
  if (
    input.lockedVersion !== undefined
    && input.requestedVersion !== undefined
    && input.requestedVersion !== input.lockedVersion
  ) {
    throw new Error(`E_PUBLISH_VERSION_PINNED: 当前会话已固定发布版本 v${input.lockedVersion}，不能改用 v${input.requestedVersion}`)
  }
}
