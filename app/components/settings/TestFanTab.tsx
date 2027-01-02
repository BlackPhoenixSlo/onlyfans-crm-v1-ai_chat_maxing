"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { AlertTriangle, ChevronDown, ChevronRight, Send } from "lucide-react";

import { MessageList } from "@/components/chat/MessageList";
import { automationLabel } from "@/components/messages/MessageRowGeneric";
import TestFanControls from "@/components/settings/TestFanControls";
import TestFanOutbox from "@/components/settings/TestFanOutbox";
import { Button, Textarea } from "@/components/ui/primitives";
import type { AttributionEntry } from "@/hooks/useChatAttribution";
import {
  plainWords,
  testFanError,
  useTestFan,
  type TestFanAction,
  type TestFanClassifier,
  type TestFanMessage,
  type TestFanWhy,
} from "@/hooks/useTestFan";
import { fmtCents, fmtDateTime } from "@/lib/format";
import type { OFMedia, OFMessage } from "@/lib/relay";
import { cn } from "@/lib/utils";

const CREATOR_ID = 1;
const FAN_ID = 2;
const PENDING_ID = -1;
const HIGHLIGHT_MS = 2500;
const NO_MESSAGES: TestFanMessage[] = [];
const NOT_LOADED = "The test chat could not be loaded. Check your connection and try again.";

const KIND_LABELS: Record<string, string> = { photo: "Photo", video: "Video", gif: "GIF", audio: "Audio" };

const ANSWERING = "The automation is answering. This can take a few minutes.";
const BUSY_TEXTS: Partial<Record<TestFanAction["type"], string>> = {
  reset: "Starting over…",
  engine: "Changing who answers…",
  "skip-time": "Skipping time. This can take a few minutes.",
};

const RETRY_LABELS: Record<string, string> = { reset: "Start over", read: "Check again" };

const ignore = () => {};

/** A stand-in picture that names the kind: the chat's own tile can only show a picture. */
function placeholderPicture(kind: string): string {
  const label = KIND_LABELS[kind] ?? "File";
  return `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="155" height="155"><rect width="155" height="155" fill="#1f2530"/>` +
    `<text x="50%" y="50%" fill="#e6edf3" font-family="sans-serif" font-size="18" text-anchor="middle" ` +
    `dominant-baseline="middle">${label}</text></svg>`)}`;
}

/** The chat removes tags from every text. What is typed here as the fan is plain text. */
function escapeTags(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function toMedia(message: TestFanMessage): OFMedia[] {
  return message.media.map((item, index) => {
    const url = item.still ?? placeholderPicture(item.kind);
    return { id: `${message.id}-${index}`, type: item.kind, files: { thumb: { url }, source: { url } } };
  });
}

function toChatMessage(message: TestFanMessage): OFMessage & { _side: "left" | "right" } {
  const out = message.direction === "out";
  const text = message.tip_text ? `${message.text.trimEnd()}\n${message.tip_text}` : message.text;
  return {
    id: message.id,
    text: out ? text : escapeTags(text),
    fromUser: { id: out ? CREATOR_ID : FAN_ID },
    createdAt: message.created_at,
    price: message.price_cents / 100,
    isPaid: message.is_paid,
    isTip: message.tip_cents > 0,
    media: toMedia(message),
    mediaCount: message.media.length,
    _side: out ? "right" : "left",
  };
}

function sentBy(message: TestFanMessage): AttributionEntry {
  const label = automationLabel(message.automation_kind) ?? "the automation";
  return {
    employee_id: null,
    display_name: null,
    automation_kind: message.automation_kind,
    sender_name: message.is_unsent ? `${label}, then taken back` : null,
    color: null,
  };
}

function newAnswers(messages: TestFanMessage[], before: Array<Pick<TestFanMessage, "id">>): string {
  const known = new Set(before.map((m) => m.id));
  return messages
    .filter((m) => m.direction === "out" && !known.has(m.id))
    .map((m) => [
      m.text || `${m.media.length} ${m.media.length === 1 ? "attachment" : "attachments"}`,
      m.price_cents > 0 ? fmtCents(m.price_cents) : "",
    ].filter(Boolean).join(", "))
    .join(". ");
}

function Scores({ title, scores, cutoffs }: {
  title: string;
  scores: Record<string, number | string> | null;
  cutoffs: Record<string, number> | null;
}) {
  const entries = Object.entries(scores ?? {});
  if (entries.length === 0) return null;
  return (
    <div>
      <div className="text-fg">{title}</div>
      <ul>
        {entries.map(([id, score]) => {
          const cutoff = cutoffs?.[id];
          return (
            <li key={id} className="flex flex-wrap justify-between gap-x-3">
              <span className="break-words min-w-0">{plainWords(id)}</span>
              <span className="tabular-nums">
                {typeof score === "number" ? score.toFixed(2) : plainWords(score)}
                {cutoff != null && ` (cut-off ${cutoff.toFixed(2)})`}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

const ATTEMPT_NAMES = ["First draft", "Second draft", "Third draft"];
const UNAVAILABLE: Array<[keyof TestFanClassifier["unavailable"], string]> = [
  ["inbound", "the fan's message"],
  ["photo", "the fan's picture"],
  ["outbound", "the written answer"],
];

function Classifier({ data }: { data: TestFanClassifier }) {
  const [open, setOpen] = useState(false);
  const refused = data.attempts.flatMap((attempt, index) =>
    attempt.blocked ? [{
      name: ATTEMPT_NAMES[index] ?? `Draft ${index + 1}`, rule: attempt.rule_text, scores: attempt.scores ?? null,
    }] : []);
  if (refused.length === 0 && data.blocked) {
    refused.push({ name: "First draft", rule: data.block_rule_text, scores: null });
  }
  const silent = UNAVAILABLE.filter(([key]) => data.unavailable[key]).map(([, label]) => label);
  const amounts = Object.entries(data.money_labels ?? {});
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex items-center gap-1 text-fg max-md:min-h-11"
      >
        {open ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}
        Classifier
      </button>
      {open && (
        <div className="pl-4 space-y-1.5">
          <p>An automatic check reads each message and gives every question a score from 0 to 1.</p>
          {silent.length > 0 && <p className="text-warn">The classifier did not answer about {silent.join(" and ")}.</p>}
          {refused.map(({ name, rule, scores }) => (
            <div key={name} className="space-y-1">
              <p className="break-words">{name} refused: {rule ?? "no reason stored"}</p>
              <Scores title={`Scores of the ${name.toLowerCase()}`} scores={scores} cutoffs={data.cutoffs} />
            </div>
          ))}
          <Scores title="The fan's message" scores={data.inbound_scores} cutoffs={data.cutoffs} />
          {amounts.length > 0 && (
            <div>
              <div className="text-fg">Amounts in the fan&apos;s message</div>
              <ul>
                {amounts.map(([cents, label]) => (
                  <li key={cents}>{fmtCents(Number(cents))}: {plainWords(label)}</li>
                ))}
              </ul>
            </div>
          )}
          <Scores title="The written answer" scores={data.outbound_scores} cutoffs={data.cutoffs} />
          {data.logged_ids.length > 0 && (
            <p className="break-words">Noted, not blocked: {data.logged_ids.map(plainWords).join(", ")}</p>
          )}
        </div>
      )}
    </div>
  );
}

function WhyRow({ message, why, onShow }: { message: TestFanMessage; why: TestFanWhy; onShow: () => void }) {
  const [open, setOpen] = useState(false);
  const automation = automationLabel(why.automation);
  return (
    <li className="rounded-lg border border-border text-xs">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="w-full flex items-center gap-2 px-3 py-2 text-left max-md:min-h-11"
      >
        {open
          ? <ChevronDown size={12} className="shrink-0" aria-hidden />
          : <ChevronRight size={12} className="shrink-0" aria-hidden />}
        <span className="shrink-0 font-medium text-fg">Why?</span>
        <span className="min-w-0 flex-1 truncate text-fg-dim">
          {message.text || "Message without text"}
        </span>
        {why.price_cents > 0 && <span className="shrink-0 text-fg">{fmtCents(why.price_cents)}</span>}
      </button>
      {open && (
        <div className="px-3 pb-2 pl-8 space-y-1.5 text-fg-dim">
          <p className="text-fg break-words">{why.reason}</p>
          <p>
            {automation ? `${automation}, ` : ""}{fmtDateTime(message.created_at)}
          </p>
          {why.action !== "unknown" && <p>Step: {why.action_text}</p>}
          {why.price_cents > 0 && (
            <p>
              Price: {fmtCents(why.price_cents)}
              {why.floor_cents != null && `, lowest allowed ${fmtCents(why.floor_cents)}`}
            </p>
          )}
          {why.classifier && <Classifier data={why.classifier} />}
          <Button size="sm" variant="ghost" className="-ml-3" onClick={onShow}>Show in chat</Button>
        </div>
      )}
    </li>
  );
}

function TestFanChat({ accountId }: { accountId: string }) {
  const { state, latest, status, busy, run } = useTestFan(accountId);
  const data = state.data;
  const messages = data?.messages ?? NO_MESSAGES;

  const [typed, setTyped] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [highlightId, setHighlightId] = useState<number | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const startOverRef = useRef<HTMLButtonElement>(null);
  const threadRef = useRef<HTMLDivElement>(null);

  const pendingText = busy && latest?.action.type === "message" ? latest.action.text : "";
  const pendingAt = latest?.submittedAt ?? 0;
  const draft = pendingText ? "" : typed ?? status?.unsent ?? "";
  const offsetMs = (data?.clock.offset_s ?? 0) * 1000;
  const locked = busy || !data || data.needs_start_over || status?.retry === "read";

  const thread = useMemo(() => {
    const shown = messages.map(toChatMessage);
    if (pendingText) {
      shown.push({
        id: PENDING_ID,
        text: escapeTags(pendingText),
        fromUser: { id: FAN_ID },
        createdAt: new Date(pendingAt + offsetMs).toISOString(),
        media: [],
        _pending: true,
        _side: "left",
      });
    }
    return shown;
  }, [messages, pendingText, pendingAt, offsetMs]);
  const attribution = useMemo(
    () => Object.fromEntries(messages.filter((m) => m.direction === "out").map((m) => [String(m.id), sentBy(m)])),
    [messages],
  );
  const messageIds = useMemo(() => new Set(messages.map((m) => m.id)), [messages]);
  const explained = useMemo(
    () => messages.flatMap((m) => (m.why ? [{ message: m, why: m.why }] : [])).reverse(),
    [messages],
  );

  useEffect(() => {
    if (highlightId == null) return;
    const timer = setTimeout(() => setHighlightId(null), HIGHLIGHT_MS);
    return () => clearTimeout(timer);
  }, [highlightId]);

  function showInChat(messageId: number) {
    // The list jumps only when the value changes, also for the same message again.
    flushSync(() => setHighlightId(null));
    setHighlightId(messageId);
    threadRef.current?.focus({ preventScroll: true });
    threadRef.current?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
  }

  function send() {
    inputRef.current?.focus();
    const text = draft.trim();
    if (locked || !text) return;
    setTyped(null);
    setAsking(false);
    const isRepeat = latest?.action.type === "message" && text === status?.unsent;
    run(isRepeat ? latest.action : { type: "message", text });
  }

  function runOther(action: TestFanAction) {
    inputRef.current?.focus();
    setTyped(draft);
    setAsking(false);
    run(action);
  }

  function runControl(action: TestFanAction) {
    setTyped(draft);
    setAsking(false);
    // On a phone the chat is above the controls: the answer or the reason would be out of sight.
    const showChat = () => threadRef.current?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
    run(action, action.type === "engine" ? showChat : undefined);
    threadRef.current?.focus({ preventScroll: true });
    if (action.type !== "engine") showChat();
  }

  function retry() {
    if (status?.retry === "message") send();
    else if (status?.retry === "same" && latest) runOther(latest.action);
    else if (status?.retry === "run" && data) {
      runOther({ type: "run", kind: latest?.action.type === "run" ? latest.action.kind : data.engine_active });
    } else if (status?.retry === "reset") setAsking(true);
    else void state.refetch();
  }

  const leak = data?.leaks.length
    ? data.outbox.find((row) => row.outcome === "leak")?.reason
      ?? "Something in this test tried to reach the outside. It was blocked."
    : null;
  const announced = latest?.result && !status?.unsent
    ? newAnswers(messages, latest.before?.messages ?? NO_MESSAGES)
    : "";

  return (
    <div className="space-y-3">
      <div>
        <h3 className="text-sm font-medium">Test fan</h3>
        <p className="text-xs text-fg-dim">
          This is a test. Write as a fan and see what your automation answers. Nothing is sent to your real fans.
        </p>
      </div>

      <div className="grid grid-cols-1 gap-3 lg:grid-cols-[minmax(0,1fr)_18rem]">
        <div className="min-w-0 space-y-3">
          <div
            ref={threadRef}
            tabIndex={-1}
            role="region"
            aria-label="Test chat"
            className="h-[26rem] flex flex-col overflow-hidden rounded-xl border border-border bg-bg outline-none"
          >
            {leak && (
              <div role="alert" className="shrink-0 flex gap-2 text-xs px-3 py-2 border-b border-err/40 bg-err/10 text-err">
                <AlertTriangle size={14} className="shrink-0" aria-hidden />
                <span className="min-w-0 break-words">{leak}</span>
              </div>
            )}
            {thread.length > 0 ? (
              <MessageList
                messages={thread}
                ownerUserId={CREATOR_ID}
                accountId={null}
                fanId={null}
                isLoading={false}
                isError={false}
                hasOlder={false}
                loadingOlder={false}
                onLoadOlder={ignore}
                onRetry={ignore}
                highlightId={highlightId}
                attribution={attribution}
                translate={false}
              />
            ) : (
              <div className="flex-1 grid place-content-center justify-items-center gap-3 p-6 text-center text-sm text-fg-dim">
                {data ? !status?.open && (
                  <p>No messages yet. Write the first one below, just like a fan would.</p>
                ) : state.isError ? (
                  <>
                    <p role="alert" className="text-err">{testFanError(state.error, NOT_LOADED)}</p>
                    <Button size="sm" variant="secondary" onClick={() => void state.refetch()}>Try again</Button>
                  </>
                ) : (
                  <p>Loading the test chat…</p>
                )}
              </div>
            )}
          </div>

          {/* Room for the longest sentence and a button under it, so nothing below moves. */}
          <div className="min-h-36 md:min-h-14 flex max-md:flex-col items-start justify-between gap-2 text-xs">
            {asking && !busy ? (
              <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Start over">
                <span className="text-fg">This deletes the test chat. Your real fans are not affected.</span>
                <Button size="sm" variant="danger" onClick={() => runOther({ type: "reset" })}>Yes, start over</Button>
                <Button
                  size="sm"
                  variant="secondary"
                  autoFocus
                  onClick={() => {
                    setAsking(false);
                    startOverRef.current?.focus({ preventScroll: true });
                  }}
                >
                  Keep the chat
                </Button>
              </div>
            ) : (
              <>
                <p role="status" className={cn("min-w-0 break-words", !busy && status?.bad ? "text-err" : "text-fg-dim")}>
                  {busy
                    ? (latest && BUSY_TEXTS[latest.action.type]) ?? ANSWERING
                    : status && (
                      <>
                        {status.label && <span className="font-medium text-fg">{status.label}: </span>}
                        {status.text}
                      </>
                    )}
                </p>
                {!busy && status?.retry && (status.retry !== "message" || draft.trim()) && (
                  <Button size="sm" variant="secondary" className="shrink-0" onClick={retry}>
                    {status.bad ? "Try again" : RETRY_LABELS[status.retry] ?? "Try again"}
                  </Button>
                )}
              </>
            )}
          </div>
          <div className="sr-only" aria-live="polite">{announced && `New answer: ${announced}`}</div>

          <form
            className="space-y-1.5"
            onSubmit={(e) => {
              e.preventDefault();
              send();
            }}
          >
            <label htmlFor="test-fan-message" className="block text-xs font-medium text-fg">
              Your message as the fan
            </label>
            <Textarea
              id="test-fan-message"
              ref={inputRef}
              rows={2}
              value={draft}
              // Not `disabled`: that would take the focus away while the answer is written.
              readOnly={locked}
              aria-disabled={locked}
              onChange={(e) => setTyped(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  send();
                }
              }}
              placeholder={busy ? "Please wait…" : "Write a message…"}
              className={cn("font-sans text-sm min-h-0 h-16 resize-none", locked && "opacity-60")}
            />
            <div className="min-h-12 md:min-h-8 flex items-center justify-between gap-2">
              {data?.spend.capped ? (
                <span className="min-w-0 text-xs text-warn">
                  Today&apos;s test budget is used up. Answers may be simpler or missing until midnight UTC.
                </span>
              ) : (
                <span className="text-[11px] text-fg-dim max-md:hidden">Enter to send, Shift+Enter for a new line</span>
              )}
              <Button type="submit" size="sm" className="ml-auto shrink-0" disabled={locked || !draft.trim()}>
                <Send size={13} aria-hidden />
                Send as the fan
              </Button>
            </div>
          </form>
        </div>

        {data && (
          <TestFanControls
            data={data}
            locked={locked}
            canStartOver={!busy && data.exists && status?.retry !== "read"}
            startOverRef={startOverRef}
            onAct={runControl}
            onStartOver={() => setAsking(true)}
          />
        )}
      </div>

      <section className="rounded-xl border border-border p-3 space-y-2" aria-label="Why each answer was sent">
        <h4 className="text-sm font-medium text-fg">Why each answer was sent</h4>
        <div className="h-56 overflow-y-auto">
          {explained.length === 0 ? (
            <p className="text-xs text-fg-dim">
              After an answer arrives, open it here to see who wrote it and why.
            </p>
          ) : (
            <ul className="space-y-1.5">
              {explained.map(({ message, why }) => (
                <WhyRow key={message.id} message={message} why={why} onShow={() => showInChat(message.id)} />
              ))}
            </ul>
          )}
        </div>
      </section>

      <TestFanOutbox
        accountId={accountId}
        rows={data?.outbox ?? []}
        canDownload={!busy && !!data?.exists}
        messageIds={messageIds}
        onShowMessage={showInChat}
      />
    </div>
  );
}

export default function TestFanTab({ accountId }: { accountId: string | null }) {
  if (!accountId) return <div className="text-sm text-fg-dim">Pick an account above.</div>;
  return <TestFanChat key={accountId} accountId={accountId} />;
}
