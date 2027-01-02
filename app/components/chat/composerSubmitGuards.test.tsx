import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRef } from "react";

vi.mock("./GifPicker", () => ({
  GifPickerButton: ({ onToggle }: { onToggle: () => void }) => (
    <button type="button" onClick={onToggle}>GIF</button>
  ),
  GifPickerStrip: ({ onPick }: { onPick: (g: { id: string; thumbUrl: string; fullUrl: string; title: string }) => void }) => (
    <div>
      {["gif-a", "gif-b"].map((id) => (
        <button key={id} type="button" onClick={() => onPick({ id, thumbUrl: "", fullUrl: "", title: id })}>
          pick {id}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("./TemplatePicker", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./TemplatePicker")>();
  return { ...actual, TemplatePicker: () => null };
});
vi.mock("./LinesPicker", () => ({
  LinesPicker: ({ onPick }: { onPick: (l: { slot: string; text: string }) => void }) => (
    <div>
      {["A", "B"].map((slot) => (
        <button key={slot} type="button" onClick={() => onPick({ slot, text: `line ${slot}` })}>line {slot}</button>
      ))}
    </div>
  ),
}));
const consumeLine = vi.hoisted(() => vi.fn());
vi.mock("./TagCreatorsPicker", () => ({ TagCreatorsPicker: () => null, TaggedCreatorChips: () => null }));
vi.mock("@/hooks/useFanVaultHistory", () => ({
  useFanVaultHistory: () => ({ data: undefined, isSuccess: false }),
}));
vi.mock("@/hooks/useSavedReplies", () => ({ useSavedReplies: () => ({ data: undefined }) }));
vi.mock("@/hooks/useFanLines", () => ({ useFanLines: () => ({ consume: consumeLine }) }));

vi.mock("@/contexts/EmployeeContext", () => ({ useEmployee: () => ({ current: null }) }));

import { useChatMessages } from "@/hooks/useChatMessages";
import { useSendMessage } from "@/hooks/useSendMessage";
import { relay, type OFMessage } from "@/lib/relay";
import { Composer, type ComposerApi, type SendArgs } from "./Composer";

function mountComposer(
  onSend: (args: SendArgs) => void | Promise<void>,
  accountId = "100001",
  accounts?: Array<{ id: string; platform?: "onlyfans" | "fansly" | null }>,
  quoted?: { messageId: number; preview: string; authorName: string },
) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (accounts) qc.setQueryData(["accounts"], { accounts });
  const apiRef = createRef<ComposerApi | null>();
  render(
    <QueryClientProvider client={qc}>
      <Composer accountId={accountId} fanId={200001} onSend={onSend} composerApiRef={apiRef} quoted={quoted} />
    </QueryClientProvider>,
  );
  const ta = screen.getByPlaceholderText("Type a message…") as HTMLTextAreaElement;
  return { apiRef, ta };
}

function armSchedulePlus5() {
  fireEvent.click(screen.getByTitle("Schedule send for later"));
  fireEvent.click(screen.getByRole("button", { name: "+5m" }));
}

function scheduleInput() {
  return document.querySelector('input[type="datetime-local"]') as HTMLInputElement;
}

describe("Composer submit guards", () => {
  beforeEach(() => {
    window.localStorage.setItem("chatterly:lockedText-default-changed-seen", "1");
    consumeLine.mockClear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("two Enters before re-render send a paid GIF template once", () => {
    const onSend = vi.fn();
    const { apiRef, ta } = mountComposer(onSend);
    act(() => {
      apiRef.current?.applyTemplate({
        source: "local",
        text: "paid body",
        displayText: "paid body",
        mediaCount: 0,
        price: 15,
        lockedText: false,
        isWelcome: false,
        media: [],
        previews: [],
        taggedUsers: [],
        gifId: "gif-t",
        gifUrl: "",
      });
    });
    act(() => {
      fireEvent.keyDown(ta, { key: "Enter" });
      fireEvent.keyDown(ta, { key: "Enter" });
    });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith(expect.objectContaining({ price: 15, giphyId: "gif-t" }));
  });

  it("blocks scheduling while GIFs are picked instead of sending any part now", () => {
    const onSend = vi.fn();
    const { ta } = mountComposer(onSend);
    fireEvent.click(screen.getByRole("button", { name: "GIF" }));
    fireEvent.click(screen.getByRole("button", { name: "pick gif-a" }));
    fireEvent.click(screen.getByRole("button", { name: "GIF" }));
    fireEvent.click(screen.getByRole("button", { name: "pick gif-b" }));
    armSchedulePlus5();
    fireEvent.change(ta, { target: { value: "later" } });
    fireEvent.keyDown(ta, { key: "Enter" });

    expect(onSend).toHaveBeenCalledTimes(0);
    expect(screen.getByText(/GIFs can't be scheduled/)).toBeTruthy();
    expect(ta.value).toBe("later");
  });

  it("blocks scheduling a quoted reply and keeps the draft, the quote and the time", () => {
    const onSend = vi.fn();
    const { ta } = mountComposer(onSend, undefined, undefined, { messageId: 9, preview: "his words", authorName: "Fan" });
    armSchedulePlus5();
    fireEvent.change(ta, { target: { value: "later" } });
    fireEvent.keyDown(ta, { key: "Enter" });

    expect(onSend).toHaveBeenCalledTimes(0);
    expect(screen.getByText(/quoted reply can't be scheduled/)).toBeTruthy();
    expect(ta.value).toBe("later");
    expect(screen.getByText("his words")).toBeTruthy();
    expect(scheduleInput()).toBeTruthy();
  });

  it("uses up the line that was sent, not one picked while the send was in flight", async () => {
    const acks: Array<() => void> = [];
    const onSend = vi.fn(() => new Promise<void>((r) => { acks.push(r); }));
    const { ta } = mountComposer(onSend);
    fireEvent.click(screen.getByRole("button", { name: "line A" }));
    fireEvent.keyDown(ta, { key: "Enter" });
    expect(onSend).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "line B" }));
    await act(async () => { acks[0](); });
    expect(consumeLine.mock.calls).toEqual([["A"]]);

    fireEvent.keyDown(ta, { key: "Enter" });
    expect(onSend).toHaveBeenCalledTimes(2);
    await act(async () => { acks[1](); });
    expect(consumeLine.mock.calls).toEqual([["A"], ["B"]]);
  });

  it("uses up the line and the script step when the send fails, since Retry on the bubble can still deliver it", async () => {
    const post = vi.spyOn(relay, "post").mockRejectedValueOnce(new Error("offline"));
    const qc = new QueryClient();
    qc.setQueryData(["messages", "100001", 200001], []);
    const { result } = renderHook(() => {
      const hookHandle = useChatMessages({ accountId: "100001", fanId: 200001, enabled: false });
      return useSendMessage({ accountId: "100001", fanId: 200001, hookHandle });
    }, { wrapper: ({ children }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider> });
    const { ta, apiRef } = mountComposer((args) => result.current.send(args));
    act(() => {
      apiRef.current?.applyTemplate({
        source: "local", text: "step two", displayText: "step two", mediaCount: 0, price: 0, lockedText: false,
        isWelcome: false, media: [], previews: [], taggedUsers: [], scriptId: "s1", scriptStep: 2,
      });
    });
    fireEvent.click(screen.getByRole("button", { name: "line A" }));
    await act(async () => { fireEvent.keyDown(ta, { key: "Enter" }); });

    const [bubble] = qc.getQueryData<OFMessage[]>(["messages", "100001", 200001])!;
    expect(bubble._failed).toBe(true);
    expect(consumeLine.mock.calls).toEqual([["A"]]);
    expect(JSON.parse(window.localStorage.getItem("chatterly:scriptCursor:100001:200001")!)).toEqual({ scriptId: "s1", step: 2 });

    post.mockResolvedValue({ id: 5, text: bubble.text, createdAt: bubble.createdAt } as never);
    await act(async () => { await result.current.retry(bubble._tempId!); });
    expect(consumeLine).toHaveBeenCalledTimes(1);
  });

  it("never moves the script back when an older step is acked last", async () => {
    window.localStorage.removeItem("chatterly:scriptCursor:100001:200001");
    const acks: Array<() => void> = [];
    const { ta, apiRef } = mountComposer(() => new Promise<void>((res) => { acks.push(res); }));
    for (const step of [1, 2]) {
      act(() => {
        apiRef.current?.applyTemplate({
          source: "local", text: `step ${step}`, displayText: `step ${step}`, mediaCount: 0, price: 0, lockedText: false,
          isWelcome: false, media: [], previews: [], taggedUsers: [], scriptId: "s1", scriptStep: step,
        });
      });
      fireEvent.keyDown(ta, { key: "Enter" });
    }
    expect(acks).toHaveLength(2);
    const cursor = () => JSON.parse(window.localStorage.getItem("chatterly:scriptCursor:100001:200001") ?? "null");
    await act(async () => { acks[1](); });
    expect(cursor()).toEqual({ scriptId: "s1", step: 2 });
    await act(async () => { acks[0](); });
    expect(cursor()).toEqual({ scriptId: "s1", step: 2 });
  });

  it("gives a refused schedule its own line back, not one picked and cleared meanwhile", async () => {
    let reject!: (e: Error) => void;
    const onSend = vi.fn<() => Promise<void>>()
      .mockImplementationOnce(() => new Promise<void>((_, r) => { reject = r; }))
      .mockResolvedValue(undefined);
    const { ta } = mountComposer(onSend);
    armSchedulePlus5();
    fireEvent.click(screen.getByRole("button", { name: "line A" }));
    fireEvent.keyDown(ta, { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: "line B" }));
    fireEvent.change(ta, { target: { value: "" } });
    await act(async () => { reject(new Error("400 refused")); });
    expect(ta.value).toBe("line A");

    await act(async () => { fireEvent.keyDown(ta, { key: "Enter" }); });
    expect(onSend).toHaveBeenCalledTimes(2);
    expect(consumeLine.mock.calls).toEqual([["A"]]);
  });

  it("uses up the line when a refused schedule is retried", async () => {
    const onSend = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error("400 refused")).mockResolvedValue(undefined);
    const { ta } = mountComposer(onSend);
    armSchedulePlus5();
    fireEvent.click(screen.getByRole("button", { name: "line A" }));
    await act(async () => { fireEvent.keyDown(ta, { key: "Enter" }); });
    expect(consumeLine).not.toHaveBeenCalled();
    await act(async () => { fireEvent.keyDown(ta, { key: "Enter" }); });
    expect(onSend).toHaveBeenCalledTimes(2);
    expect(consumeLine.mock.calls).toEqual([["A"]]);
  });

  it("failed schedule keeps a draft typed while it was in flight", async () => {
    let reject!: (e: Error) => void;
    const onSend = vi.fn(() => new Promise<void>((_, r) => { reject = r; }));
    const { ta } = mountComposer(onSend);
    armSchedulePlus5();
    fireEvent.change(ta, { target: { value: "first" } });
    fireEvent.keyDown(ta, { key: "Enter" });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(ta.value).toBe("");

    fireEvent.change(ta, { target: { value: "new draft" } });
    await act(async () => { reject(new Error("400 refused")); });

    expect(ta.value).toBe("new draft");
    expect(screen.getByText(/Not scheduled — 400 refused \(new draft kept\)/)).toBeTruthy();
  });

  it("failed schedule keeps a schedule picked while it was in flight", async () => {
    let reject!: (e: Error) => void;
    const onSend = vi.fn(() => new Promise<void>((_, r) => { reject = r; }));
    const { ta } = mountComposer(onSend);
    armSchedulePlus5();
    fireEvent.change(ta, { target: { value: "first" } });
    fireEvent.keyDown(ta, { key: "Enter" });
    expect(onSend).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTitle("Schedule send for later"));
    fireEvent.click(screen.getByRole("button", { name: "+60m" }));
    const picked = scheduleInput().value;
    await act(async () => { reject(new Error("400 refused")); });

    expect(scheduleInput().value).toBe(picked);
    expect(ta.value).toBe("");
    expect(screen.getByText(/new draft kept/)).toBeTruthy();
  });

  it("failed quick-delay schedule stays scheduled on retry; a lapsed time is blocked", async () => {
    const onSend = vi.fn<(args: SendArgs) => Promise<void>>(() => Promise.reject(new Error("400 refused")));
    const { ta } = mountComposer(onSend);
    fireEvent.change(ta, { target: { value: "later" } });
    fireEvent.click(screen.getByTitle("Send in N minutes"));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /\+5 min/ })); });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(ta.value).toBe("later");
    expect(scheduleInput()).toBeTruthy();

    await act(async () => { fireEvent.keyDown(ta, { key: "Enter" }); });
    expect(onSend).toHaveBeenCalledTimes(2);
    expect(onSend.mock.calls[1][0].scheduledAt).toBeTruthy();

    const later = Date.now() + 10 * 60_000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    await act(async () => { fireEvent.keyDown(ta, { key: "Enter" }); });
    expect(onSend).toHaveBeenCalledTimes(2);
    expect(screen.getByText(/Scheduled time has passed/)).toBeTruthy();
  });

  it("blocks an OnlyFans PPV under $3 and sends at $3", () => {
    const onSend = vi.fn();
    const { ta } = mountComposer(onSend);
    const price = screen.getByLabelText("PPV price") as HTMLInputElement;
    fireEvent.change(price, { target: { value: "1" } });
    fireEvent.change(ta, { target: { value: "pay me" } });
    fireEvent.keyDown(ta, { key: "Enter" });
    expect(onSend).toHaveBeenCalledTimes(0);
    expect(screen.getByText(/OnlyFans minimum PPV price is \$3/)).toBeTruthy();

    fireEvent.change(price, { target: { value: "3" } });
    fireEvent.keyDown(ta, { key: "Enter" });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith(expect.objectContaining({ text: "pay me", price: 3 }));
  });

  it("applies the OnlyFans floor to an aliased OF account and not to a Fansly safe-int id", () => {
    const onSend = vi.fn();
    const { ta } = mountComposer(onSend, "acct-alias", [{ id: "acct-alias", platform: null }]);
    fireEvent.change(screen.getByLabelText("PPV price"), { target: { value: "1" } });
    fireEvent.change(ta, { target: { value: "pay me" } });
    fireEvent.keyDown(ta, { key: "Enter" });
    expect(onSend).toHaveBeenCalledTimes(0);
    expect(screen.getByText(/OnlyFans minimum PPV price is \$3/)).toBeTruthy();
    cleanup();

    const onSendFansly = vi.fn();
    const fansly = mountComposer(onSendFansly, "555002", [{ id: "555002", platform: "fansly" }]);
    fireEvent.change(screen.getByLabelText("PPV price"), { target: { value: "1" } });
    fireEvent.change(fansly.ta, { target: { value: "pay me" } });
    fireEvent.keyDown(fansly.ta, { key: "Enter" });
    expect(onSendFansly).toHaveBeenCalledTimes(1);
  });

  it("does not apply the OnlyFans floor to a Fansly account", () => {
    const onSend = vi.fn();
    const { ta } = mountComposer(onSend, "789937824869654528");
    fireEvent.change(screen.getByLabelText("PPV price"), { target: { value: "1" } });
    fireEvent.change(ta, { target: { value: "pay me" } });
    fireEvent.keyDown(ta, { key: "Enter" });
    expect(onSend).toHaveBeenCalledTimes(1);
  });
});
