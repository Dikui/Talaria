import type { CoreEvent, CoreEventListener, CoreEventStream } from "@talaria/types";

export class CoreEventStreamImpl implements CoreEventStream {
  private readonly listeners = new Set<CoreEventListener>();

  subscribe(listener: CoreEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(event: CoreEvent): void {
    const frozen = Object.freeze({ ...event });
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(frozen);
      } catch {
        // Read-only stream consumers must never block or fail the core evaluation loop.
      }
    }
  }
}
