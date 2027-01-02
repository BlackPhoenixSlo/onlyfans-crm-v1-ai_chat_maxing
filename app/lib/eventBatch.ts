import { notifyManager } from "@tanstack/react-query";

let batchDepth = 0;
const batchEndListeners = new Set<() => void>();
const batchWrappers = new Set<(next: () => void) => void>();

/** True while EventBus is flushing a per-animation-frame batch of SSE events. */
export function isInEventBatch(): boolean {
  return batchDepth > 0;
}

/** Register a callback that runs at the end of each EventBus frame batch
 *  (still inside TanStack Query's notifyManager.batch). */
export function onEventBatchEnd(fn: () => void): () => void {
  batchEndListeners.add(fn);
  return () => { batchEndListeners.delete(fn); };
}

/** Register a synchronous wrapper around each outermost EventBus frame batch
 *  (e.g. `runWithCoalescedNotifHistory`), keeping nothing pending between tasks. */
export function onEventBatchWrap(wrapper: (next: () => void) => void): () => void {
  batchWrappers.add(wrapper);
  return () => { batchWrappers.delete(wrapper); };
}

export function runInEventBatch(fn: () => void): void {
  notifyManager.batch(() => {
    const runCore = () => {
      batchDepth++;
      try {
        fn();
      } finally {
        if (batchDepth === 1) {
          for (const endFn of Array.from(batchEndListeners)) {
            try { endFn(); } catch (err) { console.error("[events] batch end error", err); }
          }
        }
        batchDepth--;
      }
    };
    if (batchDepth > 0 || batchWrappers.size === 0) {
      runCore();
      return;
    }
    let runner = runCore;
    for (const wrap of Array.from(batchWrappers)) {
      const prev = runner;
      runner = () => {
        let called = false;
        try {
          wrap(() => {
            called = true;
            prev();
          });
        } catch (err) {
          console.error("[events] batch wrapper error", err);
          if (!called) prev();
        }
      };
    }
    runner();
  });
}
