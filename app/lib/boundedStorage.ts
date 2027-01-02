const INDEX_KEY_PREFIX = "chatterly:__idx:";

function indexKey(prefix: string): string {
  return `${INDEX_KEY_PREFIX}${prefix}`;
}

function readOrder(storage: Storage, prefix: string): string[] {
  try {
    const raw = storage.getItem(indexKey(prefix));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((k): k is string => typeof k === "string" && k.startsWith(prefix))
      : [];
  } catch {
    return [];
  }
}

function writeOrder(storage: Storage, prefix: string, order: string[]): void {
  try {
    if (order.length === 0) storage.removeItem(indexKey(prefix));
    else storage.setItem(indexKey(prefix), JSON.stringify(order));
  } catch { /* quota / private mode */ }
}

/** Write a dynamic localStorage key under `prefix` while bounding the total
 *  number of keys sharing that prefix to `maxKeys` (LRU eviction). Also sweeps
 *  untracked legacy keys under `prefix` whenever the prefix exceeds `maxKeys`. */
export function setBoundedStorageItem(
  prefix: string,
  key: string,
  value: string,
  maxKeys: number,
): boolean {
  if (typeof window === "undefined") return false;
  const storage = window.localStorage;
  try {
    storage.setItem(key, value);
  } catch {
    return false;
  }
  try {
    const order = readOrder(storage, prefix).filter((k) => k !== key);
    order.push(key);
    while (order.length > maxKeys) {
      const victim = order.shift();
      if (victim) storage.removeItem(victim);
    }
    const kept = new Set(order);
    const untracked: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (k && k.startsWith(prefix) && !kept.has(k)) untracked.push(k);
    }
    // Sweep legacy keys created before the index existed so pre-existing bloat shrinks too.
    const room = Math.max(0, maxKeys - order.length);
    const toDrop = untracked.slice(0, Math.max(0, untracked.length - room));
    for (const victim of toDrop) storage.removeItem(victim);
    const merged = [...untracked.slice(toDrop.length), ...order].slice(-maxKeys);
    writeOrder(storage, prefix, merged);
  } catch { /* best-effort index maintenance */ }
  return true;
}

export function removeBoundedStorageItem(prefix: string, key: string): void {
  if (typeof window === "undefined") return;
  const storage = window.localStorage;
  try { storage.removeItem(key); } catch { /* ignore */ }
  try {
    const order = readOrder(storage, prefix).filter((k) => k !== key);
    writeOrder(storage, prefix, order);
  } catch { /* ignore */ }
}
