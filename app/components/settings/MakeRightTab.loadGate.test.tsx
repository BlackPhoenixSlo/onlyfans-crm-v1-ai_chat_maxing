import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("@/lib/relay", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/relay")>();
  return {
    ...mod,
    relay: { ...mod.relay, get: vi.fn(), put: vi.fn(), post: vi.fn() },
  };
});

vi.mock("@/contexts/EmployeeContext", () => ({
  useEmployee: () => ({ current: { id: "emp-1", name: "Owner" } }),
}));

vi.mock("@/hooks/useAccounts", () => ({
  useActiveAccounts: () => [{ id: "acctA", nickname: "Alice" }],
}));

import MakeRightTab from "@/components/settings/MakeRightTab";
import { relay } from "@/lib/relay";

const relayGet = relay.get as unknown as Mock;
const relayPut = relay.put as unknown as Mock;

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("MakeRightTab load gate and stale-GET guard (B39)", () => {
  it("disables Save and does not PUT when config GET fails", async () => {
    relayGet.mockRejectedValueOnce(new Error("relay 500"));
    relayPut.mockResolvedValue({ ok: true });

    const user = userEvent.setup();
    render(<MakeRightTab accountId="acctA" />);

    await waitFor(() => expect(screen.getByText(/relay 500/i)).toBeTruthy());

    const saveBtn = screen.getByRole("button", { name: /^Save$/i });
    expect(saveBtn).toBeDisabled();
    await user.click(saveBtn);
    expect(relayPut).not.toHaveBeenCalled();
  });

  it("drops a slow GET from account A after switching to account B and clears stale form", async () => {
    let resolveA!: (val: unknown) => void;
    const pendingA = new Promise((res) => { resolveA = res; });

    relayGet.mockImplementation((path: string) => {
      if (path.includes("account_id=acctA")) return pendingA;
      return Promise.reject(new Error("B load failed"));
    });
    relayPut.mockResolvedValue({ ok: true });

    const { rerender } = render(<MakeRightTab accountId="acctA" />);
    rerender(<MakeRightTab accountId="acctB" />);

    await waitFor(() => expect(screen.getByText(/B load failed/i)).toBeTruthy());

    // Now account A's slow GET finishes late — must be ignored
    resolveA({
      defaults: { enabled: true, auto_send: true, gift_tier: "gold" },
      config: { enabled: true, auto_send: true, gift_tier: "acctA-secret-tier" },
    });
    await new Promise((r) => setTimeout(r, 20));

    expect(screen.queryByDisplayValue("acctA-secret-tier")).toBeNull();
    expect(screen.getByRole("button", { name: /^Save$/i })).toBeDisabled();
  });

  it("enables Save and persists config when current account GET succeeds", async () => {
    relayGet.mockResolvedValueOnce({
      defaults: { enabled: true, auto_send: true },
      config: { enabled: false, auto_send: false, gift_tier: "basic" },
    });
    relayPut.mockResolvedValue({ ok: true });

    const user = userEvent.setup();
    render(<MakeRightTab accountId="acctC" />);

    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Save$/i })).not.toBeDisabled(),
    );
    await user.click(screen.getByRole("button", { name: /^Save$/i }));
    await waitFor(() => expect(relayPut).toHaveBeenCalledTimes(1));
    const [, body] = relayPut.mock.calls[0] as [string, { account_id: string; config: Record<string, unknown> }];
    expect(body.account_id).toBe("acctC");
    expect(body.config.enabled).toBe(false);
    expect(body.config.gift_tier).toBe("basic");
  });
});

describe("MakeRightTab Run now and an account switch", () => {
  const relayPost = relay.post as unknown as Mock;
  const live = { defaults: {}, config: { enabled: true, auto_send: true } };

  it("names the account it is about to send real gifts for", async () => {
    relayGet.mockResolvedValue(live);
    relayPost.mockImplementation((path: string) =>
      Promise.resolve(path.includes("preview") ? { candidates: 2, would_open: 2, preview: [] } : { enqueued_job_id: 5 }));
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);

    render(<MakeRightTab accountId="acctA" />);
    await userEvent.click(await screen.findByRole("button", { name: "Run now" }));

    expect(await screen.findByText(/job #5/)).toBeInTheDocument();
    expect(confirm.mock.calls[0][0]).toContain("on Alice");
    confirm.mockRestore();
  });

  it("asks nothing and sends nothing when the account changed during the check", async () => {
    relayGet.mockResolvedValue(live);
    let answer!: (v: unknown) => void;
    relayPost.mockImplementation((path: string) =>
      path.includes("preview") ? new Promise((r) => { answer = r; }) : Promise.resolve({ enqueued_job_id: 5 }));
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);

    const { rerender } = render(<MakeRightTab accountId="acctA" />);
    await userEvent.click(await screen.findByRole("button", { name: "Run now" }));
    rerender(<MakeRightTab accountId="acctB" />);
    await act(async () => { answer({ candidates: 2, would_open: 2, preview: [] }); });

    expect(confirm).not.toHaveBeenCalled();
    expect(relayPost).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole("button", { name: "Run now" })).toBeEnabled();
    confirm.mockRestore();
  });
});
