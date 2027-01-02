import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@/lib/relay", () => ({
  relay: {
    get: vi.fn().mockResolvedValue({ list: [], items: [] }),
    post: vi.fn().mockResolvedValue({}),
    delete: vi.fn(),
  },
  describeLoadError: () => "e",
}));
vi.mock("@/hooks/useSavedReplies", () => ({ useSavedReplies: () => ({ data: undefined }) }));

import { Composer, type ComposerApi } from "./Composer";

afterEach(cleanup);

const tpl = (o: object) =>
  ({
    source: "local",
    text: "t",
    displayText: "t",
    mediaCount: 0,
    price: 0,
    lockedText: false,
    isWelcome: false,
    media: [],
    previews: [],
    taggedUsers: [],
    ...o,
  }) as never;

function mk(p: Record<string, unknown>) {
  const qc = new QueryClient();
  const api = { current: null as ComposerApi | null };
  const ui = (x: Record<string, unknown>) => (
    <QueryClientProvider client={qc}>
      <Composer accountId="1" fanId={2} composerApiRef={api} onSend={vi.fn()} {...x} />
    </QueryClientProvider>
  );
  const r = render(ui(p));
  return { api, set: (x: Record<string, unknown>) => r.rerender(ui({ ...p, ...x })) };
}

const btn = () => screen.getByRole("button", { name: /^(Send|Schedule)$/ }) as HTMLButtonElement;
const ta = () => screen.getByPlaceholderText("Type a message…");

it("canSend flip after typing blocks button, Enter, menu; back enables", () => {
  const onSend = vi.fn();
  const m = mk({ onSend });
  fireEvent.change(ta(), { target: { value: "x" } });
  expect(btn().disabled).toBe(false);
  m.set({ canSend: false });
  expect(btn().disabled).toBe(true);
  fireEvent.click(btn());
  fireEvent.keyDown(ta(), { key: "Enter" });
  expect(onSend).not.toBeCalled();
  m.set({ canSend: true });
  expect(btn().disabled).toBe(false);
  m.set({ disabled: true });
  expect(btn().disabled).toBe(true);
});

it("swapped onSend (new quote/fan) after typing is the one used by click, Enter and delay", () => {
  const a = vi.fn();
  const b = vi.fn();
  const m = mk({ onSend: a });
  fireEvent.change(ta(), { target: { value: "x" } });
  m.set({ onSend: b, fanId: 3 });
  fireEvent.click(btn());
  fireEvent.change(ta(), { target: { value: "y" } });
  fireEvent.click(screen.getByTitle("Send in N minutes"));
  m.set({ onSend: a });
  fireEvent.click(screen.getByText("+5 min"));
  expect(b).toHaveBeenCalledTimes(1);
  expect(a).toHaveBeenCalledTimes(1);
  expect(a.mock.calls[0][0].text).toBe("y");
  expect(a.mock.calls[0][0].scheduledAt).toBeTruthy();
});

it("template swaps: price/media/previews latest", () => {
  const s = vi.fn();
  const m = mk({ onSend: s });
  act(() => m.api.current!.applyTemplate(tpl({ price: 15, media: [{ id: 7, type: "photo" }], previews: [7] })));
  act(() => m.api.current!.applyTemplate(tpl({ text: "", price: 9, media: [{ id: 8, type: "photo" }] })));
  expect(btn().disabled).toBe(false);
  fireEvent.click(btn());
  fireEvent.click(btn());
  expect(s).toHaveBeenCalledTimes(1);
  expect(s.mock.calls[0][0]).toMatchObject({ text: "", price: 9, attached: [{ id: 8 }] });
  expect(s.mock.calls[0][0].previews).toBeUndefined();
  expect(btn().disabled).toBe(true);
});

it("a Fansly teaser goes out unlocked by its exact string id", () => {
  const s = vi.fn();
  const m = mk({ onSend: s });
  const id = "951404711209099264";
  act(() => m.api.current!.applyTemplate(tpl({ price: 15, previews: [1] as never,
    media: [{ id, type: "photo" }, { id: "951404711209099265", type: "photo" }] as never })));
  fireEvent.click(btn());
  expect(s.mock.calls[0][0].previews).toEqual([id]);
});

it("Enter closes the open delay menu", () => {
  mk({});
  fireEvent.change(ta(), { target: { value: "x" } });
  fireEvent.click(screen.getByTitle("Send in N minutes"));
  expect(screen.queryByText("Schedule send")).toBeTruthy();
  fireEvent.keyDown(ta(), { key: "Enter" });
  expect(screen.queryByText("Schedule send")).toBeNull();
});
