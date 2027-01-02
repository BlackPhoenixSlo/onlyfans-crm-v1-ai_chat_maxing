"use client";

/**
 * MassMessageComposer — modal for broadcasting a single message to many
 * fans via POST /api/of/v2/messages/queue. With `scheduled_date` the
 * relay routes to schedule_mass_message; without it, send_mass_message
 * fires immediately.
 *
 * Audience mirrors the desktop app: include vs exclude columns. Include
 * accepts any combination of OF's five system audiences (fans / recent /
 * following / rebill_off / tagged) and any of the model's custom fan
 * lists. Exclude is custom-lists-only (OF doesn't accept system audience
 * names in excludeUserLists).
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";

import { useActiveAccounts } from "@/hooks/useAccounts";
import { useAllModelsInclude } from "@/hooks/useAllModelsInclude";
import { resolveSmartLists, useSmartListAudience } from "@/hooks/useSmartListAudience";
import { useFunnels } from "@/hooks/useFunnels";
import { useEmployee } from "@/contexts/EmployeeContext";
import type { FanId } from "@/lib/fanId";
import { freePreviewIds } from "@/lib/mediaUrl";
import { relay, type VaultMedia } from "@/lib/relay";
import { VaultPicker } from "@/components/chat/VaultPicker";
import { EmojiPickerButton, EmojiQuickRow, insertAtCursor } from "@/components/chat/EmojiBar";
import { GifPickerButton, GifPickerStrip, type PickedGif } from "@/components/chat/GifPicker";
import { TemplatePicker, templateMediaToVault, type PickedTemplate } from "@/components/chat/TemplatePicker";
import { TagCreatorsPicker, TaggedCreatorChips, type TaggedCreatorChoice } from "@/components/chat/TagCreatorsPicker";
import {
  ListColumn,
  MASS_EXCLUDE_LIST_NAME,
  StandingExcludeNote,
  SYSTEM_AUDIENCES,
  SysChip,
  useStandingExclude,
} from "@/components/audience/fanLists";
import { localDatetimeToIso, recordSchedule } from "@/lib/scheduleHistory";
import { isPhoneViewport } from "@/lib/isPhone";

import { sanitizePriceInput } from "@/lib/priceInput";

import { AccountPicker } from "./AccountPicker";
import { MediaTray } from "./MediaTray";
import { ScheduleField } from "./ScheduleField";

interface FanOutResult {
  accountId: string;
  ok: boolean;
  error?: string;
}

export interface GifFailure {
  id: string;
  title: string;
  error: string;
}

interface MassSubmitSnapshot {
  targets: string[];
  platform: string;
  isAllModels: boolean;
  text: string;
  mediaFiles: Array<FanId | Record<string, unknown>>;
  scheduleRaw: string;
  includes: string[];
  excludes: string[];
  includeSmartIds: number[];
  excludeSmartIds: number[];
  includeSmartUids?: Record<number, string>;
  excludeSmartUids?: Record<number, string>;
  effectivePrice: number;
  effectiveLockedText: boolean;
  previews: FanId[];
  taggedCreators: Array<{ id: number }>;
  funnelId: number | null;
  pickedGifs: PickedGif[];
  online: boolean;
  onlineOnly: boolean;
  unreadLimit: string;
  recentChatHours: string;
  recentChatLimit: string;
  excludeRepliedHours: string;
  excludeInboundHours: string;
  unsendAfterHours: string;
  employeeId?: number;
}

export interface MassBodyInput {
  text: string;
  scheduledIso: string | null;
  includes: Iterable<string>;
  excludes: Iterable<string>;
  effectivePrice: number;
  effectiveLockedText: boolean;
  previews: FanId[];
  mediaFiles: Array<FanId | Record<string, unknown>>;
  taggedCreators: Array<{ id: number }>;
  funnelId: number | null;
  giphyId: string | null;
  online: boolean;
  onlineOnly: boolean;
  unreadLimit: string;
  recentChatHours: string;
  recentChatLimit: string;
  excludeRepliedHours: string;
  excludeInboundHours: string;
  unsendAfterHours: string;
  extraUserIds?: FanId[];
  extraExcludeUserIds?: FanId[];
  gifOnly?: boolean;
  followUpOfMassRunId?: number;
}

/** Pure wire-body builder for `/api/of/v2/messages/queue`.
 *  - When `extraUserIds` is non-empty (Smart List include), it becomes the WHOLE
 *    audience (`user_lists: []`, `require_recipients: true`) and additive online
 *    knobs (`online_only`, `unread_limit`, `recent_chat_*`) are suppressed so the
 *    segment can never be widened.
 *  - When `gifOnly` is true (trailing GIFs after the primary broadcast), text,
 *    media, price, locked_text, previews, tags, and funnel are cleared so a fan
 *    is never charged twice. */
export function buildMassQueueBody(i: MassBodyInput): Record<string, unknown> {
  const userIds = i.extraUserIds ?? [];
  const excludeUserIds = i.extraExcludeUserIds ?? [];
  const segmentIsAudience = userIds.length > 0;
  const price = i.gifOnly ? 0 : i.effectivePrice;
  const media = i.gifOnly ? [] : i.mediaFiles;

  const body: Record<string, unknown> = {
    text: i.gifOnly ? "" : i.text.trim(),
    scheduled_date: i.scheduledIso,
    user_lists: segmentIsAudience ? [] : Array.from(i.includes),
    user_ids: userIds,
    excluded_users: excludeUserIds,
    excluded_user_lists: Array.from(i.excludes),
    price,
    locked_text: !i.gifOnly && i.effectiveLockedText && price > 0,
    media_files: media,
  };
  if (segmentIsAudience) body.require_recipients = true;
  if (price > 0 && i.previews.length > 0) body.previews = i.previews;
  if (!i.gifOnly && i.taggedCreators.length > 0) {
    body.tagged_users = i.taggedCreators.map((c) => c.id);
  }
  if (!i.gifOnly && i.funnelId) body.funnel_id = i.funnelId;
  if (i.giphyId) body.giphy_id = i.giphyId;
  if (i.gifOnly && i.followUpOfMassRunId) {
    body.follow_up_of_mass_run_id = i.followUpOfMassRunId;
  }

  if (i.online) {
    const num = (s: string): number | null => {
      const n = Number(s);
      return s.trim() !== "" && Number.isFinite(n) && n > 0 ? n : null;
    };
    if (!segmentIsAudience) {
      if (i.onlineOnly) body.online_only = true;
      const ul = num(i.unreadLimit);
      if (ul) body.unread_limit = Math.floor(ul);
      const rch = num(i.recentChatHours);
      if (rch) body.recent_chat_hours = rch;
      const rcl = rch && num(i.recentChatLimit);
      if (rcl) body.recent_chat_limit = Math.floor(rcl);
    }
    const erh = num(i.excludeRepliedHours);
    if (erh) body.exclude_replied_hours = erh;
    const eih = num(i.excludeInboundHours);
    if (eih) body.exclude_inbound_hours = eih;
    const uah = num(i.unsendAfterHours);
    if (uah) body.unsend_after_hours = uah;
  }
  return body;
}

/** Rule-payload keys the form itself writes. */
const FORM_KEYS = [
  "text", "scheduled_date", "user_lists", "excluded_user_lists", "price", "locked_text",
  "media_files", "previews", "tagged_users", "funnel_id",
];
const ONLINE_KEYS = [
  "online_only", "unread_limit", "recent_chat_hours", "recent_chat_limit",
  "exclude_replied_hours", "exclude_inbound_hours", "unsend_after_hours",
];
/** Payload keys that ADD fans in the send_mass_message automation, so a rule needs no
 *  list. `online_only` / `filters` only narrow a list: alone they mean everyone online. */
const RECIPIENT_KEYS = ["included_users", "fan_ids", "list_ids", "recent_chat_hours", "unread_limit"];

function summarizeFanOut(results: FanOutResult[]): string {
  const ok = results.filter((r) => r.ok).length;
  return `${ok}/${results.length} succeeded`;
}


export function MassMessageComposer({
  open,
  onClose,
  mode = "standard",
  forcedAccountId,
  onComposePayload,
  initialPayload,
}: {
  open: boolean;
  onClose: () => void;
  /** "online" reveals the live-targeting panel (online-only, unread, recent-
   *  chat include, recent-activity excludes, auto-unsend) and titles the modal
   *  "Mass Online". "standard" is the classic list-based broadcast. */
  mode?: "standard" | "online";
  /** Return-payload mode: pin the account (a rule is single-account) and hide
   *  the picker + all-models switch + schedule field. */
  forcedAccountId?: string;
  /** Return-payload mode: instead of POSTing the broadcast, hand the built
   *  send_mass_message payload back so the RuleEditor can store it on a rule.
   *  The default (no callback) send path is untouched. */
  onComposePayload?: (payload: Record<string, unknown>) => void;
  /** Re-compose mode: seed the form from a previously saved send_mass_message
   *  payload so editing an existing rule isn't blank. Media re-seeds id-only
   *  (no thumbnail until re-picked, but ids round-trip). */
  initialPayload?: Record<string, unknown>;
}) {
  const online = mode === "online";
  const composeMode = !!onComposePayload;
  const qc = useQueryClient();
  const activeAccounts = useActiveAccounts();
  // Shared include set with ScopeSwitcher's all-models aggregate — a model
  // un-checked there is also omitted from a broadcast here.
  const { isIncluded, toggle: toggleAllModelsInclude } = useAllModelsInclude();
  // Sends without an explicit employeeId attribute to the Automation system
  // employee (id=2). See memory: project_x_employee_id_pipeline.md — relay's
  // X-Employee-Id header is opt-in per call, no global injector.
  const { current: currentEmployee } = useEmployee();
  // Re-compose seed: a previously saved send_mass_message payload (string keys
  // match buildBody's output), or {} on a fresh compose. Read once at mount.
  const seedRef = useRef<Record<string, unknown>>(initialPayload ?? {});
  const seed = seedRef.current;
  const seedStr = (v: unknown): string =>
    v === undefined || v === null ? "" : String(v);
  const [allModels, setAllModels] = useState(false);
  const [accountId, setAccountId] = useState<string | null>(forcedAccountId ?? null);
  const [text, setText] = useState(() =>
    typeof seed.text === "string" ? seed.text : "",
  );
  // Vault-picked media for single-account broadcasts. All-models mode is
  // text-only for now (upload-from-computer is paused). On re-compose the saved
  // payload only carries ids → re-seed id-only stubs (thumbnail fills on re-pick).
  const [attached, setAttached] = useState<VaultMedia[]>(() =>
    Array.isArray(seed.media_files)
      ? (seed.media_files as unknown[])
          .filter((id): id is number => typeof id === "number" && id > 0)
          .map((id) => ({ id, type: "photo" }) as VaultMedia)
      : [],
  );
  const [price, setPrice] = useState<string>(() =>
    typeof seed.price === "number" && seed.price > 0 ? String(seed.price) : "",
  );
  // Leading N tiles are FREE previews; rest are PPV-locked. Reordering a
  // tile across the divider is the primary way to change preview vs paid.
  // Local for now — wire-payload plumbing lives in ask #8 (Work Unit O).
  const [previewCount, setPreviewCount] = useState<number>(() =>
    Array.isArray(seed.previews) ? seed.previews.length : 0,
  );
  const [lockedText, setLockedText] = useState(Boolean(seed.locked_text));
  // Default audience: blast fans + following. The "online" exclude was
  // dropped (ask 2026-05-23) — the system "online" preset is point-in-time
  // and not useful for scheduled or large broadcasts. On re-compose, restore the
  // saved lists, none if it has none: fans+following would widen a send to named fans.
  const [includes, setIncludes] = useState<Set<string>>(() =>
    Array.isArray(seed.user_lists)
      ? new Set((seed.user_lists as unknown[]).map(String))
      : new Set(Object.keys(seed).length > 0 ? [] : ["fans", "following"]),
  );
  const [excludes, setExcludes] = useState<Set<string>>(() =>
    Array.isArray(seed.excluded_user_lists)
      ? new Set((seed.excluded_user_lists as unknown[]).map(String))
      : new Set(),
  );
  const [schedule, setSchedule] = useState<string>("");
  // Optional funnel: when set, the send_mass_message automation walks this
  // funnel's reply/PPV steps per replying fan after the opener lands. Resolved
  // server-side by funnel_id (send_mass_message._resolve_funnel) — only the
  // opener (this message) is sent now. Inert on the live OF-queue path.
  const [funnelId, setFunnelId] = useState<number | null>(() =>
    typeof seed.funnel_id === "number" ? seed.funnel_id : null,
  );
  const funnelsQ = useFunnels();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<string | null>(null);
  const [results, setResults] = useState<FanOutResult[] | null>(null);
  const [gifFailures, setGifFailures] = useState<GifFailure[]>([]);
  const [postSendWarnings, setPostSendWarnings] = useState<string[]>([]);
  const [partialSendMeta, setPartialSendMeta] = useState<{ scheduled: boolean; scheduleRaw: string } | null>(null);
  const [taggedCreators, setTaggedCreators] = useState<TaggedCreatorChoice[]>([]);
  // Picked GIFs. OF's /messages/queue accepts top-level `giphyId` (verified
  // live 2026-05-23). One GIF per broadcast; extra picks fan out as
  // standalone GIF-only broadcasts after the primary, same pattern the
  // chat composer uses for direct sends.
  const [pickedGifs, setPickedGifs] = useState<PickedGif[]>([]);
  const [gifPickerOpen, setGifPickerOpen] = useState(false);
  // ── Online / live-targeting (mode === "online") ──────────────────────
  // These map 1:1 to the new /messages/queue body fields the relay resolves
  // server-side. Kept as strings so the inputs can be blank (= "not applied").
  const [onlineOnly, setOnlineOnly] = useState(
    seed.online_only !== undefined ? Boolean(seed.online_only) : true,
  );
  const [unreadLimit, setUnreadLimit] = useState(seedStr(seed.unread_limit));        // → unread_limit
  const [recentChatHours, setRecentChatHours] = useState(seedStr(seed.recent_chat_hours)); // → recent_chat_hours
  const [recentChatLimit, setRecentChatLimit] = useState(seedStr(seed.recent_chat_limit)); // → recent_chat_limit
  const [excludeRepliedHours, setExcludeRepliedHours] = useState(seedStr(seed.exclude_replied_hours)); // → exclude_replied_hours
  const [excludeInboundHours, setExcludeInboundHours] = useState(seedStr(seed.exclude_inbound_hours)); // → exclude_inbound_hours
  const [unsendAfterHours, setUnsendAfterHours] = useState(seedStr(seed.unsend_after_hours)); // → unsend_after_hours
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const savedExcludes = Array.isArray(seed.excluded_user_lists);
  const standing = useStandingExclude(
    accountId,
    (id) => setExcludes((prev) => new Set(prev).add(id)),
    { skip: savedExcludes },
  );
  const { customLists } = standing;
  // What the rule's JSON holds beyond this form (excluded_users, included_users,
  // and the online knobs when they are not on screen) goes back as it came.
  const keptPayload = useMemo(
    () => Object.fromEntries(Object.entries(seed).filter(([k, v]) =>
      !FORM_KEYS.includes(k) && !(online && ONLINE_KEYS.includes(k)) &&
      !(Array.isArray(v) && v.length === 0))),
    [seed, online],
  );
  const keptRecipients = RECIPIENT_KEYS.some((k) => keptPayload[k]);

  // A list shouldn't be in include AND exclude simultaneously — toggling
  // one auto-removes the other to keep the UI consistent.
  function toggleInclude(id: string) {
    setIncludes((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
    setExcludes((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  }
  function toggleExclude(id: string) {
    setExcludes((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
    setIncludes((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  }

  /** System-audience chips toggle include-only: off → include → off.
   *  Excluding a system audience is intentionally NOT offered: OF silently
   *  ignores system audience names in `excludedLists` (see file header), so an
   *  exclude state would be a no-op that misleads the user into a silent
   *  over-send. Custom-list exclude (which OF honours) lives in its own column. */
  function cycleSystem(id: string) {
    if (includes.has(id)) {
      // include → off
      setIncludes((prev) => {
        const next = new Set(prev); next.delete(id); return next;
      });
    } else {
      // off → include
      setIncludes((prev) => new Set(prev).add(id));
    }
  }

  // Skip the mount run of the two audience-reset effects below — on a re-compose
  // the initializers already seeded includes/excludes from the saved payload, and
  // these resets would clobber it. They still fire on genuine later changes.
  const acctResetMounted = useRef(false);
  const allModelsResetMounted = useRef(false);

  // When the account changes, re-seed audience to system defaults — the prior
  // set was scoped to a different model's custom lists.
  useEffect(() => {
    if (!acctResetMounted.current) { acctResetMounted.current = true; return; }
    setError(null);
    setIncludes(new Set(["fans", "following"]));
    setExcludes(new Set());
  }, [accountId]);

  // All-models mode tosses custom-list selections + picked vault media + any
  // price/lock state (broadcasts force free per ask #4). Audience falls back
  // to system defaults which are identical across every account.
  useEffect(() => {
    if (!allModelsResetMounted.current) { allModelsResetMounted.current = true; return; }
    if (allModels) {
      setAccountId(null);
      setAttached([]);
      setPrice("");
      setLockedText(false);
      setPreviewCount(0);
      // Tagged-friend lists are per-account on OF — clearing avoids
      // sending tags valid for one model but rejected by the rest.
      setTaggedCreators([]);
      // All-models broadcasts send a single GIF per model (no multi-GIF fanout).
      setPickedGifs((prev) => prev.slice(0, 1));
    }
    setIncludes(new Set(["fans", "following"]));
    setExcludes(new Set());
  }, [allModels]);

  // ── Smart Lists (saved segments) as include/exclude audiences ──────────
  // A Smart List is an internal fan-id segment (spend/recency/status/tag). On
  // send we resolve the picked lists to explicit userIds / excludedUsers, so a
  // saved segment sharpens any blast. The picked sets, their mutual exclusion,
  // the per-account reset, and send-time resolution all live in
  // useSmartListAudience — disabled in all-models / compose-into-rule modes
  // (segments are per-account and useInRule freezes a rule without resolving
  // them). Local names kept so the send + render below read unchanged.
  const selectedAccount = useMemo(
    () => activeAccounts.find((a) => a.id === accountId) ?? null,
    [activeAccounts, accountId],
  );
  const selectedPlatform = (selectedAccount?.platform ?? "onlyfans").toLowerCase();
  const isFanslyAccount = !allModels && selectedPlatform === "fansly";

  const {
    lists: smartLists,
    include: includeSmartLists,
    exclude: excludeSmartLists,
    selectedUids: smartUids,
    toggleInclude: toggleSmartInclude,
    toggleExclude: toggleSmartExclude,
    deletedIds: deletedSmartIds,
  } = useSmartListAudience(accountId, { allModels, composeMode, platform: selectedPlatform });

  // Multi-GIF follow-ups require a frozen explicit recipient list (Smart List
  // segment). Native lists, online-only, all-models, and rule modes cannot
  // guarantee a frozen audience across multiple POSTs, so cap those cleanly.
  const multiGifAllowed = !allModels && !composeMode && includeSmartLists.size > 0;
  useEffect(() => {
    if (!multiGifAllowed) {
      setPickedGifs((prev) => (prev.length > 1 ? prev.slice(0, 1) : prev));
    }
  }, [multiGifAllowed]);

  // All-models broadcasts force free + unlocked-text (ask #4). For per-employee
  // sends, a typed price > 0 is the sole paid signal — clearing the field is
  // how the user opts back into a free send.
  const numericPrice = price ? Number(price) : 0;
  const effectivePrice = allModels ? 0 : numericPrice;
  const effectiveLockedText = allModels ? false : lockedText;

  // No auto-seed: 0 previews is a valid choice on paid broadcasts (every
  // tile locked). The ± stepper lets the user opt into a leading free
  // teaser when they want one.

  // Honour the shared include set from ScopeSwitcher and exclude Fansly
  // accounts, which do not support mass broadcasts.
  const broadcastAccounts = useMemo(
    () => activeAccounts.filter(
      (a) => isIncluded(a.id) && (a.platform ?? "onlyfans").toLowerCase() !== "fansly",
    ),
    [activeAccounts, isIncluded],
  );

  // Build the mass-send body from the current form. Shared by the live send
  // path (submitOne → POST) and the return-payload path (buildComposePayload).
  // The key set matches what the send_mass_message AUTOMATION reads, so the same
  // object works as a rule payload.
  function buildBody(
    mediaFiles: Array<FanId | Record<string, unknown>>,
    scheduledIso: string | null,
    giphyId: string | null,
    extraUserIds: FanId[] = [],
    extraExcludeUserIds: FanId[] = [],
    gifOnly = false,
    followUpOfMassRunId?: number,
  ): Record<string, unknown> {
    return buildMassQueueBody({
      text,
      scheduledIso,
      includes,
      excludes,
      effectivePrice,
      effectiveLockedText,
      previews: freePreviewIds(attached, previewCount),
      mediaFiles,
      taggedCreators,
      funnelId,
      giphyId,
      online,
      onlineOnly,
      unreadLimit,
      recentChatHours,
      recentChatLimit,
      excludeRepliedHours,
      excludeInboundHours,
      unsendAfterHours,
      extraUserIds,
      extraExcludeUserIds,
      gifOnly,
      followUpOfMassRunId,
    });
  }

  function buildBodyFromSnap(
    snap: MassSubmitSnapshot,
    mediaFiles: Array<FanId | Record<string, unknown>>,
    scheduledIso: string | null,
    giphyId: string | null,
    extraUserIds: FanId[] = [],
    extraExcludeUserIds: FanId[] = [],
    gifOnly = false,
    followUpOfMassRunId?: number,
  ): Record<string, unknown> {
    return buildMassQueueBody({
      text: snap.text,
      scheduledIso,
      includes: snap.includes,
      excludes: snap.excludes,
      effectivePrice: snap.effectivePrice,
      effectiveLockedText: snap.effectiveLockedText,
      previews: snap.previews,
      mediaFiles,
      taggedCreators: snap.taggedCreators,
      funnelId: snap.funnelId,
      giphyId,
      online: snap.online,
      onlineOnly: snap.onlineOnly,
      unreadLimit: snap.unreadLimit,
      recentChatHours: snap.recentChatHours,
      recentChatLimit: snap.recentChatLimit,
      excludeRepliedHours: snap.excludeRepliedHours,
      excludeInboundHours: snap.excludeInboundHours,
      unsendAfterHours: snap.unsendAfterHours,
      extraUserIds,
      extraExcludeUserIds,
      gifOnly,
      followUpOfMassRunId,
    });
  }

  async function resolveSnapSegments(
    snap: MassSubmitSnapshot,
  ): Promise<{ incUserIds: FanId[]; excUserIds: FanId[] }> {
    if (snap.isAllModels) return { incUserIds: [], excUserIds: [] };
    if (snap.platform === "fansly" && (snap.includeSmartIds.length > 0 || snap.excludeSmartIds.length > 0)) {
      throw new Error("Smart List mass broadcasts are OnlyFans-only — Fansly does not support explicit-recipient broadcasts.");
    }
    const aid = snap.targets[0];
    if (!aid && (snap.includeSmartIds.length > 0 || snap.excludeSmartIds.length > 0)) {
      throw new Error("No account selected for Smart List resolution.");
    }
    const [incUserIds, excUserIds] = await Promise.all([
      resolveSmartLists(snap.includeSmartIds, aid, snap.includeSmartUids),
      resolveSmartLists(snap.excludeSmartIds, aid, snap.excludeSmartUids),
    ]);
    if (snap.includeSmartIds.length > 0 && incUserIds.length === 0) {
      throw new Error(
        "The Smart List you picked matches 0 fans right now — nothing was sent. " +
        "Adjust the segment or remove it to message an audience list instead.",
      );
    }
    return { incUserIds, excUserIds };
  }

  // Shared per-account submit: posts pre-resolved body, optionally records
  // the schedule pick on success.
  async function postQueue(
    forAccountId: string,
    body: Record<string, unknown>,
    scheduleRaw: string,
    employeeId?: number,
  ): Promise<Record<string, unknown>> {
    const resp = await relay.post<Record<string, unknown>>(
      "/api/of/v2/messages/queue",
      body,
      { accountId: forAccountId, employeeId },
    );
    if (scheduleRaw) recordSchedule(forAccountId, scheduleRaw);
    return resp;
  }

  /** Return-payload mode: build the send_mass_message rule payload (vault ids
   *  only, no schedule, no GIF) and hand it back — never POSTs. Returns null +
   *  sets an error when there's nothing usable to send. */
  function useInRule() {
    setError(null);
    if (isFanslyAccount) {
      setError("Fansly accounts do not support mass broadcasts.");
      return;
    }
    const trimmed = text.trim();
    const mediaFiles = attached
      .map((m) => m.id)
      .filter((id): id is number => typeof id === "number" && id > 0);
    if (!trimmed && mediaFiles.length === 0) {
      setError("Add text or media");
      return;
    }
    if (includes.size === 0 && !keptRecipients) {
      setError("Pick at least one audience list to include");
      return;
    }
    if (!Number.isFinite(effectivePrice) || effectivePrice < 0) {
      setError("Invalid price");
      return;
    }
    const body = buildBody(mediaFiles, null, null);
    delete body.scheduled_date; // the rule's cadence schedules it, not this
    // Always empty here (no Smart Lists in a rule): they must not blank the saved ids.
    delete body.user_ids;
    delete body.excluded_users;
    onComposePayload?.({ ...keptPayload, ...body });
  }

  const send = useMutation<boolean, Error, MassSubmitSnapshot>({
    // Never silently pause an offline confirmed broadcast in React Query's
    // queue where an account switch before reconnect could confuse operators.
    networkMode: "always",
    mutationFn: async (snap) => {
      const trimmed = snap.text.trim();
      if (snap.isAllModels) {
        if (snap.targets.length === 0) throw new Error("No active models");
        if (snap.pickedGifs.length > 1) throw new Error("All-models broadcast supports at most 1 GIF");
      } else {
        if (!snap.targets[0]) throw new Error("Pick an account");
        if (snap.platform === "fansly") {
          throw new Error("Fansly accounts do not support mass broadcasts — send 1:1 messages instead.");
        }
        if (snap.pickedGifs.length > 1 && snap.includeSmartIds.length === 0) {
          throw new Error("Multiple GIFs require a Smart List audience so recipients stay frozen");
        }
      }
      const totalMedia = snap.isAllModels ? 0 : snap.mediaFiles.length;
      const hasGif = snap.pickedGifs.length > 0;
      if (!trimmed && totalMedia === 0 && !hasGif) throw new Error("Add text, media, or a GIF");
      if (snap.includes.length === 0 && (snap.isAllModels || snap.includeSmartIds.length === 0)) {
        throw new Error("Pick at least one audience list or Smart List to include");
      }
      if (!Number.isFinite(snap.effectivePrice) || snap.effectivePrice < 0) throw new Error("Invalid price");
      const scheduledIso = snap.scheduleRaw ? localDatetimeToIso(snap.scheduleRaw) : null;
      if (snap.scheduleRaw && !scheduledIso) throw new Error("Invalid schedule date");

      const firstGif = snap.pickedGifs[0]?.id ?? null;
      const trailingGifs = snap.pickedGifs.slice(1);

      if (snap.isAllModels) {
        setProgress(`Sending to 0 / ${snap.targets.length}…`);
        const fanResults: FanOutResult[] = [];
        const allWarnings: string[] = [];
        for (let i = 0; i < snap.targets.length; i++) {
          const aid = snap.targets[i];
          try {
            const resp = await postQueue(
              aid,
              buildBodyFromSnap(snap, [], scheduledIso, firstGif),
              snap.scheduleRaw,
              snap.employeeId,
            );
            if (typeof resp?._auto_unsend_warning === "string" && resp._auto_unsend_warning) {
              allWarnings.push(`${aid}: ${resp._auto_unsend_warning}`);
            }
            if (resp?._bookkeeping_warning) {
              allWarnings.push(`${aid}: Broadcast accepted upstream, but local tracking failed to save — do not resend.`);
            }
            fanResults.push({ accountId: aid, ok: true });
          } catch (e) {
            fanResults.push({ accountId: aid, ok: false, error: (e as Error).message });
          }
          setProgress(`Sending to ${i + 1} / ${snap.targets.length}…`);
        }
        setResults(fanResults);
        setProgress(null);
        if (allWarnings.length > 0) {
          setPostSendWarnings(allWarnings);
          setPartialSendMeta({ scheduled: Boolean(snap.scheduleRaw), scheduleRaw: snap.scheduleRaw });
          return false;
        }
        if (fanResults.every((r) => r.ok)) return true;
        throw new Error(summarizeFanOut(fanResults));
      }

      // Single-account path: use ONLY the frozen submission snapshot.
      const targetAccountId = snap.targets[0];
      const { incUserIds, excUserIds } = await resolveSnapSegments(snap);
      const primaryResp = await postQueue(
        targetAccountId,
        buildBodyFromSnap(snap, snap.mediaFiles, scheduledIso, firstGif, incUserIds, excUserIds, false),
        snap.scheduleRaw,
        snap.employeeId,
      );
      const rawRunId = primaryResp?._mass_run_id;
      const parentRunId = typeof rawRunId === "number" && Number.isInteger(rawRunId) && rawRunId > 0
        ? rawRunId
        : undefined;
      const warnings: string[] = [];
      if (typeof primaryResp?._auto_unsend_warning === "string" && primaryResp._auto_unsend_warning) {
        warnings.push(primaryResp._auto_unsend_warning);
      }
      if (primaryResp?._bookkeeping_warning) {
        warnings.push("Broadcast accepted upstream, but local tracking failed to save — do not resend.");
      }
      const failed: GifFailure[] = [];
      for (const g of trailingGifs) {
        if (!parentRunId) {
          failed.push({
            id: g.id,
            title: g.title ?? g.id,
            error: "Missing primary mass run id — follow-up GIF skipped to prevent audience drift",
          });
          continue;
        }
        try {
          const gifResp = await postQueue(
            targetAccountId,
            buildBodyFromSnap(snap, [], scheduledIso, g.id, incUserIds, excUserIds, true, parentRunId),
            snap.scheduleRaw,
            snap.employeeId,
          );
          if (typeof gifResp?._auto_unsend_warning === "string" && gifResp._auto_unsend_warning) {
            warnings.push(`${g.title ?? g.id}: ${gifResp._auto_unsend_warning}`);
          }
          if (gifResp?._bookkeeping_warning) {
            warnings.push(`${g.title ?? g.id}: Follow-up GIF accepted upstream, but local tracking failed to save — do not resend.`);
          }
        } catch (e) {
          failed.push({ id: g.id, title: g.title ?? g.id, error: (e as Error).message });
        }
      }
      if (failed.length > 0 || warnings.length > 0) {
        setGifFailures(failed);
        setPostSendWarnings(warnings);
        setPartialSendMeta({ scheduled: Boolean(snap.scheduleRaw), scheduleRaw: snap.scheduleRaw });
        return false;
      }
      return true;
    },
    onSettled: (_data, _error, vars) => {
      const sentFrom = new Set(vars.targets);
      qc.invalidateQueries({
        predicate: (q) => {
          const key = q.queryKey;
          if (!Array.isArray(key) || key.length < 2) return false;
          if (key[0] !== "scheduled" && key[0] !== "mass-messages") return false;
          return sentFrom.has(String(key[1]));
        },
      });
    },
    onSuccess: (mayClose) => {
      if (!mayClose) return;
      reset();
      onClose();
    },
    onError: (err: Error) => {
      setProgress(null);
      setError(err.message);
    },
  });

  function reset() {
    setText("");
    setAttached([]);
    setPrice("");
    setPreviewCount(0);
    setLockedText(false);
    setIncludes(new Set(["fans", "following"]));
    setExcludes(new Set());
    setSchedule("");
    setFunnelId(null);
    setError(null);
    setProgress(null);
    setResults(null);
    setGifFailures([]);
    setPostSendWarnings([]);
    setPartialSendMeta(null);
    setAllModels(false);
    setTaggedCreators([]);
    setPickedGifs([]);
    setGifPickerOpen(false);
    setOnlineOnly(true);
    setUnreadLimit("");
    setRecentChatHours("");
    setRecentChatLimit("");
    setExcludeRepliedHours("");
    setExcludeInboundHours("");
    setUnsendAfterHours("");
  }

  function onEmoji(em: string) {
    const ta = textareaRef.current;
    if (!ta) {
      setText((t) => t + em);
      return;
    }
    insertAtCursor(ta, text, em, setText);
  }

  function onPickTemplate(t: PickedTemplate) {
    // Snapshot semantics — replace attachments and preview-count
    // wholesale so the saved FREE-first ordering survives the pick.
    setText(t.text);
    setAttached(templateMediaToVault(t));
    setPrice(t.price > 0 ? String(t.price) : "");
    setLockedText(t.price > 0 ? t.lockedText : false);
    setPreviewCount(t.previews.length);
    setTaggedCreators((prev) => {
      const byId = new Map(prev.map((c) => [c.id, c]));
      return t.taggedUsers.map(
        (id) => byId.get(id) ?? { id, name: `user${id}`, username: "", avatar: null },
      );
    });
    setPickedGifs(
      t.gifId && !composeMode
        ? [{ id: t.gifId, thumbUrl: t.gifUrl ?? "", fullUrl: t.gifUrl ?? "", title: t.title }]
        : [],
    );
    if (!isPhoneViewport()) setTimeout(() => textareaRef.current?.focus(), 0);
  }

  if (!open) return null;

  const isPPV = effectivePrice > 0;
  const isScheduled = !!schedule;

  // Reach preview — sum the user-count of the custom lists we're including
  // (system audiences don't expose counts, so we hint them separately).
  const includeReach = Array.from(includes).reduce((sum, id) => {
    const l = customLists.find((x) => String(x.id) === id);
    return sum + (l?.usersCount ?? 0);
  }, 0);
  const hasSystem = Array.from(includes).some((id) => SYSTEM_AUDIENCES.some((b) => b.id === id));

  return (
    <div
      className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-0 sm:p-4 overflow-hidden"
      onClick={() => { if (!send.isPending) { reset(); onClose(); } }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full h-[100dvh] max-h-[100dvh] sm:h-auto sm:max-h-[90vh] max-w-none sm:max-w-[640px] flex flex-col overflow-hidden bg-panel border-0 sm:border border-border rounded-none sm:rounded-xl shadow-2xl"
      >
        <header className="shrink-0 px-4 py-3 border-b border-border flex items-center justify-between">
          <h2 className="text-sm font-semibold">
            {composeMode
              ? "Compose mass message for rule"
              : online ? "New Mass Online message" : "New mass message"}
          </h2>
          <button
            type="button"
            onClick={() => { if (!send.isPending) { reset(); onClose(); } }}
            className="text-fg-dim hover:text-fg text-lg leading-none w-11 h-11 -mr-2 -my-2 grid place-items-center shrink-0 md:w-auto md:h-auto md:mr-0 md:my-0 md:inline"
            title="Close"
          >×</button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto p-4 space-y-3">
          {/* All-models switch — pivots the modal between single-account
           *  mode (vault + custom-list audiences) and fan-out mode
           *  (uploads only + system audiences only). Hidden in return-payload
           *  mode: a rule targets exactly one account (forcedAccountId). */}
          {!composeMode && (
            <label className="flex items-center gap-2 text-xs cursor-pointer select-none">
              <input
                type="checkbox"
                checked={allModels}
                onChange={(e) => setAllModels(e.target.checked)}
              />
              <span className="font-medium">Broadcast from ALL models</span>
              <span className="text-fg-dim">
                ({broadcastAccounts.length}/{activeAccounts.length} included)
              </span>
            </label>
          )}

          {composeMode ? null : allModels ? (
            <>
              <div className="text-[11px] text-fg-dim border border-dashed border-border rounded-md py-2 px-3">
                All-models broadcasts are text-only for now — uploads from
                computer are temporarily disabled.
              </div>
              {/* Chip strip — mirrors ScopeSwitcher's include set. Click a
               *  chip to drop / re-add a model from the broadcast (and
               *  from the all-models aggregate everywhere else). */}
              <div className="flex flex-wrap gap-1.5">
                {activeAccounts.map((a) => {
                  const fanslyUnsupported = (a.platform ?? "onlyfans").toLowerCase() === "fansly";
                  const inc = !fanslyUnsupported && isIncluded(a.id);
                  return (
                    <button
                      key={a.id}
                      type="button"
                      disabled={fanslyUnsupported}
                      onClick={() => { if (!fanslyUnsupported) toggleAllModelsInclude(a.id); }}
                      title={
                        fanslyUnsupported
                          ? "Fansly accounts do not support mass broadcasts"
                          : inc ? "Click to exclude from broadcast" : "Click to include"
                      }
                      className={
                        "flex items-center gap-1.5 px-2 py-1 rounded-full text-[11px] border transition-colors " +
                        (fanslyUnsupported
                          ? "bg-bg border-border/40 text-fg-dim opacity-50 cursor-not-allowed"
                          : inc
                            ? "bg-bg-elev-1 border-border text-fg"
                            : "bg-bg border-border/60 text-fg-dim line-through opacity-60")
                      }
                    >
                      <span
                        className="w-2 h-2 rounded-full shrink-0"
                        style={{ background: a.color || "#666" }}
                      />
                      <span>{a.nickname || a.id}{fanslyUnsupported ? " (Fansly)" : ""}</span>
                    </button>
                  );
                })}
                {activeAccounts.length === 0 && (
                  <span className="text-[11px] text-fg-dim">No active sessions.</span>
                )}
              </div>
            </>
          ) : (
            <AccountPicker value={accountId} onChange={setAccountId} />
          )}

          <div className="space-y-1.5">
            <textarea
              ref={textareaRef}
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="What's the broadcast?"
              rows={4}
              className="w-full bg-bg border border-border rounded-md px-3 py-2 text-base md:text-sm placeholder:text-muted focus:outline-none focus:border-accent resize-y"
            />
            {/* Toolbar — same composer features as the chat: recent-
             *  emojis quick row, full emoji picker, GIF picker,
             *  saved-template picker, @-tag creators picker. */}
            <div className="flex items-center gap-1.5 flex-wrap">
              <EmojiQuickRow onInsert={onEmoji} />
              <EmojiPickerButton align="left" onInsert={onEmoji} />
              {!composeMode && (
                <GifPickerButton
                  open={gifPickerOpen}
                  onToggle={() => setGifPickerOpen((v) => !v)}
                />
              )}
              <TemplatePicker
                accountId={accountId}
                onPick={onPickTemplate}
                hideImageTemplates
              />
              {!allModels && (
                <TagCreatorsPicker
                  accountId={accountId}
                  selected={taggedCreators}
                  onChange={setTaggedCreators}
                />
              )}
            </div>
            {!composeMode && gifPickerOpen && (
              <GifPickerStrip
                accountId={accountId}
                onClose={() => setGifPickerOpen(false)}
                onPick={(g) => {
                  setPickedGifs((prev) => {
                    if (!multiGifAllowed) return [g];
                    return prev.some((p) => p.id === g.id) ? prev : [...prev, g];
                  });
                  setGifPickerOpen(false);
                }}
              />
            )}
            {!composeMode && pickedGifs.length > 0 && (
              <div className="flex items-center gap-1.5 flex-wrap bg-bg/60 border border-border rounded-md px-2 py-2">
                <span className="text-[10px] uppercase tracking-wide text-fg-dim mr-1">gifs</span>
                {pickedGifs.map((g) => (
                  <div key={g.id} className="relative w-14 h-14 rounded-md overflow-hidden border border-border bg-bg-elev-1">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={g.thumbUrl} alt={g.title || "GIF"} className="w-full h-full object-cover" />
                    <button
                      type="button"
                      onClick={() => setPickedGifs((prev) => prev.filter((p) => p.id !== g.id))}
                      className="absolute top-0.5 right-0.5 w-6 h-6 md:w-4 md:h-4 rounded-full bg-black/70 text-white grid place-items-center text-[10px] opacity-80 hover:opacity-100"
                      aria-label="Remove GIF"
                    >
                      ✕
                    </button>
                  </div>
                ))}
                <span className="ml-auto text-[10px] text-fg-dim">
                  {!multiGifAllowed
                    ? "1 GIF attached (1 max in this mode)"
                    : pickedGifs.length > 1
                      ? `${pickedGifs.length} GIFs — first rides this broadcast; rest fan out as standalone sends`
                      : "1 GIF attached"}
                </span>
              </div>
            )}
            {!allModels && taggedCreators.length > 0 && (
              <TaggedCreatorChips selected={taggedCreators} onChange={setTaggedCreators} />
            )}
          </div>

          {!allModels && (
            <MediaTray
              accountId={accountId}
              attached={attached}
              onChange={setAttached}
              onOpenVaultPicker={() => setPickerOpen(true)}
              price={effectivePrice}
              previewCount={previewCount}
              onPreviewCountChange={setPreviewCount}
            />
          )}

          {!allModels && (
            <>
              <div className="flex items-center gap-2">
                <label className="text-xs text-fg-dim shrink-0">Price (USD):</label>
                <input
                  type="text"
                  inputMode="decimal"
                  value={price}
                  onChange={(e) => setPrice(sanitizePriceInput(e.target.value))}
                  placeholder="0 (free)"
                  className="flex-1 bg-bg border border-border rounded-md px-2 py-1.5 text-base md:text-xs focus:outline-none focus:border-accent"
                />
                <span className={isPPV ? "text-warn text-[11px]" : "text-fg-dim text-[11px]"}>
                  {isPPV ? `🔒 PPV $${effectivePrice.toFixed(2)}` : "free"}
                </span>
              </div>
              {isPPV && (
                <label className="flex items-center gap-2 text-xs text-fg-dim cursor-pointer">
                  <input
                    type="checkbox"
                    checked={lockedText}
                    onChange={(e) => setLockedText(e.target.checked)}
                  />
                  Lock the text too (fan must pay to read)
                </label>
              )}
            </>
          )}

          {/* Scheduling is the rule's job (its cadence), so hide it in
           *  return-payload mode. */}
          {!composeMode && (
            <ScheduleField
              scope={allModels ? "all-models" : accountId}
              value={schedule}
              onChange={setSchedule}
            />
          )}

          {/* Funnel — optional automated follow-up. Only the send_mass_message
           *  automation (compose-into-rule path) walks the steps; a one-off
           *  live OF-queue broadcast ignores it. */}
          <div className="flex items-center gap-2">
            <label className="text-xs text-fg-dim shrink-0">Funnel follow-up:</label>
            <select
              value={funnelId ?? ""}
              onChange={(e) => setFunnelId(e.target.value ? Number(e.target.value) : null)}
              className="flex-1 bg-bg border border-border rounded-md px-2 py-1.5 text-base md:text-xs focus:outline-none focus:border-accent"
            >
              <option value="">— none (just send the opener) —</option>
              {(funnelsQ.data ?? []).map((f) => (
                <option key={f.id} value={f.id}>
                  {f.name} ({f.step_count} step{f.step_count === 1 ? "" : "s"})
                </option>
              ))}
            </select>
          </div>
          {funnelId != null && (
            <div className="text-[10px] text-fg-dim -mt-1">
              After this opener lands, the funnel walks its reply / PPV steps per
              replying fan (resolved by the automation, not this live send).
            </div>
          )}

          {/* Audience picker. In all-models mode we only show system
           *  audiences — custom lists are per-account so there's no
           *  list-id that means the same thing across every model. */}
          <div className="border border-border rounded-md p-3 space-y-3">
            <div className="text-[11px] uppercase tracking-wide text-fg-dim">
              Audience <span className="text-err">*</span>
            </div>
            <div className="space-y-1.5">
              <div className="flex flex-wrap gap-1.5">
                {SYSTEM_AUDIENCES.map((b) => {
                  // Include-only: OF ignores system audiences in `excludedLists`,
                  // so there is no "exclude" state to offer (see cycleSystem).
                  const state = includes.has(b.id) ? "in" : "off";
                  return (
                    <SysChip
                      key={b.id}
                      state={state}
                      onClick={() => cycleSystem(b.id)}
                      label={b.label}
                    />
                  );
                })}
              </div>
              <div className="text-[10px] text-fg-dim">
                Default: fans + following both included (click to toggle).
              </div>
            </div>
            {!allModels && !standing.waiting && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2 border-t border-border/60">
                <div>
                  <div className="text-[11px] text-fg-dim mb-1.5">Custom lists — include</div>
                  <ListColumn
                    lists={customLists}
                    loading={standing.isLoading}
                    selected={includes}
                    onToggle={toggleInclude}
                    emptyLabel="No custom lists."
                  />
                </div>
                <div>
                  <div className="text-[11px] text-fg-dim mb-1.5">Custom lists — exclude</div>
                  <ListColumn
                    lists={customLists}
                    loading={standing.isLoading}
                    selected={excludes}
                    onToggle={toggleExclude}
                    emptyLabel="—"
                  />
                </div>
              </div>
            )}
            {!allModels && isFanslyAccount && (
              <div className="text-[11px] text-warn border border-warn/40 bg-warn/10 rounded-md px-2.5 py-2">
                Mass broadcasts and Smart List audiences are OnlyFans-only — Fansly does not support mass broadcasts.
              </div>
            )}
            {/* Smart Lists — saved dynamic segments, resolved to fan ids on send.
             *  Hidden in compose-into-rule mode (useInRule doesn't resolve them). */}
            {!allModels && !composeMode && !isFanslyAccount && (smartLists.length > 0 || deletedSmartIds.length > 0) && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2 border-t border-border/60">
                <div>
                  <div className="text-[11px] text-fg-dim mb-1.5">Smart Lists — include</div>
                  <div className="flex flex-wrap gap-1.5">
                    {smartLists.map((l) => (
                      <button
                        key={l.id}
                        type="button"
                        onClick={() => toggleSmartInclude(l.id)}
                        className={`px-2.5 py-1 rounded-full text-xs border transition-colors ${
                          includeSmartLists.has(l.id)
                            ? "bg-accent text-white border-accent"
                            : "bg-bg-elev-1 text-fg-dim border-border hover:text-fg"
                        }`}
                      >
                        {l.name}
                      </button>
                    ))}
                    {deletedSmartIds.filter((id) => includeSmartLists.has(id)).map((id) => (
                      <DeletedListChip key={id} onRemove={() => toggleSmartInclude(id)} />
                    ))}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] text-fg-dim mb-1.5">Smart Lists — exclude</div>
                  <div className="flex flex-wrap gap-1.5">
                    {smartLists.map((l) => (
                      <button
                        key={l.id}
                        type="button"
                        onClick={() => toggleSmartExclude(l.id)}
                        className={`px-2.5 py-1 rounded-full text-xs border transition-colors ${
                          excludeSmartLists.has(l.id)
                            ? "bg-err/20 text-err border-err/40"
                            : "bg-bg-elev-1 text-fg-dim border-border hover:text-fg"
                        }`}
                      >
                        {l.name}
                      </button>
                    ))}
                    {deletedSmartIds.filter((id) => excludeSmartLists.has(id)).map((id) => (
                      <DeletedListChip key={id} onRemove={() => toggleSmartExclude(id)} />
                    ))}
                  </div>
                </div>
              </div>
            )}
            {savedExcludes && standing.listId && !excludes.has(standing.listId) && (
              <div className="text-[11px] text-warn">
                This rule does not exclude {MASS_EXCLUDE_LIST_NAME}.
              </div>
            )}
            {Object.keys(keptPayload).length > 0 && (
              <div className="text-[11px] text-fg-dim">
                Kept from the rule&apos;s JSON: {Object.keys(keptPayload).join(", ")}
              </div>
            )}
            {!allModels && includeSmartLists.size > 0 ? (
              <div className="text-[11px] text-fg-dim border-t border-border/60 pt-2">
                Reach: only the fans in the Smart List{includeSmartLists.size === 1 ? "" : "s"} you
                picked. The audience lists above are not used
                {excludes.size > 0 && ", excluded lists still are"}.
              </div>
            ) : !allModels && (includes.size > 0 || excludes.size > 0) && (
              <div className="text-[11px] text-fg-dim border-t border-border/60 pt-2">
                Reach: {includeReach} fan{includeReach === 1 ? "" : "s"} from custom
                {hasSystem ? " + system audience" : ""}
                {excludes.size > 0 && ` — minus ${excludes.size} list${excludes.size === 1 ? "" : "s"}`}
              </div>
            )}
          </div>

          {/* Online / live-targeting panel — only in "Mass Online" mode. These
           *  resolve server-side: online_only + the chosen audience list = fans
           *  online now; unread/recent ADD fans; the excludes drop recently-
           *  touched fans; auto-unsend schedules a delayed DELETE. */}
          {online && (
            <div className="border border-accent/30 bg-accent/5 rounded-md p-3 space-y-3">
              <div className="text-[11px] uppercase tracking-wide text-accent">
                Online targeting
              </div>
              {!allModels && includeSmartLists.size > 0 && (
                <div className="text-[11px] text-warn">
                  A Smart List is selected as the whole audience — additive online/unread/recent filters are off; excludes and auto-unsend still apply.
                </div>
              )}

              <label className="flex items-center gap-2 text-xs cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={onlineOnly}
                  disabled={!allModels && includeSmartLists.size > 0}
                  onChange={(e) => setOnlineOnly(e.target.checked)}
                />
                <span className="font-medium">Only fans online right now</span>
                <span className="text-fg-dim">(OF resolves at send time)</span>
              </label>

              <div className="grid grid-cols-2 gap-2">
                <NumField
                  label="Include fans with unread msgs"
                  suffix="up to N"
                  value={unreadLimit}
                  onChange={setUnreadLimit}
                  disabled={!allModels && includeSmartLists.size > 0}
                  placeholder="e.g. 100"
                />
                <NumField
                  label="Include chatted-with"
                  suffix="last N hrs"
                  value={recentChatHours}
                  onChange={setRecentChatHours}
                  disabled={!allModels && includeSmartLists.size > 0}
                  placeholder="e.g. 2"
                />
                <NumField
                  label="…cap recent-chat to"
                  suffix="N fans"
                  value={recentChatLimit}
                  onChange={setRecentChatLimit}
                  disabled={!allModels && includeSmartLists.size > 0}
                  placeholder="(optional)"
                />
                <div />
                <NumField
                  label="Exclude I replied to"
                  suffix="last N hrs"
                  value={excludeRepliedHours}
                  onChange={setExcludeRepliedHours}
                  placeholder="e.g. 2"
                />
                <NumField
                  label="Exclude who messaged me"
                  suffix="last N hrs"
                  value={excludeInboundHours}
                  onChange={setExcludeInboundHours}
                  placeholder="e.g. 2"
                />
              </div>

              <div className="pt-2 border-t border-accent/20">
                <NumField
                  label="Auto-unsend this broadcast after"
                  suffix="N hrs"
                  value={unsendAfterHours}
                  onChange={setUnsendAfterHours}
                  placeholder="leave blank to keep it"
                />
                {isScheduled && unsendAfterHours.trim() !== "" && (
                  <div className="text-[10px] text-warn mt-1">
                    Auto-unsend applies to immediate sends only — ignored when scheduled.
                  </div>
                )}
              </div>

              <div className="text-[10px] text-fg-dim leading-relaxed">
                Audience = the lists above, filtered to online{onlineOnly ? "" : " (off)"}.
                Unread / chatted-with ADD fans; the two excludes remove fans you
                touched recently. Counts are resolved by the server at send time.
              </div>
            </div>
          )}

          {/* Per-account fan-out summary, shown after a partial-success run. */}
          {results && (
            <div className="border border-border rounded-md p-3 space-y-1 text-[11px]">
              <div className="font-medium">Fan-out results — {summarizeFanOut(results)}</div>
              {results.map((r) => (
                <div key={r.accountId} className={r.ok ? "text-ok" : "text-err"}>
                  {r.ok ? "✓" : "✗"} {r.accountId}
                  {r.error ? ` — ${r.error}` : ""}
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Post-send warnings or partial GIF failure after primary broadcast
         *  landed — pinned directly above the footer so it is always visible
         *  without scrolling and never re-arms primary send. */}
        {(gifFailures.length > 0 || postSendWarnings.length > 0) && (
          <div
            role="alert"
            className="shrink-0 max-h-40 overflow-y-auto mx-4 my-2 border border-warn/40 bg-warn/10 rounded-md p-3 space-y-1 text-[11px]"
          >
            <div className="font-medium text-fg">
              {partialSendMeta?.scheduled
                ? `Main broadcast scheduled${partialSendMeta.scheduleRaw ? ` (${partialSendMeta.scheduleRaw})` : ""}`
                : "Main broadcast sent"}
              {gifFailures.length > 0
                ? `, but ${gifFailures.length} follow-up GIF${gifFailures.length === 1 ? "" : "s"} failed:`
                : ", with warning:"}
            </div>
            {postSendWarnings.map((w, i) => (
              <div key={`warn-${i}`} className="text-warn">
                ⚠ {w}
              </div>
            ))}
            {gifFailures.map((f) => (
              <div key={f.id} className="text-err">
                ✗ {f.title || f.id} — {f.error}
              </div>
            ))}
            <div className="text-fg-dim">
              Close this composer — {partialSendMeta?.scheduled ? "Schedule" : "Broadcast"} is disabled so the main message cannot be {partialSendMeta?.scheduled ? "scheduled" : "sent"} twice.
            </div>
          </div>
        )}

        <footer className="shrink-0 px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:pb-3 border-t border-border flex items-center justify-end gap-2">
          {progress && <span className="text-fg-dim text-[11px] mr-auto">{progress}</span>}
          {!progress && (
            <span className="mr-auto flex flex-col gap-1">
              {error && <span className="text-err text-[11px]">{error}</span>}
              {!allModels && <StandingExcludeNote gate={standing} />}
            </span>
          )}
          <button
            type="button"
            onClick={() => { reset(); onClose(); }}
            disabled={send.isPending}
            className="text-xs px-3 py-1.5 rounded border border-border hover:border-border-light text-fg-dim hover:text-fg disabled:opacity-50"
          >
            {gifFailures.length > 0 || postSendWarnings.length > 0 ? "Close" : "Cancel"}
          </button>
          {composeMode ? (
            <button
              type="button"
              onClick={useInRule}
              disabled={(includes.size === 0 && !keptRecipients) || isFanslyAccount || !standing.ready}
              className="text-xs px-4 py-1.5 rounded bg-accent text-white font-medium hover:bg-accent-hover disabled:opacity-50"
            >
              Use in rule
            </button>
          ) : gifFailures.length === 0 && postSendWarnings.length === 0 ? (
            <button
              type="button"
              onClick={() => {
                setError(null);
                setResults(null);
                const action = isScheduled ? "Schedule" : "Broadcast";
                const segmentOnly = !allModels && includeSmartLists.size > 0;
                const target = allModels
                  ? `${broadcastAccounts.length} model${broadcastAccounts.length === 1 ? "" : "s"}`
                  : segmentOnly
                    // A segment replaces the list chips as the audience, so say
                    // that plainly rather than counting groups that won't be sent to.
                    ? `${includeSmartLists.size} Smart List${includeSmartLists.size === 1 ? "" : "s"} only`
                    : `${includes.size} audience group${includes.size === 1 ? "" : "s"}`;
                if (!confirm(`${action} from ${target}?`)) return;
                const targets = allModels
                  ? broadcastAccounts.map((a) => a.id)
                  : accountId ? [accountId] : [];
                // Freeze the entire confirmed submission so later state changes
                // or account switches can never alter what gets sent.
                const snap: MassSubmitSnapshot = {
                  targets,
                  platform: selectedPlatform,
                  isAllModels: allModels,
                  text,
                  mediaFiles: allModels ? [] : attached.map((m) => m._claim ?? m.id),
                  scheduleRaw: schedule,
                  includes: Array.from(includes),
                  excludes: Array.from(excludes),
                  includeSmartIds: allModels ? [] : Array.from(includeSmartLists),
                  excludeSmartIds: allModels ? [] : Array.from(excludeSmartLists),
                  includeSmartUids: allModels
                    ? {}
                    : Object.fromEntries(
                        Array.from(includeSmartLists)
                          .map((id): [number, string | undefined] => [id, smartUids.get(id)])
                          .filter((e): e is [number, string] => typeof e[1] === "string" && e[1].length > 0),
                      ),
                  excludeSmartUids: allModels
                    ? {}
                    : Object.fromEntries(
                        Array.from(excludeSmartLists)
                          .map((id): [number, string | undefined] => [id, smartUids.get(id)])
                          .filter((e): e is [number, string] => typeof e[1] === "string" && e[1].length > 0),
                      ),
                  effectivePrice,
                  effectiveLockedText,
                  previews: allModels ? [] : freePreviewIds(attached, previewCount),
                  taggedCreators: taggedCreators.map((c) => ({ id: c.id })),
                  funnelId,
                  pickedGifs: [...pickedGifs],
                  online,
                  onlineOnly,
                  unreadLimit,
                  recentChatHours,
                  recentChatLimit,
                  excludeRepliedHours,
                  excludeInboundHours,
                  unsendAfterHours,
                  employeeId: currentEmployee?.id,
                };
                send.mutate(snap);
              }}
              disabled={
                send.isPending ||
                isFanslyAccount ||
                (!allModels && !standing.ready) ||
                (includes.size === 0 && (allModels || includeSmartLists.size === 0)) ||
                (allModels ? broadcastAccounts.length === 0 : !accountId)
              }
              className="text-xs px-4 py-1.5 rounded bg-accent text-white font-medium hover:bg-accent-hover disabled:opacity-50"
            >
              {send.isPending
                ? (isScheduled ? "Scheduling…" : "Broadcasting…")
                : (isScheduled ? "Schedule" : "Broadcast")}
            </button>
          ) : null}
        </footer>
      </div>

      <VaultPicker
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        accountId={accountId}
        fanId={null}
        initialSelectedIds={attached.map((m) => m.id)}
        onConfirm={(p) => {
          setAttached(p);
          setPickerOpen(false);
        }}
      />
    </div>
  );
}


/** A picked Smart List that is gone: the send refuses it, so it needs a way out. */
function DeletedListChip({ onRemove }: { onRemove: () => void }) {
  return (
    <button
      type="button"
      onClick={onRemove}
      title="This Smart List was deleted. Click to remove it from the audience."
      className="px-2.5 py-1 rounded-full text-xs border border-err/40 text-err"
    >
      Deleted list ×
    </button>
  );
}

/** Compact labelled numeric input for the Online-targeting panel. Blank = the
 *  filter isn't applied; the parent only forwards positive numbers. */
function NumField({
  label, suffix, value, onChange, placeholder, disabled = false,
}: {
  label: string;
  suffix: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  disabled?: boolean;
}) {
  return (
    <label className="flex flex-col gap-1 text-[11px] text-fg-dim">
      <span className="leading-tight">{label} <span className="opacity-60">({suffix})</span></span>
      <input
        type="text"
        inputMode="numeric"
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value.replace(/[^0-9.]/g, ""))}
        placeholder={placeholder}
        className="bg-bg border border-border rounded-md px-2 py-1.5 text-base md:text-xs text-fg focus:outline-none focus:border-accent disabled:opacity-50 disabled:cursor-not-allowed"
      />
    </label>
  );
}

