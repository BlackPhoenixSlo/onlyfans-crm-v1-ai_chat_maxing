import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";

import { wipeIdentityStorage } from "@/contexts/UserContext";
import { readTranslateMode, useTranslateMode } from "@/hooks/useTranslateMode";
import {
  readSettings,
  resetSettingsQuotaFallback,
} from "@/lib/moneyRailStorage";
import { useRailSettings } from "@/hooks/useRailSettings";

describe("wipeIdentityStorage resets module-level caches", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetSettingsQuotaFallback();
    // Reset translate mode cleanly via cross-tab storage event on base
    window.dispatchEvent(new StorageEvent("storage", { key: "chatterly:translate-en", newValue: null }));
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    resetSettingsQuotaFallback();
    window.localStorage.clear();
  });

  it("clears useTranslateMode module cache and notifies mounted hooks on wipeIdentityStorage", () => {
    const { result } = renderHook(() => useTranslateMode());
    act(() => { result.current[1](true); });
    expect(result.current[0]).toBe(true);
    expect(readTranslateMode()).toBe(true);

    act(() => { wipeIdentityStorage(); });

    expect(window.localStorage.getItem("chatterly:translate-en")).toBeNull();
    expect(readTranslateMode()).toBe(false);
    expect(result.current[0]).toBe(false);
  });

  it("clears MoneyRail quotaFallback accounts and notifies mounted useRailSettings on wipeIdentityStorage", () => {
    const { result } = renderHook(() => useRailSettings());
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("quota", "QuotaExceededError");
    });

    act(() => {
      result.current.commit({
        smallRows: 3,
        bigRows: 8,
        accounts: ["alice-model-1"],
        surfaces: ["inbox"],
      });
    });
    expect(readSettings().accounts).toEqual(["alice-model-1"]);
    expect(result.current.settings?.accounts).toEqual(["alice-model-1"]);

    vi.restoreAllMocks();
    act(() => { wipeIdentityStorage(); });

    expect(readSettings().accounts).toBeNull();
    expect(result.current.settings?.accounts).toBeNull();
  });

  it("resets mounted useRailSettings on wipeIdentityStorage under normal working storage", () => {
    const { result } = renderHook(() => useRailSettings());

    act(() => {
      result.current.commit({
        smallRows: 4,
        bigRows: 7,
        accounts: ["alice-model-1", "alice-model-2"],
        surfaces: ["inbox"],
      });
    });
    expect(result.current.settings?.accounts).toEqual(["alice-model-1", "alice-model-2"]);

    act(() => { wipeIdentityStorage(); });

    expect(readSettings().accounts).toBeNull();
    expect(result.current.settings?.accounts).toBeNull();
    expect(result.current.settings?.smallRows).toBe(1);
    expect(result.current.settings?.bigRows).toBe(6);
  });
});
