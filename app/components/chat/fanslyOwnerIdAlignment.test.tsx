import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import { cleanup, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { renderWithProviders } from "@/test-utils";
import { MessageList } from "@/components/chat/MessageList";
import { PinnedSidePanel } from "@/components/chat/PinnedPanel";
import { readCachedOwnerId, useOwnerUserId } from "@/hooks/useOwnerUserId";
import { openGroupTab, writeGroupTabRegistry } from "@/lib/groupChannel";
import type { OFMessage } from "@/lib/relay";

const FANSLY_OWNER = "789937824869654528";
const FANSLY_FAN = "951404711209099264";

describe("Fansly snowflake owner/fan IDs and sameUserId comparisons", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  it("readCachedOwnerId preserves 64-bit Fansly snowflakes without float64 truncation and aligns outbound bubbles right", () => {
    window.localStorage.setItem(`of-owner:${FANSLY_OWNER}`, FANSLY_OWNER);
    const cached = readCachedOwnerId(FANSLY_OWNER);
    expect(cached).toBe(FANSLY_OWNER);

    const messages: OFMessage[] = [
      {
        id: "951515634200489987",
        text: "creator reply",
        fromUser: { id: FANSLY_OWNER },
        createdAt: "2026-08-01T12:00:00Z",
        media: [],
      } as unknown as OFMessage,
      {
        id: "951515634200489988",
        text: "fan reply",
        fromUser: { id: FANSLY_FAN },
        createdAt: "2026-08-01T12:01:00Z",
        media: [],
      } as unknown as OFMessage,
    ];

    const { container } = renderWithProviders(
      <MessageList
        accountId={FANSLY_OWNER}
        messages={messages}
        ownerUserId={cached}
        isLoading={false}
        isError={false}
        hasOlder={false}
        loadingOlder={false}
        onLoadOlder={() => {}}
        onRetry={() => {}}
      />,
    );

    const outBox = container.querySelector('[data-msg-id="951515634200489987"]');
    const inBox = container.querySelector('[data-msg-id="951515634200489988"]');
    expect(outBox?.className).toContain("bg-accent");
    expect(inBox?.className).toContain("bg-bg-elev-1");
  });

  it("useOwnerUserId does not rewrite localStorage on every mount for cached Fansly snowflake", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(["accounts", "u1"], {
      accounts: [{ id: FANSLY_OWNER, platform: "fansly", has_session: true }],
    });
    qc.setQueryData(["of-me", FANSLY_OWNER], { id: FANSLY_OWNER });
    window.localStorage.setItem(`of-owner:${FANSLY_OWNER}`, FANSLY_OWNER);

    const spy = vi.spyOn(Storage.prototype, "setItem");
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: qc }, children);

    const { result } = renderHook(() => useOwnerUserId(FANSLY_OWNER), { wrapper });
    expect(result.current.ownerUserId).toBe(FANSLY_OWNER);
    expect(spy).not.toHaveBeenCalled();
  });

  it("aligns mixed string/number owner IDs in MessageList and PinnedSidePanel", () => {
    const msg: OFMessage = {
      id: 101,
      text: "pinned outbound",
      fromUser: { id: "555" as unknown as number, name: "Creator" },
      createdAt: "2026-08-01T12:00:00Z",
      media: [],
    } as unknown as OFMessage;

    const { container } = renderWithProviders(
      <>
        <MessageList
          accountId="555"
          messages={[msg]}
          ownerUserId={555}
          isLoading={false}
          isError={false}
          hasOlder={false}
          loadingOlder={false}
          onLoadOlder={() => {}}
          onRetry={() => {}}
        />
        <PinnedSidePanel pinned={[msg]} ownerUserId={555} onJumpTo={() => {}} />
      </>,
    );

    expect(container.querySelector('[data-msg-id="101"]')?.className).toContain("bg-accent");
    expect(container.textContent).toContain("You");
  });

  it("openGroupTab detects an existing fan in a live /group tab across string/number FanId forms", async () => {
    writeGroupTabRegistry("tab-1", Date.now() - 1000, [{ accountId: "1001", fanId: 50001 }]);
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);

    const res = await openGroupTab("1001", "50001");
    expect(res).toEqual({ kind: "focused" });
    expect(openSpy).not.toHaveBeenCalled();
  });
});
