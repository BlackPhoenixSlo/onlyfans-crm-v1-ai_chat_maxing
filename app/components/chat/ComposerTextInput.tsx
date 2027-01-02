"use client";

import { memo, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";

import { Button } from "@/components/ui/primitives";
import { cn } from "@/lib/utils";
import { isPhoneViewport } from "@/lib/isPhone";

import { insertAtCursor } from "./EmojiBar";

export interface ComposerTextInputHandle {
  getText(): string;
  setText(next: string): void;
  insertAtCursor(inserted: string): void;
  focus(): void;
}

const ComposerSendActions = memo(function ComposerSendActions({
  canSend,
  scheduleArmed,
  onSendClick,
  onDelaySend,
}: {
  canSend: boolean;
  scheduleArmed: boolean;
  onSendClick: () => void;
  onDelaySend: (delayMinutes: number) => void;
}) {
  const [quickMenuOpen, setQuickMenuOpen] = useState(false);
  const quickMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!canSend) setQuickMenuOpen(false);
  }, [canSend]);

  useEffect(() => {
    if (!quickMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (quickMenuRef.current && !quickMenuRef.current.contains(e.target as Node)) {
        setQuickMenuOpen(false);
      }
    };
    window.addEventListener("pointerdown", onDown);
    return () => window.removeEventListener("pointerdown", onDown);
  }, [quickMenuOpen]);

  return (
    <div className="flex flex-col gap-1.5">
      <div className="relative flex items-stretch" ref={quickMenuRef}>
        <Button
          size="sm"
          onClick={() => {
            setQuickMenuOpen(false);
            onSendClick();
          }}
          disabled={!canSend}
          className="md:rounded-r-none"
        >
          {scheduleArmed ? "Schedule" : "Send"}
        </Button>
        <button
          type="button"
          onClick={() => setQuickMenuOpen((v) => !v)}
          disabled={!canSend}
          title="Send in N minutes"
          className={cn(
            "hidden md:block px-1.5 rounded-r-md border-l border-accent/30 bg-accent text-bg text-xs",
            "hover:opacity-90",
            !canSend && "opacity-40 cursor-not-allowed",
          )}
        >
          ▾
        </button>
        {quickMenuOpen && (
          <div className="absolute right-0 bottom-full mb-1 w-44 bg-panel border border-border rounded-md shadow-lg z-20 overflow-hidden">
            <div className="px-2 py-1.5 text-[10px] text-fg-dim border-b border-border">
              Schedule send
            </div>
            {[1, 3, 5, 7, 10, 15].map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => {
                  setQuickMenuOpen(false);
                  onDelaySend(m);
                }}
                disabled={!canSend}
                className="w-full text-left text-xs px-2.5 py-1.5 hover:bg-bg-elev-1 flex items-center justify-between"
              >
                <span>+{m} min</span>
                <span className="text-[10px] text-fg-dim">
                  {new Date(Date.now() + m * 60_000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                </span>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
});

export const ComposerTextInput = memo(function ComposerTextInput({
  placeholder,
  disabled,
  blocked,
  hasNonTextPayload,
  priceValid,
  scheduleArmed,
  onSubmit,
  ref,
}: {
  placeholder?: string;
  disabled?: boolean;
  blocked: boolean;
  hasNonTextPayload: boolean;
  priceValid: boolean;
  scheduleArmed: boolean;
  onSubmit: (text: string, opts?: { delayMinutes?: number }) => void;
  ref: React.Ref<ComposerTextInputHandle>;
}) {
  const [text, setTextState] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  // Read synchronously by submit/insert before React re-renders.
  const textRef = useRef("");
  const writeText = useCallback((next: string) => {
    textRef.current = next;
    setTextState(next);
  }, []);

  const canSend =
    !disabled &&
    !blocked &&
    (text.trim().length > 0 || hasNonTextPayload) &&
    priceValid;

  useImperativeHandle(ref, () => ({
    getText: () => textRef.current,
    setText: writeText,
    insertAtCursor: (inserted: string) => {
      const ta = textareaRef.current;
      if (!ta) writeText(textRef.current + inserted);
      else insertAtCursor(ta, textRef.current, inserted, writeText);
    },
    focus: () => textareaRef.current?.focus(),
  }), [writeText]);

  // Autofocus the textarea on mount on desktop only. On phones/touch devices,
  // opening a chat must not pop open the virtual keyboard uninvited.
  // ChatSurface mounts after its lazy chunk resolves, so the user may already
  // be typing elsewhere (e.g. inbox search); stealing focus then would route
  // their keystrokes + Enter into a send to this fan.
  useEffect(() => {
    if (isPhoneViewport()) return;
    if (isEditableElement(document.activeElement)) return;
    textareaRef.current?.focus();
  }, []);

  const handleSendClick = useCallback(() => {
    onSubmit(textRef.current);
  }, [onSubmit]);
  const handleDelaySend = useCallback((delayMinutes: number) => {
    onSubmit(textRef.current, { delayMinutes });
  }, [onSubmit]);

  function onKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (canSend) {
        onSubmit(textRef.current);
      }
    }
  }

  return (
    <div className="flex items-end gap-2">
      <textarea
        ref={textareaRef}
        value={text}
        onChange={(e) => writeText(e.target.value)}
        onKeyDown={onKeyDown}
        rows={2}
        disabled={disabled}
        placeholder={placeholder ?? "Type a message…"}
        // text-base on mobile prevents iOS Safari from auto-zooming when a
        // sub-16px input is focused (survives any viewport-meta changes).
        style={{ contain: "layout paint", transform: "translateZ(0)" }}
        className="flex-1 bg-bg border border-border rounded-lg px-3 py-2 text-base md:text-sm placeholder:text-muted focus:outline-none focus:border-accent resize-y min-h-[44px] max-h-48"
      />
      <ComposerSendActions
        canSend={canSend}
        scheduleArmed={scheduleArmed}
        onSendClick={handleSendClick}
        onDelaySend={handleDelaySend}
      />
    </div>
  );
});

function isEditableElement(el: Element | null): boolean {
  return !!el?.matches("input, textarea, select, [contenteditable=''], [contenteditable='true']");
}
