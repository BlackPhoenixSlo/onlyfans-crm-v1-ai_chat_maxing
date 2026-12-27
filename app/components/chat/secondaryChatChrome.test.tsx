import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";

const { relayGet } = vi.hoisted(() => ({ relayGet: vi.fn() }));
vi.mock("@/lib/relay", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/relay")>();
  return {
    ...actual,
    relay: { ...actual.relay, get: relayGet, delete: vi.fn() },
  };
});

import { Composer, type ComposerApi } from "./Composer";
import { ScheduledForChat } from "./ScheduledForChat";
import { useScheduledMessages } from "@/hooks/useScheduledMessages";
import { useServerScheduledSends } from "@/hooks/useServerScheduledSends";
import type { OFScheduledMessage, VaultMedia } from "@/lib/relay";

function ServerScheduledProbe() {
  useServerScheduledSends("acct_1", 100001);
  return null;
}

function DefaultScheduledProbe() {
  useScheduledMessages(["acct_1"]);
  return null;
}

describe("secondary chat-open chrome deferral", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    relayGet.mockReset();
    relayGet.mockResolvedValue({ list: [], by_media: {} });
    window.localStorage.setItem("chatterly:lockedText-default-changed-seen", "1");
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("defers ScheduledForChat /schedules off t=0 and tags background priority", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <ScheduledForChat accountId="acct_1" fanId={100001} />
      </QueryClientProvider>,
    );
    expect(relayGet).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(260);
      await Promise.resolve();
    });
    expect(relayGet).toHaveBeenCalledTimes(1);
    expect(String(relayGet.mock.calls[0][0])).toMatch(/^\/api\/of\/v2\/schedules\?/);
    expect(relayGet.mock.calls[0][1]).toEqual({ accountId: "acct_1", priority: "background" });
  });

  it("renders cached ScheduledForChat chip immediately on reopen before 250ms delay", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const cached: OFScheduledMessage[] = [
      {
        id: 77,
        text: "Queued hello",
        scheduledDate: "2026-12-30T12:00:00Z",
        price: 0,
        lockedText: false,
        mediaCount: 0,
        media: [],
        userIds: [100001],
        userLists: [],
        groups: [],
        __accountId: "acct_1",
      },
    ];
    qc.setQueryData(["scheduled", "acct_1"], cached);

    render(
      <QueryClientProvider client={qc}>
        <ScheduledForChat accountId="acct_1" fanId={100001} />
      </QueryClientProvider>,
    );
    expect(screen.getByText(/🕐 1/)).toBeInTheDocument();
    expect(relayGet).not.toHaveBeenCalled();
  });

  it("keeps default useScheduledMessages (Settings tab) off the background lane", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <DefaultScheduledProbe />
      </QueryClientProvider>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(relayGet).toHaveBeenCalledTimes(1);
    expect(String(relayGet.mock.calls[0][0])).toMatch(/^\/api\/of\/v2\/schedules\?/);
    expect(relayGet.mock.calls[0][1]).toEqual({ accountId: "acct_1" });
  });

  it("defers useServerScheduledSends off t=0 and tags background priority", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <ServerScheduledProbe />
      </QueryClientProvider>,
    );
    expect(relayGet).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(160);
      await Promise.resolve();
    });
    expect(relayGet).toHaveBeenCalledTimes(1);
    expect(relayGet.mock.calls[0][0]).toBe("/api/of/v2/scheduled-sends?fan_id=100001");
    expect(relayGet.mock.calls[0][1]).toEqual({ accountId: "acct_1", priority: "background" });
  });

  it("Composer sends no vault-history request on mount until media is attached", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const apiRef: React.MutableRefObject<ComposerApi | null> = { current: null };

    render(
      <QueryClientProvider client={qc}>
        <Composer
          accountId="acct_1"
          fanId={100001}
          composerApiRef={apiRef}
          onSend={vi.fn()}
        />
      </QueryClientProvider>,
    );

    await act(async () => {
      await Promise.resolve();
    });
    const vaultCallsBefore = relayGet.mock.calls.filter((c) =>
      String(c[0]).startsWith("/admin/vault/fan-history"),
    );
    expect(vaultCallsBefore).toHaveLength(0);

    await act(async () => {
      apiRef.current?.applyTemplate({
        source: "local",
        title: "Photo template",
        text: "Check this out",
        displayText: "Check this out",
        mediaCount: 1,
        price: 0,
        lockedText: false,
        isWelcome: false,
        media: [{ id: 555, type: "photo" } as VaultMedia],
        previews: [],
        taggedUsers: [],
        gifId: null,
        gifUrl: null,
      });
      await Promise.resolve();
    });

    const vaultCallsAfter = relayGet.mock.calls.filter((c) =>
      String(c[0]).startsWith("/admin/vault/fan-history"),
    );
    expect(vaultCallsAfter).toHaveLength(1);
    expect(String(vaultCallsAfter[0][0])).toContain("account_id=acct_1");
    expect(String(vaultCallsAfter[0][0])).toContain("fan_id=100001");
  });
});
