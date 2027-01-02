"use client";

/**
 * useInboxRealtime — listens to the SSE bus and invalidates the right
 * TanStack Query keys so the inbox updates without polling.
 *
 * Events we care about (matching service/event_transcoder.py):
 *   • api2_chat_message       — a new message in some chat
 *   • chat_messages           — a chat preview update (OF push)
 *   • transaction_recorded    — a revenue row landed in our ledger (PPV
 *     unlock / tip / sub), emitted post-commit by transaction_ingest.py
 *     and event_transcoder.py. Drops the fan drawer's revenue caches
 *     (chart, Sales list, spend stats) so a sale shows up without
 *     waiting out their staleTimes.
 *
 * Strategy:
 *   • For chat message events, append the message to that chat's cache
 *     directly (zero round-trip) and bump the chat-list cache so the
 *     row jumps to the top.
 *   • Fallback: invalidate the chat-list query so the next paint refetches.
 *
 * Mount this once at the top of /inbox.
 */

import { useEffect, useMemo, useRef } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";

import { eventBus, type EventEnvelope } from "@/lib/events";
import { capAccountRows, type ChatsPage } from "@/lib/chatPages";
import { isInEventBatch, onEventBatchEnd } from "@/lib/eventBatch";
import { useActiveAccounts } from "@/hooks/useAccounts";
import { triggerChatHeadCatchUp } from "@/hooks/useChatList";
import {
  useRosterCountActions,
  rosterPriorFromRow,
  rosterDelta,
  applyRosterDelta,
  type RosterDelta,
} from "@/hooks/useRosterCounts";
import { scheduledSendsKey } from "@/hooks/useServerScheduledSends";
import { aiStatusKey } from "@/hooks/useAiStatus";
import { aiChatterSessionsKey } from "@/hooks/useCatalog";
import type { OFChatItem, OFMessage } from "@/lib/relay";
import { isValidFanId, sameUserId, type FanId } from "@/lib/fanId";

interface ChatMessagePayload {
  id: number;
  text?: string;
  fromUser?: { id: number; name?: string; username?: string; avatar?: string };
  toUser?: { id: number };
  createdAt?: string;
  mediaCount?: number;
  media?: OFMessage["media"];
  price?: number;
  isFree?: boolean;
  isTip?: boolean;
  isOpened?: boolean;
}

// SSE envelope shape: { api2_chat_message: {...payload}, __account_id, ... }.
// The OF event type is the top-level key holding the actual message body —
// NOT a flat `message` field. We had this wrong, which is why incoming
// messages weren't updating the inbox without a manual refresh.
//
// `__fan_id` rides on WORKER-emitted OUTBOUND events only (welcome / AI reply /
// mass / funnel). OF's native outbound event omits the recipient, so the relay
// stamps it on so the patcher knows which chat to target (see
// events.publish_db_message).
interface ChatMessageEvent {
  api2_chat_message?: ChatMessagePayload;
  __account_id?: string;
  __fan_id?: FanId;
}

export interface ChatTarget {
  accountId: string;
  fanId: FanId;
  isOutbound: boolean;
  msg: ChatMessagePayload;
  fromId: number;
}

const DEFAULT_PAGE_LIMIT = 25;

/**
 * Pure: resolve which chat an `api2_chat_message` envelope targets, and whether
 * it's our own (outbound) send. Exported for unit tests.
 *
 * Direction: `fromUser.id === __account_id` means WE sent it. OF's native
 * outbound event omits the recipient, so worker-emitted outbound events carry
 * the recipient as `__fan_id` (with `toUser.id` as a fallback). Returns null for
 * a malformed event OR a bare OF outbound echo with no recipient to route to —
 * those are left to the optimistic path + the 90s chat-list poll.
 */
export function resolveChatTarget(e: ChatMessageEvent): ChatTarget | null {
  const accountId = e.__account_id ?? null;
  const msg = e.api2_chat_message ?? null;
  const fromUser = msg?.fromUser ?? null;
  if (!accountId || !msg || !fromUser) return null;
  // Keep ids EXACTLY as the wire sent them. These were `Number(...)`, which
  // truncates a Fansly snowflake — and the truncated value then keyed every
  // invalidation below (["messages"…], ["fan"…], ["of-user"…], scheduled
  // sends) plus the `withUser.id` row match, so a realtime patch could never
  // land on a Fansly chat. `Number.isFinite` is also the wrong validity test
  // for an opaque id; presence is the only thing to check.
  const fromId = fromUser.id;
  if (!isValidFanId(fromId)) return null;
  const isOutbound = sameUserId(fromId, accountId);
  const fanId = isOutbound ? (e.__fan_id ?? msg.toUser?.id ?? null) : fromId;
  if (!isValidFanId(fanId)) return null;
  return { accountId, fanId, isOutbound, msg, fromId };
}

/** Scan every chats cache for a fan's row and return the FRESHEST match (or null).
 *  The same fan can sit in several chats caches (unfiltered, folder, search,
 *  all-scope) at different freshness — a first-match could be a stale inactive
 *  variant and drive a wrong prior/delta. Pick the row whose `lastMessage` is
 *  newest (ties / undated → first seen). Used to read a conversation's PRIOR
 *  badge state before a live event mutates it. Exported for tests. */
export function findFanChatRow(
  qc: QueryClient,
  accountId: string,
  fanId: FanId,
): OFChatItem | null {
  type Infinite = { pages: ChatsPage[]; pageParams: unknown[] };
  let best: OFChatItem | null = null;
  let bestAt = -Infinity;
  for (const q of qc.getQueryCache().findAll({ queryKey: ["chats"] })) {
    const data = q.state.data as Infinite | undefined;
    if (!data?.pages?.length) continue;
    for (const p of data.pages) {
      for (const c of p.rows) {
        if ((c.__accountId ?? "") === accountId && sameUserId(c.withUser?.id, fanId)) {
          const parsed = Date.parse(c.lastMessage?.createdAt ?? "");
          const ts = Number.isFinite(parsed) ? parsed : -Infinity;
          if (best === null || ts > bestAt) { best = c; bestAt = ts; }
        }
      }
    }
  }
  return best;
}

/** Pure: the roster badge delta for a live message, given the fan's PRIOR chat
 *  row and the event direction/time. Returns null to mean "don't patch":
 *   • existing == null → conversation not loaded; caller decides the fallback.
 *   • out-of-order     → the event predates the cached last message (a replay /
 *     reorder). Applying a delta would double-count; the chat-thread insert has
 *     the same guard (insertByCreatedAt), this mirrors it for the badge.
 *  Exported for tests. */
export function rosterDeltaForEvent(args: {
  isOutbound: boolean;
  existing: OFChatItem | null;
  eventCreatedAt: string;
}): RosterDelta | null {
  const { isOutbound, existing, eventCreatedAt } = args;
  if (!existing) return null;
  const lastAt = existing.lastMessage?.createdAt;
  if (lastAt) {
    const evt = Date.parse(eventCreatedAt);
    const prev = Date.parse(lastAt);
    if (Number.isFinite(evt) && Number.isFinite(prev) && evt < prev) return null;
  }
  const prior = rosterPriorFromRow(existing);
  if (!prior) return null;
  return rosterDelta(isOutbound, prior);
}

/** Normalize a message timestamp to a UTC ISO string (…Z).
 *
 *  The relay emits live (`emit_live`) outbound rows — welcome / AI reply / mass
 *  / funnel — with the DB's tz-NAIVE wall clock (`"2026-06-14 09:36:17"`, already
 *  UTC but zone-less). `new Date()` parses that as the VIEWER's local time, which
 *  both skews the bubble's displayed time and corrupts the sort key. REST
 *  `/messages` rows already carry a zone, so the two paths disagreed: live
 *  funnel/mass bubbles rendered at the wrong time AND (see insertByCreatedAt)
 *  stuck out of order. Tag a zone-less value as UTC; pass through one already
 *  zoned. */
export function toUtcIso(raw: string | undefined): string {
  if (!raw) return new Date().toISOString();
  const s = raw.trim();
  const hasZone = /[zZ]$/.test(s) || /[+-]\d{2}:?\d{2}$/.test(s);
  const candidate = hasZone
    ? s
    : `${s.replace(" ", "T").replace(/(\.\d{3})\d+$/, "$1")}Z`;
  const d = new Date(candidate);
  return Number.isNaN(d.getTime()) ? s : d.toISOString();
}

/** Insert `row` into a thread cache kept in created_at order, instead of
 *  blind-appending. The bug: a live message can enter the cache AFTER newer
 *  rows are already present (a re-run funnel, an out-of-order SSE replay), and a
 *  plain `[...prev, row]` then pins it to the BOTTOM as if it were newest. We
 *  scan from the tail — the overwhelmingly common case is a genuinely new
 *  message that belongs at the end, so that path stays O(1) — and splice the row
 *  in just after the last one that isn't strictly newer (`<=` keeps ties in
 *  arrival order). Timestamps are normalized for the compare so a zoned REST row
 *  and a zone-less live row sort consistently. */
export function insertByCreatedAt(list: OFMessage[], row: OFMessage): OFMessage[] {
  const incomingKey = String(row.id);
  if (list.some((m) => String(m.id) === incomingKey)) return list;
  const t = Date.parse(toUtcIso(row.createdAt));
  if (Number.isNaN(t)) return [...list, row];
  let i = list.length;
  while (i > 0) {
    const prevT = Date.parse(toUtcIso(list[i - 1].createdAt));
    if (Number.isNaN(prevT) || prevT <= t) break;
    i--;
  }
  return i >= list.length
    ? [...list, row]
    : [...list.slice(0, i), row, ...list.slice(i)];
}

export function useInboxRealtime({ roster = true }: { roster?: boolean } = {}) {
  const qc = useQueryClient();
  const rosterRef = useRef(roster);
  rosterRef.current = roster;

  // Accounts the current principal actually owns/has a session for. The
  // SSE `all` scope can carry events for models outside this principal —
  // those must NOT bubble to the top of the list (they belong to other
  // accounts entirely). We keep this in a ref so the subscription below
  // stays mounted across account-list changes instead of re-subscribing.
  const accounts = useActiveAccounts();
  const allowedAccountIds = useMemo(
    () => new Set(accounts.map((a) => String(a.id))),
    [accounts],
  );
  const allowedRef = useRef(allowedAccountIds);
  allowedRef.current = allowedAccountIds;

  // Roster-badge actions, held in refs so the subscription below stays mounted
  // across principal changes (same pattern as allowedRef). We patch the badge
  // OPTIMISTICALLY from the message we already have (patchLocal) instead of an
  // extra OF round-trip; refreshOne is only the fallback for a conversation we
  // haven't loaded yet (can't dedupe → one authoritative read).
  const { refreshOne, patchLocal } = useRosterCountActions();
  const refreshOneRef = useRef(refreshOne);
  refreshOneRef.current = refreshOne;
  const patchLocalRef = useRef(patchLocal);
  patchLocalRef.current = patchLocal;

  useEffect(() => {
    // A burst of messages refetches a fan's AI status once, ~1s after the first.
    const AI_STATUS_COALESCE_MS = 1_000;
    const aiStatusTimers = new Map<string, ReturnType<typeof setTimeout>>();
    const invalidateAiStatusSoon = (accountId: string, fanId: FanId) => {
      const k = `${accountId}:${fanId}`;
      if (aiStatusTimers.has(k)) return;
      aiStatusTimers.set(k, setTimeout(() => {
        aiStatusTimers.delete(k);
        void qc.invalidateQueries({ queryKey: aiStatusKey(accountId, fanId) });
      }, AI_STATUS_COALESCE_MS));
    };

    type Infinite = { pages: ChatsPage[]; pageParams: unknown[] };

    let pendingMsgs: EventEnvelope[] = [];
    let pendingTxs: EventEnvelope[] = [];

    const flushBatch = () => {
      if (pendingMsgs.length === 0 && pendingTxs.length === 0) return;
      const msgBatch = pendingMsgs;
      const txBatch = pendingTxs;
      pendingMsgs = [];
      pendingTxs = [];

      const allowed = allowedRef.current;
      // Track the freshest effective row per (accountId, fanId) across this batch
      // so consecutive messages to the same fan in one frame dedupe roster deltas
      // and accumulate unread bumps accurately.
      const effectiveRow = new Map<string, OFChatItem | null>();
      const rosterDeltas = new Map<string, RosterDelta[]>();
      const coldRosterAccounts = new Set<string>();
      const msgsByChat = new Map<string, { accountId: string; fanId: FanId; items: OFMessage[] }>();
      // Ordered list of non-stale chat-list updates (last occurrence wins per key,
      // ordered by latest arrival so the newest sits at index 0 of page 0).
      interface ChatRowPatch {
        key: string;
        accountId: string;
        fanId: FanId;
        isOutbound: boolean;
        fromName: string;
        unreadInc: number;
        lastMessage: OFChatItem["lastMessage"];
      }
      const chatPatches = new Map<string, ChatRowPatch>();
      const scheduledInv = new Map<string, { accountId: string; fanId: FanId }>();
      const revenueFans = new Map<string, { accountId: string; fanId: FanId }>();
      const revenueAccounts = new Set<string>();

      for (const env of msgBatch) {
        try {
          const target = resolveChatTarget(env as unknown as ChatMessageEvent);
          if (!target) continue;
          const { accountId, fanId, isOutbound, msg, fromId } = target;
          const fromUser = msg.fromUser!;

          if (allowed.size > 0 && !allowed.has(accountId)) continue;

          const chatKey = `${accountId}:${String(fanId)}`;
          const owned = allowed.has(accountId);
          let priorRow: OFChatItem | null;
          if (effectiveRow.has(chatKey)) {
            priorRow = effectiveRow.get(chatKey)!;
          } else {
            priorRow = owned ? findFanChatRow(qc, accountId, fanId) : null;
            effectiveRow.set(chatKey, priorRow);
          }

          const eventAt = toUtcIso(msg.createdAt);
          const evtMs = Date.parse(eventAt);
          const priorMs = priorRow?.lastMessage?.createdAt
            ? Date.parse(priorRow.lastMessage.createdAt)
            : NaN;
          const isSameLastMsg =
            priorRow?.lastMessage?.id != null &&
            String(priorRow.lastMessage.id) === String(msg.id);
          const isStale =
            isSameLastMsg ||
            (Number.isFinite(evtMs) && Number.isFinite(priorMs) && evtMs < priorMs);

          if (rosterRef.current && owned && !isSameLastMsg) {
            if (!priorRow) {
              coldRosterAccounts.add(accountId);
            } else {
              const delta = rosterDeltaForEvent({ isOutbound, existing: priorRow, eventCreatedAt: eventAt });
              if (delta && (delta.dUnread !== 0 || delta.dOwe !== 0)) {
                let list = rosterDeltas.get(accountId);
                if (!list) {
                  list = [];
                  rosterDeltas.set(accountId, list);
                }
                list.push(delta);
              }
            }
          }

          if (isOutbound) {
            scheduledInv.set(chatKey, { accountId, fanId });
          }
          invalidateAiStatusSoon(accountId, fanId);

          const candidate: OFMessage = {
            ...(msg as Partial<OFMessage>),
            id: msg.id,
            text: msg.text ?? "",
            fromUser: { id: fromId, name: fromUser.name ?? fromUser.username ?? "" },
            createdAt: eventAt,
            media: msg.media ?? [],
            mediaCount: msg.mediaCount ?? 0,
            price: msg.price ?? 0,
          };

          if (!isOutbound && msg.isTip && (msg.price ?? 0) > 0) {
            revenueFans.set(chatKey, { accountId, fanId });
            revenueAccounts.add(accountId);
          }

          let bucket = msgsByChat.get(chatKey);
          if (!bucket) {
            bucket = { accountId, fanId, items: [] };
            msgsByChat.set(chatKey, bucket);
          }
          bucket.items.push(candidate);

          if (isStale) continue;

          const prevPatch = chatPatches.get(chatKey);
          const lastMessage: OFChatItem["lastMessage"] = {
            id: candidate.id as number,
            text: candidate.text,
            createdAt: candidate.createdAt,
            mediaCount: candidate.mediaCount ?? 0,
            fromUser: candidate.fromUser,
          };
          const nextPatch: ChatRowPatch = {
            key: chatKey,
            accountId,
            fanId,
            isOutbound,
            fromName: isOutbound ? (prevPatch?.fromName ?? "") : (fromUser.name ?? fromUser.username ?? ""),
            unreadInc: (prevPatch?.unreadInc ?? 0) + (isOutbound ? 0 : 1),
            lastMessage,
          };
          // Re-insert so Map iteration order reflects latest arrival order.
          chatPatches.delete(chatKey);
          chatPatches.set(chatKey, nextPatch);

          if (owned) {
            const cur =
              priorRow ??
              ({
                __accountId: accountId,
                withUser: { id: fanId, name: nextPatch.fromName },
              } as OFChatItem);
            effectiveRow.set(chatKey, {
              ...cur,
              hasUnread: isOutbound ? (cur.hasUnread ?? false) : true,
              unreadMessagesCount: isOutbound
                ? (cur.unreadMessagesCount ?? 0)
                : (cur.unreadMessagesCount ?? 0) + 1,
              lastMessage,
            });
          }
        } catch (err) {
          console.error("[useInboxRealtime] message batch item error", err);
        }
      }

      // 1. Apply roster updates (once per account, clamping sequentially per delta)
      for (const aid of coldRosterAccounts) {
        void refreshOneRef.current(aid);
      }
      for (const [aid, deltas] of rosterDeltas) {
        patchLocalRef.current(aid, (cur) => deltas.reduce(applyRosterDelta, cur));
      }

      // 2. Apply per-chat message inserts (once per affected chat).
      // Only patch threads that are already cached or actively mounted (#183).
      for (const { accountId, fanId, items } of msgsByChat.values()) {
        const msgKey = ["messages", accountId, fanId] as const;
        const existingMsgQuery = qc.getQueryCache().find({ queryKey: msgKey, exact: true });
        if (
          !existingMsgQuery ||
          (existingMsgQuery.state.data === undefined && existingMsgQuery.getObserversCount() === 0)
        ) {
          continue;
        }
        const existingRows = existingMsgQuery.state.data as OFMessage[] | undefined;
        const hasNew = items.some(
          (candidate) => !existingRows?.some((m) => String(m.id) === String(candidate.id)),
        );
        if (!hasNew) continue;
        qc.setQueryData<OFMessage[]>(
          msgKey,
          (prev = []) => {
            let next = prev;
            for (const candidate of items) {
              const incoming = String(candidate.id);
              if (next.some((m) => String(m.id) === incoming)) continue;
              next = insertByCreatedAt(next, candidate);
            }
            return next;
          },
          { updatedAt: existingMsgQuery.state.dataUpdatedAt },
        );
      }

      // 3. Patch every ["chats"] cache ONCE per frame for all non-stale updates
      if (chatPatches.size > 0) {
        const orderedPatches = Array.from(chatPatches.values());
        qc.getQueryCache().findAll({ queryKey: ["chats"] }).forEach((q) => {
          const data = q.state.data as Infinite | undefined;
          if (!data?.pages?.length) return;

          const filterKey = q.queryKey[3] ?? null;
          const listIdKey = q.queryKey[4] ?? null;
          const queryKeyText = q.queryKey[5] ?? null;
          const isUnfiltered =
            filterKey === null && listIdKey === null && queryKeyText === null;
          const scopeKind = q.queryKey[1];
          const accountKey = String(q.queryKey[2] ?? "");
          const accountSet = scopeKind === "model" ? null : new Set(accountKey.split(","));
          const accountInScope = (aid: string) =>
            scopeKind === "model" ? accountKey === aid : accountSet!.has(aid);

          const existingByKey = new Map<string, OFChatItem>();
          for (const p of data.pages) {
            for (const c of p.rows) {
              const k = `${c.__accountId ?? ""}:${String(c.withUser.id)}`;
              if (chatPatches.has(k) && !existingByKey.has(k)) {
                existingByKey.set(k, c);
              }
            }
          }

          const applicable: ChatRowPatch[] = [];
          const removeKeys = new Set<string>();
          for (const patch of orderedPatches) {
            const existing = existingByKey.get(patch.key);
            if (!existing && (!isUnfiltered || !accountInScope(patch.accountId))) continue;
            applicable.push(patch);
            if (existing) removeKeys.add(patch.key);
          }
          if (applicable.length === 0) return;

          const stripped: ChatsPage[] = removeKeys.size === 0
            ? data.pages
            : data.pages.map((p) => ({
                ...p,
                rows: p.rows.filter((c) => !removeKeys.has(`${c.__accountId ?? ""}:${String(c.withUser.id)}`)),
              }));

          // Prepend in reverse arrival order so the latest patch lands at index 0.
          const prepended: OFChatItem[] = [];
          for (let i = applicable.length - 1; i >= 0; i--) {
            const patch = applicable[i];
            const existing = existingByKey.get(patch.key);
            const base: OFChatItem = existing ?? ({
              __accountId: patch.accountId,
              withUser: { id: patch.fanId, name: patch.fromName },
            } as OFChatItem);
            prepended.push({
              ...base,
              hasUnread: patch.unreadInc > 0 ? true : (base.hasUnread ?? false),
              unreadMessagesCount: (base.unreadMessagesCount ?? 0) + patch.unreadInc,
              lastMessage: patch.lastMessage,
            });
          }

          const [first, ...rest] = stripped;
          const limitVal = Number(q.queryKey[6]);
          const pageLimit = Number.isFinite(limitVal) && limitVal > 0 ? limitVal : DEFAULT_PAGE_LIMIT;
          let newPages: ChatsPage[] = [{ ...first, rows: [...prepended, ...first.rows] }, ...rest];
          const touchedAccounts = new Set(applicable.map((p) => p.accountId));
          for (const aid of touchedAccounts) {
            newPages = capAccountRows(newPages, aid, pageLimit);
          }
          qc.setQueryData(q.queryKey, { ...data, pages: newPages });
        });
      }

      // 4. Deduplicated invalidations for scheduled sends + tip revenue
      for (const { accountId, fanId } of scheduledInv.values()) {
        void qc.invalidateQueries({ queryKey: scheduledSendsKey(accountId, fanId) });
      }

      // 5. Process transaction_recorded batch (deduplicated per fan & per account)
      const txFans = new Map<string, { accountId: string; fanId: FanId }>();
      const txAccounts = new Set<string>();
      for (const env of txBatch) {
        const accountId = env.__account_id ?? null;
        const tx = env.transaction_recorded as { fan_id?: FanId } | undefined;
        const fanId = tx?.fan_id ?? null;
        if (!accountId || !isValidFanId(fanId)) continue;
        if (allowed.size > 0 && !allowed.has(accountId)) continue;
        const k = `${accountId}:${String(fanId)}`;
        txFans.set(k, { accountId, fanId });
        revenueFans.set(k, { accountId, fanId });
        revenueAccounts.add(accountId);
        txAccounts.add(accountId);
      }

      for (const { accountId, fanId } of revenueFans.values()) {
        void qc.invalidateQueries({ queryKey: ["fan-ppv-history", accountId, fanId] });
        void qc.invalidateQueries({ queryKey: ["fan-chat-media", accountId, fanId] });
        void qc.invalidateQueries({ queryKey: ["of-user", accountId, fanId] });
        void qc.invalidateQueries({ queryKey: ["fan", accountId, fanId] });
      }
      for (const accountId of revenueAccounts) {
        void qc.invalidateQueries({ queryKey: ["last-purchases", accountId] });
        void qc.invalidateQueries({ queryKey: ["fan-spend", accountId] });
      }
      for (const { accountId, fanId } of txFans.values()) {
        void qc.invalidateQueries({ queryKey: ["messages", accountId, fanId] });
        void qc.invalidateQueries({ queryKey: aiStatusKey(accountId, fanId) });
      }
      for (const accountId of txAccounts) {
        void qc.invalidateQueries({ queryKey: aiChatterSessionsKey(accountId) });
      }
    };

    const offBatchEnd = onEventBatchEnd(flushBatch);

    const offMsg = eventBus.on("api2_chat_message", (env: EventEnvelope) => {
      pendingMsgs.push(env);
      if (!isInEventBatch()) flushBatch();
    });

    const offTx = eventBus.on("transaction_recorded", (env: EventEnvelope) => {
      pendingTxs.push(env);
      if (!isInEventBatch()) flushBatch();
    });

    // Catch up active caches when the bus resumes after an unintended outage,
    // so anything missed while it was down lands now. Jittered (0-5s) and at
    // most once per 30s to avoid thundering herds across tabs; a resume during
    // a pending catch-up is covered by that catch-up (it runs later).
    const CATCHUP_JITTER_MS = 5_000;
    const CATCHUP_COOLDOWN_MS = 30_000;
    let lastCatchUpAt = -Infinity;
    let catchUpTimer: ReturnType<typeof setTimeout> | null = null;
    const offResume = eventBus.onResumeAfterDrop(() => {
      if (catchUpTimer != null) return;
      const cooldownWait = Math.max(0, CATCHUP_COOLDOWN_MS - (Date.now() - lastCatchUpAt));
      catchUpTimer = setTimeout(() => {
        catchUpTimer = null;
        lastCatchUpAt = Date.now();
        triggerChatHeadCatchUp();
        for (const queryKey of [
          ["messages"], ["roster-counts"], ["scheduled-sends"], ["ai-status"],
          ["ai-chatter", "sessions"], ["fan-ppv-history"], ["fan"],
          ["fan-chat-media"], ["last-purchases"], ["fan-spend"], ["notif-list"],
          // Only enabled observers refetch (open drawers via useOFUser, group
          // panes); chat rows / headers observe with enabled:false and no
          // queryFn, so they cost nothing and can't hijack the refetch.
          ["of-user"],
        ]) {
          void qc.invalidateQueries({ queryKey, refetchType: "active" });
        }
      }, cooldownWait + Math.floor(Math.random() * CATCHUP_JITTER_MS));
    });

    // Note: we used to invalidate ["chats"] on every "chat_messages" event,
    // but with useInfiniteQuery that refetches *every* loaded page — after a
    // few "load more" clicks that becomes 40+ pages per OF preview event.
    // The api2_chat_message handler above already patches rows in place
    // (preview, unread flag) across EVERY page, and useChatList's 90s poll —
    // head page only since the P4 fix, see `useHeadPagePoll` — covers anything
    // that slipped through near the top. Deep rows keep moving on this handler
    // alone, which is exactly why the poll no longer needs to re-walk them.

    return () => {
      offBatchEnd();
      offMsg();
      offTx();
      offResume();
      pendingMsgs = [];
      pendingTxs = [];
      aiStatusTimers.forEach(clearTimeout);
      if (catchUpTimer != null) clearTimeout(catchUpTimer);
    };
  }, [qc]);
}
