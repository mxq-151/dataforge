/** 插件内按 ACP session 隔离的轻量状态。 */
interface RunState {
  submittedSpec: unknown;
  submittedAt: number;
  denials: number;
  steers: number;
}

const runs = new Map<string, RunState>();

export function stateOf(sessionId: string): RunState {
  let state = runs.get(sessionId);
  if (!state) {
    state = { submittedSpec: null, submittedAt: 0, denials: 0, steers: 0 };
    runs.set(sessionId, state);
  }
  return state;
}

export function sessionIdOf(agent: unknown): string {
  const value = (agent as { session?: { id?: string } } | undefined)?.session?.id;
  return String(value ?? 'root');
}
