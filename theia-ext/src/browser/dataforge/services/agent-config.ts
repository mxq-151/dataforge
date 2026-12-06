/**
 * 应用内 Agent 配置读取（设置页保存的同一份）。
 *
 * 只做配置映射，不启动任何 sidecar。
 */
import { type AgentUiConfig } from '../types/agent-backend';
import { readAgentSettings } from '../config';

export function readAgentConfig(): AgentUiConfig {
  const config = readAgentSettings();
  // 项目工作目录由文件浏览器当前目录决定（每请求 header），这里不保留写死路径。
  config.cwd = '';
  return config;
}
