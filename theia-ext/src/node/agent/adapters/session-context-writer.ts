/**
 * DshAdapter 会话上下文构造与持久化。
 *
 * JSON 文件只保存非机密路由信息；后端凭证和恢复身份由调用方写入内存
 * Context Bridge。这里不处理 ACP 协议、resume 或提示词生命周期。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AgentSession } from '../../../common/agent/domain.js';
import type { PromptInput } from '../../../common/agent/engine.js';
import { resolveTaskProfile } from '../../../common/agent/tasks.js';
import {
  DATAFORGE_SESSION_CONTEXT_VERSION,
  sessionContextFileName,
  type DshAgentMode,
  type DshSessionContext
} from '@dataforge/contracts/agent/dsh-session-context';
import type { DshRunContext } from '../../dsh/context-bridge.js';

/**
 * 元问题模式下各 agent 的简短身份说明。
 * 只用于“你是谁/能做什么”这类对话，不注入工作流状态机，也不给业务工具。
 */
const AGENT_CHAT_IDENTITY: Record<string, string> = {
  'docs-agent': '负责数仓设计文档的编排：探索数据、生成单文档（分析需求 + 数仓设计），再交给编码与审查环节',
  'code-agent': '负责数仓编码：读取已确认的数仓设计文档与结构化设计文档模型，生成 SQL 脚本与 Spark/Flink 作业',
  'data-agent': '负责数据分析：检索已发布语义规约、生成并预检 SQL、执行后解读结果并说明口径与风险'
};

interface SessionContextBinding {
  session: Pick<AgentSession, 'id' | 'directory' | 'metadata'>;
  input: Pick<PromptInput, 'taskProfile' | 'agent' | 'chat' | 'datasource' | 'publishVersion' | 'experimentArm' | 'identity' | 'deployEnv'>;
  acpSessionId: string;
  turnId: string;
  mode: DshAgentMode;
}

export interface BuildDshSessionContextOptions extends SessionContextBinding {
  bridgeUrl: string;
}

export interface WriteDshSessionContextOptions extends SessionContextBinding {
  dshHome?: string;
  backend?: PromptInput['backend'];
  identity?: PromptInput['identity'];
}

export interface DshRunContextBridge {
  readonly url: string;
  setRunContext(dataforgeSessionId: string, turnId: string, context: DshRunContext): void;
}

/** 构造 v3 上下文；只写入明确允许落盘的字段，绝不透传 backend/identity。 */
export function buildDshSessionContext(options: BuildDshSessionContextOptions): DshSessionContext {
  const { session, input, acpSessionId, turnId, mode, bridgeUrl } = options;
  const metadataTask = session.metadata?.taskProfile;
  const taskId = input.taskProfile ?? (typeof metadataTask === 'string' ? metadataTask : undefined) ?? 'generic';
  const profile = resolveTaskProfile(taskId);
  const chatIdentity = input.chat === true && input.agent ? input.agent : undefined;
  const identity = chatIdentity ? AGENT_CHAT_IDENTITY[chatIdentity] : undefined;
  // 只有 diag 与非 data 的 analysis 由 Theia 注入独立提示；docs/code/data
  // 的工具、工作流和输出契约均由对应插件提供，避免维护第二份 TaskProfile。
  const standaloneProfile = !chatIdentity && (profile.id === 'diag' || (profile.id === 'analysis' && mode !== 'data'))
    ? profile
    : undefined;
  const taskPrompt = chatIdentity
    ? [
        `你是 DataForge 的 ${chatIdentity}，${identity ?? '负责协助用户完成当前任务'}。`,
        '当前用户在询问你的身份或能力，不是业务任务：只做简洁、具体的介绍，',
        '不要调用任何业务工具，不要启动文档/编码/建模/诊断/问数工作流。'
      ].join('\n')
    : standaloneProfile?.systemPrompt;

  return {
    schemaVersion: DATAFORGE_SESSION_CONTEXT_VERSION,
    acpSessionId,
    dataforgeSessionId: session.id,
    turnId,
    mode,
    workspace: session.directory,
    taskProfile: chatIdentity ? 'generic' : profile.id,
    bridgeUrl,
    // 数据探索当前选中的数据源：由 DataExploreWidget 从数据源选择框状态透传，
    // data-agent 的 validate/execute 只认这份上下文，不再接受工具参数覆盖；
    // code 模式同样透传（仅用于代码头 @数据源，缺省时由 scaffold 写「无」并告警）。
    ...((mode === 'data' || mode === 'code') && input.datasource ? { datasource: input.datasource } : {}),
    ...(mode === 'data' && input.publishVersion !== undefined ? { publishVersion: input.publishVersion } : {}),
    ...(mode === 'data' && input.experimentArm === 'schema_only' ? { experimentArm: 'schema_only' as const } : {}),
    ...(mode === 'code' && input.identity?.projectCode?.trim() ? { projectCode: input.identity.projectCode.trim() } : {}),
    ...(mode === 'code' && input.deployEnv ? { deployEnv: input.deployEnv } : {}),
    ...(taskPrompt ? { taskPrompt } : {}),
    ...(standaloneProfile?.outputContract ? { outputContract: standaloneProfile.outputContract } : {})
  };
}

function sessionContextPath(dshHome: string, acpSessionId: string): string {
  return path.join(
    dshHome,
    'dataforge-session-contexts',
    sessionContextFileName(acpSessionId),
  );
}

/** 写入本轮内存后端上下文，并原子替换该 ACP 会话的 v3 JSON 文件。 */
export function writeDshSessionContext(
  bridge: DshRunContextBridge,
  options: WriteDshSessionContextOptions,
): DshSessionContext {
  const { dshHome, acpSessionId, turnId, session, backend, identity } = options;
  if (!dshHome || !acpSessionId) throw new Error('E_SESSION_CONTEXT: dsh home 或 ACP session id 缺失');

  bridge.setRunContext(session.id, turnId, {
    ...(backend?.host ? { apiHost: backend.host } : {}),
    ...(backend?.authToken ? { authToken: backend.authToken } : {}),
    identity
  });

  // config.identity 兜底：桥接身份优先于 prompt 输入身份，仅 projectCode 会落到上下文
  const mergedIdentity = identity ?? options.input.identity;
  const mergedInput = mergedIdentity && mergedIdentity !== options.input.identity
    ? { ...options.input, identity: mergedIdentity }
    : options.input;
  const context = buildDshSessionContext({
    session,
    input: mergedInput,
    acpSessionId,
    turnId,
    mode: options.mode,
    bridgeUrl: bridge.url
  });
  const target = sessionContextPath(dshHome, acpSessionId);
  const dir = path.dirname(target);
  const temp = `${target}.${process.pid}.${turnId}.tmp`;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(temp, `${JSON.stringify(context, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, target);
  return context;
}

/** 删除已关闭 ACP 会话的临时绑定；失败不阻塞会话列表删除。 */
export function removeDshSessionContext(dshHome: string | undefined, acpSessionId: string): void {
  if (!dshHome || !acpSessionId) return;
  try {
    fs.rmSync(sessionContextPath(dshHome, acpSessionId), { force: true });
  } catch (error) {
    console.warn('[dsh-adapter] 清理会话上下文失败（忽略）', error);
  }
}
