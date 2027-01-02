"""
SSE broadcaster + event_inbox writer.

This module sits BETWEEN the existing `_broadcast_event` in server.py and
the new browser app. Two responsibilities:

  1. Every event that flows through the OF-WS pump → write a row to
     `event_inbox` (idempotent on `provider_event_id` when present). This
     gives us a durable, queryable record of every OF event for replay,
     debugging, and the phase B canonical-table writer.

  2. Maintain a pool of SSE-style asyncio queues keyed by `scope`. When a
     subscriber connects to `GET /events?scope=...`, they get a queue;
     when an event arrives, it's pushed to every matching queue. Scopes:
       • "all"               — every event from every account
       • "model:<account_id>" — only that account's events

The original `_broadcast_event` already handles browser WebSocket
delivery via `_event_subscribers`. We add SSE in parallel because:
  • SSE is one-way + native to fetch — simpler client code.
  • SSE survives proxies/CDNs that mangle WebSocket upgrades.
  • EventSource + Last-Event-ID gives reliable replay-on-reconnect that
    we'd otherwise hand-roll on top of WS.

Both transports stay live during the migration; phase B picks one to keep.

API:
    register_with(server_broadcast_fn):
        Wire this module's `handle_event` into the relay's existing
        broadcast pipeline. Called once at startup.

    subscribe(scope) -> Queue:
        Get an asyncio.Queue that yields every matching event.
        Caller MUST also call `unsubscribe(scope, queue)` on disconnect.

    sse_stream(request, scope) -> AsyncIterator[bytes]:
        Convenience generator for FastAPI's StreamingResponse. Handles
        the queue lifecycle, heartbeats, and graceful shutdown.
"""
from __future__ import annotations

import asyncio
from collections import deque
import contextlib
import json
import logging
import os
import time
import uuid
from typing import AsyncIterator, Awaitable, Callable, Iterator

from fastapi import Request

from db.repo import insert_event, insert_events_batch

log = logging.getLogger("of-relay.events")

# Maximum queued events per subscriber. Tuned for "bursty inbound + slow
# browser" — at 256, a 100 events/sec spike rides through without drops,
# but a wedged tab (laptop sleeping) gets evicted within seconds rather
# than ballooning memory.
_QUEUE_MAX = 256

# Heartbeat interval. Two pings fly on this cadence:
#   1. `: ping\n\n` — SSE comment, keeps proxies/CDNs from idle-closing
#      the TCP socket (their ~60 s threshold).
#   2. `event: ping\ndata: {...}\n\n` — named event the browser bumps
#      `lastEventAt` on, so the frontend's `isConnected()` can degrade
#      when the upstream OF-WS pump stalls but the socket stays open.
# 20 s gives the frontend two missed pings before its 45 s STALE_MS
# boundary trips — robust without being slow.
_HEARTBEAT_S = 20

# Subscriber registry: scope → set of queues.
_subs: dict[str, set["_SubscriberQueue"]] = {}
_subs_lock = asyncio.Lock()

# Bounded in-memory replay log for SSE Last-Event-ID resumption.
# Keyed by "<boot_epoch>:<monotonic_seq>" so restarts never false-match.
_REPLAY_MAX = 2048
_STREAM_EPOCH = uuid.uuid4().hex[:8]
_stream_seq = 0
_replay_log: deque[tuple[int, dict]] = deque(maxlen=_REPLAY_MAX)
_replay_floor = 0  # highest seq the ring has evicted; older cursors cannot resume
# Per-account pump gap watermark: bumped on both upstream OF/Fansly WS drop and
# reconnect via `on_gap`. If bumped AFTER a client's cursor, events missed while
# the upstream socket was down never entered `_replay_log`, so
# `subscribe_with_replay` answers `resumed: False`.
_pump_reconnect_seq: dict[str, int] = {}
_pumps_down: set[str] = set()


def note_pump_reconnect(account_id: str, *, down: bool = False) -> None:
    """Record an upstream WS gap (drop or reconnect) for `account_id` at the
    current stream sequence so SSE clients resuming from an earlier cursor fall
    back to catch-up instead of trusting an incomplete ring. While `down`, no
    cursor of that account resumes."""
    global _stream_seq
    aid = str(account_id)
    _stream_seq += 1
    _pump_reconnect_seq[aid] = _stream_seq
    if down:
        _pumps_down.add(aid)
    else:
        _pumps_down.discard(aid)


class _SequencedEvent(dict):
    __slots__ = ("_sse_seq",)

    def __init__(self, event: dict, seq: int):
        super().__init__(event)
        self._sse_seq = seq


def _scope_matches(scope: str, event: object) -> bool:
    if scope == "all":
        return True
    if scope.startswith("model:"):
        aid = event.get("__account_id") if isinstance(event, dict) else None
        return aid is not None and f"model:{aid}" == scope
    return False


def _parse_event_id(raw: str | None) -> int | None:
    if not raw or ":" not in raw:
        return None
    epoch, seq_s = raw.split(":", 1)
    if epoch != _STREAM_EPOCH:
        return None
    try:
        seq = int(seq_s)
    except ValueError:
        return None
    return seq if seq >= 0 else None


# ── Persist worker (bounded backpressure) ────────────────────────────
#
# SQLite is single-writer, so spawning one `asyncio.create_task` per event
# for the event_inbox insert AND the transcoder upserts means under a burst
# the pending-task list can balloon faster than the WAL can drain. That's
# the actual failure mode at high WS ingest rates — not the DB itself, but
# unbounded create_task piling up.
#
# Solution: one bounded queue, one consumer task that drains serially.
# Producers (handle_event) push and never block; on overflow we drop the
# oldest item so freshness wins over completeness. SSE fan-out stays inline
# below so realtime UI is unaffected — only DB writes get queued.
_PERSIST_QUEUE_MAX = max(2000, int(os.environ.get("PERSIST_QUEUE_MAX", "8192")))
_PERSIST_BATCH_MAX = 64
_persist_queue: asyncio.Queue | None = None
_persist_enqueued_at: deque[float] = deque()
_persist_worker_task: asyncio.Task | None = None
_persist_drops = 0
# The batch the worker has pulled off the queue but not finished.
_persist_in_flight = 0
_persist_in_flight_oldest: float | None = None


# ── Subscriber lifecycle ─────────────────────────────────────────────

class Audience:
    """The accounts one subscriber may receive; None = unrestricted.

    Mutable, so a long-lived stream picks up granted and removed accounts.
    An event without an account is refused to a restricted audience: every
    emitter tags its events, so an untagged one has no known owner.
    """
    __slots__ = ("account_ids",)

    def __init__(self, account_ids: frozenset[str] | None = None):
        self.account_ids = account_ids

    def allows(self, event: object) -> bool:
        if self.account_ids is None:
            return True
        aid = event.get("__account_id") if isinstance(event, dict) else None
        return aid is not None and str(aid) in self.account_ids


class _SubscriberQueue(asyncio.Queue):
    def __init__(self, audience: Audience):
        super().__init__(maxsize=_QUEUE_MAX)
        self.audience = audience
        self.overflowed = False


class EventFrame(bytes):
    """SSE bytes of one event, which it keeps so the route can check the
    audience again right before sending."""
    event: object


async def subscribe(scope: str, audience: Audience | None = None) -> asyncio.Queue:
    """Return a fresh queue subscribed to `scope`. Caller MUST unsubscribe.
    `audience` narrows the scope to the accounts the subscriber may see.

    Scope grammar:
      • "all"               — every event
      • "model:<account_id>" — events tagged with that __account_id

    Unknown scopes are accepted (registered but never matched), so the
    browser doesn't 500 on a typo — it just sees no traffic and reconnects.
    """
    q = _SubscriberQueue(audience or Audience())
    async with _subs_lock:
        _subs.setdefault(scope, set()).add(q)
    return q


async def subscribe_with_replay(
    scope: str,
    audience: Audience | None = None,
    last_event_id: str | None = None,
) -> tuple[asyncio.Queue, list[tuple[int, dict]], bool, str]:
    """Atomically snapshot missed events after `last_event_id` and register the
    live subscriber queue under `_subs_lock` so nothing is dropped or duplicated.

    Returns `(queue, replay_items, resumed, start_id)` where `start_id` is the
    safe cursor to place on the initial `ping` (the validated client cursor when
    replaying, so a drop between `ping` and replay never skips replayed events,
    or the current tip otherwise)."""
    eff_audience = audience or Audience()
    q = _SubscriberQueue(eff_audience)
    async with _subs_lock:
        parsed = _parse_event_id(last_event_id)
        resumed = False
        replay: list[tuple[int, dict]] = []
        if parsed is not None:
            resumed = _replay_floor <= parsed <= _stream_seq
            if resumed:
                # If any in-scope, allowed account pump reconnected AFTER the
                # client's cursor, or is down right now, the ring may be missing
                # upstream events.
                gapped = [aid for aid, rseq in _pump_reconnect_seq.items() if rseq > parsed]
                for aid in (*gapped, *_pumps_down):
                    probe = {"__account_id": aid}
                    if _scope_matches(scope, probe) and eff_audience.allows(probe):
                        resumed = False
                        break
            if resumed:
                replay = [
                    (s, ev) for s, ev in _replay_log
                    if s > parsed and _scope_matches(scope, ev) and eff_audience.allows(ev)
                ]
        _subs.setdefault(scope, set()).add(q)
        cur_id = f"{_STREAM_EPOCH}:{_stream_seq}"
        start_id = (
            f"{_STREAM_EPOCH}:{parsed}"
            if (resumed and replay and parsed is not None)
            else cur_id
        )
    return q, replay, resumed, start_id


async def unsubscribe(scope: str, q: asyncio.Queue) -> None:
    async with _subs_lock:
        bucket = _subs.get(scope)
        if bucket:
            bucket.discard(q)
            if not bucket:
                _subs.pop(scope, None)


def subscriber_count(scope: str | None = None) -> int:
    """For health / debug. Not async — reads are safe without the lock."""
    if scope is None:
        return sum(len(qs) for qs in _subs.values())
    return len(_subs.get(scope, set()))


# ── Event ingest ────────────────────────────────────────────────────

async def handle_event(event: dict) -> None:
    """Called by server.py's `_broadcast_event` for every OF event.

    Responsibilities:
      1. Persist to event_inbox (async fire-and-forget — never blocks the
         WS pump on a slow SQL write).
      2. Push to every matching subscriber queue.

    The event dict carries the relay's `__account_id` / `__account_name`
    /  `__account_color` sentinel keys plus the OF-native top-level event
    name(s). We strip `__`-prefixed keys before persisting (they're our
    metadata, not OF's), but they stay in the SSE payload so the browser
    knows which model an event belongs to.
    """
    account_id = event.get("__account_id") if isinstance(event, dict) else None
    # Pick the first non-sentinel key as the event_type (OF puts the type
    # at the top level — e.g. `{"newMessage": {...}}`).
    event_type = _first_real_key(event)

    # Strip sentinels for the persisted payload — it's already inferable
    # from `account_id`, no need to duplicate.
    persistable = {k: v for k, v in event.items() if not k.startswith("__")} if isinstance(event, dict) else {}

    # Enqueue for the persist worker. Bounded queue gives backpressure;
    # on overflow we drop the oldest so a slow disk loses history, not
    # the freshest events. Before the worker is started (race at startup
    # between the first event and `start_persist_worker`), we fall back
    # to the old fire-and-forget create_task path so we don't lose data.
    global _persist_drops
    if _persist_queue is not None:
        item = (account_id, event_type, persistable, event)
        now = time.monotonic()
        try:
            _persist_queue.put_nowait(item)
            _persist_enqueued_at.append(now)
        except asyncio.QueueFull:
            _persist_drops += 1
            with _suppress_queue_empty(_persist_queue):
                _persist_queue.get_nowait()
                if _persist_enqueued_at:
                    _persist_enqueued_at.popleft()
            try:
                _persist_queue.put_nowait(item)
                _persist_enqueued_at.append(now)
            except Exception:
                pass
            if _persist_drops % 100 == 1:
                log.warning(
                    "persist queue at capacity — %d events displaced so far "
                    "(SQLite writer can't keep up; check disk / batch size)",
                    _persist_drops,
                )
    else:
        # Pre-startup path: keep the old behavior so no event is lost.
        from event_transcoder import transcode as _transcode  # local import to avoid cycles
        asyncio.create_task(_persist_event_safe(
            account_id=account_id,
            event_type=event_type or "unknown",
            payload=persistable,
        ))
        asyncio.create_task(_transcode(event))

    # Fan out to subscribers — scope "all" + scope-by-account.
    await broadcast(event)


def _purchase_notif_id(event: dict) -> object | None:
    purchase = event.get("purchase_notified")
    return purchase.get("notif_id") if isinstance(purchase, dict) else None


async def broadcast(event: dict) -> int:
    """Fan ONE event out to every matching SSE subscriber queue — and nothing
    else (no event_inbox persist, no transcode). `handle_event` uses this for
    OF-WS events after it persists; `publish_db_message` uses it directly for
    a worker-written row that's ALREADY in the DB (re-persisting/transcoding
    would double-write the canonical message row).

    Scope routing mirrors `handle_event`: "all" + "model:<__account_id>".

    Returns how many subscriber queues the event was handed to. SSE has no
    mailbox — with nobody subscribed this is a silent no-op, not a delivery —
    so a caller sending a ONE-SHOT announcement can tell whether to remember it
    as sent or offer it again later (see
    `purchase_notifications._broadcast_purchase`). Reading the count off the
    fan-out itself, rather than asking a second routing-aware helper, is what
    keeps "who would receive this" from drifting away from who actually did.
    """
    global _stream_seq, _replay_floor
    account_id = event.get("__account_id") if isinstance(event, dict) else None
    targets: list[_SubscriberQueue] = []
    async with _subs_lock:
        _stream_seq += 1
        seq = _stream_seq
        sequenced = _SequencedEvent(event, seq) if isinstance(event, dict) else event
        if isinstance(event, dict):
            # An unheard sale is announced again on every poll; replay it once.
            notif_id = _purchase_notif_id(event)
            if notif_id is not None:
                for i, (_, old) in enumerate(_replay_log):
                    if old.get("__account_id") == account_id and _purchase_notif_id(old) == notif_id:
                        del _replay_log[i]
                        break
            if len(_replay_log) == _REPLAY_MAX:
                _replay_floor = _replay_log[0][0]
            _replay_log.append((seq, event))
        targets.extend(_subs.get("all", set()))
        if account_id:
            targets.extend(_subs.get(f"model:{account_id}", set()))

    # Filtered here, not in the reader, so another tenant's traffic can neither
    # fill this queue, hold back its idle heartbeat, nor count as delivered.
    targets = [q for q in targets if q.audience.allows(event)]
    for q in targets:
        try:
            q.put_nowait(sequenced)
        except asyncio.QueueFull:
            # Mark overflowed so sse_stream closes and forces a reconnect with
            # Last-Event-ID instead of silently losing dropped events.
            q.overflowed = True
            with _suppress_queue_empty(q):
                q.get_nowait()
            try:
                q.put_nowait(sequenced)
            except Exception:
                # Truly dead — let the SSE generator notice on its next get().
                pass
    return len(targets)


async def publish_db_message(
    *,
    account_id: str,
    fan_id: int,
    message_id: int,
    body: str = "",
    created_at: object | None = None,
    price_cents: int = 0,
    media: list | None = None,
    media_count: int = 0,
    sender_name: str = "",
) -> None:
    """WORKER→SSE BRIDGE. Emit a synthetic `api2_chat_message` event for an
    OUTBOUND `messages` row a background worker just wrote, so an open chat
    updates live instead of only on the next refetch.

    Why this is needed: the OF-WS pump deliberately skips outbound events, so a
    worker write (welcome / AI reply / follow-up / mass / funnel) has no live
    path. We mint the same `api2_chat_message` envelope the frontend already
    consumes — BUT OF's native outbound event omits the recipient, so we also
    carry `__fan_id` (the open chat the patcher must target). `fromUser.id`
    equals `account_id` (the creator's OF user id), which is how the frontend
    marks the bubble outbound (event_transcoder §direction / useInboxRealtime).

    Fan-out ONLY — the row is already persisted; this never touches the DB.
    Best-effort: a broadcast hiccup must never fail the worker's send.
    """
    try:
        try:
            of_uid: object = int(account_id)
        except (TypeError, ValueError):
            of_uid = account_id
        # Naive datetimes are UTC wall-clock in this codebase (datetime.utcnow /
        # _parse_iso strips tzinfo) — tag them 'Z' so SSE consumers don't render
        # them in the VIEWER's local zone (this is what made live worker bubbles
        # show the wrong time + sort out of order). An aware datetime already
        # carries its offset; a plain string is passed through untouched.
        if hasattr(created_at, "isoformat"):
            created = created_at.isoformat()
            if getattr(created_at, "tzinfo", None) is None:
                created += "Z"
        else:
            created = created_at or None
        event = {
            "api2_chat_message": {
                "id": int(message_id),
                "text": body or "",
                "fromUser": {"id": of_uid, "name": sender_name or ""},
                "toUser": {"id": int(fan_id)},
                "createdAt": created,
                "mediaCount": int(media_count or 0),
                "media": media or [],
                "price": (price_cents or 0) / 100.0,
            },
            "__account_id": str(account_id),
            "__fan_id": int(fan_id),  # OF omits the recipient on outbound — carry it
        }
        await broadcast(event)
    except Exception:
        log.exception("publish_db_message failed (account=%s fan=%s msg=%s)",
                      account_id, fan_id, message_id)


def _provider_event_id(event_type: str, payload: dict) -> str | None:
    if isinstance(payload, dict):
        for k in ("id", "messageId", "eventId"):
            v = payload.get(k)
            if v is not None:
                return f"{event_type}:{v}"
    return None


async def _persist_event_safe(
    *, account_id: str | None, event_type: str, payload: dict,
) -> None:
    """Wraps insert_event so a bad payload can't take down the broadcaster."""
    try:
        await insert_event(
            account_id=account_id,
            source="of_ws",
            event_type=event_type,
            payload=payload,
            provider_event_id=_provider_event_id(event_type, payload),
        )
    except Exception:
        log.exception("persist_event_safe failed (type=%s)", event_type)


async def _persist_worker_loop() -> None:
    """Singleton consumer that drains `_persist_queue` in small batches.

    Batches up to `_PERSIST_BATCH_MAX` queued `event_inbox` writes into one
    SQLite transaction, then runs `transcode` per event while yielding between
    items so the event loop stays responsive under burst."""
    global _persist_in_flight, _persist_in_flight_oldest
    assert _persist_queue is not None
    from event_transcoder import transcode as _transcode  # local import to avoid cycles
    while True:
        try:
            first = await _persist_queue.get()
            oldest = _persist_enqueued_at.popleft() if _persist_enqueued_at else time.monotonic()
        except asyncio.CancelledError:
            return
        batch = [first]
        while len(batch) < _PERSIST_BATCH_MAX:
            try:
                batch.append(_persist_queue.get_nowait())
                if _persist_enqueued_at:
                    _persist_enqueued_at.popleft()
            except asyncio.QueueEmpty:
                break
        rows = [
            {
                "account_id": aid,
                "source": "of_ws",
                "event_type": etype or "unknown",
                "payload": persistable,
                "provider_event_id": _provider_event_id(etype or "unknown", persistable),
            }
            for aid, etype, persistable, _ev in batch
        ]
        _persist_in_flight, _persist_in_flight_oldest = len(batch), oldest
        try:
            try:
                await insert_events_batch(rows)
            except Exception:
                log.exception("persist worker: insert_events_batch failed (n=%d)", len(rows))
            for _aid, _etype, _persistable, event in batch:
                try:
                    await _transcode(event)
                except Exception:
                    log.exception("persist worker: transcode failed")
                await asyncio.sleep(0)
        finally:
            _persist_in_flight, _persist_in_flight_oldest = 0, None


def start_persist_worker() -> None:
    """Start the singleton persist worker. Idempotent.

    Must be called from inside the running event loop (e.g. FastAPI's
    `@app.on_event("startup")`), after `init_db()` but before any WS pump
    spawns — otherwise the first burst of events takes the pre-startup
    fallback path in `handle_event`.
    """
    global _persist_queue, _persist_worker_task
    if _persist_worker_task is not None and not _persist_worker_task.done():
        return
    _persist_queue = asyncio.Queue(maxsize=_PERSIST_QUEUE_MAX)
    _persist_enqueued_at.clear()
    _persist_worker_task = asyncio.create_task(
        _persist_worker_loop(), name="event-persist-worker",
    )
    log.info("persist worker started (queue maxsize=%d)", _PERSIST_QUEUE_MAX)


async def stop_persist_worker() -> None:
    """Cancel the worker. Pending items in the queue are lost — call from
    shutdown only. A graceful drain would await `_persist_queue.join()`
    first, but in our shutdown flow we accept the loss because the OF
    pumps are already cancelled and there's no live producer."""
    global _persist_worker_task, _persist_queue
    if _persist_worker_task is None:
        return
    _persist_worker_task.cancel()
    try:
        await _persist_worker_task
    except (asyncio.CancelledError, Exception):
        pass
    _persist_worker_task = None
    _persist_queue = None
    _persist_enqueued_at.clear()


def persist_stats() -> dict[str, int | float]:
    """For /health-style introspection. Cheap to call; counts only.

    Called from both the event loop (/admin/events/stats) and worker threads
    (/health via asyncio.to_thread), so reads must tolerate concurrent drains
    and stop_persist_worker() clearing the queue."""
    oldest = _persist_in_flight_oldest
    if oldest is None:
        try:
            oldest = _persist_enqueued_at[0]
        except IndexError:
            pass
    oldest_age_s = round(max(0.0, time.monotonic() - oldest), 3) if oldest is not None else 0.0
    q = _persist_queue
    t = _persist_worker_task
    return {
        "queue_size": q.qsize() if q is not None else 0,
        "queue_max": _PERSIST_QUEUE_MAX,
        "displaced": _persist_drops,
        "in_flight": _persist_in_flight,
        "worker_alive": int(t is not None and not t.done()),
        "oldest_age_s": oldest_age_s,
    }


def _first_real_key(event: dict | object) -> str | None:
    """Pick the first top-level key that isn't a `__`-prefixed sentinel."""
    if not isinstance(event, dict):
        return None
    for k in event:
        if not k.startswith("__"):
            return k
    return None


class _suppress_queue_empty:
    """Context manager: swallow asyncio.QueueEmpty. Tiny helper to keep
    the producer side branch-free."""
    def __init__(self, q: asyncio.Queue):
        self.q = q
    def __enter__(self): return self
    def __exit__(self, exc_type, exc, tb):
        return exc_type is asyncio.QueueEmpty


_SSE_MSG_KEYS = (
    "id", "text", "createdAt", "changedAt", "mediaCount", "price",
    "isFree", "isTip", "tipAmount", "isOpened", "lockedText", "giphyId",
    "previews", "isLiked", "isPinned", "replyToMessageId", "replyToMessage",
    "releaseForms",
)
_SSE_USER_KEYS = ("id", "name", "username", "avatar")
_SSE_MEDIA_KEYS = ("id", "type", "url", "canView", "hasError", "width", "height")
_SSE_FILE_VARIANTS = ("thumb", "squarePreview", "preview", "full", "source")


def _slim_sse_user(u: object) -> dict | None:
    if not isinstance(u, dict):
        return None
    return {k: u[k] for k in _SSE_USER_KEYS if k in u and u[k] is not None}


def _slim_sse_media_item(m: object) -> object:
    if not isinstance(m, dict):
        return m
    out = {k: m[k] for k in _SSE_MEDIA_KEYS if k in m and m[k] is not None}
    files = m.get("files")
    if isinstance(files, dict):
        slim_files = {}
        for vk in _SSE_FILE_VARIANTS:
            v = files.get(vk)
            if isinstance(v, dict) and v.get("url"):
                slim_files[vk] = {"url": v["url"]}
        if slim_files:
            out["files"] = slim_files
    return out


def _slim_sse_event(event: object) -> object:
    """Project `api2_chat_message` to the fields browser SSE listeners read.
    event_inbox persistence and event_transcoder still receive the full raw event."""
    if not isinstance(event, dict) or "api2_chat_message" not in event:
        return event
    msg = event.get("api2_chat_message")
    if not isinstance(msg, dict):
        return event
    slim_msg = {k: msg[k] for k in _SSE_MSG_KEYS if k in msg and msg[k] is not None}
    from_user = _slim_sse_user(msg.get("fromUser"))
    if from_user is not None:
        slim_msg["fromUser"] = from_user
    to_user = msg.get("toUser")
    if isinstance(to_user, dict) and "id" in to_user:
        slim_msg["toUser"] = {"id": to_user["id"]}
    media = msg.get("media")
    if isinstance(media, list):
        slim_msg["media"] = [_slim_sse_media_item(m) for m in media]
    out = {k: v for k, v in event.items() if k != "api2_chat_message"}
    out["api2_chat_message"] = slim_msg
    return out


# ── Graceful shutdown signal for open SSE / WS streams ──────────────
# Close long-lived event streams as soon as SIGTERM/SIGINT arrives so uvicorn's
# graceful shutdown window is spent only waiting for in-flight HTTP requests
# (like human sends), not sitting idle until timeout on open browser tabs.
_shutting_down: bool = False
_shutdown_waiters: set[tuple[asyncio.AbstractEventLoop, asyncio.Event]] = set()


def is_shutting_down() -> bool:
    return _shutting_down


def reset_shutdown() -> None:
    global _shutting_down
    _shutting_down = False


def request_shutdown() -> None:
    global _shutting_down
    _shutting_down = True
    for loop, ev in list(_shutdown_waiters):
        with contextlib.suppress(RuntimeError):
            loop.call_soon_threadsafe(ev.set)


@contextlib.contextmanager
def shutdown_event() -> Iterator[asyncio.Event]:
    loop = asyncio.get_running_loop()
    ev = asyncio.Event()
    waiter = (loop, ev)
    _shutdown_waiters.add(waiter)
    if _shutting_down:
        ev.set()
    try:
        yield ev
    finally:
        _shutdown_waiters.discard(waiter)


# ── SSE generator (FastAPI StreamingResponse body) ──────────────────

def _encode_sse_frame(event: object, seq: int | None = None) -> EventFrame:
    event_type = _first_real_key(event) or "event"
    try:
        data = json.dumps(_slim_sse_event(event), default=str, separators=(",", ":"))
    except Exception:
        data = json.dumps({"error": "serialize_failed", "type": event_type}, separators=(",", ":"))
    id_line = f"id: {_STREAM_EPOCH}:{seq}\n" if seq is not None else ""
    frame = EventFrame(f"{id_line}event: {event_type}\ndata: {data}\n\n".encode("utf-8"))
    frame.event = event
    return frame


async def sse_stream(
    request: Request,
    scope: str,
    audience: Audience | None = None,
    last_event_id: str | None = None,
) -> AsyncIterator[bytes]:
    """Yield SSE-formatted bytes for one subscriber. Handles:
      • Initial `: connected` comment + `ping` with `seq`/`resumed` metadata.
      • Last-Event-ID resumption from the bounded replay log (scoped + audience-checked).
      • Heartbeat comments every _HEARTBEAT_S seconds.
      • JSON-encoded events with `id:` and `event:` lines.
      • Graceful unsubscribe when the client disconnects or the server shuts down.
    """
    if _shutting_down:
        return
    q, replay, resumed, start_id = await subscribe_with_replay(scope, audience, last_event_id)
    try:
        with shutdown_event() as stop_ev:
            ping_payload = json.dumps(
                {"ts": time.time(), "seq": start_id, "resumed": resumed, "replayed": len(replay)},
                separators=(",", ":"),
            )
            yield (
                b": connected\n\n"
                + f"id: {start_id}\nevent: ping\ndata: {ping_payload}\n\n".encode("utf-8")
            )
            for seq, ev in replay:
                if _shutting_down or await request.is_disconnected():
                    return
                yield _encode_sse_frame(ev, seq)
            last_beat = time.monotonic()
            while not _shutting_down:
                if await request.is_disconnected():
                    return
                get_task = asyncio.create_task(q.get())
                stop_task = asyncio.create_task(stop_ev.wait())
                try:
                    done, pending = await asyncio.wait(
                        {get_task, stop_task},
                        timeout=1.0,
                        return_when=asyncio.FIRST_COMPLETED,
                    )
                    for t in pending:
                        t.cancel()
                    if pending:
                        await asyncio.gather(*pending, return_exceptions=True)
                    if stop_task in done or _shutting_down:
                        return
                    if get_task not in done:
                        if q.overflowed:
                            return
                        if time.monotonic() - last_beat >= _HEARTBEAT_S:
                            ts = json.dumps({"ts": time.time()}, separators=(",", ":"))
                            yield (
                                b": ping\n\n"
                                + f"event: ping\ndata: {ts}\n\n".encode("utf-8")
                            )
                            last_beat = time.monotonic()
                        continue
                    event = get_task.result()
                finally:
                    if not get_task.done():
                        get_task.cancel()
                    if not stop_task.done():
                        stop_task.cancel()
                if q.overflowed:
                    return

                seq = getattr(event, "_sse_seq", None)
                yield _encode_sse_frame(event, seq)
                last_beat = time.monotonic()
    finally:
        await unsubscribe(scope, q)


# ── Hook installation ───────────────────────────────────────────────

def register_with(
    install: Callable[[Callable[[dict], Awaitable[None]]], None],
) -> None:
    """Called once at startup. Hands `handle_event` to the caller's
    install hook so the relay's existing `_broadcast_event` can fan
    events into us in addition to the legacy WS subscribers.

    Decoupled like this so this module has zero imports from server.py
    — server.py wires the connection at startup.
    """
    install(handle_event)
