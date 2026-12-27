import { describe, expect, it, vi } from "vitest";

import { CHUNK_ERROR_BOOT_SCRIPT, CHUNK_ERROR_PATTERNS, isChunkError } from "./chunkReload";

const TURBOPACK_JS = "Failed to load chunk /_next/static/chunks/x.js from runtime for chunk app/page.js";
const CSS_CHUNK = "Loading CSS chunk 12 failed.";

function runBootScript() {
  const listeners: Record<string, (ev: unknown) => void> = {};
  const reload = vi.fn();
  const store = new Map<string, string>();
  const sessionStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
  };
  new Function("addEventListener", "sessionStorage", "location", "console", CHUNK_ERROR_BOOT_SCRIPT)(
    (type: string, fn: (ev: unknown) => void) => { listeners[type] = fn; },
    sessionStorage,
    { reload },
    { warn: () => {} },
  );
  return { listeners, reload };
}

describe("chunk error detection", () => {
  it("matches the Turbopack runtime and CSS chunk failures", () => {
    expect(isChunkError(new Error(TURBOPACK_JS))).toBe(true);
    expect(isChunkError(new Error(CSS_CHUNK))).toBe(true);
    expect(isChunkError(new Error("render boom"))).toBe(false);
  });

  it("boot script reloads on a Turbopack chunk rejection", () => {
    const { listeners, reload } = runBootScript();
    listeners.unhandledrejection({ reason: new Error(TURBOPACK_JS) });
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("boot script reloads on a CSS chunk error event", () => {
    const { listeners, reload } = runBootScript();
    listeners.error({ error: null, message: CSS_CHUNK });
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("boot script ignores unrelated errors", () => {
    const { listeners, reload } = runBootScript();
    listeners.error({ error: new Error("render boom"), message: "render boom" });
    expect(reload).not.toHaveBeenCalled();
  });

  it("boot script embeds every shared pattern", () => {
    for (const p of CHUNK_ERROR_PATTERNS) expect(CHUNK_ERROR_BOOT_SCRIPT).toContain(p);
  });
});
