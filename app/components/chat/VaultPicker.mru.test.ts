import { beforeEach, describe, expect, it } from "vitest";

import { loadFanMru, loadFanState } from "./VaultPicker";

describe("loadFanMru and loadFanState", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("preserves valid Fansly string snowflake folder IDs and drops invalid entries", () => {
    const key = "chatterly:vault-mru:789937824869654528:951404711209099264";
    window.localStorage.setItem(
      key,
      JSON.stringify(["951404711209099264", 42, "", "abc", "0", " ", null, "951404711209099999"]),
    );

    expect(loadFanMru("789937824869654528", "951404711209099264")).toEqual([
      "951404711209099264",
      42,
      "951404711209099999",
    ]);
  });

  it("validates listId in loadFanState via isValidFanId", () => {
    const key = "chatterly:vault-state:789937824869654528:951404711209099264";
    window.localStorage.setItem(
      key,
      JSON.stringify({ listId: "951605470987055104", sort: "newest", type: "all" }),
    );
    expect(loadFanState("789937824869654528", "951404711209099264")?.listId).toBe(
      "951605470987055104",
    );

    window.localStorage.setItem(
      key,
      JSON.stringify({ listId: "abc", sort: "newest", type: "all" }),
    );
    expect(loadFanState("789937824869654528", "951404711209099264")?.listId).toBeNull();
  });
});
