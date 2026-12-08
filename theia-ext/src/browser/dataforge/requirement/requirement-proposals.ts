/**
 * 兼容入口：需求提案的纯解析与请求组装已迁至 common，供 Theia 与 DSH 共用。
 * 浏览器服务（编辑器脏检查、API、轮询）仍留在 requirement-proposal-service。
 */
export * from '../../../common/requirement-submission/requirement-proposals';
