"use client";

import { useEffect, useRef, useState } from "react";

import { Button, Textarea } from "@/components/ui/primitives";
import type { AccountMeta } from "@/lib/relay";
import { cn } from "@/lib/utils";
import { AnswerText } from "./AnswerText";
import type { Turn } from "./AssistantWidget";

const MAX_QUESTION_CHARS = 1000;

export function AssistantPanel({
  turns,
  accountId,
  accounts,
  scoped,
  onPick,
  onAsk,
  onClose,
}: {
  turns: Turn[];
  accountId: string | null;
  accounts: AccountMeta[];
  scoped: boolean;
  onPick: (id: string) => void;
  onAsk: (question: string) => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState("");
  const listRef = useRef<HTMLDivElement | null>(null);
  const canSend = !!accountId && draft.trim().length > 0;

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [turns]);

  const send = () => {
    if (!canSend) return;
    onAsk(draft.trim().slice(0, MAX_QUESTION_CHARS));
    setDraft("");
  };

  return (
    <div
      className={cn(
        "fixed bottom-14 left-3 z-40 hidden md:flex w-[340px] flex-col",
        "bg-panel border border-border rounded-lg shadow-xl overflow-hidden",
      )}
    >
      <div className="flex items-center gap-2 px-3 py-2 bg-bg-elev-1/50 border-b border-border">
        <span className="text-[12px] font-medium text-fg flex items-center gap-1.5">
          <span aria-hidden>💬</span> Help
        </span>
        <span className="text-[10px] text-fg-dim truncate">
          asks about this product, not about a fan
        </span>
        <button
          type="button"
          onClick={onClose}
          className="ml-auto shrink-0 px-1.5 py-1 rounded text-[11px] text-fg-dim hover:text-fg hover:bg-bg-elev-1"
          title="Close"
        >
          <span aria-hidden>✕</span>
        </button>
      </div>

      <div
        ref={listRef}
        className="max-h-[50vh] min-h-[120px] overflow-y-auto overscroll-contain px-3 py-2.5 flex flex-col gap-2.5"
      >
        {turns.length === 0 && (
          <p className="text-[11px] text-fg-dim leading-relaxed">
            Ask how something works — &ldquo;how do I set up auto posts?&rdquo;,
            &ldquo;what does the ghost cycle do?&rdquo;. Answers come from the
            product manual, so an honest &ldquo;not supported&rdquo; is a real
            answer.
          </p>
        )}
        {turns.map((t) => (
          <div key={t.id} className="flex flex-col gap-1.5">
            <div className="self-end max-w-[85%] rounded-lg rounded-br-sm bg-accent/15 border border-accent/25 px-2.5 py-1.5 text-[12px] text-fg whitespace-pre-wrap break-words">
              {t.question}
            </div>
            {t.answer === null ? (
              <div className="self-start text-[11px] text-fg-dim animate-pulse">
                thinking…
              </div>
            ) : (
              <div
                className={cn(
                  "self-start max-w-[92%] rounded-lg rounded-bl-sm border px-2.5 py-1.5",
                  "text-[12px] leading-relaxed break-words bg-bg-elev-1 border-border",
                  t.error ? "text-fg-dim" : "text-fg",
                )}
              >
                <AnswerText text={t.answer} muted={!!t.error} />
              </div>
            )}
          </div>
        ))}
      </div>

      {accountId ? (
        <div className="border-t border-border p-2 flex flex-col gap-1.5">
          {!scoped && (
            <label className="flex items-center gap-1.5">
              <span className="text-[10px] text-fg-dim shrink-0">
                Answering about
              </span>
              <select
                value={accountId}
                onChange={(e) => onPick(e.target.value)}
                className="flex-1 min-w-0 rounded border border-border bg-bg-elev-1 px-1.5 py-0.5 text-[11px] text-fg"
                aria-label="Account the help bot answers about"
              >
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.nickname || a.id}
                  </option>
                ))}
              </select>
            </label>
          )}
          <Textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value.slice(0, MAX_QUESTION_CHARS))}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                send();
              }
            }}
            placeholder="Ask about a feature…"
            rows={2}
            className="font-sans text-[12px] min-h-0 h-14 resize-none"
          />
          <div className="flex items-center gap-2">
            <span className="text-[10px] text-fg-dim">
              Enter to send · Shift+Enter for a new line
            </span>
            <Button
              size="sm"
              onClick={send}
              disabled={!canSend}
              className="ml-auto"
            >
              Ask
            </Button>
          </div>
        </div>
      ) : (
        <div className="border-t border-border px-3 py-2.5 text-[11px] text-fg-dim leading-relaxed">
          No account to answer about yet — the help bot scopes each answer to
          one model. Connect an account and the composer unlocks.
        </div>
      )}
    </div>
  );
}
