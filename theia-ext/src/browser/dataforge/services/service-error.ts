/**
 * 领域服务层统一错误映射。
 *
 * api 层的 request()/fetch 封装已经把失败统一转成 Error（HTTP 状态码映射或后端 message），
 * 因此这里只兜「非 Error 抛出」与「请求被取消」两个边界；已经是 Error 的一律原样透传，
 * 不改写后端 message，避免同一失败在不同层出现两套文案。
 */
export function toServiceError(error: unknown, fallback: string): Error {
  if (error instanceof DOMException && error.name === 'AbortError') {
    return new Error('请求已取消');
  }
  if (error instanceof Error) {
    return error;
  }
  return new Error(fallback);
}
