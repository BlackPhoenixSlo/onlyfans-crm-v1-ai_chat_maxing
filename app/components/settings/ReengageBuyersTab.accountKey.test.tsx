import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";

const { relayPost } = vi.hoisted(() => ({
  relayPost: vi.fn(),
}));

vi.mock("@/lib/relay", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/relay")>();
  return {
    ...actual,
    relay: {
      ...actual.relay,
      post: relayPost,
    },
  };
});

vi.mock("@/contexts/EmployeeContext", () => ({
  useEmployee: () => ({ current: { id: 7, display_name: "Alex" } }),
}));

vi.mock("@/hooks/useAccounts", () => ({
  useActiveAccounts: () => [{ id: "acc-a", nickname: "Alice" }],
}));

import { renderWithProviders } from "@/test-utils";
import ReengageBuyersTab from "./ReengageBuyersTab";

afterEach(() => {
  cleanup();
  relayPost.mockReset();
});

describe("ReengageBuyersTab account switch reset (B48b-2)", () => {
  it("clears the previous account's preview when accountId changes", async () => {
    relayPost.mockResolvedValueOnce({
      dry_run: true,
      candidates: 1,
      would_send: 1,
      tone: "soft",
      preview: [{ fan_id: 101, name: "FanA", opener: "hey from model A" }],
    });

    const { rerender } = renderWithProviders(<ReengageBuyersTab accountId="acc-a" />);
    fireEvent.click(screen.getByRole("button", { name: "Preview (dry run)" }));
    expect(await screen.findByText("hey from model A")).toBeInTheDocument();

    rerender(<ReengageBuyersTab accountId="acc-b" />);
    expect(screen.queryByText("hey from model A")).toBeNull();
    expect(screen.queryByText(/FanA/)).toBeNull();
  });

  it("names the account in the confirm, and asks nothing after a switch", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const found = { dry_run: true, candidates: 1, would_send: 1, tone: "soft", preview: [] };
    relayPost.mockResolvedValueOnce(found);
    const { rerender } = renderWithProviders(<ReengageBuyersTab accountId="acc-a" />);
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(confirm.mock.calls[0][0]).toContain("on Alice");

    let answer!: (v: unknown) => void;
    relayPost.mockReturnValueOnce(new Promise((r) => { answer = r; }));
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    rerender(<ReengageBuyersTab accountId="acc-b" />);
    await act(async () => { answer(found); });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(relayPost).toHaveBeenCalledTimes(2);
    confirm.mockRestore();
  });
});
