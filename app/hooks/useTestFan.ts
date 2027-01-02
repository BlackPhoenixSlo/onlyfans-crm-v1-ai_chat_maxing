import { useEffect, useState } from "react";
import { useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query";

import { relay, RelayError, request } from "@/lib/relay";
import { identityGuard } from "@/lib/rqPersistSync";

const KEY = "test-fan";
const POLL_MS = 5_000;
const READ_LIMIT_MS = 10_000;
const ACTION_LIMIT_MS = 210_000; // the longest an action can take on the server
const NO_ANSWER = "No answer came back. Check your connection and try again.";
const UNCLEAR = ", so it is not clear whether that worked. Check your connection and try again.";
const CHECKING = ". Checking whether that worked, so that it does not happen twice. This can take a few minutes.";
/** The error of an action which was still running when the page was reloaded. */
const RELOADED = "reloaded";
const ARRIVED: Partial<Record<TestFanAction["type"], string>> = {
  message: "your message arrived", tip: "the tip arrived", unlock: "the payment arrived", "skip-time": "the time was skipped",
};
const OUTCOME_LABELS: Record<string, string> = { no_reply: "No reply", waiting: "Waiting" };

export type TestFanEngineChoice = "account" | "script_chatter" | "ai_chatter";

export interface TestFanEngine {
  key: TestFanEngineChoice;
  label: string;
  live: boolean;
  /** Switched on in the live settings. Not "can be picked": every engine can be tried here. */
  enabled: boolean;
  reason: string | null;
}

export interface TestFanAttempt {
  scores?: Record<string, number>;
  blocked?: boolean;
  rule?: string | null;
  rule_text: string | null;
}

export interface TestFanClassifier {
  cutoffs: Record<string, number> | null;
  inbound_scores: Record<string, number | string> | null;
  money_labels: Record<string, string> | null;
  outbound_scores: Record<string, number> | null;
  attempts: TestFanAttempt[];
  blocked: boolean;
  block_rule: string | null;
  block_rule_text: string | null;
  logged_ids: string[];
  unavailable: Record<"inbound" | "photo" | "outbound", boolean | number | null>;
}

export interface TestFanWhy {
  automation: string | null;
  action: string;
  action_text: string;
  reason: string;
  price_cents: number;
  floor_cents: number | null;
  classifier: TestFanClassifier | null;
}

export interface TestFanMessage {
  id: number;
  direction: string;
  text: string;
  price_cents: number;
  tip_cents: number;
  tip_text: string;
  is_paid: boolean;
  is_unsent: boolean;
  media: Array<{ id: number; kind: string; still: string | null }>;
  created_at: string;
  automation_kind: string | null;
  why: TestFanWhy | null;
}

export interface TestFanOutboxRow {
  id: string;
  at: string;
  automation: string | null;
  outcome: string;
  text: string | null;
  media: Array<{ id: number; kind: string }>;
  price_cents: number;
  reason: string;
  message_id: number | null;
  run_id: number | null;
  event: string | null;
  event_type: string | null;
}

export interface TestFanLastAction {
  /** The id of the action it is about, whichever tab sent it. */
  action_id?: string | null;
  /** When it ended. A second try keeps the id. */
  at?: string;
  outcome: string;
  reason: string | null;
  error: string | null;
  duration_ms: number | null;
  startup_ms: number | null;
}

export interface TestFanState {
  account_id: string;
  exists: boolean;
  needs_start_over: boolean;
  engine: TestFanEngineChoice;
  engine_active: string;
  engines: TestFanEngine[];
  clock: { offset_s: number; now: string };
  seeded_at: string | null;
  pending: Array<{ kind: string; label: string; run_at: string }>;
  messages: TestFanMessage[];
  outbox: TestFanOutboxRow[];
  leaks: Array<{ at: string | null; kind: string | null }>;
  last_action: TestFanLastAction | null;
  /** The ids of the newest messages, payments and skips which the chat holds. */
  arrived: string[];
  spend: { used_cents: number; cap_cents: number; capped: boolean };
}

export type TestFanAction = {
  /** Kept when the same action is sent again: the server never counts one id twice. */
  id?: string;
} & (
  | { type: "message"; text: string }
  | { type: "unlock"; message_id: number; seeded_at: string | null }
  | { type: "tip"; amount_cents: number; text: string }
  | { type: "run"; kind: string }
  | { type: "skip-time"; seconds: number }
  | { type: "engine"; engine: TestFanEngineChoice }
  | { type: "reset" }
);

type SentAction = TestFanAction & { id: string };

interface TestFanResult {
  at: number;
  error: unknown;
  /** The chat after the action. Null when it could not be read either. */
  state: TestFanState | null;
}

interface TestFanBefore {
  last_action: TestFanLastAction | null;
  messages: Array<Pick<TestFanMessage, "id">>;
}

interface TestFanActionState {
  status: string;
  submittedAt: number;
  action: SentAction;
  before: TestFanBefore | undefined;
  result: TestFanResult | undefined;
}

export interface TestFanStatus {
  label?: string;
  text: string;
  bad: boolean;
  /** What "Try again" does: `read` only looks at the chat again, `same` repeats an action which did not arrive. */
  retry: "message" | "run" | "reset" | "read" | "same" | null;
  /** The text of a message which the chat does not hold. */
  unsent: string;
  /** It is not known yet how the last action ended. */
  open?: boolean;
}

/** A code of an engine as readable words. What it means is the server's to say. */
export function plainWords(code: string): string {
  return code.replace(/_/g, " ").replace(/:/g, ", ");
}

/** The server's own sentence, or `fallback` when the answer did not come from it. */
export function testFanError(error: unknown, fallback: string): string {
  const body = error instanceof RelayError ? error.body : null;
  const detail = body && typeof body === "object" ? (body as { detail?: unknown }).detail : null;
  return typeof detail === "string" && detail ? detail : fallback;
}

/** The server did not answer: nobody knows how the action ended. */
const isLost = (error: unknown) => error != null && !testFanError(error, "");

/** A request which never answers must not keep the chat locked. */
async function within<T>(
  ms: number, send: (signal: AbortSignal) => Promise<T>, outer?: AbortSignal,
): Promise<T> {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), ms);
  outer?.addEventListener("abort", () => stop.abort(), { once: true });
  try { return await send(stop.signal); } finally { clearTimeout(timer); }
}

const isUnanswered = (state: TestFanState) => state.messages.at(-1)?.direction === "in";

function didArrive(action: SentAction, data: TestFanState): boolean {
  if (action.type === "run") return true;
  if (action.type === "reset") return !data.exists;
  if (action.type === "engine") return data.engine === action.engine;
  return data.arrived.includes(action.id);
}

const countsTwice = ({ type }: TestFanAction) => type === "unlock" || type === "tip" || type === "skip-time";

/** The line under the chat and its button, from the last action and the chat read at `readAt`. */
function readStatus(latest: TestFanActionState | undefined, data: TestFanState, readAt: number): TestFanStatus {
  const last = data.last_action;
  const unanswered = isUnanswered(data);
  const current: TestFanStatus = {
    label: OUTCOME_LABELS[last?.outcome ?? ""],
    text: last?.error ?? last?.reason ?? "",
    bad: last?.error != null && !data.needs_start_over,
    retry: data.needs_start_over ? "reset" : last?.outcome === "error" && unanswered ? "run" : null,
    unsent: "",
  };
  const result = latest?.result;
  if (!latest || !result) return current;
  if (!result.error && !["error", "needs_start_over"].includes(result.state?.last_action?.outcome ?? "")) return current;

  const { action } = latest;
  const text = action.type === "message" ? action.text : "";
  const reloaded = result.error === RELOADED;
  const why = reloaded ? "The page was reloaded" : "The connection was lost";
  if (!result.state && readAt < result.at) {
    return { text: why + UNCLEAR, bad: true, retry: "read", unsent: text, open: true };
  }
  const arrived = didArrive(action, data);
  const status = result.error instanceof RelayError ? result.error.status : 0;
  // Busy with the first try of this same action, whose connection was lost.
  const lost = isLost(result.error) || (status === 409 && data.arrived.includes(action.id));
  const unsent = arrived ? "" : text;
  const answered = !unanswered && data.messages.at(-1)?.id !== latest.before?.messages.at(-1)?.id;
  const known = (lost ? latest.before : result.state ?? latest.before)?.last_action;
  const ended = (last?.action_id !== known?.action_id || last?.at !== known?.at) && (!lost || last?.action_id === action.id);
  const settled = ended
    || (arrived && (action.type === "reset" || action.type === "engine" || (answered && !lost)));
  if (settled || (data.needs_start_over && action.type !== "reset")) {
    const repeat = lost && !arrived && countsTwice(action) ? "same" : unsent ? "message" : null;
    return { ...current, unsent, retry: (current.bad && repeat) || current.retry };
  }
  const canStillCome = readAt - latest.submittedAt < ACTION_LIMIT_MS;
  if (lost && arrived) {
    const what = ARRIVED[action.type];
    if (canStillCome) {
      return {
        text: `${why}${what ? `, but ${what}` : ""}. The answer appears here when it is ready.`,
        bad: false, retry: countsTwice(action) ? "read" : null, unsent: "", open: true,
      };
    }
    const sentence = what && what[0].toUpperCase() + what.slice(1);
    if (answered) return { text: sentence ? `${sentence}.` : "", bad: false, retry: null, unsent: "" };
    return {
      text: sentence ? `${sentence}, but no answer came back. You can try again.` : NO_ANSWER,
      bad: true, retry: "run", unsent: "",
    };
  }
  if (lost && canStillCome && (countsTwice(action) || (reloaded && action.type === "message"))) {
    return { text: why + CHECKING, bad: false, retry: "read", unsent: "", open: true };
  }
  return {
    text: result.error ? testFanError(result.error, NO_ANSWER) : current.text,
    bad: true,
    retry: unsent ? "message" : action.type === "reset" ? "reset" : countsTwice(action) && status === 422 ? null : arrived ? "run" : "same",
    unsent,
    open: lost || status === 409,
  };
}

function answerCanCome(
  latest: TestFanActionState | undefined, data: TestFanState, readAt: number, now: number,
): boolean {
  if (latest?.result && readAt - latest.submittedAt < ACTION_LIMIT_MS && readStatus(latest, data, readAt).open) return true;
  const newest = data.messages.at(-1);
  if (data.needs_start_over || newest?.direction !== "in") return false;
  // By the chat's own clock: skipping time moves it ahead of this one.
  const age = Date.parse(data.clock.now) - Date.parse(newest.created_at);
  return age + (now - readAt) < ACTION_LIMIT_MS;
}

/** `randomUUID` is missing on a page without https. */
const newId = () => globalThis.crypto?.randomUUID?.()
  ?? `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;

const savedKey = (accountId: string) => `chatterly:test-fan:${accountId}`;

function saveAction(accountId: string, action: SentAction, before: TestFanState | undefined) {
  try {
    window.sessionStorage.setItem(savedKey(accountId), JSON.stringify({
      at: Date.now(),
      action,
      before: before && {
        last_action: before.last_action,
        messages: before.messages.map(({ id }) => ({ id })),
      },
    }));
  } catch { /* storage full or blocked */ }
}

function forgetAction(accountId: string) {
  try { window.sessionStorage.removeItem(savedKey(accountId)); } catch { /* storage blocked */ }
}

/** The action which a reload cut off, as one whose connection was lost. */
function savedAction(accountId: string): TestFanActionState | undefined {
  try {
    const { at, action, before } = JSON.parse(window.sessionStorage.getItem(savedKey(accountId)) ?? "null") ?? {};
    const age = Date.now() - at;
    if (age >= 0 && age < ACTION_LIMIT_MS && typeof action?.type === "string"
      && typeof action.id === "string" && Array.isArray(before?.messages)) {
      return { status: "success", submittedAt: at, action, before, result: { at, error: RELOADED, state: null } };
    }
  } catch { /* broken or blocked storage */ }
  forgetAction(accountId);
  return undefined;
}

/** Actions are read from the mutation cache, not from the component: one that is still
 *  running survives a switch to another tab or account and back. A reload empties that
 *  cache, `savedAction` fills the gap. */
export function useTestFan(accountId: string) {
  const qc = useQueryClient();
  const queryKey = [KEY, "state", accountId];
  const mutationKey = [KEY, "action", accountId];

  const [cutOff] = useState(() =>
    qc.getMutationCache().find({ mutationKey, exact: true }) ? undefined : savedAction(accountId));
  const latest = useMutationState({
    filters: { mutationKey, exact: true },
    select: (m): TestFanActionState => ({
      status: m.state.status,
      submittedAt: m.state.submittedAt,
      action: m.state.variables as SentAction,
      before: (m.state.context as { before?: TestFanState } | undefined)?.before,
      result: m.state.data as TestFanResult | undefined,
    }),
  }).at(-1) ?? cutOff;
  const busy = latest?.status === "pending";
  const readState = (signal?: AbortSignal) =>
    relay.get<TestFanState>(
      `/admin/test-fan/state?account_id=${encodeURIComponent(accountId)}`, undefined, signal);

  const state = useQuery<TestFanState>({
    queryKey,
    // A read in the middle of an action would show a half-finished turn.
    enabled: !busy,
    queryFn: ({ signal }) => within(READ_LIMIT_MS, readState, signal),
    staleTime: 10_000,
    refetchOnWindowFocus: "always",
    refetchInterval: ({ state: { data, dataUpdatedAt } }) =>
      data && answerCanCome(latest, data, dataUpdatedAt, Date.now()) ? POLL_MS : false,
    retry: false,
  });

  const status = state.data ? readStatus(latest, state.data, state.dataUpdatedAt) : null;

  const { mutate } = useMutation({
    mutationKey,
    // Offline, a waiting payment would go out later, when nobody expects it any more.
    networkMode: "always",
    mutationFn: async (action: SentAction): Promise<TestFanResult> => {
      const { type, id, ...fields } = action;
      const isEvent = type === "unlock" || type === "tip";
      try {
        const body = JSON.stringify({ account_id: accountId, action_id: id, ...(isEvent && { type }), ...fields });
        const state = await within(ACTION_LIMIT_MS, (signal) => request<TestFanState>(
          `/admin/test-fan/${isEvent ? "event" : type}`, { method: "POST", body, signal }));
        forgetAction(accountId);
        return { at: Date.now(), error: null, state };
      } catch (error) {
        // A reload rejects the request too, so a lost one stays saved.
        if (!isLost(error)) forgetAction(accountId);
        // Part of the action: until the chat is read again, nobody knows whether the message arrived.
        const state = await within(READ_LIMIT_MS, readState).catch(() => null);
        return { at: Date.now(), error, state };
      }
    },
    // A repeated POST would write the message twice.
    retry: false,
    onMutate: async (action) => {
      const sameLogin = identityGuard();
      const before = qc.getQueryData<TestFanState>(queryKey);
      saveAction(accountId, action, before);
      await qc.cancelQueries({ queryKey });
      return { sameLogin, before };
    },
    onSuccess: ({ state }, _action, { sameLogin }) => {
      if (state && sameLogin()) qc.setQueryData(queryKey, state);
    },
  });

  const run = (action: TestFanAction, onFailed?: () => void) => {
    if (qc.isMutating({ mutationKey, exact: true }) > 0) return;
    mutate({ ...action, id: action.id ?? newId() }, {
      onSuccess: ({ error, state }) => {
        if (error || state?.last_action?.error) onFailed?.();
      },
    });
  };

  const isOver = !!latest?.result && !!status
    && (!status.open || state.dataUpdatedAt - latest.submittedAt >= ACTION_LIMIT_MS);
  useEffect(() => {
    if (isOver) forgetAction(accountId);
  }, [isOver, accountId]);

  return { state, latest, status, busy, run };
}

/** The file as the server wrote it. Parsing it would round the long ids inside. */
export async function downloadTestFan(accountId: string): Promise<void> {
  const res = await fetch(`/admin/test-fan/export?account_id=${encodeURIComponent(accountId)}`, {
    credentials: "same-origin",
  });
  if (!res.ok) throw new RelayError(res.status, await res.json().catch(() => null));
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement("a");
  a.href = url;
  a.download = `test-fan-${accountId}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
