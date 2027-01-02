/** LRU-bounded Map/Set helpers using JS insertion order. */
export function boundedMapSet<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
}

export function boundedSetAdd<T>(set: Set<T>, value: T, max: number): void {
  if (set.has(value)) set.delete(value);
  set.add(value);
  while (set.size > max) {
    const oldest = set.values().next();
    if (oldest.done) break;
    set.delete(oldest.value);
  }
}
