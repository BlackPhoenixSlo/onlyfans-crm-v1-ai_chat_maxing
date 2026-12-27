import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { resolveShareToken, resetShareTokenCache } from "./shareToken";
import { readAuthSnapshot, writeAuthSnapshot } from "./authSnapshot";
import {
  cancelMoneySnapshotWrite,
  flushMoneySnapshotWrite,
  readMoneySnapshot,
  scheduleMoneySnapshotWrite,
} from "./moneyRailStorage";
import { readBlurMode, resetBlurModeCache, setBlurMode } from "@/hooks/useBlurMode";
import { readCompactMedia, resetCompactMediaCache } from "@/hooks/useCompactMedia";
import { readFanDrawerDefault, resetFanDrawerDefaultCache } from "@/hooks/useFanDrawerDefault";
import { wipeIdentityStorage } from "@/contexts/UserContext";

describe("hot localStorage read caching and write dedup", () => {
  beforeEach(() => {
    vi.useRealTimers();
    window.localStorage.clear();
    window.history.replaceState({}, "", "/");
    cancelMoneySnapshotWrite();
    resetShareTokenCache();
    resetBlurModeCache();
    resetCompactMediaCache();
    resetFanDrawerDefaultCache();
  });

  afterEach(() => {
    vi.useRealTimers();
    cancelMoneySnapshotWrite();
  });

  it("caches repeated hot reads in memory so renders do not hammer localStorage.getItem", () => {
    window.localStorage.setItem("chatterly:share_token", "tok123");
    window.localStorage.setItem("chatterly:blur-mode", "hover");
    window.localStorage.setItem("chatterly:compact-media", "0");
    window.localStorage.setItem("chatterly:fan-drawer-default-open", "0");

    const spy = vi.spyOn(Storage.prototype, "getItem");
    for (let i = 0; i < 20; i++) {
      expect(resolveShareToken()).toBe("tok123");
      expect(readBlurMode()).toBe("hover");
      expect(readCompactMedia()).toBe(false);
      expect(readFanDrawerDefault()).toBe(false);
    }
    expect(spy).toHaveBeenCalledTimes(4);
    spy.mockRestore();
  });

  it("rotates share_token via ?t= URL param and cross-tab storage event", () => {
    window.localStorage.setItem("chatterly:share_token", "tok1");
    expect(resolveShareToken()).toBe("tok1");

    // URL rotation via ?t=
    window.history.replaceState({}, "", "/inbox?t=tok2");
    expect(resolveShareToken()).toBe("tok2");
    expect(window.localStorage.getItem("chatterly:share_token")).toBe("tok2");

    // Cross-tab rotation via storage event
    window.history.replaceState({}, "", "/inbox");
    window.localStorage.setItem("chatterly:share_token", "tok3");
    window.dispatchEvent(new StorageEvent("storage", { key: "chatterly:share_token", newValue: "tok3" }));
    expect(resolveShareToken()).toBe("tok3");
  });

  it("syncs blur mode across tabs and resets + notifies on wipeIdentityStorage", () => {
    setBlurMode("constant");
    expect(readBlurMode()).toBe("constant");

    // Another tab changes blur mode
    window.localStorage.setItem("chatterly:blur-mode", "hover");
    window.dispatchEvent(new StorageEvent("storage", { key: "chatterly:blur-mode", newValue: "hover" }));
    expect(readBlurMode()).toBe("hover");

    // Identity wipe clears blur key, resets cached value, and notifies listeners
    let notified = 0;
    const onChange = () => { notified += 1; };
    window.addEventListener("chatterly-blur-mode-change", onChange);
    wipeIdentityStorage();
    window.removeEventListener("chatterly-blur-mode-change", onChange);

    expect(notified).toBe(1);
    expect(readBlurMode()).toBe("off");
  });

  it("invalidates compact-media and fan-drawer-default caches on cross-tab storage event even when unmounted", () => {
    window.localStorage.setItem("chatterly:compact-media", "0");
    window.localStorage.setItem("chatterly:fan-drawer-default-open", "0");
    expect(readCompactMedia()).toBe(false);
    expect(readFanDrawerDefault()).toBe(false);

    window.localStorage.removeItem("chatterly:compact-media");
    window.dispatchEvent(new StorageEvent("storage", { key: "chatterly:compact-media", newValue: null }));
    window.localStorage.removeItem("chatterly:fan-drawer-default-open");
    window.dispatchEvent(new StorageEvent("storage", { key: "chatterly:fan-drawer-default-open", newValue: null }));

    expect(readCompactMedia()).toBe(true);
    expect(readFanDrawerDefault()).toBe(true);
  });

  it("skips redundant authSnapshot writes when unchanged, but writes on role or user change", () => {
    const spy = vi.spyOn(Storage.prototype, "setItem");
    const alice = { user_id: "u1", username: "alice", is_admin: false };
    writeAuthSnapshot(alice);
    writeAuthSnapshot(alice);
    expect(spy).toHaveBeenCalledTimes(1);

    // Role change must write
    writeAuthSnapshot({ ...alice, is_admin: true });
    expect(spy).toHaveBeenCalledTimes(2);
    expect(readAuthSnapshot()?.is_admin).toBe(true);

    // User change must write
    writeAuthSnapshot({ user_id: "u2", username: "bob", is_admin: true });
    expect(spy).toHaveBeenCalledTimes(3);
    expect(readAuthSnapshot()?.user_id).toBe("u2");
    spy.mockRestore();
  });

  it("coalesces MoneyRail snapshot writes once settled, flushes on unmount, and cancels on identity wipe", () => {
    vi.useFakeTimers();
    const spy = vi.spyOn(Storage.prototype, "setItem");
    const now = Date.now();

    scheduleMoneySnapshotWrite({ "acc1:tip": { at: now, items: [{ id: 1 }] } }, 250);
    scheduleMoneySnapshotWrite({ "acc1:tip": { at: now, items: [{ id: 1 }] }, "acc2:tip": { at: now, items: [{ id: 2 }] } }, 250);
    expect(spy).toHaveBeenCalledTimes(0);

    vi.advanceTimersByTime(250);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(Object.keys(readMoneySnapshot()).sort()).toEqual(["acc1:tip", "acc2:tip"]);

    // Unmount <250ms flushes pending snapshot
    scheduleMoneySnapshotWrite({ "acc1:tip": { at: now + 1, items: [{ id: 3 }] } }, 250);
    flushMoneySnapshotWrite();
    expect(spy).toHaveBeenCalledTimes(2);
    expect(readMoneySnapshot()["acc1:tip"]?.items[0]?.id).toBe(3);

    // Identity wipe cancels pending write so subsequent unmount flush writes nothing
    scheduleMoneySnapshotWrite({ "acc1:tip": { at: now + 2, items: [{ id: 4 }] } }, 250);
    wipeIdentityStorage();
    flushMoneySnapshotWrite();
    vi.advanceTimersByTime(500);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(readMoneySnapshot()).toEqual({});
    spy.mockRestore();
  });

  it("guards ChatSurface against redundant of-owner writes when derived or already cached", () => {
    const src = readFileSync(resolve(__dirname, "../components/chat/ChatSurface.tsx"), "utf8");
    expect(src).toContain("if (id == null || derivedOwnerId != null || id === cachedOwnerId) return;");
  });
});
