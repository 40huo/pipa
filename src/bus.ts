export interface OutEvent {
  seq: number;
  type: string;
  data: unknown;
  t: string;
}

export type Listener = (event: OutEvent) => void;

/** 内核事件总线。内核往里发，SSE 与日志从里面读。 */
export class Bus {
  private seq = 0;
  private listeners = new Set<Listener>();

  currentSeq(): number {
    return this.seq;
  }

  on(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(type: string, data?: unknown): void {
    const event: OutEvent = { seq: ++this.seq, type, data, t: new Date().toISOString() };
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // 一个订阅者出错不影响其他订阅者。
      }
    }
  }
}
