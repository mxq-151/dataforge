/**
 * 归一化事件总线：单调 seq + 环形缓冲，供 SSE 断线续传。
 */
import type { AgentEvent, SequencedAgentEvent } from '../../common/agent/domain.js';

const DEFAULT_CAPACITY = 2000;

export class AgentEventBus {
  private seq = 0;
  private readonly buffer: SequencedAgentEvent[] = [];
  private readonly listeners = new Set<(event: SequencedAgentEvent) => void>();

  constructor(private readonly capacity = DEFAULT_CAPACITY) {}

  get lastSeq(): number {
    return this.seq;
  }

  emit(event: AgentEvent): SequencedAgentEvent {
    const sequenced = { ...event, seq: ++this.seq } as SequencedAgentEvent;
    this.buffer.push(sequenced);
    if (this.buffer.length > this.capacity) {
      this.buffer.shift();
    }
    for (const listener of this.listeners) {
      try {
        listener(sequenced);
      } catch (error) {
        console.warn('[agent-event-bus] listener 异常', error);
      }
    }
    return sequenced;
  }

  subscribe(listener: (event: SequencedAgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** 返回 seq > afterSeq 的事件；超出缓冲时返回 null，让调用方发快照。 */
  replay(afterSeq: number): SequencedAgentEvent[] | null {
    if (afterSeq >= this.seq) {
      return [];
    }
    const oldest = this.buffer[0]?.seq ?? this.seq + 1;
    if (afterSeq + 1 < oldest) {
      return null;
    }
    return this.buffer.filter(event => event.seq > afterSeq);
  }
}
