/**
 * cachedStorage — memoized localStorage keys for values read on hot render
 * paths. One module-level `storage` listener invalidates every registered key
 * (cross-tab change or clear), then notifies that key's subscribers; same-tab
 * writes notify directly. Subscribers re-read through the cache, so N mounted
 * consumers cost one getItem per change.
 */

export interface CachedStorageKey<T> {
  /** Value when storage is unavailable; also the server snapshot. */
  readonly fallback: T;
  read(): T;
  /** Persist `value` (serialized null removes the key). If storage throws the
   *  cache is dropped so the next read sees storage. */
  write(value: T): void;
  subscribe(onChange: () => void): () => void;
}

interface Entry {
  key: string;
  invalidate(): void;
  listeners: Set<() => void>;
}

const entries: Entry[] = [];
const resetListeners = new Set<() => void>();
let storageListenerBound = false;

/** Register a module-level storage fallback/cache to clear on identity wipe. */
export function onStorageReset(cb: () => void): void {
  resetListeners.add(cb);
}

function notify(entry: Entry): void {
  for (const l of entry.listeners) l();
}

function ensureStorageListener(): void {
  if (storageListenerBound || typeof window === "undefined") return;
  storageListenerBound = true;
  window.addEventListener("storage", (e) => {
    for (const entry of entries) {
      if (e.key !== null && e.key !== entry.key) continue;
      entry.invalidate();
      notify(entry);
    }
  });
}

export function cachedStorageKey<T>(
  key: string,
  parse: (raw: string | null) => T,
  serialize: (value: T) => string | null,
  fallback: T,
): CachedStorageKey<T> {
  let cached: { value: T } | null = null;
  const entry: Entry = { key, invalidate: () => { cached = null; }, listeners: new Set() };
  entries.push(entry);
  return {
    fallback,
    read() {
      if (typeof window === "undefined") return fallback;
      ensureStorageListener();
      if (cached) return cached.value;
      let value = fallback;
      try { value = parse(window.localStorage.getItem(key)); } catch { /* blocked storage */ }
      cached = { value };
      return value;
    },
    write(value) {
      const raw = serialize(value);
      try {
        if (raw === null) window.localStorage.removeItem(key);
        else window.localStorage.setItem(key, raw);
        cached = { value: parse(raw) };
      } catch {
        cached = null;
      }
      notify(entry);
    },
    subscribe(onChange) {
      ensureStorageListener();
      entry.listeners.add(onChange);
      return () => { entry.listeners.delete(onChange); };
    },
  };
}

/** Drop every cached value (identity wipe) and re-render subscribers. */
export function resetCachedStorage(): void {
  for (const entry of entries) {
    entry.invalidate();
    notify(entry);
  }
  for (const cb of resetListeners) cb();
}

/** "1 unless explicitly '0'" toggle: on is stored as an absent key. */
export function boolPref(key: string): CachedStorageKey<boolean> {
  return cachedStorageKey(key, (raw) => raw !== "0", (on) => (on ? null : "0"), true);
}
