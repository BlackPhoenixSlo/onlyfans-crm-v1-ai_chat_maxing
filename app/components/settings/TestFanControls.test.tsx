import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { onlineManager } from "@tanstack/react-query";

vi.mock("@/hooks/useAccounts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useAccounts")>()),
  useActiveAccounts: () => [
    { id: "acct_a", nickname: "Account A", has_session: true },
    { id: "acct_b", nickname: "Account B", has_session: true },
  ],
}));
// The real tab needs its whole settings payload. Only the link is under test here.
vi.mock("@/hooks/useScriptChatter", async (importOriginal) => {
  const mutation = { mutate: () => {}, isPending: false, isError: false, isSuccess: false };
  return {
    ...(await importOriginal<typeof import("@/hooks/useScriptChatter")>()),
    useScriptChatterConfig: () => ({ data: SCRIPT_CONFIG, isError: false, isLoading: false }),
    useScriptSequences: () => ({ data: { sequences: [] } }),
    useScriptChatterMonitor: () => ({ data: undefined, refetch: () => {} }),
    useSaveScriptChatterConfig: () => mutation,
    useSwitchReplyOwner: () => mutation,
    useDraftScriptFromVault: () => mutation,
    usePublishScriptSequence: () => mutation,
    useRebuildScriptFromVault: () => mutation,
    useArchiveScriptSequence: () => mutation,
    useSimulateScriptTurn: () => mutation,
    usePauseScriptFan: () => mutation,
    useResumeScriptFan: () => mutation,
    useSettleP15Bonus: () => mutation,
  };
});
vi.mock("@/components/settings/ScriptChatterMonitorCard", () => ({ default: () => null }));
vi.mock("@/components/settings/ScriptChatterSequenceCard", () => ({
  default: () => null, thinVaultText: () => "",
}));

import ReadyMadePanel from "@/components/automations/ReadyMadePanel";
import TestFanTab from "@/components/settings/TestFanTab";
import type { TestFanEngine, TestFanMessage, TestFanState } from "@/hooks/useTestFan";
import { renderWithProviders } from "@/test-utils";

const SCRIPT_CONFIG = vi.hoisted(() => ({
  account_id: "acct_b", reply_owner: "legacy", effective_owner: "legacy", reply_epoch: 1, rule_enabled: false,
  config: { split_ratio: 0.5, experiment_id: "default", custom_captions: {}, p15_entry_price_cents: 1000 },
  defaults: {}, cb_monitor: { rate_30d: 0, rate_60d: 0, threshold_rate: 0.02, min_gross_cents: 10000 },
}));

class IOStub {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}

const ENGINES: TestFanEngine[] = [
  { key: "account", label: "As the account is set", live: false, enabled: true, reason: null },
  { key: "script_chatter", label: "Script Chatter", live: false, enabled: false, reason: "Synthetic engine sentence." },
  { key: "ai_chatter", label: "AI Chatter", live: true, enabled: true, reason: null },
];

function makeMessage(over: Partial<TestFanMessage> = {}): TestFanMessage {
  return {
    id: 101, direction: "in", text: "synthetic fan line", price_cents: 0, tip_cents: 0, tip_text: "",
    is_paid: false, is_unsent: false, media: [], created_at: "2027-01-01T10:00:00Z",
    automation_kind: null, why: null, ...over,
  };
}

const offer = (over: Partial<TestFanMessage> = {}) =>
  makeMessage({ id: 102, direction: "out", text: "synthetic offer", price_cents: 1250, ...over });
const tip = (over: Partial<TestFanMessage> = {}) =>
  makeMessage({ id: 103, text: "synthetic tip line", tip_cents: 1550, tip_text: "synthetic note", ...over });
const answer = () => makeMessage({ id: 104, direction: "out", text: "synthetic answer" });

const lastAction = (outcome: string, over: Partial<NonNullable<TestFanState["last_action"]>> = {}) =>
  ({ outcome, reason: null, error: null, duration_ms: 10, startup_ms: 5, ...over });

function makeState(over: Partial<TestFanState> = {}): TestFanState {
  return {
    account_id: "acct_a", exists: true, needs_start_over: false,
    engine: "account", engine_active: "ai_chatter", engines: ENGINES,
    clock: { offset_s: 0, now: "2027-01-01T10:00:00Z" }, seeded_at: "2027-01-01T09:00:00Z",
    pending: [], messages: [makeMessage(), offer()], outbox: [], leaks: [], last_action: lastAction("sent"), arrived: [],
    spend: { used_cents: 0, cap_cents: 50, capped: false },
    ...over,
  };
}

/** "mine" in a state stands for the id of the newest action which was sent. */
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body).replaceAll('"mine"', JSON.stringify(ids.at(-1) ?? "none")), { status });

let server: TestFanState;
let canRead: boolean;
let onPost: (init: RequestInit) => Response | Promise<Response>;
let posts: Array<[string, Record<string, unknown>]>;
let ids: string[];
let reads: string[];

const controls = () => within(screen.getByRole("region", { name: "Test controls" }));
const button = (name: string | RegExp) => controls().getByRole<HTMLButtonElement>("button", { name });
const unlock = () => button(/^Unlock for/);
const tryAgain = () => screen.queryByRole("button", { name: "Try again" });
const amount = () => controls().getByLabelText<HTMLInputElement>("Tip in $");
const note = () => controls().getByLabelText<HTMLInputElement>("Note (optional)");

beforeEach(() => {
  posts = [];
  ids = [];
  reads = [];
  server = makeState();
  canRead = true;
  onPost = () => reply(server);
  vi.stubGlobal("IntersectionObserver", IOStub);
  vi.stubGlobal("fetch", vi.fn(async (raw: string, init?: RequestInit) => {
    const { pathname, searchParams } = new URL(String(raw), "http://localhost");
    if (pathname === "/admin/test-fan/state") {
      reads.push(searchParams.get("account_id") ?? "");
      if (!canRead) throw new TypeError("offline");
      return reply(server);
    }
    if (pathname.startsWith("/admin/test-fan/") && init?.method === "POST") {
      const { action_id, ...body } = JSON.parse(String(init.body));
      ids.push(action_id);
      posts.push([pathname.replace("/admin/test-fan", ""), body]);
      return onPost(init);
    }
    if (pathname === "/admin/automation-rules") return reply({ rules: [] });
    if (pathname === "/admin/stats/automation-runs") return reply({ runs: [] });
    return reply({});
  }));
  Element.prototype.scrollIntoView = () => {};
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.sessionStorage.clear();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

async function open(state: TestFanState = makeState()) {
  server = state;
  renderWithProviders(<TestFanTab accountId="acct_a" />);
  await screen.findByRole("region", { name: "Test controls" });
}

function fillTip(dollars: string, words = "") {
  fireEvent.change(amount(), { target: { value: dollars } });
  fireEvent.change(note(), { target: { value: words } });
}

describe("TestFanControls requests", () => {
  it.each<[string, string, Record<string, unknown>]>([
    ["Script Chatter", "/engine", { engine: "script_chatter" }],
    ["Run Script Chatter now", "/run", { kind: "script_chatter" }],
    ["Run AI Chatter now", "/run", { kind: "ai_chatter" }],
    ["Unlock for $12.50: synthetic offer", "/event", { type: "unlock", message_id: 102, seeded_at: "2027-01-01T09:00:00Z" }],
    ["+2 min", "/skip-time", { seconds: 120 }],
    ["+15 min", "/skip-time", { seconds: 900 }],
    ["+1 h", "/skip-time", { seconds: 3600 }],
    ["+5 h", "/skip-time", { seconds: 18000 }],
  ])("%s sends one request, also on a double click", async (name, path, body) => {
    await open();
    const target = button(name);
    act(() => {
      target.click();
      target.click();
    });
    await waitFor(() => expect(target).toBeEnabled());
    expect(posts).toEqual([[path, { account_id: "acct_a", ...body }]]);
  });

  it("sends nothing for the engine which is already chosen", async () => {
    await open();
    await userEvent.click(button("As the account is set (AI Chatter)"));
    expect(posts).toEqual([]);
  });

  it("sends a tip with its words once and empties the form when it arrived", async () => {
    await open();
    fillTip("15,50", " synthetic note ");
    onPost = () => reply(makeState({ messages: [makeMessage(), offer(), tip(), answer()] }));
    const send = button("Send a $15.50 tip");
    act(() => {
      send.click();
      send.click();
    });
    await waitFor(() => expect(amount()).toHaveValue(""));
    expect(note()).toHaveValue("");
    expect(posts).toEqual([["/event", { account_id: "acct_a", type: "tip", amount_cents: 1550, text: "synthetic note" }]]);
  });

  it.each(["", "abc", "1,000", "-5", "5.555", "0x10"])("does not send %j as an amount", async (typed) => {
    await open();
    fillTip(typed);
    expect(button("Send a tip")).toBeDisabled();
    fireEvent.submit(amount().closest("form")!);
    expect(posts).toEqual([]);
    expect(screen.queryAllByText("Use a number like 1000 or 10.50.")).toHaveLength(typed ? 1 : 0);
  });

  it("scrolls to the reason of a failed change of the engine, and stays after one which worked", async () => {
    await open();
    const scroll = vi.spyOn(screen.getByRole("region", { name: "Test chat" }), "scrollIntoView");
    await userEvent.click(button("Script Chatter"));
    await waitFor(() => expect(button("Script Chatter")).toBeEnabled());
    expect(scroll).not.toHaveBeenCalled();
    onPost = () => reply({ detail: "Synthetic failure." }, 409);
    await userEvent.click(button("Script Chatter"));
    expect(await screen.findByText("Synthetic failure.")).toBeInTheDocument();
    expect(scroll).toHaveBeenCalledTimes(1);
  });

  it("keeps a refused tip in the form, with the server's sentence and no repeat button", async () => {
    await open();
    fillTip("5000", "synthetic note");
    onPost = () => reply({ detail: "Synthetic amount sentence." }, 422);
    await userEvent.click(button("Send a $5,000 tip"));
    expect(await screen.findByText("Synthetic amount sentence.")).toBeInTheDocument();
    expect(amount()).toHaveValue("5000");
    expect(tryAgain()).toBeNull();
  });

  it("disables everything while an action runs and keeps the typed message", async () => {
    await open();
    const composer = screen.getByLabelText("Your message as the fan");
    fireEvent.change(composer, { target: { value: "synthetic draft" } });
    let finish!: (r: Response) => void;
    onPost = () => new Promise((resolve) => { finish = resolve; });
    await userEvent.click(button("+1 h"));
    expect(await screen.findByText(/Skipping time/)).toBeInTheDocument();
    for (const element of controls().getAllByRole("button")) expect(element).toBeDisabled();
    for (const element of controls().getAllByRole("textbox")) expect(element).toBeDisabled();
    await act(async () => finish(reply(server)));
    await waitFor(() => expect(button("+1 h")).toBeEnabled());
    expect(composer).toHaveValue("synthetic draft");
  });
});

describe("TestFanControls shows", () => {
  it("the live engine, the chosen one and the server's sentence about it", async () => {
    await open(makeState({ engine: "script_chatter", engine_active: "script_chatter" }));
    expect(controls().getAllByText("live")).toHaveLength(1);
    expect(button("AI Chatter live")).toHaveAttribute("aria-pressed", "false");
    expect(button("Script Chatter")).toHaveAttribute("aria-pressed", "true");
    expect(controls().getByText("Synthetic engine sentence.")).toBeInTheDocument();
    expect(controls().getByText(/This changes the test only/)).toBeInTheDocument();
  });

  it("an unlock only for a paid message which is still locked", async () => {
    await open(makeState({
      messages: [
        makeMessage({ price_cents: 500 }),
        offer({ id: 1, text: "free", price_cents: 0 }),
        offer({ id: 2, text: "bought", is_paid: true }),
        offer({ id: 3, text: "taken back", is_unsent: true }),
        offer({ id: 4, text: "locked" }),
      ],
    }));
    expect(controls().getAllByRole("button", { name: /^Unlock/ }).map((b) => b.getAttribute("aria-label")))
      .toEqual(["Unlock for $12.50: locked"]);
  });

  it.each([
    [0, "As the account is set"],
    [2, "As the account is set"],
  ])("no name for the account's own choice when %i engines are live", async (count, name) => {
    await open(makeState({
      engines: ENGINES.map((engine) => ({ ...engine, live: count === 2 && engine.key !== "account" })),
    }));
    expect(button(name)).toBeInTheDocument();
    expect(controls().queryAllByText("live")).toHaveLength(count);
  });

  it("who reads the note of a tip", async () => {
    await open();
    expect(controls().getByText("Script Chatter reads the note. AI Chatter only sees the tip.")).toBeInTheDocument();
  });

  it.each([
    [0, "Same as the real time"],
    [120, "2 min ahead"],
    [3600, "1 h ahead"],
    [15_120, "4 h 12 min ahead"],
  ])("the test time at an offset of %i s", async (offset_s, text) => {
    await open(makeState({ clock: { offset_s, now: "2027-01-01T10:00:00Z" } }));
    expect(controls().getByText(text)).toBeInTheDocument();
  });

  it("the next timer by the chat's own clock, and how many more wait", async () => {
    await open(makeState({
      clock: { offset_s: 90_000, now: "2027-01-02T11:00:00Z" },
      pending: [
        { kind: "script_chatter", label: "Synthetic timer", run_at: "2027-01-02T11:02:00Z" },
        { kind: "ai_chatter", label: "Later timer", run_at: "2027-01-02T15:00:00Z" },
      ],
    }));
    expect(controls().getByText("Next: Script Chatter in 2 min (Synthetic timer). 1 more waiting.")).toBeInTheDocument();
  });

  it("that nothing waits", async () => {
    await open();
    expect(controls().getByText("Nothing is waiting.")).toBeInTheDocument();
  });

  it.each([
    [0, false, "0", "$0.00 of $0.50 used today"],
    [12, false, "24", "$0.12 of $0.50 used today"],
    [50, true, "100", "$0.50 of $0.50 used today"],
    [48, true, "100", "$0.48 of $0.50 used today"],
  ])("the budget at %i cents, capped %s", async (used_cents, capped, level, text) => {
    await open(makeState({ spend: { used_cents, cap_cents: 50, capped } }));
    expect(controls().getByText(text)).toBeInTheDocument();
    expect(controls().getByRole("meter")).toHaveAttribute("aria-valuenow", level);
    expect(screen.queryAllByText(/Today's test budget is used up/)).toHaveLength(capped ? 1 : 0);
    expect(screen.getByLabelText("Your message as the fan")).not.toHaveAttribute("readonly");
  });

  it("one Start over, which asks first", async () => {
    await open();
    expect(screen.getAllByRole("button", { name: "Start over" })).toHaveLength(1);
    await userEvent.click(button("Start over"));
    expect(posts).toEqual([]);
    onPost = () => reply(makeState({ exists: false, messages: [], last_action: null }));
    await userEvent.click(screen.getByRole("button", { name: "Yes, start over" }));
    await waitFor(() => expect(button("Start over")).toBeDisabled());
    expect(posts).toEqual([["/reset", { account_id: "acct_a" }]]);
  });
});

describe("TestFanControls never pays twice", () => {
  const failure = lastAction("error", { error: "Synthetic failure.", action_id: "mine" });

  it.each([200, 500, 504])("runs the automation after a %i when the tip arrived", async (status) => {
    await open();
    fillTip("15.50", "synthetic note");
    onPost = () => {
      server = makeState({ messages: [makeMessage(), offer(), tip()], last_action: failure, arrived: ["mine"] });
      return status === 200 ? reply(server) : reply({ detail: "Synthetic failure." }, status);
    };
    await userEvent.click(button("Send a $15.50 tip"));
    expect(await screen.findByText("Synthetic failure.")).toBeInTheDocument();
    expect(amount()).toHaveValue("");
    await userEvent.click(tryAgain()!);
    expect(posts.map(([path]) => path)).toEqual(["/event", "/run"]);
  });

  it("runs the automation after a 500 when the payment of an unlock arrived", async () => {
    await open();
    onPost = () => {
      server = makeState({
        messages: [makeMessage(), offer({ is_paid: true })], last_action: failure, arrived: ["mine"],
      });
      return reply({ detail: "Synthetic failure." }, 500);
    };
    await userEvent.click(unlock());
    expect(await screen.findByText("Synthetic failure.")).toBeInTheDocument();
    expect(controls().queryByRole("button", { name: /^Unlock/ })).toBeNull();
    await userEvent.click(tryAgain()!);
    expect(posts.at(-1)).toEqual(["/run", { account_id: "acct_a", kind: "ai_chatter" }]);
  });

  it.each([200, 409])("repeats a payment which did not arrive only on request, after a %i", async (status) => {
    await open();
    onPost = () => {
      if (status === 409) return reply({ detail: "Synthetic failure." }, 409);
      server = makeState({ last_action: failure });
      return reply(server);
    };
    await userEvent.click(unlock());
    expect(await screen.findByText("Synthetic failure.")).toBeInTheDocument();
    expect(posts).toHaveLength(1);
    await userEvent.click(tryAgain()!);
    expect(posts).toHaveLength(2);
    expect(posts[1]).toEqual(posts[0]);
    expect(ids[1]).toBe(ids[0]);
    await waitFor(() => expect(unlock()).toBeEnabled());
    await userEvent.click(unlock());
    expect(ids).toHaveLength(3);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it.each([
    ["tip", () => { fillTip("15.50"); return button("Send a $15.50 tip"); }, makeState({ messages: [makeMessage(), offer(), tip()] })],
    ["unlock", unlock, makeState({ messages: [makeMessage(), offer({ is_paid: true })] })],
    ["skip", () => button("+1 h"), makeState({ clock: { offset_s: 3600, now: "2027-01-01T11:00:00Z" } })],
  ])("does not take the %s of another tab for the one which was refused", async (_name, target, theirs) => {
    await open();
    onPost = () => {
      server = theirs;
      return reply({ detail: "Synthetic refusal." }, 409);
    };
    await userEvent.click(target());
    expect(await screen.findByText("Synthetic refusal.")).toBeInTheDocument();
    await userEvent.click(tryAgain()!);
    expect(posts).toHaveLength(2);
    expect(posts[1]).toEqual(posts[0]);
  });

  it("repeats a run with the automation which was chosen", async () => {
    await open();
    onPost = () => reply({ detail: "Synthetic failure." }, 409);
    await userEvent.click(button("Run Script Chatter now"));
    await screen.findByText("Synthetic failure.");
    await userEvent.click(tryAgain()!);
    expect(posts.map(([, body]) => body.kind)).toEqual(["script_chatter", "script_chatter"]);
  });
});

describe("TestFanControls after a lost connection", () => {
  const ended = lastAction("done", { reason: "Synthetic reason.", action_id: "mine" });
  const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  const click = async (element: HTMLElement) => {
    fireEvent.click(element);
    await pass(10);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime("2027-01-01T12:00:00Z");
    onPost = () => Promise.reject(new TypeError("offline"));
  });
  afterEach(() => void vi.useRealTimers());

  async function start() {
    renderWithProviders(<TestFanTab accountId="acct_a" />);
    await pass(10);
  }

  it.each([
    ["tip", () => { fillTip("15.50"); return button("Send a $15.50 tip"); }, makeState({ messages: [makeMessage(), offer(), tip()] })],
    ["unlock", unlock, makeState({ messages: [makeMessage(), offer({ is_paid: true })] })],
    ["skip", () => button("+1 h"), makeState({ clock: { offset_s: 3600, now: "2027-01-01T11:00:00Z" } })],
  ])("locks until it knows that the %s arrived, then follows the state", async (_name, target, arrived) => {
    await start();
    await click(target());
    expect(screen.getByText(/Checking whether that worked/)).toBeInTheDocument();
    for (const name of ["+2 min", /^Unlock for/, "Run AI Chatter now"]) expect(button(name)).toBeDisabled();
    expect(tryAgain()).toBeNull();
    await click(screen.getByRole("button", { name: "Check again" }));
    expect(posts).toHaveLength(1);

    server = { ...arrived, arrived: ["mine"] };
    await pass(5_010);
    expect(screen.getByText(/The connection was lost, but the .* (arrived|skipped)\./)).toBeInTheDocument();
    expect(tryAgain()).toBeNull();
    server = { ...server, last_action: ended };
    await pass(5_010);
    expect(screen.getByText("Synthetic reason.")).toBeInTheDocument();
    expect(button("+2 min")).toBeEnabled();
    expect(posts).toHaveLength(1);
  });

  it("counts the lock from the click, not from the loss", async () => {
    let fail!: (e: Error) => void;
    onPost = () => new Promise((_, reject) => { fail = reject; });
    await start();
    await click(unlock());
    await pass(150_000);
    await act(async () => fail(new TypeError("offline")));
    await pass(50_000);
    expectLocked();
    await pass(15_000);
    expect(unlock()).toBeEnabled();
    expect(posts).toHaveLength(1);
  });

  it("lets go without a click when the chat could not be read at the end of the lock", async () => {
    await start();
    await click(unlock());
    await pass(200_000);
    canRead = false;
    await pass(30_000);
    expectLocked();
    canRead = true;
    await pass(10_000);
    expect(unlock()).toBeEnabled();
    expect(posts).toHaveLength(1);
  });

  it("lets go of a payment whose request never answers", async () => {
    onPost = ({ signal }) => new Promise((_, reject) => {
      signal?.addEventListener("abort", () => reject(new DOMException("stopped", "AbortError")));
    });
    await start();
    await click(unlock());
    await pass(205_000);
    expect(unlock()).toBeDisabled();
    await pass(10_000);
    expect(unlock()).toBeEnabled();
    expect(screen.getByText(/No answer came back/)).toBeInTheDocument();
    expect(posts).toHaveLength(1);
  });

  it("does not keep a payment back while offline and send it later", async () => {
    await start();
    onlineManager.setOnline(false);
    try {
      canRead = false;
      await click(unlock());
      expect(screen.getByText(/it is not clear whether that worked/)).toBeInTheDocument();
      expect(unlock()).toBeDisabled();
      canRead = true;
    } finally {
      await act(async () => onlineManager.setOnline(true));
    }
    await pass(10);
    expect(posts).toHaveLength(1);
  });

  it("offers the payment again only when it can no longer arrive", async () => {
    await start();
    await click(unlock());
    await pass(200_000);
    expect(unlock()).toBeDisabled();
    await pass(20_000);
    expect(unlock()).toBeEnabled();
    expect(screen.getByText(/No answer came back/)).toBeInTheDocument();
    const before = reads.length;
    await pass(600_000);
    expect(reads).toHaveLength(before);
    expect(posts).toHaveLength(1);
    await click(tryAgain()!);
    expect(posts).toHaveLength(2);
  });

  const old = lastAction("error", { error: "Synthetic old failure.", action_id: "older" });
  const second = makeMessage({ id: 105, direction: "out", text: "synthetic second answer" });
  const ACTIONS: Array<[string, () => HTMLButtonElement, TestFanState]> = [
    ["tip", () => { fillTip("15.50"); return button("Send a $15.50 tip"); },
      makeState({ arrived: ["mine"], last_action: old, messages: [makeMessage(), offer(), tip()] })],
    ["unlock", unlock, makeState({ arrived: ["mine"], last_action: old, messages: [makeMessage(), offer({ is_paid: true })] })],
    ["skip", () => button("+1 h"),
      makeState({ arrived: ["mine"], last_action: old, clock: { offset_s: 3600, now: "2027-01-01T13:00:00Z" } })],
  ];
  const withAnswers = (state: TestFanState, ...answers: TestFanMessage[]) =>
    ({ ...state, messages: [...state.messages, ...answers] });
  const saved = () => window.sessionStorage.length;

  function expectLocked() {
    for (const element of controls().getAllByRole("button")) expect(element).toBeDisabled();
    for (const element of controls().getAllByRole("textbox")) expect(element).toBeDisabled();
    expect(screen.getByLabelText("Your message as the fan")).toHaveAttribute("readonly");
    expect(tryAgain()).toBeNull();
  }

  it.each(ACTIONS)("waits for the end of a %s, not for its first answer", async (_name, target, arrived) => {
    server = makeState({ last_action: old });
    await start();
    await click(target());
    for (const state of [withAnswers(arrived, answer()), withAnswers(arrived, answer(), second)]) {
      server = state;
      const before = reads.length;
      await pass(5_010);
      expect(reads.length).toBeGreaterThan(before);
      expect(screen.getByText(/The connection was lost, but the .* (arrived|skipped)\./)).toBeInTheDocument();
      expect(screen.queryByText("Synthetic old failure.")).toBeNull();
      expectLocked();
    }
    server = { ...server, last_action: ended };
    await pass(5_010);
    expect(screen.getByText("Synthetic reason.")).toBeInTheDocument();
    expect(button("+1 h")).toBeEnabled();
    const before = reads.length;
    await pass(60_000);
    expect(reads).toHaveLength(before);
    expect(posts).toHaveLength(1);
  });

  it.each(ACTIONS)("never blames a %s which arrived for the failure before it", async (_name, target, arrived) => {
    server = makeState({ last_action: old });
    await start();
    await click(target());
    server = withAnswers(arrived, answer());
    await pass(220_000);
    expect(screen.getByText(/^The .* (arrived|was skipped)\.$/)).toBeInTheDocument();
    expect(screen.queryByText("Synthetic old failure.")).toBeNull();
    expect(tryAgain()).toBeNull();
    expect(button("+1 h")).toBeEnabled();
  });

  it.each(ACTIONS)("keeps a %s locked over a reload until it ended", async (_name, target, arrived) => {
    server = makeState({ last_action: old });
    onPost = () => new Promise(() => {});
    await start();
    await click(target());
    cleanup();
    await start();
    expect(screen.getByText(/^The page was reloaded\. Checking whether that worked/)).toBeInTheDocument();
    expect(screen.queryByText(/connection was lost/)).toBeNull();
    expectLocked();
    fireEvent.submit(amount().closest("form")!);
    await click(screen.getByRole("button", { name: "Check again" }));

    server = withAnswers(arrived, answer());
    await pass(5_010);
    expect(screen.getByText(/^The page was reloaded, but the .* (arrived|skipped)\./)).toBeInTheDocument();
    expectLocked();
    server = { ...server, last_action: ended };
    await pass(5_010);
    expect(screen.getByText("Synthetic reason.")).toBeInTheDocument();
    expect(button("+1 h")).toBeEnabled();
    expect(saved()).toBe(0);
    expect(posts).toHaveLength(1);
  });

  it("keeps the lock when the reload itself broke the request", async () => {
    await start();
    await click(unlock());
    cleanup();
    await start();
    expectLocked();
  });

  it("does not offer a message again while it can still arrive after a reload", async () => {
    onPost = () => new Promise(() => {});
    await start();
    const composer = () => screen.getByLabelText("Your message as the fan");
    fireEvent.change(composer(), { target: { value: "synthetic words" } });
    await click(screen.getByRole("button", { name: "Send as the fan" }));
    cleanup();
    await start();
    expectLocked();
    expect(composer()).toHaveValue("");
    await pass(220_000);
    expect(composer()).toHaveValue("synthetic words");
    expect(tryAgain()).toBeEnabled();
    expect(posts).toHaveLength(1);
  });

  it.each([200, 409, 422, 500])("saves nothing once the server answered with a %i, also out of sight", async (status) => {
    let finish!: (r: Response) => void;
    onPost = () => new Promise((resolve) => { finish = resolve; });
    await start();
    await click(unlock());
    expect(saved()).toBe(1);
    cleanup();
    await act(async () => finish(status === 200 ? reply(server) : reply({ detail: "Synthetic failure." }, status)));
    await pass(10);
    expect(saved()).toBe(0);
    await start();
    expect(unlock()).toBeEnabled();
  });

  it("lets go of a reloaded payment when it can no longer arrive", async () => {
    onPost = () => new Promise(() => {});
    await start();
    await click(unlock());
    cleanup();
    await start();
    await pass(200_000);
    expect(unlock()).toBeDisabled();
    await pass(20_000);
    expect(unlock()).toBeEnabled();
    expect(saved()).toBe(0);

    await click(unlock());
    expect(saved()).toBe(1);
    cleanup();
    vi.setSystemTime(Date.now() + 211_000);
    await start();
    expect(unlock()).toBeEnabled();
    expect(screen.queryByText(/page was reloaded/)).toBeNull();
    expect(saved()).toBe(0);
  });

  it.each(["{broken", "null", "7", '{"at":1798804800000}'])("ignores %s in the storage", async (raw) => {
    window.sessionStorage.setItem("chatterly:test-fan:acct_a", raw);
    await start();
    expect(unlock()).toBeEnabled();
    expect(screen.queryByText(/page was reloaded/)).toBeNull();
  });

  it("works without storage", async () => {
    for (const method of ["getItem", "setItem", "removeItem"] as const) {
      vi.spyOn(Storage.prototype, method).mockImplementation(() => { throw new Error("blocked"); });
    }
    onPost = () => reply(makeState({ last_action: ended }));
    await start();
    await click(unlock());
    expect(screen.getByText("Synthetic reason.")).toBeInTheDocument();
    expect(posts).toHaveLength(1);
  });

  it.each(ACTIONS)("does not end the lock of a %s with what another tab did", async (_name, target, arrived) => {
    server = makeState({ last_action: old });
    await start();
    await click(target());
    server = { ...arrived, arrived: ["theirs"], last_action: { ...ended, action_id: "theirs" } };
    await pass(5_010);
    expect(screen.getByText(/Checking whether that worked/)).toBeInTheDocument();
    expectLocked();
    server = { ...server, arrived: ["theirs", "mine"] };
    await pass(5_010);
    expectLocked();
    server = { ...server, last_action: ended };
    await pass(5_010);
    expect(button("+1 h")).toBeEnabled();
    expect(posts).toHaveLength(1);
  });

  it("sees the end of a second try which keeps the id of the first", async () => {
    server = makeState({ last_action: old });
    await start();
    await click(button("+1 h"));
    server = { ...server, last_action: { ...old, action_id: "mine", at: "2027-01-01T10:00:00Z" } };
    await pass(5_010);
    await click(tryAgain()!);
    expect(posts).toHaveLength(2);
    await pass(5_010);
    expectLocked();
    server = { ...server, arrived: ["mine"], last_action: { ...ended, at: "2027-01-01T10:01:00Z" } };
    await pass(5_010);
    expect(screen.getByText("Synthetic reason.")).toBeInTheDocument();
    expect(button("+1 h")).toBeEnabled();
  });

  it("stops a reading which never answers and reads again", async () => {
    await start();
    await click(unlock());
    const working = vi.mocked(fetch).getMockImplementation()!;
    let stuck = 0;
    vi.mocked(fetch).mockImplementation((_url, init) => new Promise((_, reject) => {
      stuck += 1;
      init?.signal?.addEventListener("abort", () => reject(new DOMException("stopped", "AbortError")));
    }));
    await pass(5_010);
    expect(stuck).toBe(1);
    vi.mocked(fetch).mockImplementation(working);
    server = { ...makeState(), arrived: ["mine"], last_action: ended };
    await pass(20_000);
    expect(screen.getByText("Synthetic reason.")).toBeInTheDocument();
    expect(unlock()).toBeEnabled();
  });

  it("repeats a tip which the server reports as not saved, instead of running the automation", async () => {
    server = makeState({ messages: [offer(), makeMessage()] });
    await start();
    fillTip("15.50", "synthetic note");
    await click(button("Send a $15.50 tip"));
    server = { ...server, last_action: { ...old, action_id: "mine" } };
    await pass(5_010);
    expect(screen.getByText("Synthetic old failure.")).toBeInTheDocument();
    await click(tryAgain()!);
    expect(posts).toHaveLength(2);
    expect(posts[1]).toEqual(posts[0]);
  });

  it("does not take the first of two equal tips for the second", async () => {
    server = makeState({ messages: [makeMessage(), offer(), tip(), answer()] });
    await start();
    fillTip("15.50");
    await click(button("Send a $15.50 tip"));
    await pass(5_010);
    expect(screen.getByText(/Checking whether that worked/)).toBeInTheDocument();
    server = { ...withAnswers(server, tip({ id: 106 })), arrived: ["mine"] };
    await pass(5_010);
    expect(screen.getByText(/but the tip arrived/)).toBeInTheDocument();
    expect(posts).toHaveLength(1);
  });

  it("stays locked when the chat cannot be read either, and reads it again", async () => {
    await start();
    canRead = false;
    await click(unlock());
    expect(screen.getByText(/it is not clear whether that worked/)).toBeInTheDocument();
    for (const element of controls().getAllByRole("button")) expect(element).toBeDisabled();
    await click(tryAgain()!);
    expect(posts).toHaveLength(1);
    canRead = true;
    server = makeState({ messages: [makeMessage(), offer({ is_paid: true })], last_action: ended });
    await pass(5_010);
    expect(screen.getByText("Synthetic reason.")).toBeInTheDocument();
    expect(button("+1 h")).toBeEnabled();
    expect(posts).toHaveLength(1);
  });
});

describe("The link in the Script Chatter tab", () => {
  it("opens the test fan of the same account", async () => {
    window.history.replaceState(null, "", "/automations?ready=script_chatter");
    renderWithProviders(<ReadyMadePanel />);
    await userEvent.click(await screen.findByRole("button", { name: "Account B" }));
    await userEvent.click(await screen.findByRole("button", { name: "Open the test fan" }));
    expect(await screen.findByRole("region", { name: "Test controls" })).toBeInTheDocument();
    expect(reads).toEqual(["acct_b"]);
  });
});
