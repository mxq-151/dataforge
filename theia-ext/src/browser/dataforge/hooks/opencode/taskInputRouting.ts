/**
 * 发送前路由：只区分「像任务输入」与「寒暄/元问题」。
 *
 * 新智能体不再使用 command 模板，正常输入都按普通消息发给对应 agent；
 * 寒暄仍改走通用对话，避免把「你是谁」当成业务参数。
 */
import type { AgentKitTaskDef } from './agentKitTasks';

export interface TaskInputRoute {
  /** 兼容旧字段：true=按任务输入发送；false=按普通对话发送 */
  command: boolean;
  reason?: string;
}

const TAIL_PUNCT = /[\s!！。.,，?？~～…、]+$/g;
const TAIL_PARTICLE = /[啊呀呢嘛呗啦]+$/;

const META_EXACT: RegExp[] = [
  /^(你|您)(是|叫)(谁|什么)(东西|模型|助手|工具)?$/,
  /^(你|您)叫什么(名字)?$/,
  /^(你|您)(能|会)(做|干)(什么|啥)$/,
  /^(你|您)有什么(功能|能力)$/,
  /^(你|您)有哪些(功能|能力)$/,
  /^介绍一下(你|您)(自己)?$/,
  /^自我介绍$/,
  /^(你好|您好|hi|hello|hey|在吗|在不在|早上好|下午好|晚上好|早)$/i,
  /^(谢谢|多谢|感谢|再见|拜拜|好的|ok|嗯|哦)$/i,
  /^(这个|这个工具|它|你|您)?(怎么用|怎么使用|如何使用|使用说明|咋用)$/,
  /^(帮助|help)$/i,
];

export function isMetaChat(text: string): boolean {
  const trimmed = text.trim().replace(TAIL_PUNCT, '');
  if (!trimmed) return false;
  const candidates = [trimmed, trimmed.replace(TAIL_PARTICLE, '')];
  return META_EXACT.some((pattern) => candidates.some((candidate) => candidate.length > 0 && pattern.test(candidate)));
}

export function routeTaskInput(
  _task: AgentKitTaskDef,
  raw: string,
  _options: { requirementDomains?: string[] } = {},
): TaskInputRoute {
  const text = (raw ?? '').trim();
  if (!text) return { command: true };
  if (isMetaChat(text)) return { command: false, reason: '是寒暄或元问题' };
  return { command: true };
}
