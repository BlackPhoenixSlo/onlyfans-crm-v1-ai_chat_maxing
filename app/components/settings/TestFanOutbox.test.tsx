import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import TestFanOutbox from "@/components/settings/TestFanOutbox";
import type { TestFanOutboxRow } from "@/hooks/useTestFan";

function makeRow(over: Partial<TestFanOutboxRow>): TestFanOutboxRow {
  return {
    id: "j:1", at: "2027-01-01T10:00:00Z", automation: "script_chatter", outcome: "sent", text: null,
    media: [], price_cents: 0, reason: "Synthetic reason.", message_id: null, run_id: 1, event: null,
    event_type: null, ...over,
  };
}

const onShow = vi.fn();

async function open(rows: TestFanOutboxRow[], messageIds: number[] = []) {
  render(
    <TestFanOutbox
      accountId="acct_b" rows={rows} canDownload messageIds={new Set(messageIds)} onShowMessage={onShow}
    />,
  );
  await userEvent.click(screen.getByRole("button", { name: `What the automations did (${rows.length})` }));
}

const reasons = () => screen.queryAllByRole("listitem").map((li) => li.textContent);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  onShow.mockReset();
});

describe("TestFanOutbox", () => {
  it("is closed at first and says when nothing happened yet", async () => {
    render(<TestFanOutbox accountId="acct_b" rows={[]} canDownload={false} messageIds={new Set()} onShowMessage={onShow} />);
    expect(screen.queryByText(/Nothing yet/)).toBeNull();
    expect(screen.getByRole("button", { name: "Download this test" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "What the automations did (0)" }));
    expect(screen.getByText(/Nothing yet/)).toBeInTheDocument();
  });

  it.each([
    ["sent", null, "Sent"],
    ["skipped", "inbound", "Held back"],
    ["scheduled", "reply", "Waiting"],
    ["not_run", null, "Not run in the test"],
    ["error", null, "Error"],
    ["leak", null, "Blocked"],
    ["skipped", "unlock_verified", "Payment received"],
    ["skipped", "made_up_event", "Held back"],
    ["made_up_outcome", null, "made up outcome"],
  ])("outcome %s with event %s reads %s", async (outcome, eventType, label) => {
    await open([makeRow({ outcome, event_type: eventType })]);
    expect(within(screen.getByRole("listitem")).getByText(label)).toBeInTheDocument();
  });

  it("shows automation, trigger, text, attachments, price and reason", async () => {
    await open([
      makeRow({
        text: "synthetic text", price_cents: 1250, event: "made up event", reason: "made_up_reason:code",
        media: [{ id: 1, kind: "photo" }, { id: 2, kind: "video" }],
      }),
      makeRow({ id: "j:2", automation: "made_up_automation" }),
    ]);
    const [first, second] = screen.getAllByRole("listitem");
    for (const text of ["Script Chatter", "synthetic text", "$12.50", "2 attachments", "Because of: made up event", "made_up_reason:code"]) {
      expect(within(first).getByText(text)).toBeInTheDocument();
    }
    expect(within(second).getByText("made up automation")).toBeInTheDocument();
  });

  it("filters sent and held back, and keeps a payment out of held back", async () => {
    await open([
      makeRow({ id: "1", outcome: "sent", reason: "row sent" }),
      makeRow({ id: "2", outcome: "skipped", reason: "row held" }),
      makeRow({ id: "3", outcome: "skipped", event_type: "unlock_verified", reason: "row paid" }),
      makeRow({ id: "4", outcome: "error", reason: "row error" }),
    ]);
    expect(reasons()).toHaveLength(4);
    await userEvent.click(screen.getByRole("button", { name: "Sent" }));
    expect(reasons()).toEqual([expect.stringContaining("row sent")]);
    await userEvent.click(screen.getByRole("button", { name: "Held back" }));
    expect(reasons()).toEqual([expect.stringContaining("row held")]);
    await userEvent.click(screen.getByRole("button", { name: "All" }));
    expect(reasons()).toHaveLength(4);
  });

  it("jumps to the bubble only when the message is in the chat", async () => {
    await open([makeRow({ id: "1", message_id: 7 }), makeRow({ id: "2", message_id: 8 }), makeRow({ id: "3" })], [7]);
    await userEvent.click(screen.getByRole("button", { name: "Show in chat" }));
    expect(onShow.mock.calls).toEqual([[7]]);
  });

  it("downloads the file of this account as the server wrote it", async () => {
    const raw = '{"media_id": 951234567890123457}';
    const fetchMock = vi.fn(async () => new Response(raw, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    let saved: Blob | null = null;
    URL.createObjectURL = (blob) => { saved = blob as Blob; return "blob:test"; };
    URL.revokeObjectURL = () => {};
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    await open([]);
    await userEvent.click(screen.getByRole("button", { name: "Download this test" }));
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((fetchMock.mock.calls[0] as unknown[])[0]).toBe("/admin/test-fan/export?account_id=acct_b");
    expect((click.mock.contexts[0] as HTMLAnchorElement).download).toBe("test-fan-acct_b.json");
    expect(saved!.size).toBe(raw.length);
  });

  it("shows the server's sentence when the download fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response('{"detail": "Synthetic export sentence."}', { status: 409 })));
    await open([]);
    await userEvent.click(screen.getByRole("button", { name: "Download this test" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Synthetic export sentence.");
    expect(screen.getByRole("button", { name: "Download this test" })).toBeEnabled();
  });
});
