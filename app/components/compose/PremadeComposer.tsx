"use client";

/**
 * PremadeComposer — modal for the two automation-backed "ready-made" features:
 *
 *   kind="auto_posts"   (P1/P2) — a list of feed posts, sent one by one; each
 *                        optionally auto-deletes after N hours (a self-cleaning
 *                        feed). Submits {posts:[…]}.
 *   kind="mass_premade" (P3)    — a list of ready broadcasts; each can resend
 *                        later and/or auto-unsend on a timer. Submits {messages:[…]}.
 *
 * Unlike MassMessageComposer (which hits /api/of/v2/messages/queue for an
 * immediate send), this enqueues a one-shot automation job via
 * POST /admin/automation/enqueue — the worker runs it on the next tick and
 * chains the follow-up delete/resend jobs itself. The whole list rides in the
 * job payload; the automation drips it out one item at a time.
 *
 * `dry_run` enqueues a plan-only job (no real post/send) — the plan lands in
 * the run's stats on the Automations page.
 */

import { useMemo, useState } from "react";
import { useMutation } from "@tanstack/react-query";

import { useEmployee } from "@/contexts/EmployeeContext";
import { fanIdFromParam, isValidFanId, type FanId } from "@/lib/fanId";
import { relay, type VaultMedia } from "@/lib/relay";
import { sanitizePriceInput } from "@/lib/priceInput";
import { ListColumn, SYSTEM_AUDIENCES, SysChip, useFanLists } from "@/components/audience/fanLists";
import { VaultPicker } from "@/components/chat/VaultPicker";
import { useActiveAccounts } from "@/hooks/useAccounts";
import { useAllModelsInclude } from "@/hooks/useAllModelsInclude";
import { useVaultLists } from "@/hooks/useVaultMedia";

import { AccountPicker } from "./AccountPicker";

type Kind = "auto_posts" | "mass_premade";

/** One per-account result of an all-models fan-out enqueue. */
interface FanOutResult {
  accountId: string;
  ok: boolean;
  error?: string;
}

interface Row {
  // Text variant POOL — one is picked at random per fire. Always ≥1 entry.
  texts: string[];
  // Image POOL (pre-picked vault media) — mediaCount are sampled per fire.
  media: VaultMedia[];
  // Vault FOLDER pool — non-DRM photos from this folder join the pool at fire
  // time (backend `media_folder_id`). "" = none. Combines with `media` above.
  folderId: string;
  mediaCount: string; // images per fire (default 1)
  // Free-preview POOL (auto_posts, PAID posts only) — its picks are added to the
  // attachment set and shown FREE as the teaser (`previews` ⊆ mediaFiles). Same
  // pool shape as the image pool above. Ignored for free posts + mass_premade.
  previewMedia: VaultMedia[];
  previewFolderId: string;
  previewCount: string; // free previews per fire (default 1)
  // shared timer
  delayMinutes: string;
  // auto_posts
  hoursToLive: string;
  // PPV price in DOLLARS ("" / "0" = free; >0 = paywalled). Applies to BOTH
  // kinds — auto_posts (→ create_post) and mass_premade (→ send_mass_message);
  // a PPV post/message needs ≥1 image. Sent as `price`, stored as price_cents.
  price: string;
  // mass_premade
  onlineOnly: boolean;
  unsendAfterHours: string;
  resendAfterHours: string;
  resendCount: string;
  // mass_premade audience (Mass Online parity). `includes`/`excludes` hold a mix
  // of system-audience ids ('fans'/'following') and custom-list ids — they go to
  // OF as `user_lists` / `excluded_user_lists`. The hour/limit knobs resolve
  // server-side via audiences.resolve_mass_audience (DB-sourced fan ids).
  includes: string[];
  excludes: string[];
  excludeRepliedHours: string; // → exclude_replied_hours (fans we replied to)
  excludeInboundHours: string; // → exclude_inbound_hours (fans who messaged us)
  unreadLimit: string;         // → unread_limit (fans with unread msgs)
  recentChatHours: string;     // → recent_chat_hours (chatted-with → include)
  recentChatLimit: string;     // → recent_chat_limit (cap the recent-chat add)
  /** Saved item fields this form has no control for: handed back as they came. */
  kept: Record<string, unknown>;
}

/** Item keys the form itself writes (rowToItem). */
const ITEM_KEYS = [
  "text", "texts", "media_files", "media_folder_id", "media_count", "delay_minutes", "price",
  "preview_media_files", "preview_media_folder_id", "preview_media_count", "hours_to_live",
  "online_only", "unsend_after_hours", "resend_count", "resend_after_hours", "user_lists",
  "excluded_user_lists", "exclude_replied_hours", "exclude_inbound_hours", "unread_limit",
  "recent_chat_hours", "recent_chat_limit",
];
/** Top-level payload keys the form itself writes. */
const PAYLOAD_KEYS = ["posts", "messages", "resend_count", "resend_after_hours"];

function without(o: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));
}

function blankRow(): Row {
  return {
    texts: [""],
    media: [],
    folderId: "",
    mediaCount: "",
    previewMedia: [],
    previewFolderId: "",
    previewCount: "",
    delayMinutes: "",
    hoursToLive: "",
    price: "",
    onlineOnly: true,
    unsendAfterHours: "",
    resendAfterHours: "",
    resendCount: "",
    // Default audience mirrors Mass Online: fans + following both included.
    includes: ["fans", "following"],
    excludes: [],
    excludeRepliedHours: "",
    excludeInboundHours: "",
    unreadLimit: "",
    recentChatHours: "",
    recentChatLimit: "",
    kept: {},
  };
}

/** Number/anything → the string an input expects ("" when unset), the inverse
 *  of posNum/nonNegInt below — used to re-seed a row from a saved payload. */
function numStr(v: unknown): string {
  return v === undefined || v === null ? "" : String(v);
}

/** Reverse of `rowToItem` — turn one saved payload entry back into an editable
 *  Row so "Re-compose" opens pre-filled instead of blank. Media re-seeds as
 *  id-only stubs (no thumbnail until re-picked, but the ids round-trip exactly). */
function itemToRow(it: Record<string, unknown>): Row {
  const r = blankRow();
  if (typeof it.text === "string") r.texts = [it.text];
  else if (Array.isArray(it.texts) && it.texts.length) {
    r.texts = (it.texts as unknown[]).map(String);
  }
  if (Array.isArray(it.media_files)) {
    r.media = (it.media_files as unknown[])
      .filter(isValidFanId)
      .map((id) => ({ id, type: "photo" }) as VaultMedia);
  }
  r.folderId = it.media_folder_id != null ? String(it.media_folder_id) : "";
  r.mediaCount = numStr(it.media_count);
  if (Array.isArray(it.preview_media_files)) {
    r.previewMedia = (it.preview_media_files as unknown[])
      .filter(isValidFanId)
      .map((id) => ({ id, type: "photo" }) as VaultMedia);
  }
  r.previewFolderId = it.preview_media_folder_id != null ? String(it.preview_media_folder_id) : "";
  r.previewCount = numStr(it.preview_media_count);
  r.delayMinutes = numStr(it.delay_minutes);
  // auto_posts
  r.hoursToLive = numStr(it.hours_to_live);
  r.price = numStr(it.price);
  // mass_premade — online_only is only persisted when true, so absence = off.
  r.onlineOnly = Boolean(it.online_only);
  r.unsendAfterHours = numStr(it.unsend_after_hours);
  r.resendAfterHours = numStr(it.resend_after_hours);
  r.resendCount = numStr(it.resend_count);
  r.includes = Array.isArray(it.user_lists) ? (it.user_lists as unknown[]).map(String) : [];
  r.excludes = Array.isArray(it.excluded_user_lists)
    ? (it.excluded_user_lists as unknown[]).map(String)
    : [];
  r.excludeRepliedHours = numStr(it.exclude_replied_hours);
  r.excludeInboundHours = numStr(it.exclude_inbound_hours);
  r.unreadLimit = numStr(it.unread_limit);
  r.recentChatHours = numStr(it.recent_chat_hours);
  r.recentChatLimit = numStr(it.recent_chat_limit);
  r.kept = without(it, ITEM_KEYS);
  return r;
}

/** Seed the repeating rows from a saved `{posts|messages:[…]}` payload (the
 *  inverse of buildComposePayload). Empty/missing → one blank row. */
function payloadToRows(
  payload: Record<string, unknown> | undefined,
  posts: boolean,
): Row[] {
  const arr = posts ? payload?.posts : payload?.messages;
  if (!Array.isArray(arr) || arr.length === 0) return [blankRow()];
  return arr.map((it) => itemToRow((it ?? {}) as Record<string, unknown>));
}

/** A blank/zero/garbage string → undefined; a positive number → the number.
 *  Keeps unset knobs out of the payload so the automation treats them as
 *  "not applied" (e.g. no hours_to_live = keep the post forever). */
function posNum(s: string): number | undefined {
  const n = Number(s);
  return s.trim() !== "" && Number.isFinite(n) && n > 0 ? n : undefined;
}
function nonNegInt(s: string): number | undefined {
  const n = Number(s);
  return s.trim() !== "" && Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
}

/** Modal wrapper around the shared form — used from TopNav's "+ New" menu. */
export function PremadeComposer({
  open,
  onClose,
  kind,
}: {
  open: boolean;
  onClose: () => void;
  kind: Kind;
}) {
  if (!open) return null;
  const title =
    kind === "auto_posts"
      ? "Auto Posts (self-cleaning feed)"
      : "Premade Mass (send · resend · unsend)";
  return (
    <div
      className="fixed inset-0 z-50 bg-black/50 grid place-items-center p-0 sm:p-4"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full h-full sm:h-auto max-w-none sm:max-w-[640px] max-h-none sm:max-h-[90vh] flex flex-col bg-panel border-0 sm:border border-border rounded-none sm:rounded-xl shadow-2xl"
      >
        <header className="px-4 py-3 border-b border-border flex items-center justify-between">
          <h2 className="text-sm font-semibold">{title}</h2>
          <button
            type="button"
            onClick={onClose}
            className="text-fg-dim hover:text-fg text-lg leading-none w-11 h-11 -mr-2 -my-2 grid place-items-center shrink-0 md:w-auto md:h-auto md:mr-0 md:my-0 md:inline"
            title="Close"
          >×</button>
        </header>
        <div className="flex-1 overflow-y-auto p-4">
          <PremadeForm kind={kind} onDone={onClose} />
        </div>
      </div>
    </div>
  );
}

/** The inline form (account picker + repeating rows + dry-run + submit). Used
 *  both inside the modal above and embedded in the Automations page panel.
 *
 *  Return-payload mode: pass `onComposePayload` and the form STOPS enqueuing —
 *  the submit button becomes "Use in rule" and calls back with the same
 *  `{posts:[…]}` / `{messages:[…]}` payload it would have enqueued, so the
 *  RuleEditor can store it on an automation_rule. `forcedAccountId` pins the
 *  account (a rule is single-account) and hides the picker + all-models switch. */
export function PremadeForm({
  kind,
  onDone,
  forcedAccountId,
  onComposePayload,
  initialPayload,
}: {
  kind: Kind;
  /** Optional — called after a successful enqueue (the modal uses it to close). */
  onDone?: () => void;
  /** Pin the account (return-payload mode); hides the picker + all-models. */
  forcedAccountId?: string;
  /** Return-payload mode: receive the built payload instead of enqueuing. */
  onComposePayload?: (payload: Record<string, unknown>) => void;
  /** Re-compose mode: seed the rows + repost cycle from a previously saved
   *  `{posts|messages:[…]}` payload so editing an existing rule isn't blank. */
  initialPayload?: Record<string, unknown>;
}) {
  const posts = kind === "auto_posts";
  const composeMode = !!onComposePayload;
  const { current: currentEmployee } = useEmployee();
  const [accountId, setAccountId] = useState<string | null>(forcedAccountId ?? null);
  const [rows, setRows] = useState<Row[]>(() => payloadToRows(initialPayload, posts));
  const [dryRun, setDryRun] = useState(false);
  // Auto Posts repost CYCLE (list-level, not per-row): re-post the whole list
  // after it finishes. Baked into the auto_posts payload, not the rule cadence.
  const [postsResendAfterHours, setPostsResendAfterHours] = useState(() =>
    posts ? numStr(initialPayload?.resend_after_hours) : "",
  );
  const [postsResendCount, setPostsResendCount] = useState(() =>
    posts ? numStr(initialPayload?.resend_count) : "",
  );
  const [pickerFor, setPickerFor] = useState<number | null>(null);
  const [previewPickerFor, setPreviewPickerFor] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [okMsg, setOkMsg] = useState<string | null>(null);

  // All-models fan-out — enqueue the same job for every active model at once
  // (mirrors MassMessageComposer). Text-only: images are per-account vault ids,
  // so there's no single id that means the same media across every model.
  const [allModels, setAllModels] = useState(false);
  const activeAccounts = useActiveAccounts();
  const { isIncluded, toggle: toggleAllModelsInclude } = useAllModelsInclude();
  const broadcastAccounts = useMemo(
    () => activeAccounts.filter((a) => isIncluded(a.id)),
    [activeAccounts, isIncluded],
  );

  // Only fetched for broadcasts, once an account is set.
  const { customLists, isLoading: listsLoading } = useFanLists(posts ? null : accountId);

  // Vault folders for the per-row folder pool (same hook as AutoStoriesTab).
  // Only folders WITH photos — posts/mass attach photos. Disabled in all-models.
  const foldersQ = useVaultLists(accountId, !allModels);
  const photoFolders = useMemo(
    () => (foldersQ.data?.list ?? []).filter((f) => (f.photosCount ?? 0) > 0),
    [foldersQ.data],
  );

  function patchRow(i: number, patch: Partial<Row>) {
    setRows((prev) => prev.map((r, idx) => (idx === i ? { ...r, ...patch } : r)));
  }
  // ── Per-row audience toggles (mass_premade). includes/excludes mix system
  //    ids + custom-list ids, mutually exclusive per id (same UX as Mass Online).
  function mutAudience(i: number, fn: (inc: Set<string>, exc: Set<string>) => void) {
    setRows((prev) => prev.map((r, idx) => {
      if (idx !== i) return r;
      const inc = new Set(r.includes);
      const exc = new Set(r.excludes);
      fn(inc, exc);
      return { ...r, includes: [...inc], excludes: [...exc] };
    }));
  }
  function toggleSystemInclude(i: number, id: string) {
    mutAudience(i, (inc, exc) => {
      exc.delete(id);
      if (inc.has(id)) inc.delete(id);
      else inc.add(id);
    });
  }
  function toggleListInclude(i: number, id: string) {
    mutAudience(i, (inc, exc) => {
      if (inc.has(id)) inc.delete(id);
      else { inc.add(id); exc.delete(id); }
    });
  }
  function toggleListExclude(i: number, id: string) {
    mutAudience(i, (inc, exc) => {
      if (exc.has(id)) exc.delete(id);
      else { exc.add(id); inc.delete(id); }
    });
  }
  /** Media, folders, custom lists and kept fields are ids of ONE account. */
  function changeAccount(id: string | null) {
    setAccountId(id);
    const sysIds = new Set(SYSTEM_AUDIENCES.map((a) => a.id));
    setRows((prev) => prev.map((r) => ({
      ...r,
      media: [], folderId: "", previewMedia: [], previewFolderId: "",
      includes: r.includes.filter((x) => sysIds.has(x)), excludes: [], kept: {},
    })));
  }
  function addRow() {
    setRows((prev) => [...prev, blankRow()]);
  }
  function removeRow(i: number) {
    setRows((prev) => (prev.length <= 1 ? prev : prev.filter((_, idx) => idx !== i)));
  }
  // Text-variant pool helpers (one row → many text variants, random one sent).
  function patchText(i: number, ti: number, val: string) {
    setRows((prev) => prev.map((r, idx) =>
      idx === i ? { ...r, texts: r.texts.map((t, k) => (k === ti ? val : t)) } : r));
  }
  function addText(i: number) {
    setRows((prev) => prev.map((r, idx) => (idx === i ? { ...r, texts: [...r.texts, ""] } : r)));
  }
  function removeText(i: number, ti: number) {
    setRows((prev) => prev.map((r, idx) =>
      idx === i
        ? { ...r, texts: r.texts.length <= 1 ? r.texts : r.texts.filter((_, k) => k !== ti) }
        : r));
  }
  function reset() {
    setRows([blankRow()]);
    setDryRun(false);
    setPostsResendAfterHours("");
    setPostsResendCount("");
    setError(null);
    setOkMsg(null);
  }

  /** Build the per-item payload entry from a row, dropping unset knobs. The
   *  text/image POOLS go to the backend, which randomises per fire. */
  function rowToItem(r: Row): Record<string, unknown> {
    const media = r.media.map((m) => m.id as FanId).filter(isValidFanId);
    const texts = r.texts.map((t) => t.trim()).filter(Boolean);
    // The kept fields name fans, lists and media of one account.
    const item: Record<string, unknown> = allModels ? {} : { ...r.kept };
    // OF refuses a preview that is not among the item's media ("Wrong preview").
    // What a folder pool holds is unknown here, so its previews stay.
    if (Array.isArray(item.previews) && !r.folderId) {
      const previews = item.previews.filter((id) => media.some((m) => String(m) === String(id)));
      if (previews.length) item.previews = previews;
      else delete item.previews;
    }
    // One variant → a plain `text`; many → a `texts` pool (random per fire).
    if (texts.length === 1) item.text = texts[0];
    else if (texts.length > 1) item.texts = texts;
    // Images are per-account vault ids — omit them entirely in all-models mode.
    if (!allModels) {
      const folderId = fanIdFromParam(r.folderId);
      if (media.length) item.media_files = media;        // pre-picked pool
      if (folderId) item.media_folder_id = folderId;     // whole-folder pool
      if (media.length || folderId) {
        const mc = posNum(r.mediaCount);
        if (mc) item.media_count = Math.floor(mc);       // sampled per fire (default 1)
      }
    }
    const delay = posNum(r.delayMinutes);
    if (delay) item.delay_minutes = delay;
    // PPV price (dollars) — BOTH kinds support it (auto_posts→create_post,
    // mass_premade→send_mass_message both read `price`). Only emit when >0 so a
    // free post/message drops the knob entirely (matches the backend's
    // `price or 0` default).
    const price = Number(r.price);
    if (Number.isFinite(price) && price > 0) item.price = price;
    // Free-preview pool (auto_posts + PAID only) — its picks become free teasers
    // on the paywalled post. Backend unions them into media_files so previews are
    // always a valid subset. Per-account vault ids, so off in all-models mode.
    if (posts && !allModels && Number.isFinite(price) && price > 0) {
      const pmedia = r.previewMedia.map((m) => m.id as FanId).filter(isValidFanId);
      const pfolder = fanIdFromParam(r.previewFolderId);
      if (pmedia.length) item.preview_media_files = pmedia;
      if (pfolder) item.preview_media_folder_id = pfolder;
      if (pmedia.length || pfolder) {
        const pc = posNum(r.previewCount);
        if (pc) item.preview_media_count = Math.floor(pc);
      }
    }
    if (posts) {
      const htl = posNum(r.hoursToLive);
      if (htl) item.hours_to_live = htl;
    } else {
      if (r.onlineOnly) item.online_only = true;
      const uah = posNum(r.unsendAfterHours);
      if (uah) item.unsend_after_hours = uah;
      const rc = nonNegInt(r.resendCount);
      const rah = posNum(r.resendAfterHours);
      if (rc && rc > 0 && rah) {
        item.resend_count = rc;
        item.resend_after_hours = rah;
      }
      // Audience (Mass Online parity): system + custom list ids → user_lists /
      // excluded_user_lists; the hour/limit knobs resolve server-side. In
      // all-models mode custom-list ids don't map across accounts, so keep only
      // the system audiences (fans/following).
      const sysIds = new Set(SYSTEM_AUDIENCES.map((a) => a.id));
      const inc = allModels ? r.includes.filter((id) => sysIds.has(id)) : r.includes;
      const exc = allModels ? [] : r.excludes;
      if (inc.length) item.user_lists = inc;
      if (exc.length) item.excluded_user_lists = exc;
      const erh = posNum(r.excludeRepliedHours);
      if (erh) item.exclude_replied_hours = erh;
      const eih = posNum(r.excludeInboundHours);
      if (eih) item.exclude_inbound_hours = eih;
      const ul = nonNegInt(r.unreadLimit);
      if (ul && ul > 0) item.unread_limit = ul;
      const rch = posNum(r.recentChatHours);
      if (rch) item.recent_chat_hours = rch;
      const rcl = nonNegInt(r.recentChatLimit);
      if (rcl && rcl > 0) item.recent_chat_limit = rcl;
    }
    return item;
  }

  /** Auto Posts list-level repost cycle, dropped from the payload when unset. */
  function postsCyclePayload(): Record<string, number> {
    if (!posts) return {};
    const rah = posNum(postsResendAfterHours);
    const rc = nonNegInt(postsResendCount);
    return rc && rc > 0 && rah ? { resend_count: rc, resend_after_hours: rah } : {};
  }

  /** Enqueue one job for one account; returns the new job id. */
  async function enqueueFor(aid: string, items: Record<string, unknown>[]) {
    const payload = posts
      ? { posts: items, dry_run: dryRun, ...postsCyclePayload() }
      : { messages: items, dry_run: dryRun };
    const resp = await relay.post<{ enqueued_job_id: number }>(
      "/admin/automation/enqueue",
      { account_id: aid, kind, payload },
      { accountId: aid, employeeId: currentEmployee?.id },
    );
    return resp.enqueued_job_id;
  }

  const submit = useMutation({
    mutationFn: async () => {
      const items = rows
        .map(rowToItem)
        // In all-models mode media is stripped, so an item is valid on text alone.
        .filter((it) => !!it.text || Array.isArray(it.texts)
          || Array.isArray(it.media_files) || it.media_folder_id != null);
      if (items.length === 0) {
        throw new Error(
          allModels ? "Add at least one post with text" : "Add at least one post with text or media",
        );
      }

      if (allModels) {
        const targets = broadcastAccounts.map((a) => a.id);
        if (targets.length === 0) throw new Error("No active models to broadcast from");
        const fan: FanOutResult[] = [];
        for (const aid of targets) {
          try {
            await enqueueFor(aid, items);
            fan.push({ accountId: aid, ok: true });
          } catch (e) {
            fan.push({ accountId: aid, ok: false, error: (e as Error).message });
          }
        }
        return { fan, count: items.length };
      }

      if (!accountId) throw new Error("Pick an account");
      const jobId = await enqueueFor(accountId, items);
      return { jobId, count: items.length };
    },
    onSuccess: ({ jobId, fan, count }) => {
      setError(null);
      const noun = `${count} ${posts ? "post" : "message"}${count === 1 ? "" : "s"}`;
      const dry = dryRun ? " (dry run — plan only, nothing sent)" : "";
      if (fan) {
        const okN = fan.filter((r) => r.ok).length;
        const failed = fan.filter((r) => !r.ok);
        setOkMsg(
          `Enqueued ${noun} on ${okN}/${fan.length} models${dry}. The worker runs them within ~30s.` +
            (failed.length ? ` Failed: ${failed.map((f) => f.accountId).join(", ")}.` : ""),
        );
      } else {
        setOkMsg(`Enqueued job #${jobId} — ${noun}${dry}. The worker runs it within ~30s.`);
      }
      setRows([blankRow()]);
    },
    onError: (err: Error) => {
      setOkMsg(null);
      setError(err.message);
    },
  });

  /** Build the same `{posts|messages:[…]}` payload the enqueue path sends, but
   *  return it (return-payload mode) instead of POSTing — null if no usable row.
   *  Saved keys the form has no control for (`dry_run`) go back as they came. */
  function buildComposePayload(): Record<string, unknown> | null {
    const items = rows
      .map(rowToItem)
      .filter((it) => !!it.text || Array.isArray(it.texts)
        || Array.isArray(it.media_files) || it.media_folder_id != null);
    if (items.length === 0) return null;
    return {
      ...without(initialPayload ?? {}, PAYLOAD_KEYS),
      ...(posts ? { posts: items, ...postsCyclePayload() } : { messages: items }),
    };
  }

  function useInRule() {
    setError(null);
    const payload = buildComposePayload();
    if (!payload) {
      setError(posts ? "Add at least one post with text or media"
                     : "Add at least one message with text or media");
      return;
    }
    onComposePayload?.(payload);
  }

  // Surface the optional onDone after a successful enqueue (modal closes; the
  // embedded panel passes nothing and just shows the success line).
  void onDone;

  return (
    <>
      <div className="space-y-3">
        {/* All-models switch — fan the same job out to every active model.
         *  Text-only (images are per-account vault ids). Hidden in return-payload
         *  mode: a rule targets exactly one account (forcedAccountId). */}
        {!composeMode && (
          <label className="flex items-center gap-2 text-xs cursor-pointer select-none">
            <input
              type="checkbox"
              checked={allModels}
              onChange={(e) => setAllModels(e.target.checked)}
            />
            <span className="font-medium">{posts ? "Post from ALL models" : "Broadcast from ALL models"}</span>
            <span className="text-fg-dim">
              ({broadcastAccounts.length}/{activeAccounts.length} included)
            </span>
          </label>
        )}

        {composeMode ? null : allModels ? (
          <div className="flex flex-wrap gap-1.5">
            {activeAccounts.map((a) => {
              const inc = isIncluded(a.id);
              return (
                <button
                  key={a.id}
                  type="button"
                  onClick={() => toggleAllModelsInclude(a.id)}
                  title={inc ? "Click to exclude from broadcast" : "Click to include"}
                  className={
                    "flex items-center gap-1.5 px-2 py-1 rounded-full text-[11px] border transition-colors " +
                    (inc
                      ? "bg-bg-elev-1 border-border text-fg"
                      : "bg-bg border-border/60 text-fg-dim line-through opacity-60")
                  }
                >
                  <span className="w-2 h-2 rounded-full shrink-0" style={{ background: a.color || "#666" }} />
                  <span>{a.nickname || a.id}</span>
                </button>
              );
            })}
            {activeAccounts.length === 0 && (
              <span className="text-[11px] text-fg-dim">No active sessions.</span>
            )}
          </div>
        ) : (
          <AccountPicker value={accountId} onChange={changeAccount} />
        )}

          <div className="text-[11px] text-fg-dim border border-dashed border-border rounded-md py-2 px-3 leading-relaxed">
            {allModels
              ? "Text only — a random text variant is picked each time it fires (images are per-account, so they're off for all-models). "
              : "Add text variants and an image pool — pick individual images and/or a whole vault folder; a random text + random image(s) are picked each time it fires. "}
            {posts
              ? "Each post goes out one at a time (per-post delay staggers them). Set hours-to-live to auto-delete; blank = keep."
              : "Each broadcast goes to fans online now (toggle off for all fans). Set auto-unsend to clean up later; set resend to re-send on a timer (keep gaps ≥ a few minutes — OF rate-limits back-to-back sends)."}
          </div>

          {rows.map((r, i) => (
            <div key={i} className="border border-border rounded-md p-3 space-y-2 relative">
              <div className="flex items-center justify-between">
                <span className="text-[11px] uppercase tracking-wide text-fg-dim">
                  {posts ? "Post" : "Message"} {i + 1}
                </span>
                {rows.length > 1 && (
                  <button
                    type="button"
                    onClick={() => removeRow(i)}
                    className="text-[11px] text-err hover:underline"
                  >remove</button>
                )}
              </div>

              {Object.keys(r.kept).length > 0 && !allModels && (
                <div className="text-[11px] text-fg-dim">
                  Kept from the rule&apos;s JSON: {Object.keys(r.kept).join(", ")}
                </div>
              )}

              {/* Text variant POOL — a random one is sent each fire. */}
              <div className="space-y-1.5">
                {r.texts.map((t, ti) => (
                  <div key={ti} className="flex items-start gap-1.5">
                    <textarea
                      value={t}
                      onChange={(e) => patchText(i, ti, e.target.value)}
                      placeholder={
                        r.texts.length > 1
                          ? `Variant ${ti + 1} (random one sent)`
                          : posts ? "Post caption…" : "Broadcast text…"
                      }
                      rows={2}
                      className="flex-1 bg-bg border border-border rounded-md px-3 py-2 text-base md:text-sm placeholder:text-muted focus:outline-none focus:border-accent resize-y"
                    />
                    {r.texts.length > 1 && (
                      <button
                        type="button"
                        onClick={() => removeText(i, ti)}
                        title="Remove this variant"
                        className="text-fg-dim hover:text-err text-sm leading-none mt-2"
                      >×</button>
                    )}
                  </div>
                ))}
                <button
                  type="button"
                  onClick={() => addText(i)}
                  className="text-[11px] text-accent hover:underline"
                >
                  + add text variant{r.texts.length > 1 ? ` (${r.texts.length})` : ""}
                </button>
              </div>

              {/* Image POOL — pre-picked vault media AND/OR a whole vault folder.
               *  Both feed one pool; `media_count` is sampled from it per fire.
               *  Hidden in all-models mode (vault ids are per-account). */}
              {allModels ? (
                <div className="text-[11px] text-fg-dim italic">
                  Text only — images aren’t available when {posts ? "posting" : "broadcasting"} from all models.
                </div>
              ) : (
                <div className="space-y-2">
                  {/* Whole-folder pool. */}
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-[11px] text-fg-dim">📁 Folder pool</span>
                    <select
                      value={r.folderId}
                      onChange={(e) => patchRow(i, { folderId: e.target.value })}
                      disabled={!accountId || foldersQ.isLoading}
                      className="text-[11px] bg-bg border border-border rounded-md px-2 py-1 text-fg focus:outline-none focus:border-accent disabled:opacity-50 max-w-[260px]"
                    >
                      <option value="">
                        {!accountId
                          ? "— pick an account first —"
                          : foldersQ.isLoading
                            ? "Loading folders…"
                            : photoFolders.length === 0 ? "— no photo folders —" : "— none —"}
                      </option>
                      {photoFolders.map((f) => (
                        <option key={f.id} value={String(f.id)}>
                          {f.name} ({f.photosCount} photos)
                        </option>
                      ))}
                    </select>
                  </div>

                  {/* Pre-picked image pool. */}
                  <div className="flex items-center gap-2 flex-wrap">
                    <button
                      type="button"
                      onClick={() => setPickerFor(i)}
                      disabled={!accountId}
                      className="text-[11px] px-2 py-1 rounded border border-border hover:border-border-light text-fg-dim hover:text-fg disabled:opacity-50"
                    >
                      {r.media.length ? `🖼 ${r.media.length} in pool` : "🖼 Pick image pool"}
                    </button>
                    {r.media.length > 0 && (
                      <button
                        type="button"
                        onClick={() => patchRow(i, { media: [] })}
                        className="text-[11px] text-fg-dim hover:text-err"
                      >clear</button>
                    )}
                  </div>

                  {/* How many to attach per fire — sampled from the combined pool
                   *  (picked images ∪ folder). Shown once either source is set. */}
                  {(r.media.length > 0 || r.folderId) && (
                    <label className="flex items-center gap-1 text-[11px] text-fg-dim">
                      <span>send</span>
                      <input
                        type="text"
                        inputMode="numeric"
                        value={r.mediaCount}
                        onChange={(e) => patchRow(i, { mediaCount: e.target.value.replace(/[^0-9]/g, "") })}
                        placeholder="1"
                        className="w-16 md:w-12 bg-bg border border-border rounded-md px-2 py-1 text-base md:text-xs text-fg text-center focus:outline-none focus:border-accent"
                      />
                      <span>
                        image{r.mediaCount === "1" ? "" : "s"} at random per fire
                        {r.media.length > 0 && r.folderId
                          ? ` (from ${r.media.length} picked + folder)`
                          : r.media.length > 0 ? ` (of ${r.media.length} picked)` : " (from folder)"}
                      </span>
                    </label>
                  )}
                </div>
              )}

              {/* PPV price — a priced post/broadcast is paywalled; OF needs at
               *  least one image attached. Blank/0 = free. Both kinds support it
               *  (auto_posts→create_post, mass_premade→send_mass_message). */}
              <div className="flex items-center gap-2">
                <label className="text-[11px] text-fg-dim shrink-0">Price (USD)</label>
                <input
                  type="text"
                  inputMode="decimal"
                  value={r.price}
                  onChange={(e) => patchRow(i, { price: sanitizePriceInput(e.target.value) })}
                  placeholder="0 (free)"
                  className="w-24 bg-bg border border-border rounded-md px-2 py-1.5 text-base md:text-xs text-fg focus:outline-none focus:border-accent"
                />
                {Number(r.price) > 0 ? (
                  <span className="text-warn text-[11px]">
                    🔒 PPV ${Number(r.price).toFixed(2)} · needs an image
                  </span>
                ) : (
                  <span className="text-fg-dim text-[11px]">{posts ? "free post" : "free message"}</span>
                )}
              </div>

              {/* Free-preview pool — PAID auto_posts only. These images post as a
               *  FREE teaser on the paywalled post (the backend adds them to the
               *  attachment set so they're always a valid subset). Same controls
               *  as the image pool above; per-account, so off in all-models. */}
              {posts && !allModels && Number(r.price) > 0 && (
                <div className="space-y-2 border border-warn/30 bg-warn/5 rounded-md p-2.5">
                  <div className="text-[11px] uppercase tracking-wide text-fg-dim">
                    Free preview pool{" "}
                    <span className="opacity-60 normal-case">(shown unlocked as the teaser)</span>
                  </div>
                  {/* Whole-folder preview pool. */}
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-[11px] text-fg-dim">📁 Folder pool</span>
                    <select
                      value={r.previewFolderId}
                      onChange={(e) => patchRow(i, { previewFolderId: e.target.value })}
                      disabled={!accountId || foldersQ.isLoading}
                      className="text-[11px] bg-bg border border-border rounded-md px-2 py-1 text-fg focus:outline-none focus:border-accent disabled:opacity-50 max-w-[260px]"
                    >
                      <option value="">
                        {photoFolders.length === 0 ? "— no photo folders —" : "— none —"}
                      </option>
                      {photoFolders.map((f) => (
                        <option key={f.id} value={String(f.id)}>
                          {f.name} ({f.photosCount} photos)
                        </option>
                      ))}
                    </select>
                  </div>
                  {/* Pre-picked preview pool. */}
                  <div className="flex items-center gap-2 flex-wrap">
                    <button
                      type="button"
                      onClick={() => setPreviewPickerFor(i)}
                      disabled={!accountId}
                      className="text-[11px] px-2 py-1 rounded border border-border hover:border-border-light text-fg-dim hover:text-fg disabled:opacity-50"
                    >
                      {r.previewMedia.length ? `🖼 ${r.previewMedia.length} in preview pool` : "🖼 Pick preview pool"}
                    </button>
                    {r.previewMedia.length > 0 && (
                      <button
                        type="button"
                        onClick={() => patchRow(i, { previewMedia: [] })}
                        className="text-[11px] text-fg-dim hover:text-err"
                      >clear</button>
                    )}
                  </div>
                  {/* How many previews are shown free per fire. */}
                  {(r.previewMedia.length > 0 || r.previewFolderId) && (
                    <label className="flex items-center gap-1 text-[11px] text-fg-dim">
                      <span>show</span>
                      <input
                        type="text"
                        inputMode="numeric"
                        value={r.previewCount}
                        onChange={(e) => patchRow(i, { previewCount: e.target.value.replace(/[^0-9]/g, "") })}
                        placeholder="1"
                        className="w-12 bg-bg border border-border rounded-md px-2 py-1 text-xs text-fg text-center focus:outline-none focus:border-accent"
                      />
                      <span>image{r.previewCount === "1" ? "" : "s"} free per fire</span>
                    </label>
                  )}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {posts ? (
                  <NumField
                    label="Auto-delete after" suffix="hrs · blank = keep"
                    value={r.hoursToLive}
                    onChange={(v) => patchRow(i, { hoursToLive: v })}
                    placeholder="e.g. 6"
                  />
                ) : (
                  <NumField
                    label="Auto-unsend after" suffix="hrs · blank = keep"
                    value={r.unsendAfterHours}
                    onChange={(v) => patchRow(i, { unsendAfterHours: v })}
                    placeholder="e.g. 8"
                  />
                )}
                <NumField
                  label={i === 0 ? "Delay before posting" : "Delay after previous"}
                  suffix="minutes"
                  value={r.delayMinutes}
                  onChange={(v) => patchRow(i, { delayMinutes: v })}
                  placeholder={i === 0 ? "0 (now)" : "e.g. 30"}
                />
                {!posts && (
                  <>
                    <NumField
                      label="Resend this many times" suffix="0 = once"
                      value={r.resendCount}
                      onChange={(v) => patchRow(i, { resendCount: v })}
                      placeholder="0"
                    />
                    <NumField
                      label="…waiting between resends" suffix="hrs"
                      value={r.resendAfterHours}
                      onChange={(v) => patchRow(i, { resendAfterHours: v })}
                      placeholder="e.g. 24"
                    />
                  </>
                )}
              </div>

              {!posts && (
                <div className="border border-border/70 rounded-md p-2.5 space-y-2.5">
                  <div className="text-[11px] uppercase tracking-wide text-fg-dim">
                    Audience
                  </div>

                  <label className="flex items-center gap-2 text-xs cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={r.onlineOnly}
                      onChange={(e) => patchRow(i, { onlineOnly: e.target.checked })}
                    />
                    <span>Only fans online right now</span>
                    <span className="text-fg-dim">(OF resolves at send time)</span>
                  </label>

                  {/* System audiences — include only (OF ignores system names in excludedLists). */}
                  <div className="flex flex-wrap gap-1.5">
                    {SYSTEM_AUDIENCES.map((b) => {
                      const state = r.includes.includes(b.id) ? "in" : "off";
                      return (
                        <SysChip
                          key={b.id}
                          state={state}
                          onClick={() => toggleSystemInclude(i, b.id)}
                          label={b.label}
                        />
                      );
                    })}
                  </div>

                  {/* Custom lists — include / exclude columns. Per-account, so
                   *  hidden in all-models mode (only system audiences apply). */}
                  {!allModels && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1 border-t border-border/50">
                      <div>
                        <div className="text-[11px] text-fg-dim mb-1">Custom lists — include</div>
                        <ListColumn
                          lists={customLists}
                          loading={listsLoading}
                          selected={new Set(r.includes)}
                          onToggle={(id) => toggleListInclude(i, id)}
                          emptyLabel={accountId ? "No custom lists." : "Pick an account."}
                        />
                      </div>
                      <div>
                        <div className="text-[11px] text-fg-dim mb-1">Custom lists — exclude</div>
                        <ListColumn
                          lists={customLists}
                          loading={listsLoading}
                          selected={new Set(r.excludes)}
                          onToggle={(id) => toggleListExclude(i, id)}
                          emptyLabel="—"
                        />
                      </div>
                    </div>
                  )}

                  {/* DB-sourced add/exclude knobs (resolved server-side). */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1 border-t border-border/50">
                    <NumField
                      label="Exclude I replied to" suffix="last N hrs"
                      value={r.excludeRepliedHours}
                      onChange={(v) => patchRow(i, { excludeRepliedHours: v })}
                      placeholder="e.g. 2"
                    />
                    <NumField
                      label="Exclude who messaged me" suffix="last N hrs"
                      value={r.excludeInboundHours}
                      onChange={(v) => patchRow(i, { excludeInboundHours: v })}
                      placeholder="e.g. 2"
                    />
                    <NumField
                      label="Include chatted-with" suffix="last N hrs"
                      value={r.recentChatHours}
                      onChange={(v) => patchRow(i, { recentChatHours: v })}
                      placeholder="(optional)"
                    />
                    <NumField
                      label="…cap recent-chat to" suffix="N fans"
                      value={r.recentChatLimit}
                      onChange={(v) => patchRow(i, { recentChatLimit: v })}
                      placeholder="(optional)"
                    />
                    <NumField
                      label="Include fans with unread" suffix="up to N"
                      value={r.unreadLimit}
                      onChange={(v) => patchRow(i, { unreadLimit: v })}
                      placeholder="(optional)"
                    />
                  </div>
                </div>
              )}
            </div>
          ))}

          <button
            type="button"
            onClick={addRow}
            className="w-full text-xs py-2 rounded border border-dashed border-border text-fg-dim hover:text-fg hover:border-border-light"
          >
            + Add another {posts ? "post" : "message"}
          </button>

          {/* How multiple entries combine — no behaviour, just guidance. */}
          <div className="text-[10px] text-fg-dim leading-relaxed">
            {posts ? (
              <>
                Each <b>post</b> here is published on its own, one after another (staggered by its delay) —
                they’re independent, not combined into one post. Inside a post, the <b>text variants</b> are
                alternatives: one is picked at random per fire, not all sent.
              </>
            ) : (
              <>
                Each <b>message</b> here is sent as its own broadcast to its own audience — they
                <b> don’t exclude each other</b>, so a fan who matches two messages gets both. To avoid
                overlap, narrow each audience or use the “exclude” knobs. Inside a message, the
                <b> text variants</b> are alternatives: one is picked at random per send, not all sent.
              </>
            )}
          </div>

          {/* Auto Posts repost cycle — list-level, re-posts the WHOLE list after
           *  it finishes. Shown in both enqueue + return-payload (rule) modes. */}
          {posts && (
            <div className="border border-border/70 rounded-md p-2.5 space-y-2">
              <div className="text-[11px] uppercase tracking-wide text-fg-dim">
                Repost cycle
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <NumField
                  label="Repost whole list after" suffix="hrs · blank = once"
                  value={postsResendAfterHours}
                  onChange={setPostsResendAfterHours}
                  placeholder="e.g. 24"
                />
                <NumField
                  label="Repost this many times" suffix="0 = once"
                  value={postsResendCount}
                  onChange={setPostsResendCount}
                  placeholder="0"
                />
              </div>
              <div className="text-[10px] text-fg-dim leading-relaxed">
                After the last post goes out, the whole list re-posts after the gap —
                this many extra times. Leave blank to post once. Pair with each
                post’s auto-delete for a self-refreshing feed.
              </div>
            </div>
          )}

          {/* Dry-run is an enqueue-time choice; in return-payload mode the rule
           *  carries its own `dry_run` knob, so hide it here. */}
          {!composeMode && (
            <label className="flex items-center gap-2 text-xs cursor-pointer select-none">
              <input type="checkbox" checked={dryRun} onChange={(e) => setDryRun(e.target.checked)} />
              <span className="font-medium">Dry run</span>
              <span className="text-fg-dim">(plan only — nothing is posted or sent)</span>
            </label>
          )}

          {okMsg && (
            <div className="text-[11px] text-ok border border-ok/30 bg-ok/5 rounded-md px-3 py-2">
              {okMsg}
            </div>
          )}

          <div className="flex items-center justify-end gap-2 sticky bottom-0 z-10 -mx-4 -mb-4 px-4 py-3 bg-panel border-t border-border md:static md:z-auto md:mx-0 md:mb-0 md:px-0 md:pb-0 md:pt-1 md:border-0 md:bg-transparent">
            {error && <span className="text-err text-[11px] mr-auto">{error}</span>}
            <button
              type="button"
              onClick={reset}
              disabled={submit.isPending}
              className="text-xs px-3 py-1.5 rounded border border-border hover:border-border-light text-fg-dim hover:text-fg disabled:opacity-50"
            >
              Reset
            </button>
            {composeMode ? (
              <button
                type="button"
                onClick={useInRule}
                className="text-xs px-4 py-1.5 rounded bg-accent text-white font-medium hover:bg-accent-hover disabled:opacity-50"
              >
                Use in rule
              </button>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setError(null);
                  const real = rows.filter((r) => r.texts.some((t) => t.trim()) || (!allModels && (r.media.length || r.folderId))).length;
                  const verb = posts ? "post" : "broadcast";
                  const note = dryRun ? " (dry run)" : "";
                  const scope = allModels ? ` on ${broadcastAccounts.length} model${broadcastAccounts.length === 1 ? "" : "s"}` : "";
                  if (!confirm(`Enqueue ${real} ${verb}${real === 1 ? "" : "s"}${scope}${note}?`)) return;
                  submit.mutate();
                }}
                disabled={submit.isPending || (allModels ? broadcastAccounts.length === 0 : !accountId)}
                className="text-xs px-4 py-1.5 rounded bg-accent text-white font-medium hover:bg-accent-hover disabled:opacity-50"
              >
                {submit.isPending ? "Enqueuing…" : dryRun ? "Enqueue (dry run)" : "Enqueue"}
              </button>
            )}
          </div>
      </div>

      <VaultPicker
        open={pickerFor !== null}
        onClose={() => setPickerFor(null)}
        accountId={accountId}
        fanId={null}
        initialSelectedIds={pickerFor !== null ? rows[pickerFor].media.map((m) => m.id) : []}
        onConfirm={(picked) => {
          if (pickerFor !== null) patchRow(pickerFor, { media: picked });
          setPickerFor(null);
        }}
      />

      <VaultPicker
        open={previewPickerFor !== null}
        onClose={() => setPreviewPickerFor(null)}
        accountId={accountId}
        fanId={null}
        initialSelectedIds={previewPickerFor !== null ? rows[previewPickerFor].previewMedia.map((m) => m.id) : []}
        onConfirm={(picked) => {
          if (previewPickerFor !== null) patchRow(previewPickerFor, { previewMedia: picked });
          setPreviewPickerFor(null);
        }}
      />
    </>
  );
}

/** Compact labelled numeric input — blank = the knob isn't applied. */
function NumField({
  label, suffix, value, onChange, placeholder,
}: {
  label: string;
  suffix: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
}) {
  return (
    <label className="flex flex-col gap-1 text-[11px] text-fg-dim">
      <span className="leading-tight">{label} <span className="opacity-60">({suffix})</span></span>
      <input
        type="text"
        inputMode="numeric"
        value={value}
        onChange={(e) => onChange(e.target.value.replace(/[^0-9.]/g, ""))}
        placeholder={placeholder}
        className="bg-bg border border-border rounded-md px-2 py-1.5 text-base md:text-xs text-fg focus:outline-none focus:border-accent"
      />
    </label>
  );
}
