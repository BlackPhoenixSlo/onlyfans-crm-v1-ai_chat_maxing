/**
 * PUT /admin/tip-reward-config REPLACES the stored blob, so a Settings save must
 * carry every stored key the form does not render — otherwise one click silently
 * resets the unbought breaker (an explicit 0 = off) and the other hidden knobs.
 */
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("@/lib/relay", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/relay")>();
  return {
    ...mod,
    relay: { ...mod.relay, get: vi.fn(), put: vi.fn(), post: vi.fn(), patch: vi.fn() },
  };
});

import TipRewardTab from "@/components/settings/TipRewardTab";
import { relay } from "@/lib/relay";
import { inFlowSave, renderWithProviders } from "@/test-utils";

const ACCT = "123456789";
const relayGet = relay.get as unknown as Mock;
const relayPut = relay.put as unknown as Mock;

afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe("TipRewardTab save", () => {
  it("keeps stored keys the form does not render", async () => {
    relayGet.mockImplementation(async (path: string) =>
      path.includes("tip-reward-config")
        ? {
            account_id: ACCT,
            config: {
              enabled: true,
              teaser_convo_max_unbought: 0,
              teaser_convo_unbought_reset_h: 0,
              teaser_convo_ignore_brakes: true,
              tip_request: { enabled: true, media_ids: [7], guard_hours: 12, media_id: 3 },
            },
            defaults: {},
          }
        : {});
    relayPut.mockResolvedValue({ account_id: ACCT, config: {} });
    renderWithProviders(<TipRewardTab accountId={ACCT} />);

    await waitFor(() => expect(inFlowSave(/^Save$/)).not.toBeDisabled());
    await userEvent.click(inFlowSave(/^Save$/));

    await waitFor(() => expect(relayPut).toHaveBeenCalledTimes(1));
    const sent = relayPut.mock.calls[0][1].config;
    expect(sent.teaser_convo_max_unbought).toBe(0);
    expect(sent.teaser_convo_unbought_reset_h).toBe(0);
    expect(sent.teaser_convo_ignore_brakes).toBe(true);
    expect(sent.tip_request.guard_hours).toBe(12);
    expect(sent.tip_request.media_ids).toEqual([7]);
    // The legacy key is folded into media_ids on load; the save finishes that migration.
    expect(sent.tip_request).not.toHaveProperty("media_id");
  });

  it("a save right after a raw JSON save keeps what the raw save wrote", async () => {
    const old = { enabled: true, teaser_convo_max_unbought: 0, teaser_convo_unbought_reset_h: 0 };
    let typedGets = 0;
    relayGet.mockImplementation(async (path: string) => {
      if (!path.includes("tip-reward-config")) return {};
      // The typed refetch the raw save's invalidation starts never lands in time.
      if (typedGets++ >= 2) return new Promise(() => {});
      return { account_id: ACCT, config: old, defaults: {} };
    });
    relayPut.mockImplementation(async (_path: string, body: { config: unknown }) =>
      ({ account_id: ACCT, config: body.config }));
    renderWithProviders(<TipRewardTab accountId={ACCT} />);
    await waitFor(() => expect(inFlowSave(/^Save$/)).not.toBeDisabled());

    await userEvent.click(screen.getByRole("button", { name: /Edit raw JSON/ }));
    const box = await screen.findByPlaceholderText("{ }");
    await waitFor(() => expect((box as HTMLTextAreaElement).value).toContain("teaser_convo"));
    fireEvent.change(box, { target: { value: JSON.stringify(
      { ...old, teaser_convo_max_unbought: 2, teaser_convo_unbought_reset_h: 12 }) } });
    await userEvent.click(within(box.parentElement!.parentElement!)
      .getByRole("button", { name: /^Save$/ }));
    await waitFor(() => expect(screen.queryByPlaceholderText("{ }")).toBeNull());

    await userEvent.click(inFlowSave(/^Save$/));
    await waitFor(() => expect(relayPut).toHaveBeenCalledTimes(2));
    const sent = relayPut.mock.calls[1][1].config;
    expect([sent.teaser_convo_max_unbought, sent.teaser_convo_unbought_reset_h]).toEqual([2, 12]);
  });
});
