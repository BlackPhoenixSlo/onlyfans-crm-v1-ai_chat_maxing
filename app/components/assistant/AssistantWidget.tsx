"use client";

/**
 * AssistantWidget — the in-product help bot's floating "?" bubble.
 *
 * Staff ask "how do I make autopost?" and get back WHERE in the UI it lives,
 * WHAT to set, and an honest "not supported" when that is the truth. The
 * thinking is entirely server-side (service/assistant_api.py, closed-book over
 * assistant_manual.md); this file is a composer, a list and one awaited POST.
 * Design record: plans/help-chatbot/README.md.
 *
 * TWO components, mirroring the MoneyRail dock precedent. `AssistantWidget` is
 * the gate: it owns the corner, the persisted open/closed bit and — unlike the
 * rail's gate — the conversation, because collapsing UNMOUNTS the panel and a
 * session that forgot the last three answers the moment you got them out of
 * the way is worse than no memory at all. `AssistantPanel` is presentation
 * plus the draft textarea and nothing else.
 *
 * BOTTOM-LEFT, not right: MoneyRail's default dock is `bottom-3 right-3` and
 * it is draggable, so its height is not something this widget can plan around.
 *
 * ERRORS ARE ANSWERS. The endpoint is a 200-always contract — a used-up cap, a
 * missing agency key and a sulking provider all come back as `{answer, error}`
 * with a human sentence in `answer` — so every one of them renders as a normal
 * assistant bubble (muted when `error` is set). The bot looking broken exactly
 * when someone needs config help is the failure mode the whole endpoint exists
 * to avoid, and a red toast would reintroduce it in the last 40 lines.
 *
 * v1 is deliberately thin: no streaming, no persistence across refresh, no
 * feedback buttons, and each question is sent SINGLE-SHOT — the server gets
 * this question and the role it derives from the session, never the transcript.
 *
 * ALL-MODELS SCOPE: the product's default scope is "all models", which used to
 * replace the composer with "pick an account first" — a help bot dead in the
 * app's default state. The server still requires exactly one account_id (it
 * bills the answer to that account's cap and scopes every live-state read to
 * it), so the fix lives HERE: in all-models scope the composer unlocks and
 * carries an inline "Answering about" picker. A human picks the account —
 * visibly — and the request goes out exactly as it does under a scoped model.
 * The server is never handed a null account, so billing scope and answer scope
 * stay the same thing.
 */

import { useCallback, useEffect, useRef, useState } from "react";

import { useEmployee } from "@/contexts/EmployeeContext";
import { useScope } from "@/contexts/ScopeContext";
import { useActiveAccounts } from "@/hooks/useAccounts";
import { createLazyOverlay } from "@/lib/lazyOverlay";
import { RelayError, relay } from "@/lib/relay";
import { cn } from "@/lib/utils";

export const assistantPanelOverlay = createLazyOverlay(() =>
  import("./AssistantPanel").then((m) => m.AssistantPanel),
);

/** Open/closed survives a reload; the conversation does not. */
const OPEN_KEY = "chatterly:assistant_open";

/** The endpoint's response contract. `error` is a machine tag for the log
 *  (cap | config | provider | empty_answer | empty_question); `answer` is
 *  always a human sentence, including on every one of those. */
interface AskResponse {
  answer: string;
  error: string | null;
}

export interface Turn {
  id: number;
  question: string;
  /** null while the POST is in flight — that's the "thinking…" row. */
  answer: string | null;
  error: string | null;
}

// ── The gate ───────────────────────────────────────────────────────

export function AssistantWidget() {
  // The server doesn't know the persisted bit, so the first client render
  // must not either — read it in an effect and paint nothing until then.
  const [hydrated, setHydrated] = useState(false);
  const [open, setOpen] = useState(false);
  const [turns, setTurns] = useState<Turn[]>([]);
  const nextId = useRef(0);

  const { accountId: scopedId } = useScope();
  const accounts = useActiveAccounts();
  const { current } = useEmployee();
  const employeeId = current?.id ?? null;

  // The widget's own account pick, used only while the switcher says "all
  // models". It lives in the gate for the same reason `turns` does: collapsing
  // unmounts the panel, and a pick that reset every time the bubble closed
  // would quietly re-bill the next question to the first account in the list.
  const [picked, setPicked] = useState<string | null>(null);

  // A scoped model always wins — under one, the switcher IS the picker and
  // this widget behaves exactly as before. In all-models scope, fall back to
  // the user's pick, then to the first live account. That default is fine
  // ONLY because the picker row renders it: the account being billed and
  // answered about is on screen, never inferred silently server-side.
  const pickedValid =
    picked !== null && accounts.some((a) => a.id === picked) ? picked : null;
  const accountId = scopedId ?? pickedValid ?? accounts[0]?.id ?? null;

  useEffect(() => {
    try {
      setOpen(window.localStorage.getItem(OPEN_KEY) === "1");
    } catch {
      /* ignore quota / safari private */
    } finally {
      setHydrated(true);
    }
  }, []);

  const toggle = useCallback(() => {
    setOpen((v) => {
      const next = !v;
      try { window.localStorage.setItem(OPEN_KEY, next ? "1" : "0"); } catch {}
      return next;
    });
  }, []);

  const settle = useCallback((id: number, answer: string, error: string | null) => {
    setTurns((list) => list.map((t) => (t.id === id ? { ...t, answer, error } : t)));
  }, []);

  const ask = useCallback(async (question: string) => {
    if (!accountId) return;
    const id = nextId.current++;
    setTurns((list) => [...list, { id, question, answer: null, error: null }]);
    try {
      const r = await relay.post<AskResponse>(
        "/admin/assistant/ask",
        // No `role` — the server derives who is asking from the session, and a
        // role read out of this body would be client-supplied theater.
        { question, account_id: accountId },
        { accountId, employeeId },
      );
      const answer = (r?.answer || "").trim();
      settle(
        id,
        answer || "The assistant came back empty — try asking again.",
        answer ? (r?.error ?? null) : "empty_answer",
      );
    } catch (e) {
      // Getting HERE means the request never reached a verdict — the relay is
      // down, the share token is stale, or `assert_account_owned` said no.
      // Every failure the endpoint itself knows about arrives as a 200.
      const detail = e instanceof RelayError ? e.message : "";
      settle(
        id,
        `Couldn't reach the assistant${detail ? ` (${detail})` : ""} — try again in a moment.`,
        "transport",
      );
    }
  }, [accountId, employeeId, settle]);

  if (!hydrated) return null;

  return (
    <>
      {open && (
        <assistantPanelOverlay.Overlay
          turns={turns}
          accountId={accountId}
          accounts={accounts}
          scoped={scopedId !== null}
          onPick={setPicked}
          onAsk={ask}
          onClose={toggle}
          errorMessage="Couldn't load help."
          errorClassName="fixed bottom-14 left-3 z-40 hidden md:flex w-[260px] items-center justify-between gap-2 rounded-lg border border-border bg-panel px-3 py-2 text-xs text-fg-dim shadow-xl"
        />
      )}
      <button
        type="button"
        onMouseEnter={() => { void assistantPanelOverlay.preload(); }}
        onFocus={() => { void assistantPanelOverlay.preload(); }}
        onTouchStart={() => { void assistantPanelOverlay.preload(); }}
        onClick={toggle}
        // Desktop-only, same as the MoneyRail dock: at phone widths a fixed
        // bottom corner sits on top of the chat composer.
        className={cn(
          "fixed bottom-3 left-3 z-40 hidden md:grid place-items-center",
          "h-9 w-9 rounded-full border shadow-lg transition-colors",
          open
            ? "bg-bg-elev-1 border-border-light text-fg"
            : "bg-panel border-border text-fg-dim hover:text-fg hover:bg-bg-elev-1",
        )}
        title={open ? "Close help" : "Ask for help with this product"}
        aria-expanded={open}
        aria-label="Help assistant"
      >
        <span className="text-[13px] font-semibold" aria-hidden>?</span>
      </button>
    </>
  );
}
