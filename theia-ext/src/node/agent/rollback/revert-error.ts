/** 回滚错误：携带稳定错误码与 HTTP 状态映射，网关据此返回协议错误。 */
export class RevertError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number = 500,
    readonly detail?: string
  ) {
    super(message);
    this.name = 'RevertError';
  }
}

export const REVERT_ERROR_CODES = {
  ACTIVE_SESSIONS: 'E_ROLLBACK_ACTIVE_SESSIONS',
  UNAVAILABLE: 'E_ROLLBACK_UNAVAILABLE',
  SESSION_NOT_FOUND: 'E_ROLLBACK_SESSION_NOT_FOUND',
  MESSAGE_NOT_FOUND: 'E_ROLLBACK_MESSAGE_NOT_FOUND',
  TARGET_NOT_USER: 'E_ROLLBACK_TARGET_NOT_USER',
  LOCKED: 'E_ROLLBACK_LOCKED',
  FAILED: 'E_ROLLBACK_FAILED'
} as const;
