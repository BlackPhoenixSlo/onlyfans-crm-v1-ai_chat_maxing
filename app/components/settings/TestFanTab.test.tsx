import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { focusManager } from "@tanstack/react-query";

vi.mock("@/hooks/useAccounts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useAccounts")>()),
  useActiveAccounts: () => ACCOUNTS,
}));

import ReadyMadePanel from "@/components/automations/ReadyMadePanel";
import { MessageList } from "@/components/chat/MessageList";
import TestFanTab from "@/components/settings/TestFanTab";
import type { TestFanClassifier, TestFanMessage, TestFanState } from "@/hooks/useTestFan";
import { renderWithProviders } from "@/test-utils";

const ACCOUNTS = [
  { id: "acct_a", nickname: "Account A", has_session: true },
  { id: "acct_b", nickname: "Account B", has_session: true },
];

class IOStub {
  constructor(private cb: IntersectionObserverCallback) {}
  observe() {
    this.cb([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
  }
  unobserve() {}
  disconnect() {}
  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
}

function makeState(over: Partial<TestFanState> = {}): TestFanState {
  return {
    account_id: "acct_a", exists: false, needs_start_over: false,
    engine: "account", engine_active: "script_chatter", engines: [],
    clock: { offset_s: 0, now: "2027-01-01T10:00:00Z" }, seeded_at: null,
    pending: [], messages: [], outbox: [], leaks: [], last_action: null, arrived: [],
    spend: { used_cents: 0, cap_cents: 50, capped: false },
    ...over,
  };
}

function makeMessage(over: Partial<TestFanMessage> = {}): TestFanMessage {
  return {
    id: 101, direction: "in", text: "synthetic fan line", price_cents: 0, tip_cents: 0, tip_text: "",
    is_paid: false, is_unsent: false, media: [], created_at: "2027-01-01T10:00:00Z",
    automation_kind: null, why: null, ...over,
  };
}

function makeAnswer(over: Partial<TestFanMessage> = {}): TestFanMessage {
  return makeMessage({
    id: 102, direction: "out", text: "synthetic answer", automation_kind: "script_chatter",
    why: {
      automation: "script_chatter", action: "made_up_step", action_text: "Synthetic step words", reason: "Synthetic reason sentence.",
      price_cents: 0, floor_cents: null, classifier: null,
    },
    ...over,
  });
}

const lastAction = (outcome: string, over: Partial<NonNullable<TestFanState["last_action"]>> = {}) =>
  ({ outcome, reason: null, error: null, duration_ms: 10, startup_ms: 5, ...over });

let sentId: string;
/** "mine" in a state stands for the id of the newest action which was sent. */
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body)?.replaceAll('"mine"', JSON.stringify(sentId)), { status });

let states: Record<string, TestFanState>;
let onPost: (path: string, body: Record<string, unknown>) => Response | Promise<Response>;
let requests: Array<{ method: string; url: string; body: Record<string, unknown> | null }>;

const posts = () => requests.filter((r) => r.method === "POST");
const input = () => screen.getByLabelText<HTMLTextAreaElement>("Your message as the fan");
const sendButton = () => screen.getByRole("button", { name: "Send as the fan" });
const thread = () => within(screen.getByRole("region", { name: "Test chat" }));

/** The chat's own switch. Only a mounted list notices the change. */
function switchTranslate(on: boolean) {
  window.localStorage.setItem("chatterly:translate-en", on ? "1" : "0");
  act(() => void window.dispatchEvent(new StorageEvent("storage")));
}

beforeEach(() => {
  states = { acct_a: makeState() };
  onPost = () => reply({ detail: "unexpected" }, 500);
  requests = [];
  sentId = "none";
  vi.stubGlobal("IntersectionObserver", IOStub);
  vi.stubGlobal("fetch", vi.fn(async (raw: string, init?: RequestInit) => {
    const url = String(raw);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    requests.push({ method, url, body });
    if (body?.action_id) sentId = body.action_id;
    const { pathname, searchParams } = new URL(url, "http://localhost");
    if (pathname === "/admin/test-fan/state") return reply(states[searchParams.get("account_id") ?? ""]);
    if (pathname.startsWith("/admin/test-fan/") && method === "POST") return onPost(pathname, body);
    if (pathname === "/admin/automation-rules") return reply({ rules: [] });
    if (pathname === "/admin/stats/automation-runs") return reply({ runs: [] });
    return reply({});
  }));
  URL.createObjectURL = () => "blob:test";
  URL.revokeObjectURL = () => {};
  Element.prototype.scrollIntoView = () => {};
});

afterEach(() => {
  switchTranslate(false);
  cleanup();
  window.sessionStorage.clear();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

async function open(state: TestFanState) {
  states.acct_a = state;
  const utils = renderWithProviders(<TestFanTab accountId="acct_a" />);
  await waitFor(() => expect(input()).not.toHaveAttribute("readonly"));
  return utils;
}

async function write(text: string) {
  const user = userEvent.setup();
  await user.type(input(), text);
  await user.click(sendButton());
}

describe("TestFanTab chat", () => {
  it("shows the empty state, and sends nothing for an empty message", async () => {
    await open(makeState());
    expect(thread().getByText(/No messages yet/)).toBeInTheDocument();
    expect(sendButton()).toBeDisabled();
    expect(screen.getByRole("button", { name: "Start over" })).toBeDisabled();
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(posts()).toEqual([]);
  });

  it("shows the message as pending at once, then the answer, and keeps the focus", async () => {
    await open(makeState());
    let finish!: (r: Response) => void;
    onPost = () => new Promise((resolve) => { finish = resolve; });
    await write("synthetic fan line");

    expect(await thread().findByText("synthetic fan line")).toBeInTheDocument();
    expect(thread().getByText("sending…")).toBeInTheDocument();
    expect(input()).toHaveAttribute("readonly");
    expect(input()).toHaveValue("");
    expect(input()).toHaveFocus();
    expect(screen.getByText(/The automation is answering/)).toBeInTheDocument();
    fireEvent.keyDown(input(), { key: "Enter" });

    await act(async () => finish(reply(makeState({
      exists: true, messages: [makeMessage(), makeAnswer()], last_action: lastAction("sent"),
    }))));
    expect(await thread().findByText("synthetic answer")).toBeInTheDocument();
    expect(thread().queryByText("sending…")).toBeNull();
    expect(thread().getAllByText("synthetic fan line")).toHaveLength(1);
    expect(thread().getByText("Sent by Script Chatter")).toBeInTheDocument();
    expect(screen.getByText("New answer: synthetic answer")).toHaveAttribute("aria-live", "polite");
    expect(input()).not.toHaveAttribute("readonly");
    expect(input()).toHaveValue("");
    expect(input()).toHaveFocus();
    expect(posts()).toHaveLength(1);
    expect(posts()[0]).toMatchObject({
      url: "/admin/test-fan/message", body: { account_id: "acct_a", text: "synthetic fan line" },
    });
  });

  it("shows why nobody answered, from the last action and not from an older row", async () => {
    await open(makeState());
    onPost = () => reply(makeState({
      exists: true, messages: [makeMessage()],
      last_action: lastAction("no_reply", { reason: "made up reason code" }),
    }));
    await write("synthetic fan line");
    expect(await screen.findByText("made up reason code")).toBeInTheDocument();
    expect(screen.getByText("No reply:")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(input()).toHaveValue("");
  });

  it.each([
    [500, "Synthetic server sentence."],
    [409, "Synthetic busy sentence."],
  ])("keeps the text on a %i, shows the sentence, and repeats only on request", async (status, detail) => {
    await open(makeState());
    onPost = () => reply({ detail }, status);
    await write("synthetic fan line");
    expect(await screen.findByText(detail)).toBeInTheDocument();
    expect(input()).toHaveValue("synthetic fan line");
    expect(posts()).toHaveLength(1);

    onPost = () => reply(makeState({ exists: true, messages: [makeMessage(), makeAnswer()] }));
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await thread().findByText("synthetic answer")).toBeInTheDocument();
    expect(posts()).toHaveLength(2);
    expect(screen.queryByText(detail)).toBeNull();
    expect(input()).toHaveValue("");
  });

  it("never shows a raw page or code when the answer did not come from the server", async () => {
    await open(makeState());
    onPost = () => new Response("<html>Bad gateway</html>", { status: 502 });
    await write("synthetic fan line");
    expect(await screen.findByText(/No answer came back/)).toBeInTheDocument();
    expect(screen.queryByText(/502|gateway/i)).toBeNull();
    expect(input()).toHaveValue("synthetic fan line");
  });

  it("shows what was typed between < and > in both kinds of bubble, and removes tags from an answer", async () => {
    await open(makeState());
    let finish!: (r: Response) => void;
    onPost = () => new Promise((resolve) => { finish = resolve; });
    await write("a <b> & c");
    expect(await thread().findByText("a <b> & c")).toBeInTheDocument();
    await act(async () => finish(reply(makeState({
      exists: true, messages: [makeMessage({ text: "a <b> & c" }), makeAnswer({ text: "<p>synthetic answer</p>" })],
    }))));
    expect(await thread().findByText("synthetic answer")).toBeInTheDocument();
    expect(thread().getByText("a <b> & c")).toBeInTheDocument();
  });

  it("offers to load again when the chat cannot be read", async () => {
    states.acct_a = undefined as unknown as TestFanState;
    vi.mocked(fetch).mockResolvedValueOnce(reply({ detail: "Synthetic load sentence." }, 404));
    renderWithProviders(<TestFanTab accountId="acct_a" />);
    expect(await screen.findByText("Synthetic load sentence.")).toBeInTheDocument();
    states.acct_a = makeState({ messages: [makeMessage()] });
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await thread().findByText("synthetic fan line")).toBeInTheDocument();
  });

  it("shows price and paid state, a tip with its words, and a message taken back", async () => {
    await open(makeState({
      exists: true,
      messages: [
        makeAnswer({ id: 1, text: "locked line", price_cents: 1250 }),
        makeAnswer({ id: 2, text: "paid line", price_cents: 900, is_paid: true }),
        makeMessage({ id: 3, text: "synthetic tip sentence ", tip_cents: 1550, tip_text: "tip words" }),
        makeAnswer({ id: 4, text: "old line", is_unsent: true }),
      ],
    }));
    const chat = thread();
    expect(chat.getByText("$12.50").parentElement).toHaveTextContent("locked");
    expect(chat.getByText("$9.00").parentElement).toHaveTextContent("unlocked");
    expect(chat.getByText(/synthetic tip sentence/)).toHaveTextContent("tip words");
    expect(chat.getByText("Sent by Script Chatter, then taken back")).toBeInTheDocument();
  });

  it("marks a picture red with its price until it is unlocked, then as bought", async () => {
    const media = [{ id: 9, kind: "photo", still: null }];
    await open(makeState({
      exists: true,
      messages: [
        makeAnswer({ id: 1, text: "locked", price_cents: 1250, media }),
        makeAnswer({ id: 2, text: "paid", price_cents: 900, is_paid: true, media }),
      ],
    }));
    expect(thread().getAllByTitle(/^PPV-locked/).map((e) => e.textContent)).toEqual(["$12.50"]);
    expect(thread().getAllByTitle(/^BOUGHT/)).toHaveLength(1);
  });
});

const stored = (over: Partial<TestFanState> = {}) =>
  makeState({ exists: true, messages: [makeMessage()], arrived: ["mine"], ...over });
const ended = (outcome: string, over = {}) => ({ ...lastAction(outcome, over), action_id: "mine" });
const answered = () => stored({ messages: [makeMessage(), makeAnswer()], last_action: ended("sent") });
const tryAgain = () => screen.queryByRole("button", { name: "Try again" });

it("does not call the chat empty while a reloaded first message may still arrive", async () => {
  window.sessionStorage.setItem("chatterly:test-fan:acct_a", JSON.stringify({
    at: Date.now(),
    action: { type: "message", id: "synthetic-id", text: "synthetic first line" },
    before: { last_action: null, messages: [] },
  }));
  states.acct_a = makeState();
  renderWithProviders(<TestFanTab accountId="acct_a" />);
  expect(await screen.findByText(/Checking whether that worked/)).toBeInTheDocument();
  expect(thread().queryByText(/No messages yet/)).toBeNull();
});

describe("TestFanTab after a failed turn", () => {
  const failure = ended("error", { error: "Synthetic failure." });

  it.each([200, 500])("never sends a stored message again after a %i", async (status) => {
    await open(makeState());
    onPost = () => {
      states.acct_a = stored({ last_action: failure });
      return status === 200 ? reply(states.acct_a) : reply({ detail: "Synthetic failure." }, status);
    };
    await write("synthetic fan line");
    expect(await screen.findByText("Synthetic failure.")).toBeInTheDocument();
    expect(input()).toHaveValue("");

    onPost = () => reply(answered());
    await userEvent.click(tryAgain()!);
    expect(await thread().findByText("synthetic answer")).toBeInTheDocument();
    expect(posts().map((r) => [r.url, r.body])).toMatchObject([
      ["/admin/test-fan/message", { account_id: "acct_a", text: "synthetic fan line" }],
      ["/admin/test-fan/run", { account_id: "acct_a", kind: "script_chatter" }],
    ]);
    expect(screen.queryByText("Synthetic failure.")).toBeNull();
    expect(tryAgain()).toBeNull();
  });

  it("offers nothing when the answer is there in spite of the error", async () => {
    await open(makeState());
    onPost = () => reply({ ...answered(), last_action: failure });
    await write("synthetic fan line");
    expect(await screen.findByText("Synthetic failure.")).toBeInTheDocument();
    expect(input()).toHaveValue("");
    expect(tryAgain()).toBeNull();
  });

  it("keeps the text on a 409 when the newer message is not this one", async () => {
    await open(makeState());
    onPost = () => {
      states.acct_a = stored({ messages: [makeMessage({ text: "line of another tab" })], arrived: [] });
      return reply({ detail: "Synthetic busy sentence." }, 409);
    };
    await write("synthetic fan line");
    expect(await screen.findByText("Synthetic busy sentence.")).toBeInTheDocument();
    expect(thread().getByText("line of another tab")).toBeInTheDocument();
    expect(input()).toHaveValue("synthetic fan line");
    await userEvent.click(tryAgain()!);
    expect(posts().map((r) => r.url)).toEqual(["/admin/test-fan/message", "/admin/test-fan/message"]);
  });

  it("does not send while nobody knows whether the message arrived", async () => {
    await open(makeState());
    onPost = () => {
      vi.mocked(fetch).mockRejectedValueOnce(new TypeError("offline"));
      return Promise.reject(new TypeError("offline"));
    };
    await write("synthetic fan line");
    expect(await screen.findByText(/it is not clear whether that worked/)).toBeInTheDocument();
    expect(input()).toHaveValue("synthetic fan line");
    expect(input()).toHaveAttribute("readonly");
    expect(sendButton()).toBeDisabled();

    states.acct_a = answered();
    await userEvent.click(tryAgain()!);
    expect(await thread().findByText("synthetic answer")).toBeInTheDocument();
    expect(input()).toHaveValue("");
    expect(posts()).toHaveLength(1);
  });
});

describe("TestFanTab waits for an answer that can still come", () => {
  const reads = () => requests.filter((r) => r.url.includes("/test-fan/state")).length;
  const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime("2027-01-01T10:00:01Z");
  });
  afterEach(() => {
    focusManager.setFocused(undefined);
    vi.useRealTimers();
  });

  /** The server's clock runs, unlike the one in `makeState`. */
  async function start(state: TestFanState) {
    states.acct_a = state;
    const inner = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (...args) => {
      const now = new Date().toISOString();
      for (const s of Object.values(states)) s.clock = { offset_s: 0, now };
      return inner(...args);
    });
    renderWithProviders(<TestFanTab accountId="acct_a" />);
    await pass(10);
  }

  async function loseConnection() {
    onPost = () => {
      states.acct_a = stored();
      return Promise.reject(new TypeError("offline"));
    };
    fireEvent.change(input(), { target: { value: "synthetic fan line" } });
    fireEvent.click(sendButton());
    await pass(10);
  }

  it("shows the answer after a lost connection, then stops reading", async () => {
    await start(makeState());
    await loseConnection();
    expect(screen.getByText(/The answer appears here when it is ready/)).toBeInTheDocument();
    expect(input()).toHaveValue("");
    expect(tryAgain()).toBeNull();

    states.acct_a = answered();
    await pass(5_010);
    expect(thread().getByText("synthetic answer")).toBeInTheDocument();
    expect(screen.getByText("New answer: synthetic answer")).toBeInTheDocument();
    expect(screen.queryByText(/connection was lost/)).toBeNull();
    const before = reads();
    await pass(60_000);
    expect(reads()).toBe(before);
    expect(posts()).toHaveLength(1);
  });

  it("does not store a message twice whose first try is still running", async () => {
    await start(makeState());
    onPost = () => Promise.reject(new TypeError("offline"));
    fireEvent.change(input(), { target: { value: "synthetic fan line" } });
    fireEvent.click(sendButton());
    await pass(10);
    onPost = () => reply({ detail: "Synthetic busy sentence." }, 409);
    fireEvent.click(tryAgain()!);
    await pass(10);
    expect(posts()).toHaveLength(2);
    expect(posts()[1].body).toEqual(posts()[0].body);
    expect(screen.getByText("Synthetic busy sentence.")).toBeInTheDocument();

    states.acct_a = stored();
    await pass(5_010);
    expect(screen.getByText(/but your message arrived/)).toBeInTheDocument();
    expect(input()).toHaveValue("");

    states.acct_a = answered();
    await pass(5_010);
    expect(thread().getByText("synthetic answer")).toBeInTheDocument();
    expect(input()).toHaveValue("");
    expect(tryAgain()).toBeNull();
    expect(posts()).toHaveLength(2);
  });

  it("sends the same words under the same id until they arrived, and other words as a new message", async () => {
    await start(makeState());
    onPost = () => Promise.reject(new TypeError("offline"));
    const ids = () => posts().map((r) => (r.body as { action_id: string }).action_id);
    fireEvent.change(input(), { target: { value: "synthetic fan line" } });
    for (let tries = 0; tries < 2; tries += 1) {
      fireEvent.click(sendButton());
      await pass(10);
    }
    fireEvent.change(input(), { target: { value: "synthetic other line" } });
    fireEvent.click(sendButton());
    await pass(10);
    onPost = () => reply(answered());
    fireEvent.click(sendButton());
    await pass(10);
    fireEvent.change(input(), { target: { value: "synthetic other line" } });
    fireEvent.click(sendButton());
    await pass(10);
    const [first, second, other, otherAgain, later] = ids();
    expect(first).toMatch(/^[\w-]{8,64}$/);
    expect([second, otherAgain]).toEqual([first, other]);
    expect(new Set([first, other, later]).size).toBe(3);
  });

  it("gives the text back when the first try of a message never arrived", async () => {
    await start(makeState());
    onPost = () => Promise.reject(new TypeError("offline"));
    fireEvent.change(input(), { target: { value: "synthetic fan line" } });
    fireEvent.click(sendButton());
    await pass(10);
    onPost = () => reply({ detail: "Synthetic busy sentence." }, 409);
    fireEvent.click(tryAgain()!);
    await pass(10);
    states.acct_a = stored({
      messages: [makeMessage({ text: "line of another tab" })], arrived: ["theirs"],
      last_action: { ...lastAction("no_reply", { reason: "Synthetic reason." }), action_id: "theirs" },
    });
    await pass(5_010);
    expect(input()).toHaveValue("synthetic fan line");
    expect(sendButton()).toBeEnabled();
  });

  it("follows the state when the lost turn ended without an answer", async () => {
    await start(makeState());
    await loseConnection();
    states.acct_a = stored({ last_action: ended("no_reply", { reason: "Synthetic reason." }) });
    await pass(5_010);
    expect(screen.getByText("Synthetic reason.")).toBeInTheDocument();
    expect(screen.queryByText(/connection was lost/)).toBeNull();
  });

  it("gives up after 210 s and offers to run the automation", async () => {
    await start(makeState());
    await loseConnection();
    await pass(200_000);
    expect(tryAgain()).toBeNull();
    await pass(20_000);
    expect(screen.getByText(/no answer came back/)).toBeInTheDocument();
    const before = reads();
    await pass(600_000);
    expect(reads()).toBe(before);
    onPost = () => reply(answered());
    fireEvent.click(tryAgain()!);
    await pass(10);
    expect(posts().at(-1)?.url).toBe("/admin/test-fan/run");
  });

  it("finds the answer after a reload in the middle of a turn, and not while hidden", async () => {
    await start(stored());
    expect(reads()).toBe(1);
    act(() => focusManager.setFocused(false));
    await pass(30_000);
    expect(reads()).toBe(1);
    states.acct_a = answered();
    act(() => focusManager.setFocused(true));
    await pass(10);
    expect(thread().getByText("synthetic answer")).toBeInTheDocument();
  });

  it("does not wait for the answer to an old message", async () => {
    vi.setSystemTime("2027-01-01T10:03:00Z");
    await start(stored());
    await pass(40_000);
    const before = reads();
    expect(before).toBeGreaterThan(3);
    await pass(600_000);
    expect(reads()).toBe(before);
  });

  it("does not read while an own action runs", async () => {
    await start(stored());
    onPost = () => new Promise(() => {});
    fireEvent.change(input(), { target: { value: "synthetic second line" } });
    fireEvent.click(sendButton());
    await pass(10);
    const before = reads();
    await pass(60_000);
    expect(reads()).toBe(before);
  });
});

describe("TestFanTab why", () => {
  const classifier: TestFanClassifier = {
    cutoffs: { made_up_question: 0.5, other_question: 0.7, refused_question: 0.75 },
    inbound_scores: { made_up_question: 0.91, made_up_choice: "some_choice" },
    money_labels: { "2000": "made_up_amount" },
    outbound_scores: { other_question: 0.12 },
    attempts: [
      { scores: { refused_question: 0.83 }, blocked: true, rule: "jev_outbound:refused_question", rule_text: "synthetic rule words" },
      { scores: { other_question: 0.12 }, blocked: false, rule: null, rule_text: null },
    ],
    blocked: true, block_rule: "jev_outbound:refused_question", block_rule_text: "synthetic rule words", logged_ids: ["logged_question"],
    unavailable: { inbound: null, photo: null, outbound: null },
  };
  const withWhy = (over: Partial<NonNullable<TestFanMessage["why"]>>) => makeState({
    exists: true,
    messages: [makeMessage(), makeAnswer({ why: { ...makeAnswer().why!, ...over } })],
  });

  it("opens and closes, with automation, step, reason, price and lowest price", async () => {
    await open(withWhy({ price_cents: 1200, floor_cents: 700 }));
    const list = within(screen.getByRole("region", { name: "Why each answer was sent" }));
    const toggle = list.getByRole("button", { name: /Why\?/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(list.queryByText("Synthetic reason sentence.")).toBeNull();

    await userEvent.click(toggle);
    expect(list.getByText("Synthetic reason sentence.")).toBeInTheDocument();
    expect(list.getByText(/^Script Chatter,/)).toBeInTheDocument();
    expect(list.getByText("Step: Synthetic step words")).toBeInTheDocument();
    expect(list.getByText("Price: $12.00, lowest allowed $7.00")).toBeInTheDocument();
    expect(list.queryByRole("button", { name: "Classifier" })).toBeNull();

    await userEvent.click(list.getByRole("button", { name: "Show in chat" }));
    const bubble = document.querySelector('[data-msg-id="102"]')!;
    expect(bubble.closest(".ring-2")).not.toBeNull();

    const jumps = vi.spyOn(bubble, "scrollIntoView");
    await userEvent.click(list.getByRole("button", { name: "Show in chat" }));
    expect(jumps).toHaveBeenCalledTimes(1);

    await userEvent.click(toggle);
    expect(list.queryByText("Synthetic reason sentence.")).toBeNull();
  });

  it("shows scores with cut-offs, a refused first draft and what was only noted", async () => {
    await open(withWhy({ classifier }));
    await userEvent.click(screen.getByRole("button", { name: /Why\?/ }));
    expect(screen.queryByText(/First draft refused/)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Classifier" }));
    expect(screen.getByText("made up question").parentElement).toHaveTextContent("0.91 (cut-off 0.50)");
    expect(screen.getByText("made up choice").parentElement).toHaveTextContent("some choice");
    expect(screen.getByText("other question").parentElement).toHaveTextContent("0.12 (cut-off 0.70)");
    expect(screen.getByText("$20.00: made up amount")).toBeInTheDocument();
    expect(screen.getByText("First draft refused: synthetic rule words")).toBeInTheDocument();
    expect(screen.getByText("Scores of the first draft").parentElement).toHaveTextContent("refused question0.83 (cut-off 0.75)");
    expect(document.body.textContent).not.toMatch(/jev|made_up_step/i);
    expect(screen.queryByText(/Second draft/)).toBeNull();
    expect(screen.getByText("Noted, not blocked: logged question")).toBeInTheDocument();
    expect(screen.queryByText(/did not answer/)).toBeNull();
  });

  it("says when the classifier did not answer, also with nothing else stored", async () => {
    await open(withWhy({
      classifier: {
        cutoffs: null, inbound_scores: null, money_labels: null, outbound_scores: null, attempts: [],
        blocked: false, block_rule: null, block_rule_text: null, logged_ids: [],
        unavailable: { inbound: true, photo: null, outbound: 2 },
      },
    }));
    await userEvent.click(screen.getByRole("button", { name: /Why\?/ }));
    await userEvent.click(screen.getByRole("button", { name: "Classifier" }));
    expect(screen.getByText(/did not answer about the fan's message and the written answer/)).toBeInTheDocument();
  });
});

describe("TestFanTab notices", () => {
  it("shows a blocked leak in red with the server's sentence", async () => {
    await open(makeState({
      exists: true, leaks: [{ at: "2027-01-01T10:00:00Z", kind: "made_up_kind" }],
      outbox: [{
        id: "leak:0", at: "2027-01-01T10:00:00Z", automation: null, outcome: "leak", text: null, media: [],
        price_cents: 0, reason: "Synthetic leak sentence.", message_id: null, run_id: null, event: null,
        event_type: null,
      }],
    }));
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Synthetic leak sentence.");
    expect(alert.className).toContain("text-err");
  });

  it("locks the composer until the chat is started over", async () => {
    states.acct_a = makeState({
      exists: true, needs_start_over: true, messages: [makeMessage()],
      last_action: lastAction("needs_start_over", { error: "Synthetic stale sentence." }),
    });
    renderWithProviders(<TestFanTab accountId="acct_a" />);
    expect(await screen.findAllByText("Synthetic stale sentence.")).toHaveLength(1);
    expect(input()).toHaveAttribute("readonly");
    onPost = () => reply(makeState());
    await userEvent.click(screen.getAllByRole("button", { name: "Start over" })[1]);
    await userEvent.click(screen.getByRole("button", { name: "Yes, start over" }));
    await waitFor(() => expect(input()).not.toHaveAttribute("readonly"));
    expect(screen.queryByText("Synthetic stale sentence.")).toBeNull();
  });

  it("starts over only after the inline confirm", async () => {
    await open(makeState({ exists: true, messages: [makeMessage()] }));
    onPost = () => reply(makeState());
    await userEvent.click(screen.getByRole("button", { name: "Start over" }));
    expect(posts()).toEqual([]);
    await userEvent.click(screen.getByRole("button", { name: "Keep the chat" }));
    expect(posts()).toEqual([]);
    expect(screen.getByRole("button", { name: "Start over" })).toHaveFocus();

    await userEvent.click(screen.getByRole("button", { name: "Start over" }));
    await userEvent.click(screen.getByRole("button", { name: "Yes, start over" }));
    expect(await thread().findByText(/No messages yet/)).toBeInTheDocument();
    expect(posts()).toMatchObject([{ url: "/admin/test-fan/reset", body: { account_id: "acct_a" } }]);
  });

  it("asks again before it repeats a failed start over", async () => {
    await open(stored());
    onPost = () => reply({ detail: "Synthetic reset sentence." }, 503);
    await userEvent.click(screen.getByRole("button", { name: "Start over" }));
    await userEvent.click(screen.getByRole("button", { name: "Yes, start over" }));
    expect(await screen.findByText("Synthetic reset sentence.")).toBeInTheDocument();
    await userEvent.click(tryAgain()!);
    expect(posts()).toHaveLength(1);
    onPost = () => reply(makeState());
    await userEvent.click(screen.getByRole("button", { name: "Yes, start over" }));
    expect(await thread().findByText(/No messages yet/)).toBeInTheDocument();
    expect(posts()).toHaveLength(2);
    expect(screen.queryByText("Synthetic reset sentence.")).toBeNull();
  });
});

describe("TestFanTab makes no platform call", () => {
  it("with every kind of picture, the large view open and translate switched on", async () => {
    const still = "/admin/test-fan/still?account_id=acct_a&media_id=7";
    await open(makeState({
      exists: true,
      messages: [
        makeMessage(),
        makeAnswer({ id: 1, text: "free photo", media: [{ id: 7, kind: "photo", still }] }),
        makeAnswer({ id: 2, text: "paid video", price_cents: 900, media: [{ id: 7, kind: "video", still }] }),
        makeAnswer({ id: 3, text: "no still", media: [{ id: 8, kind: "video", still: null }] }),
        makeAnswer({ id: 4, text: "bought", price_cents: 900, is_paid: true, media: [{ id: 9, kind: "photo", still: null }] }),
      ],
    }));
    switchTranslate(true);
    await waitFor(() => expect(requests.filter((r) => r.url === still).length).toBeGreaterThan(0));
    const placeholders = () => requests.filter((r) => r.url.startsWith("data:")).map((r) => decodeURIComponent(r.url));
    await waitFor(() => expect(placeholders().some((u) => u.includes(">Video<"))).toBe(true));
    expect(placeholders().some((u) => u.includes(">Photo<"))).toBe(true);

    await userEvent.click(thread().getAllByRole("link")[0]);
    expect(within(await screen.findByRole("dialog")).getByRole("button", { name: "Close image" })).toBeInTheDocument();
    expect(screen.getByRole("dialog").querySelector("img")).toHaveAttribute("src", still);

    const outside = requests.filter((r) => !r.url.startsWith("/admin/test-fan/") && !r.url.startsWith("data:"));
    expect(outside).toEqual([]);

    renderWithProviders(
      <MessageList
        messages={[{ id: 1, text: "control line", fromUser: { id: 2 }, createdAt: "2027-01-01T10:00:00Z", media: [] }]}
        ownerUserId={1} accountId={null} isLoading={false} isError={false}
        hasOlder={false} loadingOlder={false} onLoadOlder={() => {}} onRetry={() => {}}
      />,
    );
    await waitFor(() => expect(requests.some((r) => r.url.startsWith("/admin/translate"))).toBe(true));
  });
});

describe("Test fan in the automations panel", () => {
  it("opens from the deep link and never mixes two accounts", async () => {
    states = {
      acct_a: makeState({ exists: true, messages: [makeMessage({ text: "line of account a" })] }),
      acct_b: makeState({
        account_id: "acct_b", exists: true, messages: [makeMessage({ text: "line of account b" })],
      }),
    };
    window.history.replaceState(null, "", "/automations?ready=test_fan");
    const user = userEvent.setup();
    renderWithProviders(<ReadyMadePanel />);
    expect(await screen.findByText("line of account a")).toBeInTheDocument();

    let finish!: (r: Response) => void;
    onPost = () => new Promise((resolve) => { finish = resolve; });
    await user.type(input(), "sent to a");
    await user.click(sendButton());
    await waitFor(() => expect(posts()).toHaveLength(1));

    await user.click(screen.getByRole("button", { name: "Account B" }));
    expect(await screen.findByText("line of account b")).toBeInTheDocument();
    expect(screen.queryByText("line of account a")).toBeNull();
    expect(screen.queryByText("sent to a")).toBeNull();
    expect(input()).not.toHaveAttribute("readonly");

    await user.click(screen.getByRole("button", { name: "Account A" }));
    expect(await thread().findByText("sent to a")).toBeInTheDocument();
    expect(input()).toHaveAttribute("readonly");

    await user.click(screen.getByRole("button", { name: "Account B" }));
    states.acct_a = makeState({
      exists: true, messages: [makeMessage({ text: "sent to a" }), makeAnswer({ text: "answer for a" })],
    });
    await act(async () => finish(reply(states.acct_a)));
    expect(screen.queryByText("answer for a")).toBeNull();
    expect(screen.getByText("line of account b")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Account A" }));
    expect(await thread().findByText("answer for a")).toBeInTheDocument();
    expect(posts()[0].body).toMatchObject({ account_id: "acct_a" });
  });
});
