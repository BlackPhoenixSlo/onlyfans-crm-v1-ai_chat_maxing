import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { resolveShareToken } from "./shareToken";
import { readAuthSnapshot, writeAuthSnapshot } from "./authSnapshot";
import { resetCachedStorage } from "./cachedStorage";
import { readBlurMode, setBlurMode, useBlurMode } from "@/hooks/useBlurMode";
import { readCompactMedia, useCompactMedia } from "@/hooks/useCompactMedia";
import { readFanDrawerDefault } from "@/hooks/useFanDrawerDefault";
import { useOwnerUserId } from "@/hooks/useOwnerUserId";
import { wipeIdentityStorage } from "@/contexts/UserContext";

describe("hot localStorage read caching and write dedup", () => {
  beforeEach(() => {
    vi.useRealTimers();
    window.localStorage.clear();
    window.history.replaceState({}, "", "/");
    resetCachedStorage();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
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

    // Identity wipe clears blur key, resets cached value, and re-renders subscribers
    const { result } = renderHook(() => useBlurMode());
    expect(result.current[0]).toBe("hover");
    act(() => { wipeIdentityStorage(); });
    expect(result.current[0]).toBe("off");
    expect(readBlurMode()).toBe("off");
  });

  it("reads storage once per change for many subscribers", () => {
    const hooks = Array.from({ length: 20 }, () => renderHook(() => useCompactMedia()));
    const spy = vi.spyOn(Storage.prototype, "getItem");
    window.localStorage.setItem("chatterly:compact-media", "0");
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: "chatterly:compact-media", newValue: "0" }));
    });
    expect(hooks.every((h) => h.result.current[0] === false)).toBe(true);
    expect(spy.mock.calls.filter(([k]) => k === "chatterly:compact-media")).toHaveLength(1);
  });

  it("retries a share-token write that failed instead of caching it as persisted", () => {
    window.history.replaceState({}, "", "/inbox?t=tokA");
    const setSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
      throw new Error("QuotaExceededError");
    });
    expect(resolveShareToken()).toBe("tokA");
    expect(window.localStorage.getItem("chatterly:share_token")).toBeNull();
    expect(resolveShareToken()).toBe("tokA");
    expect(window.localStorage.getItem("chatterly:share_token")).toBe("tokA");
    expect(setSpy.mock.calls.filter(([k]) => k === "chatterly:share_token")).toHaveLength(2);
    resolveShareToken();
    expect(setSpy.mock.calls.filter(([k]) => k === "chatterly:share_token")).toHaveLength(2);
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

  it("useOwnerUserId writes of-owner only for a /users/me id that is not derived or already cached", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(["of-me", "100001"], { id: 555 });
    qc.setQueryData(["of-me", "alias-cached"], { id: 777 });
    qc.setQueryData(["of-me", "alias-new"], { id: 888 });
    window.localStorage.setItem("of-owner:alias-cached", "777");
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: qc }, children);
    const spy = vi.spyOn(Storage.prototype, "setItem");
    const ownerWrites = () => spy.mock.calls.filter(([k]) => String(k).startsWith("of-owner:"));

    expect(renderHook(() => useOwnerUserId("100001"), { wrapper }).result.current.ownerUserId).toBe(100001);
    expect(renderHook(() => useOwnerUserId("alias-cached"), { wrapper }).result.current.ownerUserId).toBe(777);
    expect(ownerWrites()).toHaveLength(0);

    expect(renderHook(() => useOwnerUserId("alias-new"), { wrapper }).result.current.ownerUserId).toBe(888);
    expect(ownerWrites()).toEqual([["of-owner:alias-new", "888"]]);
  });
});
