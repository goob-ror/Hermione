import type { EventData, EventType, HermioneEvent, ResyncNeeded } from '@hermione/protocol';

export interface EmitMeta {
  sessionId?: string;
  traceId?: string;
}

type Listener = (event: HermioneEvent) => void;

/** Numbered, in-memory event log. Phase 1 moves it into SQLite so it survives restarts;
 * the interface stays the same. */
export class EventBus {
  private log: HermioneEvent[] = [];
  private seq = 0;
  private listeners = new Set<Listener>();
  private readonly capacity: number;

  constructor(capacity = 5000) {
    this.capacity = capacity;
  }

  get latest(): number {
    return this.seq;
  }

  emit<T extends EventType>(type: T, data: EventData<T>, meta: EmitMeta = {}): HermioneEvent {
    const event = {
      seq: ++this.seq,
      at: new Date().toISOString(),
      ...(meta.traceId ? { traceId: meta.traceId } : {}),
      ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
      type,
      data,
    } as HermioneEvent;
    this.log.push(event);
    if (this.log.length > this.capacity) this.log.splice(0, this.log.length - this.capacity);
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // One broken subscriber must not stop the others.
      }
    }
    return event;
  }

  /** Events with seq > after, or a resync notice if some were already dropped or the client
   * remembers a seq from an earlier run of the core. */
  since(after: number): HermioneEvent[] | ResyncNeeded {
    const oldest = this.log[0]?.seq ?? this.seq + 1;
    if (after > this.seq || after < oldest - 1) {
      return { type: 'resync', oldest, latest: this.seq };
    }
    return this.log.filter((e) => e.seq > after);
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
