import { beforeEach, describe, expect, it } from "vitest";

import { removeBoundedStorageItem, setBoundedStorageItem } from "./boundedStorage";

function countKeys(prefix: string): number {
  let n = 0;
  for (let i = 0; i < window.localStorage.length; i++) {
    const k = window.localStorage.key(i);
    if (k && k.startsWith(prefix)) n++;
  }
  return n;
}

describe("boundedStorage", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("evicts oldest keys (LRU) and sweeps legacy untracked keys under a prefix", () => {
    const prefix = "chatterly:test-cap:";
    for (let i = 0; i < 6; i++) {
      window.localStorage.setItem(`${prefix}${i}`, `legacy-${i}`);
    }
    setBoundedStorageItem(prefix, `${prefix}new-1`, "v1", 4);
    expect(countKeys(prefix)).toBeLessThanOrEqual(4);
    expect(window.localStorage.getItem(`${prefix}new-1`)).toBe("v1");

    setBoundedStorageItem(prefix, `${prefix}new-2`, "v2", 4);
    setBoundedStorageItem(prefix, `${prefix}new-3`, "v3", 4);
    setBoundedStorageItem(prefix, `${prefix}new-1`, "v1-b", 4);
    setBoundedStorageItem(prefix, `${prefix}new-4`, "v4", 4);
    setBoundedStorageItem(prefix, `${prefix}new-5`, "v5", 4);
    expect(countKeys(prefix)).toBe(4);
    expect(window.localStorage.getItem(`${prefix}new-1`)).toBe("v1-b");
    expect(window.localStorage.getItem(`${prefix}new-2`)).toBeNull();

    removeBoundedStorageItem(prefix, `${prefix}new-1`);
    expect(window.localStorage.getItem(`${prefix}new-1`)).toBeNull();
    expect(countKeys(prefix)).toBe(3);
  });
});
