import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";

const { failChatSurface, mountStats } = vi.hoisted(() => ({
  failChatSurface: { value: false },
  mountStats: { mounts: 0, unmounts: 0 },
}));

vi.mock("@/components/chat/ChatSurface", () => ({
  get ChatSurface() {
    if (failChatSurface.value) throw new Error("ChunkLoadError: ChatSurface");
    return function MockChatSurface({ fanId }: { fanId: number | string }) {
      useEffect(() => {
        mountStats.mounts += 1;
        return () => {
          mountStats.unmounts += 1;
        };
      }, []);
      return <div data-testid="chat-surface">Chat {fanId}</div>;
    };
  },
}));

vi.mock("@/components/chat/ChatList", () => ({
  ChatList: ({ onSelect }: { onSelect: (s: unknown) => void }) => (
    <div>
      <button
        type="button"
        onClick={() => onSelect({ accountId: "acc-1", fanId: 99, chat: { withUser: { id: 99 } } })}
      >
        Open fan 99
      </button>
      <button
        type="button"
        onClick={() => onSelect({ accountId: "acc-1", fanId: 100, chat: { withUser: { id: 100 } } })}
      >
        Open fan 100
      </button>
      <button
        type="button"
        onClick={() => onSelect({ accountId: "acc-2", fanId: 99, chat: { withUser: { id: 99 } } })}
      >
        Open acc-2 fan 99
      </button>
    </div>
  ),
}));

vi.mock("@/components/inbox/AccountRoster", () => ({
  AccountRoster: () => <div />,
}));

vi.mock("@/hooks/useInboxRealtime", () => ({ useInboxRealtime: () => {} }));
vi.mock("@/hooks/useAccounts", () => ({ useActiveAccounts: () => [] }));
vi.mock("@/hooks/useMinWidth", () => ({ useMinWidth: () => true }));
vi.mock("@/contexts/ScopeContext", () => ({ useScope: () => ({ scope: { kind: "all" } }) }));

import { hasStaticValueImport } from "@/bundleGuard.testutil";
import { renderWithProviders } from "@/test-utils";
import InboxPage from "./page";
import { chatSurfaceOverlay } from "@/components/chat/LazyChatSurface";

beforeEach(() => {
  failChatSurface.value = false;
  mountStats.mounts = 0;
  mountStats.unmounts = 0;
  chatSurfaceOverlay.resetForTest();
});

afterEach(() => cleanup());

describe("/inbox ChatSurface lazy boundary & behaviour", () => {
  it("forbids static value import of ChatSurface in app/app/inbox/page.tsx", () => {
    const src = readFileSync(resolve(__dirname, "page.tsx"), "utf8");
    expect(hasStaticValueImport(src, "@/components/chat/ChatSurface")).toBe(false);
  });

  it("preloads ChatSurface on mount without interaction so first click renders synchronously", async () => {
    renderWithProviders(<InboxPage />);
    await new Promise((r) => setTimeout(r, 0));
    fireEvent.click(screen.getByRole("button", { name: "Open fan 99" }));
    expect(screen.getByTestId("chat-surface")).toHaveTextContent("Chat 99");
  });

  it("remounts ChatSurface when switching fans", async () => {
    renderWithProviders(<InboxPage />);
    await new Promise((r) => setTimeout(r, 0));
    fireEvent.click(screen.getByRole("button", { name: "Open fan 99" }));
    expect(screen.getByTestId("chat-surface")).toHaveTextContent("Chat 99");
    expect(mountStats).toEqual({ mounts: 1, unmounts: 0 });

    fireEvent.click(screen.getByRole("button", { name: "Open fan 100" }));
    expect(screen.getByTestId("chat-surface")).toHaveTextContent("Chat 100");
    expect(mountStats).toEqual({ mounts: 2, unmounts: 1 });
  });

  it("handles rejected ChatSurface chunk without unhandledrejection and offers Reload page", async () => {
    failChatSurface.value = true;
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      renderWithProviders(<InboxPage />);
      fireEvent.click(screen.getByRole("button", { name: "Open fan 99" }));
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("Couldn't load conversation.");
      expect(alert).toHaveTextContent(/unsaved text/i);
      expect(screen.getByRole("button", { name: "Reload page" })).toBeInTheDocument();
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("remounts ChatSurface when the same fan id is opened on a second account", async () => {
    renderWithProviders(<InboxPage />);
    await new Promise((r) => setTimeout(r, 0));
    fireEvent.click(screen.getByRole("button", { name: "Open fan 99" }));
    expect(mountStats).toEqual({ mounts: 1, unmounts: 0 });
    fireEvent.click(screen.getByRole("button", { name: "Open acc-2 fan 99" }));
    expect(screen.getByTestId("chat-surface")).toHaveTextContent("Chat 99");
    expect(mountStats).toEqual({ mounts: 2, unmounts: 1 });
  });

  it("keeps a Back button in the ChatSurface chunk-error state (list hidden below lg)", async () => {
    failChatSurface.value = true;
    renderWithProviders(<InboxPage />);
    fireEvent.click(screen.getByRole("button", { name: "Open fan 99" }));
    const alert = await screen.findByRole("alert");
    fireEvent.click(within(alert).getByRole("button", { name: "Back" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
