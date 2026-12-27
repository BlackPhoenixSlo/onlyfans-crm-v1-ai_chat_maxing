const _pendingRefresh = new Set<string>();

/** Mark a logical cache key so its next hook queryFn passes `{ refresh: true }`. */
export function markNextRefresh(key: string): void {
  _pendingRefresh.add(key);
}

/** Consume a one-shot refresh mark (returns true once, then clears). */
export function takeNextRefresh(key: string): boolean {
  return _pendingRefresh.delete(key);
}
