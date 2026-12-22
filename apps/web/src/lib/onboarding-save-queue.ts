export interface SaveQueue<S, P extends object> {
  /** Merge a patch into the step's queued value. Call flush() to persist it. */
  enqueue(step: S, patch: Partial<P>): void;
  /** Persist everything queued. Resolves when the queue is empty; rejects if a save fails. */
  flush(): Promise<void>;
  /** Number of steps still waiting to be saved. */
  readonly size: number;
}

/**
 * Serial autosave queue. One save runs at a time, and the loop re-reads the
 * queue after every write, so a change that arrives while a write is in flight
 * is always saved, whatever step it belongs to and whatever order it came in.
 */
export function createSaveQueue<S, P extends object>(
  save: (step: S, patch: Partial<P>) => Promise<unknown>
): SaveQueue<S, P> {
  const pending = new Map<S, Partial<P>>();
  let draining = false;
  let current: Promise<void> = Promise.resolve();

  async function drain(): Promise<void> {
    try {
      while (pending.size > 0) {
        const [step, patch] = pending.entries().next().value as [S, Partial<P>];
        await save(step, patch);
        // Keep the entry if a newer patch replaced this one during the write.
        if (pending.get(step) === patch) {
          pending.delete(step);
        }
      }
    } finally {
      // No await between the last size check and this line, so an enqueue
      // after the loop exits always starts a new drain.
      draining = false;
    }
  }

  return {
    enqueue(step, patch) {
      pending.set(step, { ...pending.get(step), ...patch });
    },
    flush() {
      if (!draining) {
        draining = true;
        current = drain();
      }
      return current;
    },
    get size() {
      return pending.size;
    },
  };
}
