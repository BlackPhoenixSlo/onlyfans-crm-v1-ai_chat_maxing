import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("perfLog route & referrer sanitization", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetModules();
    window.sessionStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    window.history.replaceState({}, "", "/");
  });

  it("strips share tokens, query strings, account ids, fan ids, and usernames from tab open events", async () => {
    window.history.replaceState({}, "", "/chat/73001/99887766?t=SHARE-SECRET&tab=notes");
    vi.spyOn(document, "referrer", "get").mockReturnValue(
      `${window.location.origin}/chat/73001/u/real_fan_handle?t=REF-SECRET`,
    );

    const { perfSnapshot } = await import("./perfLog");
    const openEvt = perfSnapshot().find((e) => e.kind === "tab" && e.phase === "open");
    expect(openEvt).toBeDefined();

    const serialized = JSON.stringify(openEvt?.meta ?? {});
    expect(serialized).not.toContain("SHARE-SECRET");
    expect(serialized).not.toContain("REF-SECRET");
    expect(serialized).not.toContain("73001");
    expect(serialized).not.toContain("99887766");
    expect(serialized).not.toContain("real_fan_handle");
    expect(openEvt?.meta?.route).toBe("/chat/:account/:fan");
    expect(openEvt?.meta?.referrer).toBe("/chat/:account/u/:user");
  });

  it("strips fan identifiers and before_id from ingested POST payload while keeping accountId for server scoping", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 200 }));

    const { perfLog, perfFlushIngest } = await import("./perfLog");
    perfLog("op-chat", "chat.messages", "requested", {
      accountId: "73001",
      fanId: 99887766,
      before_id: "5551234567890",
      beforeId: 5551234567891,
      query: "whale_name",
      limit: 30,
    });
    perfFlushIngest();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const body = String(fetchSpy.mock.calls[0]?.[1]?.body ?? "");
    expect(body).toContain('"accountId":"73001"');
    expect(body).not.toContain("99887766");
    expect(body).not.toContain("5551234567890");
    expect(body).not.toContain("5551234567891");
    expect(body).not.toContain("whale_name");
    expect(body).toContain('"limit":30');
  });
});
