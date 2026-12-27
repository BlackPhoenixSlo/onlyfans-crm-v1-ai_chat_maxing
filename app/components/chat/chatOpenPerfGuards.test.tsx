import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const { relayGet } = vi.hoisted(() => ({ relayGet: vi.fn() }));
vi.mock("@/lib/relay", () => ({
  relay: { get: relayGet, post: vi.fn().mockResolvedValue({}), patch: vi.fn().mockResolvedValue({}) },
  describeLoadError: () => "err",
}));
vi.mock("@/hooks/useBlurMode", () => ({
  blurImageClass: () => "",
  useBlurMode: () => [false, vi.fn()],
}));
vi.mock("@/hooks/useCompactMedia", () => ({
  useCompactMedia: () => [false, vi.fn()],
}));
vi.mock("@/hooks/useTranslateMode", () => ({
  useTranslateMode: () => [false, vi.fn()],
}));
vi.mock("@/hooks/useTranslations", () => ({
  useTranslations: () => new Map(),
}));
vi.mock("@/hooks/useFanVaultHistory", () => ({
  useFanVaultHistory: () => ({ data: null }),
}));

import { useChatAttribution } from "@/hooks/useChatAttribution";
import { useChatPinned } from "@/hooks/useChatPinned";
import { oldestRealId } from "@/hooks/useChatMessages";
import { MessageList } from "@/components/chat/MessageList";
import type { OFMessage } from "@/lib/relay";

function AttributionProbe({
  oldestId,
  enabled,
}: {
  oldestId: number | null;
  enabled: boolean;
}) {
  useChatAttribution("acct_1", 100001, oldestId, enabled);
  return null;
}

function PinnedProbe({ enabled }: { enabled: boolean }) {
  useChatPinned("acct_1", 100001, enabled);
  return null;
}

describe("chat-open perf guards", () => {
  beforeEach(() => {
    relayGet.mockReset();
    relayGet.mockResolvedValue({ by_msg_id: {}, list: [] });
  });
  afterEach(() => {
    cleanup();
  });

  it("useChatAttribution waits until messages load, passes since_id for OF ids, and omits since_id for Fansly/mass-only (>= 5e15)", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <AttributionProbe oldestId={null} enabled={false} />
      </QueryClientProvider>,
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(relayGet).not.toHaveBeenCalled();

    const ofOldest = oldestRealId([{ id: 10100031 }]);
    expect(ofOldest).toBe(10100031);
    rerender(
      <QueryClientProvider client={qc}>
        <AttributionProbe oldestId={ofOldest} enabled={true} />
      </QueryClientProvider>,
    );
    await waitFor(() =>
      expect(relayGet).toHaveBeenCalledWith(
        "/admin/messages/acct_1/100001/attribution?since_id=10100031",
      ),
    );

    relayGet.mockClear();
    const snowflakeOldest = oldestRealId([{ id: "951404711209099264" }]);
    const massOnlyOldest = oldestRealId([{ id: 5_000_000_000_000_123 }]);
    expect(snowflakeOldest).toBeNull();
    expect(massOnlyOldest).toBeNull();
    rerender(
      <QueryClientProvider client={qc}>
        <AttributionProbe oldestId={snowflakeOldest} enabled={true} />
      </QueryClientProvider>,
    );
    await waitFor(() =>
      expect(relayGet).toHaveBeenCalledWith(
        "/admin/messages/acct_1/100001/attribution",
      ),
    );
  });

  it("useChatPinned tags OF calls as background and skips when disabled", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <PinnedProbe enabled={false} />
      </QueryClientProvider>,
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(relayGet).not.toHaveBeenCalled();

    rerender(
      <QueryClientProvider client={qc}>
        <PinnedProbe enabled={true} />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(relayGet).toHaveBeenCalledTimes(1));
    expect(relayGet).toHaveBeenCalledWith(
      "/api/of/v2/chats/100001/pinned",
      { accountId: "acct_1", priority: "background" },
    );
  });

  it("MessageList ResizeObserver observes the scroll container so shrinking (PinnedBar/AiStatusStrip mount) re-pins to bottom", async () => {
    const observed: Element[] = [];
    let roCallback: ResizeObserverCallback | null = null;
    const origRO = globalThis.ResizeObserver;
    const origRAF = globalThis.requestAnimationFrame;
    globalThis.ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) {
        roCallback = cb;
      }
      observe(el: Element) {
        observed.push(el);
      }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    }) as typeof requestAnimationFrame;

    try {
      const msgs: OFMessage[] = [
        {
          id: 101,
          text: "<p>hello</p>",
          fromUser: { id: 100001, name: "Fan" },
          createdAt: "2026-08-25T10:00:00Z",
        } as OFMessage,
      ];
      const { container } = render(
        <MessageList
          messages={msgs}
          ownerUserId={1}
          accountId="acct_1"
          fanId={100001}
          isLoading={false}
          isError={false}
          hasOlder={false}
          loadingOlder={false}
          onLoadOlder={() => {}}
          onRetry={() => {}}
        />,
      );

      const scrollEl = container.querySelector<HTMLDivElement>(".overflow-y-auto");
      expect(scrollEl).not.toBeNull();
      expect(observed).toContain(scrollEl!);

      let currentScrollTop = 200;
      Object.defineProperty(scrollEl!, "scrollHeight", { value: 600, configurable: true });
      Object.defineProperty(scrollEl!, "scrollTop", {
        get: () => currentScrollTop,
        set: (v: number) => { currentScrollTop = v; },
        configurable: true,
      });

      act(() => {
        roCallback?.([], {} as ResizeObserver);
      });
      expect(currentScrollTop).toBe(600);
    } finally {
      globalThis.ResizeObserver = origRO;
      globalThis.requestAnimationFrame = origRAF;
    }
  });
});
