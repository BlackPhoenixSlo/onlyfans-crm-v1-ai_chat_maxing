import { afterEach, describe, expect, it } from "vitest";

import { wipeIdentityStorage } from "@/contexts/UserContext";

describe("wipeIdentityStorage non-chatterly-prefixed identity keys", () => {
  afterEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it("clears of-owner:* and vault.accountId on identity switch while keeping theme", () => {
    window.localStorage.setItem("of-owner:alias-creator-a", "123456");
    window.localStorage.setItem("of-owner:alias-creator-b", "654321");
    window.localStorage.setItem("vault.accountId", "900001");
    window.localStorage.setItem("chatterly:theme", "dark");

    wipeIdentityStorage();

    expect(window.localStorage.getItem("of-owner:alias-creator-a")).toBeNull();
    expect(window.localStorage.getItem("of-owner:alias-creator-b")).toBeNull();
    expect(window.localStorage.getItem("vault.accountId")).toBeNull();
    expect(window.localStorage.getItem("chatterly:theme")).toBe("dark");
  });
});
