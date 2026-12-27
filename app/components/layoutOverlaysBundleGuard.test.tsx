import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";

const { failFlags, bellGate } = vi.hoisted(() => ({
  failFlags: { bell: false, assistant: false },
  bellGate: { promise: null as Promise<unknown> | null },
}));

vi.mock("./NotificationBellDropdown", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./NotificationBellDropdown")>();
  return {
    get NotificationBellDropdown() {
      if (failFlags.bell) throw new Error("ChunkLoadError: bell");
      return bellGate.promise ?? actual.NotificationBellDropdown;
    },
  };
});

vi.mock("./assistant/AssistantPanel", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./assistant/AssistantPanel")>();
  return {
    get AssistantPanel() {
      if (failFlags.assistant) throw new Error("ChunkLoadError: assistant");
      return actual.AssistantPanel;
    },
  };
});

vi.mock("@/lib/relay", () => ({
  RelayError: class RelayError extends Error {},
  relay: { get: vi.fn(async () => []), post: vi.fn(async () => ({ answer: "ok", error: null })) },
}));

vi.mock("@/hooks/useAccounts", () => ({
  useActiveAccounts: () => [{ id: "acc-1", nickname: "Model 1" }],
}));
vi.mock("@/contexts/ScopeContext", () => ({
  useScope: () => ({ accountId: "acc-1", scope: { kind: "model", accountId: "acc-1" } }),
}));
vi.mock("@/contexts/EmployeeContext", () => ({
  useEmployee: () => ({ current: { id: 1, name: "Emp" } }),
}));

import { hasStaticValueImport } from "@/bundleGuard.testutil";
import { renderWithProviders } from "@/test-utils";
import { NotificationBell, notificationBellOverlay } from "./NotificationBell";
import { NOTIF_ARRIVED_EVENT } from "@/lib/notifSettings";
import { AssistantWidget, assistantPanelOverlay } from "./assistant/AssistantWidget";

const COMPONENTS = __dirname;

beforeEach(() => {
  failFlags.bell = false;
  failFlags.assistant = false;
  bellGate.promise = null;
  notificationBellOverlay.resetForTest();
  assistantPanelOverlay.resetForTest();
  window.localStorage.clear();
});

afterEach(() => cleanup());

describe("Root layout overlay bundle boundaries & behaviour", () => {
  it("forbids static value imports of NotificationBellDropdown and AssistantPanel", () => {
    const bellSrc = readFileSync(resolve(COMPONENTS, "NotificationBell.tsx"), "utf8");
    const asstSrc = readFileSync(resolve(COMPONENTS, "assistant/AssistantWidget.tsx"), "utf8");
    expect(hasStaticValueImport(bellSrc, "./NotificationBellDropdown")).toBe(false);
    expect(hasStaticValueImport(asstSrc, "./AssistantPanel")).toBe(false);
    expect(hasStaticValueImport(asstSrc, "./AnswerText")).toBe(false);
  });

  it("dismisses NotificationBell on Escape while the import is still loading and stays closed once it resolves", async () => {
    let release!: (c: unknown) => void;
    bellGate.promise = new Promise((r) => { release = r; });
    renderWithProviders(<NotificationBell />);
    fireEvent.click(screen.getByRole("button", { name: "Notifications" }));
    fireEvent.keyDown(document, { key: "Escape" });
    const actual = await vi.importActual<typeof import("./NotificationBellDropdown")>("./NotificationBellDropdown");
    await act(async () => {
      release(actual.NotificationBellDropdown);
      await notificationBellOverlay.preload();
    });
    expect(screen.queryByRole("button", { name: "Tips" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("handles a rejected NotificationBell import, dismisses its alert on Escape, and keeps filter state", async () => {
    failFlags.bell = true;
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      renderWithProviders(<NotificationBell />);
      const bell = screen.getByRole("button", { name: "Notifications" });

      fireEvent.click(bell);
      expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load notifications.");
      expect(unhandled).not.toHaveBeenCalled();

      // Escape dismisses the error popover cleanly.
      fireEvent.keyDown(document, { key: "Escape" });
      expect(screen.queryByRole("alert")).toBeNull();

      // Recovery on reopen + Retry.
      failFlags.bell = false;
      fireEvent.click(bell);
      expect(await screen.findByRole("button", { name: "Tips" })).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Tips" }));

      // Close and reopen: filter persisted.
      fireEvent.keyDown(document, { key: "Escape" });
      fireEvent.click(bell);
      expect(screen.getByRole("button", { name: "Tips" }).className).toContain("bg-accent text-white");
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("catches rejected AssistantPanel chunk and offers Reload page without unhandledrejection", async () => {
    failFlags.assistant = true;
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      renderWithProviders(<AssistantWidget />);
      const btn = await screen.findByRole("button", { name: "Help assistant" });
      fireEvent.click(btn);
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("Couldn't load help.");
      expect(alert).toHaveTextContent(/unsaved text/i);
      expect(screen.getByRole("button", { name: "Reload page" })).toBeInTheDocument();
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("keeps the unread badge when the NotificationBell dropdown chunk fails", async () => {
    failFlags.bell = true;
    renderWithProviders(<NotificationBell />);
    const bell = screen.getByRole("button", { name: "Notifications" });
    act(() => {
      window.dispatchEvent(new Event(NOTIF_ARRIVED_EVENT));
      window.dispatchEvent(new Event(NOTIF_ARRIVED_EVENT));
    });
    expect(within(bell).getByText("2")).toBeInTheDocument();
    fireEvent.click(bell);
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load notifications.");
    expect(within(bell).getByText("2")).toBeInTheDocument();
  });

  it("clears the badge once the dropdown shows and keeps it at 0 for arrivals while open", async () => {
    renderWithProviders(<NotificationBell />);
    const bell = screen.getByRole("button", { name: "Notifications" });
    act(() => {
      window.dispatchEvent(new Event(NOTIF_ARRIVED_EVENT));
    });
    expect(within(bell).getByText("1")).toBeInTheDocument();
    fireEvent.click(bell);
    expect(screen.queryByRole("button", { name: "Tips" })).toBeNull();
    expect(within(bell).getByText("1")).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Tips" })).toBeInTheDocument();
      expect(within(bell).queryByText("1")).toBeNull();
    });
    act(() => {
      window.dispatchEvent(new Event(NOTIF_ARRIVED_EVENT));
    });
    expect(within(bell).queryByText(/\d/)).toBeNull();
  });
});
