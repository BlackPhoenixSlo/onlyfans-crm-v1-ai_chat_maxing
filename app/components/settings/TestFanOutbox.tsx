"use client";

import { useState } from "react";
import { ChevronDown, ChevronRight, Download } from "lucide-react";

import { automationLabel } from "@/components/messages/MessageRowGeneric";
import { Badge, Button } from "@/components/ui/primitives";
import { downloadTestFan, plainWords, testFanError, type TestFanOutboxRow } from "@/hooks/useTestFan";
import { fmtCents, fmtDateTime } from "@/lib/format";

const ROW_LIMIT = 200; // what the server sends at most

type Filter = "all" | "sent" | "held";

const FILTERS: Array<{ key: Filter; label: string }> = [
  { key: "all", label: "All" },
  { key: "sent", label: "Sent" },
  { key: "held", label: "Held back" },
];

const OUTCOMES: Record<string, { label: string; color: "ok" | "warn" | "err" | "muted" | "info" }> = {
  sent: { label: "Sent", color: "ok" },
  skipped: { label: "Held back", color: "warn" },
  scheduled: { label: "Waiting", color: "info" },
  not_run: { label: "Not run in the test", color: "muted" },
  error: { label: "Error", color: "err" },
  leak: { label: "Blocked", color: "err" },
};

const isPayment = (row: TestFanOutboxRow) =>
  row.outcome === "skipped" && row.event_type === "unlock_verified";

function shown(row: TestFanOutboxRow, filter: Filter): boolean {
  if (filter === "sent") return row.outcome === "sent";
  if (filter === "held") return row.outcome === "skipped" && !isPayment(row);
  return true;
}

function OutboxRow({ row, onShow }: { row: TestFanOutboxRow; onShow: (() => void) | null }) {
  const outcome = isPayment(row)
    ? { label: "Payment received", color: "ok" as const }
    : OUTCOMES[row.outcome] ?? { label: plainWords(row.outcome), color: "muted" as const };
  const automation = plainWords(automationLabel(row.automation) ?? "");
  return (
    <li className="rounded-lg border border-border px-3 py-2 space-y-1 text-xs">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Badge color={outcome.color}>{outcome.label}</Badge>
        {automation && <span className="font-medium text-fg">{automation}</span>}
        {row.price_cents > 0 && <span className="text-fg">{fmtCents(row.price_cents)}</span>}
        {row.media.length > 0 && (
          <span className="text-fg-dim">
            {row.media.length} {row.media.length === 1 ? "attachment" : "attachments"}
          </span>
        )}
        <span className="text-fg-dim">{fmtDateTime(row.at)}</span>
      </div>
      {row.event && <div className="text-fg-dim">Because of: {row.event}</div>}
      {row.text && <p className="text-fg whitespace-pre-wrap break-words">{row.text}</p>}
      <p className="text-fg-dim break-words">{row.reason}</p>
      {onShow && (
        <Button size="sm" variant="ghost" className="-ml-3" onClick={onShow}>
          Show in chat
        </Button>
      )}
    </li>
  );
}

interface Props {
  accountId: string;
  rows: TestFanOutboxRow[];
  canDownload: boolean;
  messageIds: ReadonlySet<number>;
  onShowMessage: (messageId: number) => void;
}

export default function TestFanOutbox({ accountId, rows, canDownload, messageIds, onShowMessage }: Props) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState<Filter>("all");
  const [downloading, setDownloading] = useState(false);
  const [downloadErr, setDownloadErr] = useState<string | null>(null);

  const visible = rows.filter((row) => shown(row, filter));

  async function download() {
    setDownloading(true);
    setDownloadErr(null);
    try {
      await downloadTestFan(accountId);
    } catch (e) {
      setDownloadErr(testFanError(e, "The download did not work. Please try again."));
    } finally {
      setDownloading(false);
    }
  }

  return (
    <section className="rounded-xl border border-border p-3 space-y-2" aria-label="What the automations did">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="flex items-center gap-1.5 text-sm font-medium text-fg text-left max-md:min-h-11"
        >
          {open ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
          What the automations did ({rows.length})
        </button>
        <Button size="sm" variant="secondary" disabled={!canDownload || downloading} onClick={() => void download()}>
          <Download size={13} aria-hidden />
          {downloading ? "Preparing…" : "Download this test"}
        </Button>
      </div>

      {downloadErr && <p role="alert" className="text-xs text-err break-words">{downloadErr}</p>}

      {open && (
        <>
          <p className="text-xs text-fg-dim">
            Every message they sent, planned or held back in this test, newest first.
            {rows.length >= ROW_LIMIT && ` These are the latest ${ROW_LIMIT}; the download has all of them.`}
          </p>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="Show">
            {FILTERS.map((f) => (
              <Button
                key={f.key}
                size="sm"
                variant={filter === f.key ? "primary" : "secondary"}
                aria-pressed={filter === f.key}
                onClick={() => setFilter(f.key)}
              >
                {f.label}
              </Button>
            ))}
          </div>
          {visible.length === 0 ? (
            <p className="text-xs text-fg-dim py-2">
              {rows.length === 0
                ? "Nothing yet. Write a message as the fan, and you will see here what happens."
                : "Nothing of this kind in this test."}
            </p>
          ) : (
            <ul className="max-h-96 overflow-y-auto space-y-1.5">
              {visible.map((row) => {
                const messageId = row.message_id;
                const inChat = messageId != null && messageIds.has(messageId);
                return (
                  <OutboxRow
                    key={row.id}
                    row={row}
                    onShow={inChat ? () => onShowMessage(messageId) : null}
                  />
                );
              })}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
