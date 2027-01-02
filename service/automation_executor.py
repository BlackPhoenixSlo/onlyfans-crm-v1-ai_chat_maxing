"""
Automation executor — the background worker that runs the 12 automations
(MASTER_PLAN §5, db_data/08_build_order Phase B, one_section_of_automations).

This is the P3 *harness*: a single async supervisor task per process that
consumes `scheduled_jobs`, evaluates `automation_rules`, and runs one bounded
task per (account, automation_kind) on a tick. Every run writes an
`automation_runs` row (kind, started/finished, status, stats_json, error_text)
which `GET /admin/stats/automation-runs` already reads. Automation 01
`scrape_chats` ships here as the reference; P4 copies this pattern for the rest.

It MIRRORS the two existing supervisors — it does not invent a new pattern:
  • server.py `_pump_supervisor` (15s reconcile ticks, per-account tasks,
    crash-restart) spawned in `_start_event_pumps`.
  • transaction_ingest.py `start_supervisor` (per-account asyncio.Lock guards a
    slow tick from stacking; `await asyncio.to_thread(client.<sync OF call>)` so
    the network never blocks the event loop; sleep-at-end so the cadence holds).

Two concurrency invariants the DA caught (MASTER_PLAN §5.6), both real bugs:
  1. **Atomic per-account spend cap** — the daily soft-cap check+spend must be
     atomic, else parallel LLM workers each read "under cap" and overspend. This
     now lives in `llm_client._reserve` (a single INSERT … ON CONFLICT DO UPDATE
     that bumps the rollup only while it stays under the cap) — no Python lock is
     needed. scrape_chats does not spend, so it skips it.
  2. **Per-(account, fan) lease** — A05/A06/A07/A11 can all message the SAME fan
     in overlapping ticks. `acquire_fan_lease()` writes a short-TTL row in
     `fan_lease` (PK (account_id, fan_id)); a live lease blocks every other
     automation from sending to that fan until it expires or is released. One
     bot message per fan per cycle. scrape_chats does not send, so it does not
     lease — but the harness provides + tests the primitive for P4.

The testable seam is `run_once(account_id, kind)`: it executes exactly one
automation run and returns. Tests call it directly — no infinite loop, no
timing, no network (inject a fake client via `_make_client`).

Guardrail (MASTER_PLAN §5): a route handler may only INSERT a `scheduled_jobs`
row (see `enqueue_job`) to trigger work — it must NEVER run an automation
inline. The worker loop is the only thing that calls `run_once`.
"""
from __future__ import annotations

import asyncio
import contextlib
import contextvars
import importlib
from contextvars import ContextVar
import json
import logging
import math
import re
import sys
import threading
import time
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from typing import Any, Awaitable, Callable, NamedTuple

from sqlalchemy import (
    Float, LargeBinary, String, and_, bindparam, case, cast, delete, exists,
    func, literal, literal_column, null, or_, select, text, type_coerce, update,
)
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

from db.engine import get_session
from db.models import (
    AccountAiConfig,
    AccountHealth,
    AutomationRule,
    AutomationRun,
    Chat,
    Fan,
    FanLease,
    Message,
    ScheduledJob,
    ScrapeHistory,
    is_paid_ratchet,
)
from of_client import OFAPIError, OFClient
import client_pool  # the relay's one OFClient pool (fd discipline lives there)
import accounts as account_registry  # platform lookup (OF vs Fansly) for _make_client
from automation_registry import (register, get_automation, canonical_kind,
                                 kind_family, load_automation_plugins,
                                 failed_plugins)
# The ONE creator-clock resolver (quiet hours). `automations/__init__` is a
# docstring and rhythm imports nothing of ours, so this cannot cycle back through
# the plugins that import THIS module.
from automations import rhythm
# Same for the instant lane: it imports this module only inside its functions.
from automations._instant_hours import INSTANT_LIKE, fan_of_row, is_instant_run
import account_health
import account_page  # free-vs-paid page (prime the cache off the recovery probe)
from jsonsafe import dump_capped

import lane_config

log = logging.getLogger("of-relay.automation")

# ── Knobs ────────────────────────────────────────────────────────────
_TICK_INTERVAL_S = 30          # supervisor cadence (sleep-at-end like tx-ingest)
# Measured 2026-08-26: at 7 accounts this lane runs 23.5% utilized
# (115,879 runs/7d, mean 4.9s), so it saturates near 30 accounts — it is the
# ceiling that binds FIRST as the fleet grows, ahead of the executor and every
# admission lane. Settable from the Concurrency panel for that reason.
# Applies at restart: the semaphore below is built once when the supervisor starts.
_MAX_CONCURRENT_RUNS = lane_config.resolve("AUTOMATION_MAX_CONCURRENT_RUNS", 4)
# Separate lane for long account-wide BULK sweeps (scrape_chats etc.). Proven
# live: the W7 startup seed fired 4 scrape_chats at once, they filled all the run
# slots for ~2 min, and a real-time welcome_chatter_for_info reply was starved ~40s. Bulk kinds
# now use their OWN small semaphore so they can NEVER consume a sender's slot —
# real-time replies stay fast even mid-scrape. Senders keep _run_sem; bulk gets
# _bulk_sem. Independent → at most RUNS+BULK concurrent (fine: per-account OF
# pacing + different accounts/sessions).
_MAX_CONCURRENT_BULK = lane_config.resolve("AUTOMATION_MAX_CONCURRENT_BULK", 2)
# Instant reply hours (automations/_instant_hours.py): one job per fan, and several
# fans of ONE account at a time, which the (account, kind) lock below forbids for
# everything else. Its own slots, so a creator's busy hour cannot hold up the other
# accounts, and a cap per account so she cannot fill the lane alone either. Two runs
# never share a fan: the in-flight key, the atomic claim and the fan lease each say so.
_MAX_CONCURRENT_INSTANT = lane_config.resolve("AUTOMATION_MAX_CONCURRENT_INSTANT", 8)
_MAX_INSTANT_PER_ACCOUNT = 4
# Fan busy (lease or the short rest after a reply): look again soon, for a minute.
_INSTANT_RETRY_S = 5
_INSTANT_MAX_TRIES = 12
_BULK_KINDS: frozenset[str] = frozenset({
    "scrape_chats", "push_to_sheets", "process_old_fans", "describe_media",
    "smart_list_sync",
})
# Irreversible one-shot senders (broadcast / post / story) that record what they
# sent only AFTER the wire: a re-run cannot tell it went out. Neither boot-time
# orphan reconciliation nor an ambiguous send error may requeue them to `pending`.
_ORPHAN_ERROR_KINDS: frozenset[str] = frozenset({
    "scheduled_send", "send_mass_message", "mass_premade", "auto_posts",
    "arc_tease", "auto_stories", "mass_nudge", "online_blast", "ppv_send",
})
# Fan-lease TTL (W3): held for the WHOLE send, NOT released on success (let it
# expire) — only released on not-sent/error. So the TTL must clear the worst-case
# LLM-generate + OF-send latency, else a slow run's lease expires mid-send and a
# second automation could steal the fan. 900s (15 min) sits well above that.
_LEASE_TTL_S = 900
# After every CONFIRMED bot send, the fan rests: fans.automation_paused_until is
# set this far out and EVERY sender skips a paused fan BEFORE acquiring the lease.
# This is the load-bearing anti-double-message guard across overlapping ticks.
_FAN_COOLDOWN_S = 600          # 10 min — drip senders (welcome/followup) rest a fan
                              # this long after a send; chat senders use their own
                              # shorter _REPLY_COOLDOWN_S (45-90s) so convo flows.
# A blocked reply rests him so no sweep pays for the same draft again. Below
# webhook_dispatch._MAX_DEFER_S, or his next message is dropped instead of queued.
BLOCKED_REPLY_PAUSE_S = 240
_MAX_JOB_ATTEMPTS = 3          # transient-failure retries before a job is parked 'error'
_JOB_RETRY_BACKOFF_S = 60      # requeue delay after a failed attempt
# A dead-session account (OF "Wrong user." — the creator got unlinked) pauses
# ALL its automations; a fresh-from-disk client.me() probe runs this often per
# flagged account and the first success resumes them. See account_health.py.
_SESSION_PROBE_INTERVAL_S = 600

# Send priority (W3): lower rank = higher priority. Used by the supervisor to
# DISPATCH higher-priority kinds first within a tick, so on the rare fan overlap
# the more important automation acquires the fan-lease before a lower one does
# (e.g. a brand-new sub gets `send_welcome`, not `send_followup`). NOTE: a LIVE
# lease still blocks EVERY other kind regardless of priority — priority never
# steals a live lease (that would risk a double-message); it only orders who
# tries first. Unknown kinds sort last (after the ranked senders).
_KIND_PRIORITY: dict[str, int] = {
    "send_welcome": 1,
    "ai_chatter": 2,      # the chatter+seller — outranks the gather loop it replaces
    "script_chatter": 2,
    "welcome_chatter_for_info": 3,
    "send_followup": 4,
    "reply_mass_funnel": 5,
    "send_mass_message": 6,
}
_DEFAULT_PRIORITY = 50

# Rule ids already warned about for carrying an unregistered kind — the skip in
# _materialize_due_rules() fires every tick, the warning only once per process.
# Keyed (rule_id, kind) — not bare id — so a rule EDITED to a different
# unknown kind (or a reused SQLite rowid) warns again instead of staying mute.
_UNKNOWN_RULE_WARNED: set[tuple[int, str]] = set()


def kind_priority(kind: str) -> int:
    """Dispatch rank for an automation kind — lower runs first. See _KIND_PRIORITY.
    Legacy names rank as their live kind (a pre-rename rule row keeps its slot)."""
    return _KIND_PRIORITY.get(canonical_kind(kind), _DEFAULT_PRIORITY)


# ── W7 supervisor wake ───────────────────────────────────────────────
# The supervisor normally drains on a fixed _TICK_INTERVAL_S cadence. W7 makes
# dispatch event-driven: an inbound WS event (webhook_dispatch.on_inbound_message)
# calls wake_supervisor() to drain NOW instead of waiting for the next tick. The
# 30s tick stays as a fallback. The Event is created lazily inside
# automation_supervisor() on the running loop; wake_supervisor() is a no-op until
# then (and during tests, which call run_once directly without a supervisor).
_wake_event: asyncio.Event | None = None
_wake_loop: asyncio.AbstractEventLoop | None = None
_wake_loop_event: asyncio.Event | None = None


def wake_supervisor() -> None:
    """Signal the supervisor to drain immediately (W7 real-time dispatch).
    No-op when no supervisor is running (e.g. tests). Thread- and loop-safe:
    uses `call_soon_threadsafe` whenever invoked from a different loop/thread
    than the supervisor's loop."""
    ev = _wake_event
    if ev is None:
        return
    target_loop = _wake_loop if _wake_loop_event is ev else None
    if target_loop is None:
        waiters = getattr(ev, "_waiters", None)
        if waiters:
            for w in list(waiters):
                try:
                    target_loop = w.get_loop()
                    break
                except Exception:
                    continue
    try:
        running = asyncio.get_running_loop()
    except RuntimeError:
        running = None
    if target_loop is not None:
        if target_loop.is_closed():
            return
        if running is target_loop:
            ev.set()
        else:
            try:
                target_loop.call_soon_threadsafe(ev.set)
            except RuntimeError:
                pass
        return
    try:
        ev.set()
    except RuntimeError:
        pass


# ── Non-blocking drain (W7) ──────────────────────────────────────────
# The supervisor must NOT await all runs per tick. A single slow run (observed
# live: a 5.7-min scrape_chats sweep on one account) would block the whole drain
# and stall every real-time webhook dispatch for minutes. Instead each run is
# spawned as a tracked background task bounded by a SHARED semaphore + an
# in-flight (account,kind) guard, and the loop keeps ticking/waking. A slow run
# on one account can no longer freeze a real-time welcome_chatter_for_info reply on another.
_run_sem: asyncio.Semaphore | None = None
_bulk_sem: asyncio.Semaphore | None = None
_inflight_pairs: set[tuple[str, str]] = set()
_inflight_instant: set[tuple[str, str, int]] = set()  # (account, kind, fan)
_inflight_tasks: set = set()
_inflight_task_kinds: dict[Any, str] = {}
_shutting_down: bool = False
_shutdown_waiters: set[asyncio.Future] = set()
_current_run_dispatched: contextvars.ContextVar[list[bool] | None] = contextvars.ContextVar(
    "_current_run_dispatched", default=None,
)
class _JobIdentity(NamedTuple):
    id: int
    account_id: str
    kind: str
    created_at: datetime | None = None
    created_at_raw: str | None = None
    has_created_at: bool = False


_current_job_id: contextvars.ContextVar[int | None] = contextvars.ContextVar(
    "_current_job_id", default=None,
)
_current_job_identity: contextvars.ContextVar[_JobIdentity | None] = contextvars.ContextVar(
    "_current_job_identity", default=None,
)
DEFAULT_SHUTDOWN_TIMEOUT_S: float = 60.0


def _wake_shutdown_waiters() -> None:
    for fut in list(_shutdown_waiters):
        if not fut.done():
            fut.set_result(True)


class _PreDispatchAbort(asyncio.CancelledError):
    """Explicit cancellation raised only when an upstream write provably did
    not execute (pre-dispatch shutdown, warmup abort, or cancelled retry
    backoff after an explicit rejection). Distinct from generic loop-teardown
    CancelledError so cancel cleanups never misclassify an in-flight POST."""


async def _sleep_or_shutdown(delay: float) -> None:
    if _shutting_down:
        raise _PreDispatchAbort("executor shutting down before write dispatch")
    if delay <= 0:
        return
    loop = asyncio.get_running_loop()
    shut_fut: asyncio.Future = loop.create_future()
    _shutdown_waiters.add(shut_fut)
    sleep_task = asyncio.create_task(asyncio.sleep(delay))
    try:
        done, _ = await asyncio.wait(
            {sleep_task, shut_fut},
            return_when=asyncio.FIRST_COMPLETED,
        )
        if shut_fut in done or _shutting_down:
            raise _PreDispatchAbort("executor shutting down before write dispatch")
    finally:
        _shutdown_waiters.discard(shut_fut)
        if not sleep_task.done():
            sleep_task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await sleep_task


async def _wait_event_or_shutdown(ev: asyncio.Event) -> None:
    if _shutting_down:
        raise _PreDispatchAbort("executor shutting down before write dispatch")
    if ev.is_set():
        return
    loop = asyncio.get_running_loop()
    shut_fut: asyncio.Future = loop.create_future()
    _shutdown_waiters.add(shut_fut)
    ev_task = asyncio.create_task(ev.wait())
    try:
        done, _ = await asyncio.wait(
            {ev_task, shut_fut},
            return_when=asyncio.FIRST_COMPLETED,
        )
        if shut_fut in done or _shutting_down:
            raise _PreDispatchAbort("executor shutting down before write dispatch")
    finally:
        _shutdown_waiters.discard(shut_fut)
        if not ev_task.done():
            ev_task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await ev_task


def _discard_inflight_task(t: Any) -> None:
    _inflight_tasks.discard(t)
    _inflight_task_kinds.pop(t, None)


async def _join_inflight_runs() -> None:
    """Await every in-flight drain task. The SUPERVISOR never calls this (it must
    not block on slow runs); tests use it to wait for spawned runs to finish."""
    if _inflight_tasks:
        await asyncio.gather(*list(_inflight_tasks), return_exceptions=True)

# scrape_chats paging — mirror of_client.iter_messages' Fast Fetch defaults.
# OF ignores `limit` and returns FEWER than asked, so every loop is bounded by a
# message COUNT cap (never by an assumed page size) and stops on hasMore=False.
_SCRAPE_PAGE_SIZE = 50
_SCRAPE_MAX_PAGES = 40         # safety ceiling per end per chat (count caps bound it first)
_SCRAPE_RECENT_CAP = 100       # newest-end messages pulled each scrape (first/last-100 window)
_SCRAPE_OLDEST_CAP = 100       # convo-start messages, grabbed ONCE on the first scrape
_SCRAPE_CHAT_LIMIT = 100       # how many sidebar chats one all-chats sweep covers (paginated 10/page)
_PAGE_SLEEP_S = 0.3            # inter-page / inter-chat politeness gap (matches of_client)

# (The per-account *spend* lock that used to live here is gone: llm_client._reserve
# now does the soft-cap check+spend atomically in one INSERT … ON CONFLICT, so no
# Python-side lock is needed. The per-(account, kind) run lock below stays. Both the
# run-lock and write-gate dicts are keyed by a stable, small (account[, kind]) set —
# accounts don't churn — so they don't grow unbounded.)

# Per-(account, kind) lock: stops a slow run from stacking with the next tick.
# Same idea as tx-ingest's per-account tick lock, scoped to the automation kind
# (scrape and welcome_chatter_for_info for one account can run concurrently; two scrapes can't).
_run_locks: dict[tuple[str, str], asyncio.Lock] = defaultdict(asyncio.Lock)


# ── Tiny parsing helpers (local copies — same house pattern as ───────
#    transaction_ingest.py / event_transcoder.py each keeping their own) ─

def _to_cents(price: Any) -> int:
    """OF prices arrive as floats like 9.99 → 999 cents. 0/None/'' → 0."""
    try:
        if price is None or price == "":
            return 0
        return int(round(float(price) * 100))
    except Exception:
        return 0


def _parse_iso(s: str | None) -> datetime | None:
    """OF ISO 8601 (`+00:00` or trailing `Z`) → naive UTC datetime."""
    if not s:
        return None
    try:
        return datetime.fromisoformat(s.replace("Z", "+00:00")).replace(tzinfo=None)
    except Exception:
        return None


def _media_ids(media: list | None) -> list[int]:
    """Pluck integer media ids; skip anything non-int."""
    if not isinstance(media, list):
        return []
    out: list[int] = []
    for m in media:
        mid = (m or {}).get("id") if isinstance(m, dict) else None
        if isinstance(mid, int):
            out.append(mid)
        elif isinstance(mid, str) and mid.isdigit():
            out.append(int(mid))
    return out


_HTML_OPEN = "<"


def _strip_html(s: str | None) -> str:
    """Cheap tag-stripper for inbox previews (OF wraps bodies in <p>…</p>)."""
    if not s:
        return ""
    if _HTML_OPEN not in s:
        return s.strip()
    import re
    return re.sub(r"<[^>]+>", "", s).strip()


# ── Per-account spend cap ────────────────────────────────────────────
# The daily soft-cap check+spend is enforced atomically in llm_client._reserve
# (one INSERT … ON CONFLICT DO UPDATE that increments the per-(day, account,
# provider) rollup only while it stays under the cap). There is no Python-side
# spend lock here any more — the DB write IS the serialization point.


# ── Concurrency primitive: per-(account, fan) send lease ─────────────

# Per-task stamp of live leases acquired by this coroutine:
# (account_id, fan_id) -> (automation_kind, acquired_at). Copy-on-write so
# sibling tasks spawned from a parent context never share a dict reference.
_task_leases: ContextVar[dict[tuple[str, int], tuple[str, datetime]] | None] = ContextVar(
    "_task_leases", default=None
)


async def acquire_fan_lease(
    account_id: str,
    fan_id: int,
    automation_kind: str,
    *,
    ttl_s: int = _LEASE_TTL_S,
    token: str | None = None,
) -> bool:
    """Try to take the send-lease for one fan. Returns True iff we now hold it.

    DB-atomic: a single `INSERT … ON CONFLICT DO UPDATE … WHERE leased_until
    <= now` either inserts a fresh lease, steals an EXPIRED one, or — when a
    live lease is held — updates nothing (rowcount 0). So two automations
    racing the same fan in overlapping ticks can never both win: the first
    write commits a live lease, the second's WHERE excludes the row.

    A live lease blocks every other kind REGARDLESS of priority — priority
    (see kind_priority) only orders who *tries* first at dispatch, it never
    steals a live lease (that would risk a double-message).

    W3 lease lifecycle: the holder KEEPS the lease through the whole send and
    lets it expire by TTL on success (so a slow LLM+send can't have its lease
    stolen mid-flight); it calls `release_fan_lease()` ONLY when it did not send
    (skip/error/dry-run), to free the fan for a retry sooner. After a confirmed
    send the holder also calls `start_fan_cooldown()`, the durable cross-tick
    guard. One bot message per fan per cycle.
    """
    import uuid

    now = datetime.utcnow()
    until = now + timedelta(seconds=ttl_s)
    tok = token or uuid.uuid4().hex
    stmt = (
        sqlite_insert(FanLease)
        .values(
            account_id=str(account_id),
            fan_id=int(fan_id),
            automation_kind=automation_kind,
            holder_token=tok,
            leased_until=until,
            acquired_at=now,
        )
        .on_conflict_do_update(
            index_elements=["account_id", "fan_id"],
            set_={
                "automation_kind": automation_kind,
                "holder_token": tok,
                "leased_until": until,
                "acquired_at": now,
            },
            # Only an expired (or exactly-now) lease may be overwritten. A live
            # lease leaves rowcount at 0 → we did NOT acquire.
            where=FanLease.leased_until <= now,
        )
    )
    async with get_session() as s:
        res = await s.execute(stmt)
        got = (res.rowcount or 0) > 0
    if got:
        cur = _task_leases.get()
        nxt = dict(cur) if cur else {}
        nxt[(str(account_id), int(fan_id))] = (str(automation_kind), now)
        _task_leases.set(nxt)
        log.debug(
            "fan_lease_acquired account=%s fan=%s kind=%s ttl=%ds",
            account_id, fan_id, automation_kind, ttl_s,
        )
    else:
        log.debug(
            "fan_lease_blocked account=%s fan=%s kind=%s (live lease held)",
            account_id, fan_id, automation_kind,
        )
    return got


async def acquire_fan_lease_token(
    account_id: str,
    fan_id: int,
    automation_kind: str,
    *,
    ttl_s: int = _LEASE_TTL_S,
) -> str | None:
    """Acquire a fan lease and return its unique holder token, or None if busy."""
    import uuid

    tok = uuid.uuid4().hex
    if await acquire_fan_lease(account_id, fan_id, automation_kind, ttl_s=ttl_s, token=tok):
        return tok
    return None


async def lease_token_matches(account_id: str, fan_id: int, token: str | None) -> bool:
    """True iff `(account_id, fan_id)` currently holds a live unexpired lease with `token`."""
    if not token or not str(token).strip():
        return False
    now = datetime.utcnow()
    async with get_session() as s:
        hit = (await s.execute(
            select(FanLease.account_id).where(
                FanLease.account_id == str(account_id),
                FanLease.fan_id == int(fan_id),
                FanLease.holder_token == str(token),
                FanLease.leased_until >= now,
            ).limit(1)
        )).first()
    return hit is not None


async def release_fan_lease(account_id: str, fan_id: int, *,
                            holder: str | None = None,
                            token: str | None = None) -> None:
    """Drop a fan's lease early (after the send completes).

    `token` narrows the DELETE to one exact acquisition (`acquire_fan_lease_token`).
    `holder` narrows the DELETE to a lease this kind owns, and when called in
    the same task that acquired it, also matches that acquisition's `acquired_at`
    stamp so a stalled holder past TTL cannot tear down a newer lease (different
    kind or same kind). `holder=None` deletes unconditionally for maintenance or
    test teardown.
    """
    key = (str(account_id), int(fan_id))
    cur = _task_leases.get()
    owned = cur.get(key) if cur else None
    if cur and key in cur:
        nxt = dict(cur)
        nxt.pop(key, None)
        _task_leases.set(nxt)
    async with get_session() as s:
        stmt = delete(FanLease).where(
            FanLease.account_id == key[0],
            FanLease.fan_id == key[1],
        )
        if holder is not None:
            stmt = stmt.where(FanLease.automation_kind == str(holder))
            if owned is not None and owned[0] == str(holder):
                stmt = stmt.where(FanLease.acquired_at == owned[1])
        if token is not None:
            stmt = stmt.where(FanLease.holder_token == str(token))
        await s.execute(stmt)


async def _sweep_expired_leases() -> int:
    """Cheap housekeeping: drop every lease past its TTL (uses
    ix_fan_lease_expiry). Run once per supervisor tick. Returns rows removed."""
    now = datetime.utcnow()
    async with get_session() as s:
        has_expired = (await s.execute(
            select(FanLease.account_id).where(FanLease.leased_until < now).limit(1)
        )).first()
        if has_expired is None:
            return 0
        res = await s.execute(
            delete(FanLease).where(FanLease.leased_until < now)
        )
    return res.rowcount or 0


# ── Concurrency primitive 3: per-fan post-send cooldown (W3) ─────────
#
# The load-bearing anti-double-message fix. After ANY automation confirms a send
# to a fan it sets `fans.automation_paused_until = now + cooldown`; EVERY sender
# calls `fan_on_cooldown()` BEFORE acquiring the lease and skips a paused fan.
# Unlike the lease (a short in-tick latch), the cooldown is the durable guard
# that holds ACROSS ticks — it survives even after the lease has expired/cleared.
# NOTE (per-fan, not per-kind): the rest is shared across automations and
# monotonic — the LONGEST pause wins (`MAX(existing, until)`), so a shorter
# sender cooldown never cuts a longer rest short. Only `cooldown_s <= 0`, an
# explicit fan PATCH, or a landed human 1:1 send lifting an `'expired'`
# quarantine shortens it.

async def start_fan_cooldown(
    account_id: str, fan_id: int, *, cooldown_s: int = _FAN_COOLDOWN_S, session=None
) -> datetime:
    """Rest a fan after a confirmed send: set automation_paused_until = now+cooldown.

    UPSERT, not UPDATE — many senders source candidates from the messages table,
    so an eligible fan may have no `fans` row yet; a bare UPDATE would match 0
    rows and silently fail to pause, re-opening the double-message. Returns the
    paused-until instant.
    """
    now = datetime.utcnow()
    until = now + timedelta(seconds=cooldown_s)
    from automations._common import max_pause_expr   # lazy: cycle
    pause_expr = max_pause_expr(until) if cooldown_s > 0 else until
    stmt = (
        sqlite_insert(Fan)
        .values(
            account_id=str(account_id),
            fan_id=int(fan_id),
            automation_paused_until=until,
            updated_at=now,
        )
        .on_conflict_do_update(
            index_elements=["account_id", "fan_id"],
            # updated_at = now (the row WAS touched now); NOT `until` — a
            # future updated_at leaks into push_to_sheets' "last updated".
            set_={"automation_paused_until": pause_expr, "updated_at": now},
        )
        .returning(Fan.automation_paused_until)
    )
    if session is not None:
        stored = (await session.execute(stmt)).scalar_one_or_none()
    else:
        async with get_session() as s:
            stored = (await s.execute(stmt)).scalar_one_or_none()
    return stored or until


async def fan_on_cooldown(account_id: str, fan_id: int) -> bool:
    """True iff `fans.automation_paused_until` is in the future. A fresh DB read
    (not the gather-time snapshot) so a fan another sender paused EARLIER IN THE
    SAME TICK is still skipped. Call this BEFORE acquire_fan_lease in every
    sender."""
    now = datetime.utcnow()
    async with get_session() as s:
        until = (
            await s.execute(
                select(Fan.automation_paused_until).where(
                    Fan.account_id == str(account_id),
                    Fan.fan_id == int(fan_id),
                )
            )
        ).scalar_one_or_none()
    return until is not None and until > now


# ── automation_runs telemetry ────────────────────────────────────────

async def _open_run(account_id: str | None, kind: str) -> int:
    """Insert a 'running' automation_runs row up-front so the dashboard shows
    in-flight runs, and return its id for the finalizer. Finalizes the newly
    committed row to `error` if cancellation arrives right after commit."""
    now = datetime.utcnow()
    created_run_id: int | None = None
    commit_reached = False
    try:
        async with get_session() as s:
            run = AutomationRun(
                account_id=account_id,
                kind=kind,
                started_at=now,
                status="running",
            )
            s.add(run)
            await s.flush()
            created_run_id = run.id
            commit_reached = True
        return created_run_id
    except asyncio.CancelledError:
        if commit_reached and created_run_id is not None:
            async def _cancel_orphan_run() -> None:
                try:
                    async with get_session() as s_undo:
                        aid_cond = (
                            AutomationRun.account_id.is_(None)
                            if account_id is None
                            else AutomationRun.account_id == account_id
                        )
                        await s_undo.execute(
                            update(AutomationRun)
                            .where(
                                AutomationRun.id == created_run_id,
                                aid_cond,
                                AutomationRun.kind == kind,
                                AutomationRun.status == "running",
                                AutomationRun.started_at == now,
                            )
                            .values(
                                status="error",
                                completed_at=datetime.utcnow(),
                                error_text="cancelled",
                            )
                            .execution_options(synchronize_session=False)
                        )
                except Exception:
                    log.warning(
                        "open_run cancel finalize failed run_id=%s",
                        created_run_id, exc_info=True,
                    )
            await _await_bookkeeping(_cancel_orphan_run())
        raise


@contextlib.contextmanager
def own_dispatch_flag():
    """Scope the run's dispatched flag to one write of several, so `is_uncertain_send`
    answers for that write alone; the run keeps an earlier write's flag. Yields the
    flag, None outside an executor run."""
    ref = _current_run_dispatched.get()
    before = bool(ref and ref[0])
    if ref:
        ref[0] = False
    try:
        yield ref
    finally:
        if ref:
            ref[0] = ref[0] or before


def mark_run_dispatched() -> None:
    """For a write that skips `of_write_paced`: call right before the POST, so a
    cancel mid-POST parks the job as `error` instead of requeueing it."""
    ref = _current_run_dispatched.get()
    if ref is not None:
        ref[0] = True


_POST_WIRE_RETRY_DELAYS = (0.05, 0.15)


async def retry_post_wire(coro_fn, *, label: str, attempts: int = 3,
                          logger: logging.Logger | None = None):
    _log = logger or log
    last_exc: Exception | None = None
    for attempt in range(1, max(1, attempts) + 1):
        try:
            return True, await coro_fn()
        except Exception as exc:
            last_exc = exc
            if attempt < attempts:
                delay = _POST_WIRE_RETRY_DELAYS[min(attempt - 1, len(_POST_WIRE_RETRY_DELAYS) - 1)]
                _log.warning("%s failed (attempt %d/%d), retrying in %.2fs: %r",
                             label, attempt, attempts, delay, exc)
                await asyncio.sleep(delay)
    _log.error("%s failed after %d attempt(s)", label, attempts, exc_info=last_exc)
    return False, last_exc


async def _finalize_run(
    run_id: int,
    status: str,
    stats: dict | None,
    error_text: str | None,
) -> None:
    async with get_session() as s:
        run = await s.get(AutomationRun, run_id)
        if run is None:  # pragma: no cover — defensive
            return
        run.status = status
        run.completed_at = datetime.utcnow()
        run.stats_json = json.dumps(stats, default=str) if stats is not None else None
        run.error_text = error_text


# ── OF write helper: off-thread + async retry on rate limit ──────────

# OF throttles consecutive POSTs (create_post, /messages/queue) with a 400
# `{"message":"Please allow 10 seconds"}`. We retry once after an ASYNC pause —
# asyncio.sleep yields the event loop, so the relay keeps serving other work
# (never a blocking time.sleep on the main loop).
_RATE_LIMIT_MARK = "allow 10 seconds"


# Kinds that must NEVER execute via the instant-fan lane (bypassing the
# per-(account, kind) lock). Any row carrying `instant_fan_id` for these kinds
# is quarantined as `error` instead of running concurrently with the account sweep.
_NON_INSTANT_KINDS: frozenset[str] = frozenset({"smart_list_sync"})


def _is_retryable_rate_limit(e: BaseException) -> bool:
    if _RATE_LIMIT_MARK not in str(e).lower():
        return False
    if getattr(e, "_of_redirected", False):
        return False
    resp = getattr(e, "response", None)
    if _was_redirected(resp):
        return False
    status = getattr(resp, "status_code", None)
    if status is None:
        detail = getattr(e, "detail", None)
        if isinstance(detail, dict) and "upstream_status" in detail:
            up = detail.get("upstream_status")
            return isinstance(up, int) and not isinstance(up, bool) and up in (400, 429)
        http_status = getattr(e, "status_code", None)
        if isinstance(http_status, int) and not isinstance(http_status, bool):
            return http_status in (400, 429)
    # Only retry explicit 400/429 rejections (or response-less test errors),
    # never ambiguous 5xx responses whose body happens to echo the phrase.
    return status is None or status in (400, 429)


async def of_write_with_retry(
    fn,
    *,
    tries: int = 2,
    pause_s: float = 11.0,
    before_retry=None,
    _manage_dispatched: bool = True,
):
    """Run a blocking OF write `fn` off-thread; on OF's rate-limit 400, pause
    asynchronously and retry (up to `tries` total attempts). Optional async
    `before_retry` runs before attempt 2+ so callers can revalidate invariants
    that may have changed during the sleep. Any other error — or the final
    attempt — propagates unchanged."""
    import of_client as _ofc
    start_epoch = _ofc.shutdown_epoch()
    disp_ref = _current_run_dispatched.get()
    # An abort takes back only THIS write's flag: an earlier write of the run stays sent.
    sent_before = bool(disp_ref and disp_ref[0])
    last_exc: Exception | None = None
    for attempt in range(1, tries + 1):
        if _shutting_down or _ofc.was_shutdown_since(start_epoch):
            raise _PreDispatchAbort("executor shutting down before write dispatch")
        if attempt > 1 and before_retry is not None:
            await before_retry()
            if _shutting_down or _ofc.was_shutdown_since(start_epoch):
                raise _PreDispatchAbort("executor shutting down before write dispatch")

        def _guarded_fn():
            if _shutting_down or _ofc.was_shutdown_since(start_epoch):
                raise _PreDispatchAbort("executor shutting down before worker start")
            if _manage_dispatched and disp_ref is not None:
                disp_ref[0] = True
            try:
                return fn()
            except _ofc.OFShutdownAbort as sa:
                if disp_ref is not None:
                    disp_ref[0] = sent_before
                raise _PreDispatchAbort(str(sa)) from sa
            except _PreDispatchAbort:
                if disp_ref is not None:
                    disp_ref[0] = sent_before
                raise
            except Exception as exc:
                if getattr(exc, "_of_pre_dispatch", False) and disp_ref is not None:
                    disp_ref[0] = sent_before
                raise

        try:
            return await asyncio.to_thread(_guarded_fn)
        except Exception as e:  # noqa: BLE001 — re-raised below if not retryable
            if _is_retryable_rate_limit(e) and attempt < tries:
                # OF explicitly rejected this attempt (nothing was sent); clear
                # dispatched before backoff so shutdown requeues cleanly.
                if disp_ref is not None:
                    disp_ref[0] = sent_before
                log.info("of_write_rate_limited attempt=%d — async pause %.0fs then retry",
                         attempt, pause_s)
                await _sleep_or_shutdown(pause_s)
                last_exc = e
                continue
            raise
    assert last_exc is not None  # unreachable: loop either returns or raises
    raise last_exc


# Proactive per-account spacing so consecutive OF writes never crowd the 10s
# window in the first place. We reserve a monotonically-advancing "next slot"
# per account; each writer sleeps (async!) until its slot. The lock is held
# only for the few microseconds of slot arithmetic — NOT during the wait or the
# write — so the event loop and worker threads stay free for everything else
# (other accounts, other automations, the relay's own traffic). Per-account
# because OF throttles per-account; different girls send concurrently.
_OF_WRITE_GAP_S = 11.0
_next_write_at: dict[str, float] = {}
_last_write_dispatch: dict[str, float] = {}
_active_writes: dict[str, asyncio.Task] = {}
_pending_dispatch_ev: dict[str, asyncio.Event] = {}
_write_gate_locks: dict[str, asyncio.Lock] = {}
_pending_paced_cleanups: set[asyncio.Task] = set()


def _set_write_gap_for_tests(seconds: float) -> float:
    """Test harness only: set the default pacing gap, return the previous one."""
    global _OF_WRITE_GAP_S
    prev = _OF_WRITE_GAP_S
    _OF_WRITE_GAP_S = float(seconds)
    return prev


def _write_gate_lock(account_id: str) -> asyncio.Lock:
    lock = _write_gate_locks.get(account_id)
    if lock is None:
        lock = asyncio.Lock()
        _write_gate_locks[account_id] = lock
    return lock


async def of_write_paced(account_id, fn, *, min_gap_s: float | None = None,
                         tries: int = 2, pause_s: float = 11.0,
                         send_purpose: str | None = None,
                         before_write=None,
                         lock: asyncio.Lock | None = None,
                         on_dispatch=None,
                         on_cancel_complete=None,
                         cancel_handoff: list[asyncio.Task] | None = None):
    """SPACE this OF write ≥ `min_gap_s` after the previous one for this account
    (proactive — so we rarely trip the limit at all), then run it through the
    reactive async retry as a backstop.

    `send_purpose` is the audience-coverage transport assert: every automation
    write through this seam declares gated / fenced / manual / not_fan_dm /
    exempt:<reason>. Untagged raises under the test harness and logs loudly in
    prod — a future sender that dodges the classification manifest still trips
    this wire (audience_include.audit_send_purpose).

    `before_write` (optional async callable) and `lock` (optional asyncio.Lock)
    run AFTER the pacing sleep so callers can serialize with concurrent locks
    (e.g. `broadcast_lock`) and re-verify DB state immediately before the
    upstream write without ever holding a lock across the pacing sleep. At
    dispatch time, spacing is rechecked against any competing write that
    actually dispatched (or is still queued/executing in the worker pool) while
    we awaited `lock` or `before_write`, using the worker's real execution
    start time so thread-pool saturation cannot collapse the write gap.
    `on_dispatch` (if provided) runs exactly once when the write actually
    dispatches. If the caller is cancelled after the worker thread has already
    started, `lock` stays held until the worker thread finishes (and optional
    `on_cancel_complete(result, exc)` completes).

    The spacing wait is `asyncio.sleep`: it yields the event loop, so during the
    wait the worker threads and the loop remain available for other work. If the
    account has been idle longer than the gap, there's no wait at all.

    `min_gap_s=None` reads `_OF_WRITE_GAP_S` at call time so the test harness
    can zero it for test scripts without keying pacing on `CHATTERLY_TEST_MODE`."""
    import audience_include as _audiences
    import of_client as _ofc
    _audiences.audit_send_purpose(send_purpose, where="of_write_paced")
    start_epoch = _ofc.shutdown_epoch()
    disp_ref = _current_run_dispatched.get()
    sent_before = bool(disp_ref and disp_ref[0])
    if _shutting_down or _ofc.was_shutdown_since(start_epoch):
        raise _PreDispatchAbort("executor shutting down before write dispatch")
    if min_gap_s is None:
        min_gap_s = _OF_WRITE_GAP_S
    aid = str(account_id)
    loop = asyncio.get_running_loop()
    async with _write_gate_lock(aid):
        now_t = time.monotonic()
        seen_last_d = _last_write_dispatch.get(aid)
        floor_t = _next_write_at.get(aid, 0.0)
        if seen_last_d is not None:
            floor_t = max(floor_t, seen_last_d + min_gap_s)
        slot = max(now_t, floor_t)
        _next_write_at[aid] = slot + min_gap_s  # reserve this slot for ourselves
    wait = slot - time.monotonic()
    if wait > 0.001:
        log.info("of_write_paced account=%s spacing %.1fs (loop/threads stay free)", aid, wait)
        await _sleep_or_shutdown(wait)

    while True:
        if _shutting_down:
            raise _PreDispatchAbort("executor shutting down before write dispatch")
        # If an earlier paced write on this account is still queued for a worker
        # thread and has not recorded its execution start yet, wait until it
        # actually dispatches (NOT until its slow HTTP response finishes).
        if min_gap_s > 0.001:
            pending_ev = _pending_dispatch_ev.get(aid)
            if pending_ev is not None and not pending_ev.is_set():
                await _wait_event_or_shutdown(pending_ev)
                continue

        lock_owned = False
        if lock is not None:
            await lock.acquire()
            lock_owned = True
        try:
            if _shutting_down:
                raise _PreDispatchAbort("executor shutting down before write dispatch")
            if before_write is not None:
                await before_write()
                if _shutting_down:
                    raise _PreDispatchAbort("executor shutting down before write dispatch")
            retry_wait = 0.0
            pending_wait: asyncio.Event | None = None
            async with _write_gate_lock(aid):
                now_t = time.monotonic()
                pending_ev = _pending_dispatch_ev.get(aid)
                if min_gap_s > 0.001 and pending_ev is not None and not pending_ev.is_set():
                    pending_wait = pending_ev
                else:
                    last_d = _last_write_dispatch.get(aid)
                    if (
                        min_gap_s > 0.001
                        and last_d is not None
                        and last_d != seen_last_d
                        and (now_t - last_d) < (min_gap_s - 0.001)
                    ):
                        # Another write actually executed while we awaited `lock`
                        # or `before_write`: re-space strictly after it outside `lock`.
                        seen_last_d = last_d
                        slot = max(_next_write_at.get(aid, 0.0), last_d + min_gap_s)
                        _next_write_at[aid] = slot + min_gap_s
                        retry_wait = slot - now_t
            if pending_wait is not None:
                if lock_owned and lock is not None:
                    lock.release()
                    lock_owned = False
                await _wait_event_or_shutdown(pending_wait)
                continue
            if retry_wait > 0.001:
                if lock_owned and lock is not None:
                    lock.release()
                    lock_owned = False
                await _sleep_or_shutdown(retry_wait)
                continue

            exec_start = [0.0]
            state_lock = threading.Lock()
            aborted = False
            started = False
            in_thread = False
            charged = False
            recheck_fut: Any = None
            current_ev: list[asyncio.Event] = [asyncio.Event()]

            def _mark_dispatched(now_exec: float, _aid: str = aid) -> None:
                if now_exec > _last_write_dispatch.get(_aid, 0.0):
                    _last_write_dispatch[_aid] = now_exec
                if now_exec + min_gap_s > _next_write_at.get(_aid, 0.0):
                    _next_write_at[_aid] = now_exec + min_gap_s
                ev = current_ev[0]
                ev.set()
                if _pending_dispatch_ev.get(_aid) is ev:
                    _pending_dispatch_ev.pop(_aid, None)

            async def _confirm_and_charge() -> None:
                nonlocal started, in_thread, charged
                if _shutting_down or _ofc.was_shutdown_since(start_epoch):
                    raise _PreDispatchAbort("executor shutting down before write dispatch")
                if before_write is not None:
                    await before_write()
                with state_lock:
                    if aborted or _shutting_down or _ofc.was_shutdown_since(start_epoch):
                        raise _PreDispatchAbort("paced write cancelled during worker recheck")
                    started = True
                    in_thread = True
                    if disp_ref is not None:
                        disp_ref[0] = True
                if on_dispatch is not None and not charged:
                    charged = True
                    on_dispatch()
                now_exec = time.monotonic()
                exec_start[0] = now_exec
                _mark_dispatched(now_exec)

            def _timed_fn():
                nonlocal started, in_thread, recheck_fut
                with state_lock:
                    if aborted or _shutting_down or _ofc.was_shutdown_since(start_epoch):
                        raise _PreDispatchAbort("paced write cancelled before worker start")
                    need_confirm = (before_write is not None) or (on_dispatch is not None)
                    if not need_confirm:
                        started = True
                        in_thread = True
                        if disp_ref is not None:
                            disp_ref[0] = True
                if need_confirm:
                    import concurrent.futures as _cf
                    fut = asyncio.run_coroutine_threadsafe(_confirm_and_charge(), loop)
                    with state_lock:
                        recheck_fut = fut
                        if aborted:
                            fut.cancel()
                    try:
                        fut.result()
                    except _cf.CancelledError as ce:
                        raise _PreDispatchAbort("paced write cancelled during worker recheck") from ce
                    finally:
                        with state_lock:
                            if recheck_fut is fut:
                                recheck_fut = None
                else:
                    now_exec = time.monotonic()
                    exec_start[0] = now_exec
                    try:
                        loop.call_soon_threadsafe(_mark_dispatched, now_exec)
                    except RuntimeError:
                        pass
                try:
                    return fn()
                except _ofc.OFShutdownAbort as sa:
                    with state_lock:
                        started = False
                    if disp_ref is not None:
                        disp_ref[0] = sent_before
                    raise _PreDispatchAbort(str(sa)) from sa
                except Exception as exc:
                    if getattr(exc, "_of_pre_dispatch", False) or _is_retryable_rate_limit(exc):
                        with state_lock:
                            started = False
                        if disp_ref is not None:
                            disp_ref[0] = sent_before
                    raise
                finally:
                    with state_lock:
                        in_thread = False

            async def _repace_before_retry() -> None:
                if _shutting_down or _ofc.was_shutdown_since(start_epoch):
                    raise _PreDispatchAbort("executor shutting down before write dispatch")
                if min_gap_s <= 0.001:
                    return
                while True:
                    p_ev = _pending_dispatch_ev.get(aid)
                    if p_ev is not None and not p_ev.is_set():
                        await _wait_event_or_shutdown(p_ev)
                        continue
                    wait_s = 0.0
                    wait_ev: asyncio.Event | None = None
                    async with _write_gate_lock(aid):
                        now_t = time.monotonic()
                        p_ev = _pending_dispatch_ev.get(aid)
                        if p_ev is not None and not p_ev.is_set():
                            wait_ev = p_ev
                        else:
                            last_d = _last_write_dispatch.get(aid)
                            if last_d is not None and (now_t - last_d) < (min_gap_s - 0.001):
                                slot_r = max(_next_write_at.get(aid, 0.0), last_d + min_gap_s)
                                _next_write_at[aid] = slot_r + min_gap_s
                                wait_s = slot_r - now_t
                            else:
                                new_ev = asyncio.Event()
                                current_ev[0] = new_ev
                                _pending_dispatch_ev[aid] = new_ev
                                return
                    if wait_ev is not None:
                        await _wait_event_or_shutdown(wait_ev)
                        continue
                    if wait_s > 0.001:
                        await _sleep_or_shutdown(wait_s)

            async def _run_tracked():
                try:
                    return await of_write_with_retry(
                        _timed_fn,
                        tries=tries,
                        pause_s=pause_s,
                        before_retry=_repace_before_retry,
                        _manage_dispatched=False,
                    )
                finally:
                    real_t = exec_start[0]
                    if real_t > 0.0:
                        if real_t > _last_write_dispatch.get(aid, 0.0):
                            _last_write_dispatch[aid] = real_t
                        if real_t + min_gap_s > _next_write_at.get(aid, 0.0):
                            _next_write_at[aid] = real_t + min_gap_s

            work = asyncio.create_task(_run_tracked())
            _active_writes[aid] = work
            _pending_dispatch_ev[aid] = current_ev[0]

            def _clear_active(
                done_task: asyncio.Task,
                _aid: str = aid,
            ) -> None:
                ev = current_ev[0]
                ev.set()
                if _active_writes.get(_aid) is done_task:
                    _active_writes.pop(_aid, None)
                if _pending_dispatch_ev.get(_aid) is ev:
                    _pending_dispatch_ev.pop(_aid, None)

            work.add_done_callback(_clear_active)
            try:
                return await asyncio.shield(work)
            except asyncio.CancelledError:
                with state_lock:
                    aborted = True
                    was_in_thread = in_thread
                    was_started = started
                    fut_to_cancel = recheck_fut
                if fut_to_cancel is not None:
                    fut_to_cancel.cancel()
                need_handoff = was_in_thread or (
                    was_started and (on_cancel_complete is not None or cancel_handoff is not None)
                )
                if not need_handoff:
                    # Queued before worker start or sleeping in retry backoff:
                    # abort any pending attempt immediately.
                    work.cancel()
                    raise
                handoff_lock = lock if lock_owned else None
                lock_owned = False

                async def _finish_after_cancel():
                    try:
                        res = await work
                    except asyncio.CancelledError as exc:
                        # Forward only explicit pre-dispatch/backoff aborts —
                        # never loop-teardown cancellation of this cleanup task
                        # while the underlying HTTP POST may still be running.
                        if isinstance(exc, _PreDispatchAbort) and on_cancel_complete is not None:
                            try:
                                await on_cancel_complete(None, exc)
                            except Exception:
                                log.warning("of_write_paced cancel cleanup failed", exc_info=True)
                        elif not isinstance(exc, _PreDispatchAbort):
                            raise
                    except BaseException as exc:
                        if on_cancel_complete is not None:
                            try:
                                await on_cancel_complete(None, exc)
                            except Exception:
                                log.warning("of_write_paced cancel cleanup failed", exc_info=True)
                    else:
                        if on_cancel_complete is not None:
                            try:
                                await on_cancel_complete(res, None)
                            except Exception:
                                log.warning("of_write_paced cancel cleanup failed", exc_info=True)
                    finally:
                        if handoff_lock is not None:
                            handoff_lock.release()

                cleanup = asyncio.create_task(_finish_after_cancel())
                _pending_paced_cleanups.add(cleanup)
                cleanup.add_done_callback(_pending_paced_cleanups.discard)
                if cancel_handoff is not None:
                    cancel_handoff.append(cleanup)
                raise
        finally:
            if lock_owned and lock is not None:
                lock.release()


# ── scheduled_jobs queue ─────────────────────────────────────────────

class _ClaimedJob(NamedTuple):
    id: int
    payload_json: str
    run_id: int | None = None
    created_at: datetime | None = None
    created_at_raw: str | None = None


_CLAIM_LOST = object()
_current_instant_claim_meta: contextvars.ContextVar[
    tuple[_JobIdentity, str | None] | None
] = contextvars.ContextVar("_current_instant_claim_meta", default=None)


_INSTANT_NEEDLE = INSTANT_LIKE.strip("%")


def _is_sqlite_session(s) -> bool:
    bind = getattr(s, "bind", None)
    if bind is None and hasattr(s, "get_bind"):
        try:
            bind = s.get_bind()
        except Exception:
            bind = None
    return bind is not None and bind.dialect.name == "sqlite"


def _is_postgres_session(s) -> bool:
    bind = getattr(s, "bind", None)
    if bind is None and hasattr(s, "get_bind"):
        try:
            bind = s.get_bind()
        except Exception:
            bind = None
    return bind is not None and bind.dialect.name == "postgresql"


def _instant_like_cond(col, *, is_sqlite: bool):
    """Case-sensitive match for the instant payload marker on both SQLite and PG."""
    if is_sqlite:
        return and_(col.is_not(None), func.instr(col, _INSTANT_NEEDLE) > 0)
    return and_(col.is_not(None), col.like(INSTANT_LIKE))


def _not_instant_like_cond(col, *, is_sqlite: bool):
    """Case-sensitive exclusion of the instant payload marker on both SQLite and PG."""
    if is_sqlite:
        return or_(col.is_(None), func.instr(col, _INSTANT_NEEDLE) == 0)
    return or_(col.is_(None), col.not_like(INSTANT_LIKE))


def _decode_sqlite_payload_cell(hex_val: Any, col_type: Any) -> tuple[str | None, bool]:
    """Decode `(hex(payload_json), typeof(payload_json))` on SQLite without
    invoking sqlite3's UTF-8 decoder on BLOBs or invalid UTF-8 TEXT bytes."""
    if col_type != "text" or not isinstance(hex_val, str):
        return None, False
    try:
        return bytes.fromhex(hex_val).decode("utf-8"), True
    except (ValueError, UnicodeDecodeError):
        return None, False


def _parse_db_ts(val: Any) -> datetime | None:
    """Parse a DB timestamp column (or SQLite `CAST(col AS TEXT)` / numeric
    epoch) into naive UTC `datetime`, preserving timezone offsets and returning
    None on corrupt dates, overflowed UTC conversions, or out-of-range numbers."""
    if val is None:
        return None
    if isinstance(val, datetime):
        if val.tzinfo is not None:
            try:
                return val.astimezone(timezone.utc).replace(tzinfo=None)
            except (OverflowError, OSError, ValueError):
                return None
        return val
    if isinstance(val, (int, float)) and not isinstance(val, bool):
        f = float(val)
        if not math.isfinite(f):
            return None
        try:
            return datetime.fromtimestamp(f, tz=timezone.utc).replace(tzinfo=None)
        except (OverflowError, OSError, ValueError):
            return None
    if isinstance(val, str):
        s = val.strip()
        if not s:
            return None
        iso_s = s[:-1] + "+00:00" if s.endswith(("Z", "z")) else s
        try:
            dt = datetime.fromisoformat(iso_s)
            if dt.tzinfo is not None:
                return dt.astimezone(timezone.utc).replace(tzinfo=None)
            return dt
        except (ValueError, OverflowError, OSError):
            pass
        try:
            f = float(s)
        except ValueError:
            return None
        if not math.isfinite(f):
            return None
        try:
            return datetime.fromtimestamp(f, tz=timezone.utc).replace(tzinfo=None)
        except (OverflowError, OSError, ValueError):
            return None
    return None


_SQLITE_EPOCH_MIN = -62135596800.0
_SQLITE_EPOCH_MAX = 253402300799.0
_SQLITE_WS_HI = "/\U0010ffff"  # Strictly TEXT (not numeric), covers all ASCII < '0' (spaces, tabs, '-', '+')
_CANON_NAIVE_ISO_RE = re.compile(r"^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$")
try:
    import sqlite3 as _sqlite3_ver
    _SQLITE_WIN_BATCH = 500 if _sqlite3_ver.sqlite_version_info >= (3, 32, 0) else 250
except Exception:
    _SQLITE_WIN_BATCH = 250


def _decode_sqlite_hex(hex_val: str | None) -> tuple[bytes | None, str | None]:
    """Decode SQLite `hex(...)` output to `(raw_bytes, utf8_str_or_none)` without
    raising on non-UTF8 byte sequences (e.g. `CAST(X'FF' AS TEXT)` or `X'FF'`)."""
    if hex_val is None:
        return None, None
    try:
        raw = bytes.fromhex(hex_val)
    except ValueError:
        return None, None
    try:
        return raw, raw.decode("utf-8")
    except UnicodeDecodeError:
        return raw, None


def _sqlite_created_at_ident(col):
    """Lossless pure-ASCII identity for any SQLite `created_at` value: preserves
    storage class (`null`/`integer`/`real`/`text`/`blob`), full IEEE-754 float64
    precision via `quote()` on numeric values, and arbitrary non-UTF8 bytes /
    embedded NULs via `hex()` on text/blob values."""
    t = func.typeof(col)
    return t.op("||")(":").op("||")(
        case((t.in_(("integer", "real")), func.quote(col)), else_=func.hex(col))
    )


async def _sqlite_fetch_window_batch(
    s,
    bounds: list[tuple[int, str, str]],
    *,
    neg_offset_only: bool,
) -> list[tuple[int, str | None]]:
    """Fetch covering-index window rows for many rules in O(1) batched `VALUES`
    CTE queries (each rule uses its own `[lo, hi)` slice on `ix_jobs_rule_created`)."""
    out: list[tuple[int, str | None]] = []
    extra_where = " AND instr(substr(j.created_at, 12), '-') > 0" if neg_offset_only else ""
    for start in range(0, len(bounds), _SQLITE_WIN_BATCH):
        sub = bounds[start:start + _SQLITE_WIN_BATCH]
        tuples_sql = ", ".join(f"(:r{idx}, :l{idx}, :h{idx})" for idx in range(len(sub)))
        params: dict[str, Any] = {}
        for idx, (rid, lo, hi) in enumerate(sub):
            params[f"r{idx}"] = rid
            params[f"l{idx}"] = lo
            params[f"h{idx}"] = hi
        stmt = text(
            f"WITH b(rid, lo, hi) AS (VALUES {tuples_sql}) "
            "SELECT j.rule_id, hex(j.created_at) "
            "FROM b "
            "JOIN scheduled_jobs j "
            "  ON j.rule_id = b.rid "
            " AND j.created_at >= b.lo "
            " AND j.created_at < b.hi"
            f"{extra_where}"
        )
        out.extend((await s.execute(stmt, params)).all())
    return out


async def _sqlite_walk_prev_batch(
    s,
    cursors: dict[int, bytes],
    *,
    depth: int = 1,
) -> dict[int, list[str]]:
    """Step up to `depth` strictly-smaller TEXT entries backward in
    `ix_jobs_rule_created` for many rules in O(1) batched queries. Uses
    `depth=1` on the first multi-rule pass (1 B-tree seek/rule for common
    1-corrupt-row cases) and `depth=64` for deep corrupt chains or single rules
    so even 500 distinct corrupt entries resolve in <=8 SELECTs."""
    out: dict[int, list[str]] = {}
    items = list(cursors.items())
    max_depth = max(1, int(depth))
    for start in range(0, len(items), _SQLITE_WIN_BATCH):
        sub = items[start:start + _SQLITE_WIN_BATCH]
        tuples_sql = ", ".join(f"(:r{idx}, :c{idx})" for idx in range(len(sub)))
        bind_defs = []
        params: dict[str, Any] = {}
        for idx, (rid, cur_bytes) in enumerate(sub):
            params[f"r{idx}"] = rid
            params[f"c{idx}"] = cur_bytes
            bind_defs.append(bindparam(f"c{idx}", type_=LargeBinary()))
        if max_depth == 1:
            stmt = text(
                f"WITH b(rid, cur) AS (VALUES {tuples_sql}) "
                "SELECT b.rid, ("
                "  SELECT CASE WHEN j.created_at IS NULL THEN NULL ELSE hex(j.created_at) END "
                "  FROM scheduled_jobs j "
                "  WHERE j.rule_id = b.rid "
                "    AND j.created_at >= '' "
                "    AND j.created_at < CAST(b.cur AS TEXT) "
                "  ORDER BY j.created_at DESC "
                "  LIMIT 1"
                ") FROM b"
            ).bindparams(*bind_defs)
            for rid, prev_hex in (await s.execute(stmt, params)).all():
                if prev_hex is not None:
                    out.setdefault(int(rid), []).append(prev_hex)
        else:
            stmt = text(
                "WITH RECURSIVE "
                f"  seed(rid, cur) AS (VALUES {tuples_sql}), "
                "  walk(rid, cur, step) AS ("
                "    SELECT s.rid, ("
                "      SELECT j.created_at FROM scheduled_jobs j "
                "      WHERE j.rule_id = s.rid "
                "        AND j.created_at >= '' "
                "        AND j.created_at < CAST(s.cur AS TEXT) "
                "      ORDER BY j.created_at DESC LIMIT 1"
                "    ), 1 FROM seed s "
                "    UNION ALL "
                "    SELECT w.rid, ("
                "      SELECT j.created_at FROM scheduled_jobs j "
                "      WHERE j.rule_id = w.rid "
                "        AND j.created_at >= '' "
                "        AND j.created_at < w.cur "
                "      ORDER BY j.created_at DESC LIMIT 1"
                "    ), w.step + 1 FROM walk w "
                f"    WHERE w.cur IS NOT NULL AND w.step < {max_depth}"
                "  ) "
                "SELECT rid, hex(cur) FROM walk WHERE cur IS NOT NULL ORDER BY rid, step"
            ).bindparams(*bind_defs)
            for rid, prev_hex in (await s.execute(stmt, params)).all():
                if prev_hex is not None:
                    out.setdefault(int(rid), []).append(prev_hex)
    return out


async def _sqlite_last_jobs_by_rule(
    s,
    parsed_rules: list[Any],
    now: datetime,
) -> dict[int, datetime | None]:
    """Resolve each rule's true latest valid UTC `ScheduledJob.created_at` on
    SQLite using O(1) batched O(log N) covering-index probes on
    `ix_jobs_rule_created` (no N+1 on daily, hourly, or corrupt-timestamp rules,
    and zero timezone range scans for already-suppressed rules).

    Handles integer/float epochs (`20991231` decoded strictly as numeric epoch),
    leading-whitespace strings (`<= '/\\U0010ffff'`), ISO strings with any
    Python-valid separator/timezone offset (`T`, `+0000`, `+0100`, `-01:00`, `Z`),
    valid UTF-8 ISO BLOBs, corrupt dates (`2099-02-31`, `'oops'`), non-UTF8
    `CAST(X'FF' AS TEXT)` / `X'FF'`, and UTC-conversion overflows."""
    col_txt = type_coerce(ScheduledJob.created_at, String)
    col_num = type_coerce(ScheduledJob.created_at, Float)
    empty_blob = literal_column("X''")

    max_txt_expr = func.max(ScheduledJob.created_at)
    max_txt_subq = (
        select(case((max_txt_expr.is_(None), None), else_=func.hex(max_txt_expr)))
        .where(
            ScheduledJob.rule_id == AutomationRule.id,
            col_txt >= "",
            col_txt < empty_blob,
        )
        .correlate(AutomationRule)
        .scalar_subquery()
    )
    max_num_subq = (
        select(cast(func.max(ScheduledJob.created_at), Float))
        .where(
            ScheduledJob.rule_id == AutomationRule.id,
            col_num >= _SQLITE_EPOCH_MIN,
            col_num <= _SQLITE_EPOCH_MAX,
        )
        .correlate(AutomationRule)
        .scalar_subquery()
    )
    max_ws_expr = func.max(ScheduledJob.created_at)
    max_ws_subq = (
        select(case((max_ws_expr.is_(None), None), else_=func.hex(max_ws_expr)))
        .where(
            ScheduledJob.rule_id == AutomationRule.id,
            col_txt >= "",
            col_txt <= _SQLITE_WS_HI,
        )
        .correlate(AutomationRule)
        .scalar_subquery()
    )
    max_blob_expr = func.max(ScheduledJob.created_at)
    max_blob_subq = (
        select(case((max_blob_expr.is_(None), None), else_=func.hex(max_blob_expr)))
        .where(
            ScheduledJob.rule_id == AutomationRule.id,
            col_txt >= empty_blob,
        )
        .correlate(AutomationRule)
        .scalar_subquery()
    )

    by_id = {p.rule.id: p for p in parsed_rules}
    rule_ids = list(by_id.keys())
    out: dict[int, datetime | None] = {}

    for i in range(0, len(rule_ids), _RULE_ID_CHUNK):
        chunk = rule_ids[i:i + _RULE_ID_CHUNK]
        rows = (
            await s.execute(
                select(
                    AutomationRule.id,
                    max_txt_subq,
                    max_num_subq,
                    max_ws_subq,
                    max_blob_subq,
                ).where(AutomationRule.id.in_(chunk))
            )
        ).all()

        # Batch leading-whitespace follow-up across all rules in chunk that have any.
        ws_rids = [rid for rid, _, _, max_ws, _ in rows if max_ws is not None]
        ws_by_rule: dict[int, datetime] = {}
        if ws_rids:
            for wrid, hex_w in (
                await s.execute(
                    select(ScheduledJob.rule_id, func.hex(ScheduledJob.created_at))
                    .where(
                        ScheduledJob.rule_id.in_(ws_rids),
                        col_txt >= "",
                        col_txt <= _SQLITE_WS_HI,
                    )
                )
            ).all():
                _, str_w = _decode_sqlite_hex(hex_w)
                dt_w = _parse_db_ts(str_w)
                if dt_w is not None:
                    prev_w = ws_by_rule.get(wrid)
                    if prev_w is None or dt_w > prev_w:
                        ws_by_rule[wrid] = dt_w

        # Batch BLOB follow-up across all rules in chunk that have any BLOB created_at.
        blob_rids = [rid for rid, _, _, _, max_bl in rows if max_bl is not None]
        blob_by_rule: dict[int, datetime] = {}
        if blob_rids:
            for brid, hex_b in (
                await s.execute(
                    select(ScheduledJob.rule_id, func.hex(ScheduledJob.created_at))
                    .where(
                        ScheduledJob.rule_id.in_(blob_rids),
                        col_txt >= empty_blob,
                    )
                )
            ).all():
                _, str_b = _decode_sqlite_hex(hex_b)
                dt_b = _parse_db_ts(str_b)
                if dt_b is not None:
                    prev_b = blob_by_rule.get(brid)
                    if prev_b is None or dt_b > prev_b:
                        blob_by_rule[brid] = dt_b

        # Parse top text entry for every rule; batch corrupt-top backward walks.
        top_by_rule: dict[int, tuple[str | None, datetime | None]] = {}
        walk_cursors: dict[int, bytes] = {}
        best_by_rule: dict[int, datetime | None] = {}

        for rid, max_txt_hex, max_num, _max_ws, _max_bl in rows:
            best = _parse_db_ts(max_num)
            for extra_dt in (ws_by_rule.get(rid), blob_by_rule.get(rid)):
                if extra_dt is not None and (best is None or extra_dt > best):
                    best = extra_dt
            best_by_rule[rid] = best

            if max_txt_hex is None:
                top_by_rule[rid] = (None, None)
                continue
            raw_b, top_str = _decode_sqlite_hex(max_txt_hex)
            top_dt = _parse_db_ts(top_str)
            if top_dt is not None:
                top_by_rule[rid] = (top_str, top_dt)
            elif raw_b is not None:
                walk_cursors[rid] = raw_b
                top_by_rule[rid] = (None, None)
            else:
                top_by_rule[rid] = (None, None)

        walk_round = 0
        while walk_cursors:
            walk_round += 1
            step_depth = 1 if (walk_round == 1 and len(walk_cursors) > 1) else 64
            prev_map = await _sqlite_walk_prev_batch(s, walk_cursors, depth=step_depth)
            next_cursors: dict[int, bytes] = {}
            for rid, cur_b in walk_cursors.items():
                prev_hexes = prev_map.get(rid)
                if not prev_hexes:
                    continue
                found = False
                last_b = cur_b
                for prev_hex in prev_hexes:
                    pb, pstr = _decode_sqlite_hex(prev_hex)
                    if pb is not None:
                        last_b = pb
                    pdt = _parse_db_ts(pstr)
                    if pdt is not None:
                        top_by_rule[rid] = (pstr, pdt)
                        found = True
                        break
                if not found and len(prev_hexes) >= step_depth and last_b != cur_b:
                    next_cursors[rid] = last_b
            walk_cursors = next_cursors

        canon_win: list[tuple[int, str, str]] = []
        full_win: list[tuple[int, str, str]] = []

        for rid in chunk:
            best = best_by_rule.get(rid)
            top_raw, top_dt = top_by_rule.get(rid, (None, None))
            if top_dt is not None and top_raw is not None:
                if best is None or top_dt > best:
                    best = top_dt
                p = by_id[rid]
                if p.has_interval:
                    already_suppressed = (
                        best is not None and (now - best).total_seconds() < p.every
                    )
                else:
                    already_suppressed = (
                        _due_clock_slot(now, p.daily_at, p.tz_off, best) is None
                    )
                if not already_suppressed:
                    low_dt = (
                        top_dt - timedelta(hours=25)
                        if top_dt > datetime.min + timedelta(hours=25)
                        else datetime.min
                    )
                    if p.has_interval:
                        try:
                            cutoff_low = now - timedelta(seconds=p.every) - timedelta(hours=25)
                        except OverflowError:
                            cutoff_low = datetime.min
                    else:
                        cutoff_low = now - timedelta(hours=49)
                    if cutoff_low > low_dt:
                        low_dt = cutoff_low
                    low_str = low_dt.strftime("%Y-%m-%d")
                    if low_str < top_raw:
                        if _CANON_NAIVE_ISO_RE.match(top_raw):
                            canon_win.append((rid, low_str, top_raw))
                        else:
                            full_win.append((rid, low_str, top_raw))

            out[rid] = best

        if canon_win:
            for wrid, hex_e in await _sqlite_fetch_window_batch(
                s, canon_win, neg_offset_only=True,
            ):
                _, raw_e = _decode_sqlite_hex(hex_e)
                dt_e = _parse_db_ts(raw_e)
                if dt_e is not None:
                    prev_e = out.get(wrid)
                    if prev_e is None or dt_e > prev_e:
                        out[wrid] = dt_e

        if full_win:
            for wrid, hex_e in await _sqlite_fetch_window_batch(
                s, full_win, neg_offset_only=False,
            ):
                _, raw_e = _decode_sqlite_hex(hex_e)
                dt_e = _parse_db_ts(raw_e)
                if dt_e is not None:
                    prev_e = out.get(wrid)
                    if prev_e is None or dt_e > prev_e:
                        out[wrid] = dt_e

    return out


def _job_scope_conds(
    s,
    job_id: int,
    *,
    account_id: str | None = None,
    kind: str | None = None,
    created_at: datetime | None = None,
    created_at_raw: str | None = None,
    match_created_at: bool = False,
) -> list[Any]:
    conds: list[Any] = [ScheduledJob.id == job_id]
    if account_id is not None:
        conds.append(ScheduledJob.account_id == account_id)
    if kind is not None:
        conds.append(ScheduledJob.kind.in_(kind_family(kind)))
    if match_created_at:
        if _is_sqlite_session(s):
            if created_at_raw is None or created_at_raw == "null:":
                conds.append(ScheduledJob.created_at.is_(None))
            else:
                conds.append(_sqlite_created_at_ident(ScheduledJob.created_at) == created_at_raw)
        else:
            if created_at is None:
                conds.append(ScheduledJob.created_at.is_(None))
            else:
                conds.append(ScheduledJob.created_at == created_at)
    return conds


async def enqueue_job(
    account_id: str,
    kind: str,
    *,
    payload: dict | None = None,
    run_at: datetime | None = None,
    rule_id: int | None = None,
    created_by_employee_id: int | None = None,
    session=None,
) -> int:
    """Public trigger seam: a route handler calls THIS (insert a row + return)
    instead of running an automation inline. Returns the new job id.

    When `session` is provided, participates atomically in the caller's open
    transaction (flush only, no nested commit) so a rollback leaves zero orphan
    jobs behind."""
    from automations import _reply_owner

    canon = canonical_kind(kind)
    stamped = await _reply_owner.stamp_job_payload(account_id, canon, payload)
    job = ScheduledJob(
        account_id=account_id,
        kind=canon,  # new rows never mint a retired token
        payload_json=json.dumps(stamped, default=str),
        run_at=run_at or datetime.utcnow(),
        status="pending",
        rule_id=rule_id,
        created_by_employee_id=created_by_employee_id,
    )
    if session is not None:
        session.add(job)
        await session.flush()
        return job.id
    async with get_session() as s:
        s.add(job)
        await s.flush()
        return job.id


# Queue senders: one item per run, the rest of the list rides on in a new job.
_QUEUE_LIST_KEY: dict[str, str] = {"mass_premade": "messages", "auto_posts": "posts"}


async def enqueue_rest(
    account_id: str, kind: str, *, payload: dict, run_at: datetime,
    created_by_employee_id: int | None = None,
) -> int:
    """Queue what a queue job leaves behind and, in the same transaction, cut the
    job's own row to its head item: the row always says what is still owed, so a kill
    afterwards cannot book the rest twice."""
    job_id = _current_job_id.get()
    key = _QUEUE_LIST_KEY[kind]
    async with get_session() as s:
        new_id = await enqueue_job(
            account_id, kind, payload=payload, run_at=run_at,
            created_by_employee_id=created_by_employee_id, session=s)
        own = await s.get(ScheduledJob, job_id) if job_id is not None else None
        if own is not None:
            left = json.loads(own.payload_json or "{}")
            left[key] = (left.get(key) or [])[:1]
            left.pop("resend_count", None)
            own.payload_json = json.dumps(left, default=str)
    return new_id


async def _hand_rest_forward(job_id: int | None, kind: str) -> None:
    """Parking a queue job drops only its head item: book the rest (and the repost
    cycle) as the run would have. Finds nothing left when the run already did."""
    if job_id is None or kind not in _QUEUE_LIST_KEY:
        return

    async def _go() -> None:
        async with get_session() as s:
            job = await s.get(ScheduledJob, job_id)
        payload = json.loads(job.payload_json or "{}") if job is not None else {}
        if payload and not payload.get("dry_run"):
            mod = importlib.import_module(f"automations.{kind}")
            await mod.hand_rest_forward(job.account_id, payload)

    tok = _current_job_id.set(job_id)
    try:
        await retry_post_wire(_go, label=f"hand the rest of parked {kind} job={job_id} forward")
    finally:
        _current_job_id.reset(tok)


async def _await_bookkeeping(coro) -> None:
    """Run short post-failure/cancel DB bookkeeping in a shielded child task so
    a cancellation landing mid-sequence (e.g. right after `mark_session_dead`
    or `_finalize_run` commits) still finishes updating the job row before
    propagating `CancelledError`."""
    task = asyncio.create_task(coro)
    try:
        await asyncio.shield(task)
    except asyncio.CancelledError:
        try:
            await asyncio.shield(task)
        except BaseException:
            if not task.done():
                _pending_paced_cleanups.add(task)

                def _on_done(t: asyncio.Task) -> None:
                    _pending_paced_cleanups.discard(t)
                    if not t.cancelled():
                        exc = t.exception()
                        if exc is not None:
                            log.warning("automation bookkeeping cleanup failed: %r", exc)

                task.add_done_callback(_on_done)
        raise


async def _claim_due_job(
    account_id: str, kind: str, *, open_run: bool = False,
) -> _ClaimedJob | Any | None:
    """Claim the earliest due pending job for (account, kind): flip it to
    'running' and bump attempts in one transaction so a concurrent tick can't
    grab the same row. When `open_run=True`, also inserts the `AutomationRun`
    row in the SAME transaction so a DB lock or cancellation during run creation
    rolls back the job claim atomically instead of stranding a `running` job.

    Queries by kind_family: a pre-rename job row (migration 0062 not yet run)
    still claims under its kind's live name — without this, run_once (which
    canonicalizes at entry) would never claim it and the row would re-dispatch
    an UNBOUND default-payload run every tick."""
    now = datetime.utcnow()
    claimed_job_id: int | None = None
    claimed_job_created_at: datetime | None = None
    claimed_job_created_at_raw: str | None = None
    claimed_attempts: int | None = None
    claimed_run_id: int | None = None
    commit_reached = False
    try:
        async with get_session() as s:
            is_sq = _is_sqlite_session(s)
            cat_col = (
                _sqlite_created_at_ident(ScheduledJob.created_at).label("created_at_sel")
                if is_sq
                else ScheduledJob.created_at.label("created_at_sel")
            )
            row_sel_q = (
                select(
                    ScheduledJob.id,
                    ScheduledJob.attempts,
                    cat_col,
                )
                .where(
                    ScheduledJob.account_id == account_id,
                    ScheduledJob.kind.in_(kind_family(kind)),
                    ScheduledJob.status == "pending",
                    ScheduledJob.run_at <= now,
                    _not_instant_like_cond(ScheduledJob.payload_json, is_sqlite=is_sq),
                )
                .order_by(ScheduledJob.run_at)
                .limit(1)
            )
            if _is_postgres_session(s):
                row_sel_q = row_sel_q.with_for_update()
            row_sel = (await s.execute(row_sel_q)).first()
            if row_sel is None:
                return None
            row_id, row_attempts, cat_val = row_sel
            row_created_at: datetime | None = None if is_sq else cat_val
            created_at_raw: str | None = cat_val if is_sq else None
            next_attempts = (row_attempts or 0) + 1
            attempts_cond = (
                ScheduledJob.attempts.is_(None)
                if row_attempts is None
                else ScheduledJob.attempts == row_attempts
            )
            claim_conds = _job_scope_conds(
                s,
                row_id,
                account_id=account_id,
                kind=kind,
                created_at=row_created_at,
                created_at_raw=created_at_raw,
                match_created_at=True,
            ) + [
                ScheduledJob.status == "pending",
                ScheduledJob.run_at <= now,
                attempts_cond,
            ]
            if is_sq:
                upd_row = (
                    await s.execute(
                        update(ScheduledJob)
                        .where(*claim_conds)
                        .values(status="running", attempts=next_attempts)
                        .returning(
                            ScheduledJob.id,
                            func.hex(ScheduledJob.payload_json),
                            func.typeof(ScheduledJob.payload_json),
                        )
                        .execution_options(synchronize_session=False)
                    )
                ).first()
                if upd_row is None:
                    return _CLAIM_LOST
                pj_str, pj_ok = _decode_sqlite_payload_cell(upd_row[1], upd_row[2])
                fresh_payload_json = pj_str if pj_ok else None
            else:
                upd_row = (
                    await s.execute(
                        update(ScheduledJob)
                        .where(*claim_conds)
                        .values(status="running", attempts=next_attempts)
                        .returning(ScheduledJob.id, ScheduledJob.payload_json)
                        .execution_options(synchronize_session=False)
                    )
                ).first()
                if upd_row is None:
                    return _CLAIM_LOST
                fresh_payload_json = upd_row[1]
            claimed_job_id = row_id
            claimed_job_created_at = row_created_at
            claimed_job_created_at_raw = created_at_raw
            claimed_attempts = next_attempts
            run_id: int | None = None
            if open_run:
                run = AutomationRun(
                    account_id=account_id,
                    kind=canonical_kind(kind),
                    status="running",
                    started_at=now,
                )
                s.add(run)
                await s.flush()
                run_id = run.id
                claimed_run_id = run_id
            claimed = _ClaimedJob(
                id=row_id,
                payload_json=fresh_payload_json,
                run_id=run_id,
                created_at=row_created_at,
                created_at_raw=created_at_raw,
            )
            commit_reached = True
        return claimed
    except asyncio.CancelledError:
        # Cancellation can land right as `get_session()` commits (after DB
        # commit succeeded, before returning to `run_once`). Only undo if
        # `commit` was actually reached AND our exact `(id, account, kind,
        # running, started_at)` run + `(id, account, kind, created_at,
        # attempts)` job match — pre-commit rollback or post-delete SQLite
        # rowid reuse can never touch another account's run or job.
        if commit_reached and claimed_job_id is not None:
            async def _undo_claim() -> None:
                try:
                    if claimed_run_id is not None:
                        async with get_session() as s_undo:
                            run_res = await s_undo.execute(
                                update(AutomationRun)
                                .where(
                                    AutomationRun.id == claimed_run_id,
                                    AutomationRun.account_id == account_id,
                                    AutomationRun.kind == canonical_kind(kind),
                                    AutomationRun.status == "running",
                                    AutomationRun.started_at == now,
                                )
                                .values(
                                    status="error",
                                    completed_at=datetime.utcnow(),
                                    error_text="cancelled",
                                )
                            )
                            if (run_res.rowcount or 0) > 0:
                                job_conds = _job_scope_conds(
                                    s_undo,
                                    claimed_job_id,
                                    account_id=account_id,
                                    kind=kind,
                                    created_at=claimed_job_created_at,
                                    created_at_raw=claimed_job_created_at_raw,
                                    match_created_at=True,
                                ) + [
                                    ScheduledJob.status.in_(("running", "error")),
                                    ScheduledJob.attempts == claimed_attempts,
                                ]
                                await s_undo.execute(
                                    update(ScheduledJob)
                                    .where(*job_conds)
                                    .values(
                                        attempts=max(0, (claimed_attempts or 1) - 1),
                                        status="pending",
                                        last_error="cancelled",
                                    )
                                )
                    else:
                        async with get_session() as s_undo:
                            job_conds = _job_scope_conds(
                                s_undo,
                                claimed_job_id,
                                account_id=account_id,
                                kind=kind,
                                created_at=claimed_job_created_at,
                                created_at_raw=claimed_job_created_at_raw,
                                match_created_at=True,
                            ) + [
                                ScheduledJob.status.in_(("running", "error")),
                                ScheduledJob.attempts == claimed_attempts,
                            ]
                            await s_undo.execute(
                                update(ScheduledJob)
                                .where(*job_conds)
                                .values(
                                    attempts=max(0, (claimed_attempts or 1) - 1),
                                    status="pending",
                                    last_error="cancelled",
                                )
                            )
                except Exception:
                    log.warning(
                        "claim_due_job cancel rollback failed job=%s",
                        claimed_job_id, exc_info=True,
                    )
            await _await_bookkeeping(_undo_claim())
        raise


async def _claim_job_by_id_meta(
    job_id: int,
    *,
    identity: _JobIdentity | None = None,
    instant: bool = True,
    expected_payload_json: str | None = None,
    open_run: bool = False,
    run_id_out: list[int] | None = None,
    raw_payload_out: list[str | None] | None = None,
) -> tuple[dict, _JobIdentity] | None:
    """Atomically claim ONE due pending job scoped by identity + `run_at <= now`
    (and `INSTANT_LIKE` / `payload_json` when supplied), returning `(payload,
    full_identity)` or `None` if already claimed, cancelled, future-dated, or
    replaced via ID reuse. When `open_run=True`, also inserts `AutomationRun`
    in the same transaction. Rolls back the claim (and run) on post-commit
    `CancelledError` so an interrupted claim never strands `running` rows."""
    now = datetime.utcnow()
    claimed_ident: _JobIdentity | None = None
    claimed_attempts: int | None = None
    claimed_run_id: int | None = None
    commit_reached = False
    try:
        async with get_session() as s:
            is_sq = _is_sqlite_session(s)
            conds = _identity_conds(s, job_id, identity) + [
                ScheduledJob.status == "pending",
                ScheduledJob.run_at <= now,
            ]
            if instant:
                conds.append(_instant_like_cond(ScheduledJob.payload_json, is_sqlite=is_sq))
            if expected_payload_json is not None:
                conds.append(ScheduledJob.payload_json == expected_payload_json)
            cat_ret = (
                _sqlite_created_at_ident(ScheduledJob.created_at)
                if is_sq
                else ScheduledJob.created_at
            )
            if is_sq:
                row = (
                    await s.execute(
                        update(ScheduledJob)
                        .where(*conds)
                        .values(
                            status="running",
                            attempts=func.coalesce(ScheduledJob.attempts, 0) + 1,
                        )
                        .returning(
                            ScheduledJob.account_id,
                            ScheduledJob.kind,
                            func.hex(ScheduledJob.payload_json),
                            func.typeof(ScheduledJob.payload_json),
                            cat_ret,
                            ScheduledJob.attempts,
                        )
                        .execution_options(synchronize_session=False)
                    )
                ).first()
                if row is None:
                    return None
                aid, rkind, pj_hex, pj_type, cat_val, att = row
                pj_str, pj_ok = _decode_sqlite_payload_cell(pj_hex, pj_type)
                raw = pj_str if pj_ok else None
            else:
                row = (
                    await s.execute(
                        update(ScheduledJob)
                        .where(*conds)
                        .values(
                            status="running",
                            attempts=func.coalesce(ScheduledJob.attempts, 0) + 1,
                        )
                        .returning(
                            ScheduledJob.account_id,
                            ScheduledJob.kind,
                            ScheduledJob.payload_json,
                            cat_ret,
                            ScheduledJob.attempts,
                        )
                        .execution_options(synchronize_session=False)
                    )
                ).first()
                if row is None:
                    return None
                aid, rkind, raw, cat_val, att = row
            cat: datetime | None = None if is_sq else cat_val
            cat_raw: str | None = cat_val if is_sq else None
            full_ident = _JobIdentity(
                id=job_id,
                account_id=str(aid),
                kind=canonical_kind(str(rkind)),
                created_at=cat,
                created_at_raw=cat_raw,
                has_created_at=True,
            )
            if open_run:
                run = AutomationRun(
                    account_id=full_ident.account_id,
                    kind=full_ident.kind,
                    status="running",
                    started_at=now,
                )
                s.add(run)
                await s.flush()
                claimed_run_id = run.id
            claimed_ident = full_ident
            claimed_attempts = att
            commit_reached = True
        if run_id_out is not None and claimed_run_id is not None:
            run_id_out.append(claimed_run_id)
        if raw_payload_out is not None:
            raw_payload_out.append(raw)
            try:
                parsed = json.loads(raw or "{}")
            except Exception:
                parsed = {}
            return (parsed if isinstance(parsed, dict) else {}), full_ident
        try:
            parsed_direct = json.loads(raw or "{}")
        except (ValueError, RecursionError):
            parsed_direct = {}
        return (parsed_direct if isinstance(parsed_direct, dict) else {}), full_ident
    except asyncio.CancelledError:
        if commit_reached and claimed_ident is not None:
            async def _undo_instant_claim() -> None:
                try:
                    async with get_session() as s_undo:
                        undo_conds = _identity_conds(s_undo, job_id, claimed_ident) + [
                            ScheduledJob.status.in_(("running", "error")),
                            ScheduledJob.attempts == claimed_attempts,
                        ]
                        if claimed_run_id is not None:
                            run_res = await s_undo.execute(
                                update(AutomationRun)
                                .where(
                                    AutomationRun.id == claimed_run_id,
                                    AutomationRun.account_id == claimed_ident.account_id,
                                    AutomationRun.kind == claimed_ident.kind,
                                    AutomationRun.status == "running",
                                    AutomationRun.started_at == now,
                                )
                                .values(
                                    status="error",
                                    completed_at=datetime.utcnow(),
                                    error_text="cancelled",
                                )
                                .execution_options(synchronize_session=False)
                            )
                            if (run_res.rowcount or 0) == 0:
                                return
                        await s_undo.execute(
                            update(ScheduledJob)
                            .where(*undo_conds)
                            .values(
                                attempts=max(0, (claimed_attempts or 1) - 1),
                                status="pending",
                                last_error="cancelled",
                            )
                            .execution_options(synchronize_session=False)
                        )
                except Exception:
                    log.warning(
                        "claim_job_by_id cancel rollback failed job=%s",
                        job_id, exc_info=True,
                    )
            await _await_bookkeeping(_undo_instant_claim())
        raise


async def _claim_job_by_id(job_id: int) -> dict | None:
    """Claim ONE due pending instant job and return its payload, or None if it
    is no longer pending. The UPDATE is the claim, so two drains cannot both
    win it."""
    claimed = await _claim_job_by_id_meta(job_id, instant=True)
    return None if claimed is None else claimed[0]


async def _due_instant_jobs_with_meta() -> list[tuple[int, str, str, int, _JobIdentity, str]]:
    """(job id, account, kind, fan, identity, raw_payload) for every due instant
    job, oldest first. Quarantine updates for malformed payloads are scoped by
    full identity + exact payload so a concurrent ID reuse can never mark
    another account's valid job as error."""
    async with get_session() as s:
        is_sq = _is_sqlite_session(s)
        cat_col = (
            _sqlite_created_at_ident(ScheduledJob.created_at).label("created_at_sel")
            if is_sq
            else ScheduledJob.created_at.label("created_at_sel")
        )
        where_conds = (
            ScheduledJob.status == "pending",
            ScheduledJob.run_at <= datetime.utcnow(),
            or_(
                _instant_like_cond(ScheduledJob.payload_json, is_sqlite=is_sq),
                and_(
                    ScheduledJob.kind.in_(_NON_INSTANT_KINDS),
                    ScheduledJob.payload_json.is_not(None),
                    (
                        func.instr(ScheduledJob.payload_json, '"instant"') > 0
                        if is_sq
                        else ScheduledJob.payload_json.like('%"instant"%')
                    ),
                ),
            ),
            # run_once would only skip them, and they would hold every slot.
            ScheduledJob.account_id.not_in(
                select(AccountHealth.account_id)
                .where(AccountHealth.session_dead_at.is_not(None))
            ),
        )
        if is_sq:
            raw_rows = (await s.execute(
                select(
                    ScheduledJob.id,
                    ScheduledJob.account_id,
                    ScheduledJob.kind,
                    func.hex(ScheduledJob.payload_json),
                    func.typeof(ScheduledJob.payload_json),
                    cat_col,
                )
                .where(*where_conds)
                .order_by(ScheduledJob.run_at, ScheduledJob.id)
            )).all()
            rows = [
                (jid, aid, kind, pj_hex, pj_type, cat_val)
                for jid, aid, kind, pj_hex, pj_type, cat_val in raw_rows
            ]
        else:
            raw_rows = (await s.execute(
                select(
                    ScheduledJob.id,
                    ScheduledJob.account_id,
                    ScheduledJob.kind,
                    ScheduledJob.payload_json,
                    cat_col,
                )
                .where(*where_conds)
                .order_by(ScheduledJob.run_at, ScheduledJob.id)
            )).all()
            rows = [
                (jid, aid, kind, pj, None, cat_val)
                for jid, aid, kind, pj, cat_val in raw_rows
            ]
    due: list[tuple[int, str, str, int, _JobIdentity, str]] = []
    # bad tuple: (jid, aid, kind, cat, cat_raw, pj_match, pj_hex, pj_type, reason)
    bad: list[tuple[int, str, str, datetime | None, str | None, str | None, str | None, str | None, str]] = []
    for jid, aid, kind, pj_raw, pj_type, cat_val in rows:
        cat: datetime | None = None if is_sq else cat_val
        cat_raw: str | None = cat_val if is_sq else None
        canon_k = canonical_kind(kind)
        if is_sq:
            pj, pj_valid_text = _decode_sqlite_payload_cell(pj_raw, pj_type)
            pj_hex_match: str | None = pj_raw if not pj_valid_text else None
            pj_type_match: str | None = pj_type if not pj_valid_text else None
        else:
            pj = pj_raw if isinstance(pj_raw, str) else None
            pj_valid_text = isinstance(pj_raw, str)
            pj_hex_match = None
            pj_type_match = None

        if not pj_valid_text:
            reason = (
                f"instant lane not permitted for {canon_k}"
                if canon_k in _NON_INSTANT_KINDS
                else "malformed instant job payload"
            )
            bad.append((
                jid, str(aid), str(kind), cat, cat_raw, None,
                pj_hex_match, pj_type_match, reason,
            ))
            continue

        assert pj is not None
        if canon_k in _NON_INSTANT_KINDS:
            looks_instant = _INSTANT_NEEDLE in pj
            if not looks_instant:
                try:
                    looks_instant = is_instant_run(json.loads(pj))
                except Exception:
                    looks_instant = False
            if looks_instant:
                bad.append((
                    jid, str(aid), str(kind), cat, cat_raw, pj, None, None,
                    f"instant lane not permitted for {canon_k}",
                ))
            continue
        fan = fan_of_row(pj)
        if fan is None:
            bad.append((
                jid, str(aid), str(kind), cat, cat_raw, pj, None, None,
                "malformed instant job payload",
            ))
        else:
            ident = _JobIdentity(
                id=jid,
                account_id=str(aid),
                kind=canon_k,
                created_at=cat,
                created_at_raw=cat_raw,
                has_created_at=True,
            )
            due.append((jid, str(aid), canon_k, fan, ident, pj))
    if bad:
        # Out of the lane for good: the ordinary lane skips it too (NOT LIKE).
        log.warning("instant_job_malformed ids=%s", [b[0] for b in bad])
        async with get_session() as s:
            for b_id, b_aid, b_kind, b_cat, b_cat_raw, b_pj, b_hex, b_type, b_reason in bad:
                b_conds = _job_scope_conds(
                    s,
                    b_id,
                    account_id=b_aid,
                    kind=b_kind,
                    created_at=b_cat,
                    created_at_raw=b_cat_raw,
                    match_created_at=True,
                ) + [ScheduledJob.status == "pending"]
                if b_type is not None:
                    b_conds.append(func.typeof(ScheduledJob.payload_json) == b_type)
                    if b_hex is not None:
                        b_conds.append(func.hex(ScheduledJob.payload_json) == b_hex)
                elif b_pj is None:
                    b_conds.append(ScheduledJob.payload_json.is_(None))
                else:
                    b_conds.append(ScheduledJob.payload_json == b_pj)
                await s.execute(
                    update(ScheduledJob)
                    .where(*b_conds)
                    .values(status="error", last_error=b_reason)
                    .execution_options(synchronize_session=False)
                )
    return due


async def _due_instant_jobs() -> list[tuple[int, str, str, int]]:
    """(job id, account, kind, fan) for every due instant job, oldest first."""
    return [(jid, aid, kind, fan) for jid, aid, kind, fan, _, _ in await _due_instant_jobs_with_meta()]


def _identity_conds(s, job_id: int, identity: _JobIdentity | None) -> list[Any]:
    if identity is None:
        return [ScheduledJob.id == job_id]
    return _job_scope_conds(
        s,
        job_id,
        account_id=identity.account_id,
        kind=identity.kind,
        created_at=identity.created_at,
        created_at_raw=identity.created_at_raw,
        match_created_at=identity.has_created_at,
    )


async def _mark_job(
    job_id: int,
    status: str,
    last_error: str | None,
    *,
    session=None,
    identity: _JobIdentity | None = None,
) -> None:
    vals: dict[str, Any] = {"status": status}
    if status == "done" and last_error is None:
        vals["last_error"] = None
    elif last_error is not None:
        vals["last_error"] = last_error[:500]

    async def _apply(s) -> None:
        await s.execute(
            update(ScheduledJob)
            .where(*_identity_conds(s, job_id, identity))
            .values(**vals)
            .execution_options(synchronize_session=False)
        )

    if session is not None:
        await _apply(session)
        return
    async with get_session() as s:
        await _apply(s)


async def _mark_job_if_running(
    job_id: int,
    status: str,
    last_error: str | None,
    *,
    session=None,
    identity: _JobIdentity | None = None,
) -> None:
    """Conditional status update so a late cancel handler cannot downgrade a
    job that a post-cancel cleanup task already committed as `done`."""
    vals: dict[str, Any] = {"status": status}
    if last_error is not None:
        vals["last_error"] = last_error[:500]

    async def _apply(s) -> None:
        await s.execute(
            update(ScheduledJob)
            .where(*_identity_conds(s, job_id, identity), ScheduledJob.status == "running")
            .values(**vals)
            .execution_options(synchronize_session=False)
        )

    if session is not None:
        await _apply(session)
        return
    async with get_session() as s:
        await _apply(s)


async def _requeue_cancelled_job(
    job_id: int, *, session=None, identity: _JobIdentity | None = None,
) -> bool:
    """Requeue a job interrupted by shutdown/cancellation without consuming a
    retry attempt (the work was cancelled, not failed). Idempotent, never
    reopens a job already marked `done`, and returns True iff this call
    transitioned the row from `running`/`error` to `pending`."""
    async def _apply(s) -> bool:
        res = await s.execute(
            update(ScheduledJob)
            .where(
                *_identity_conds(s, job_id, identity),
                ScheduledJob.status.in_(("running", "error")),
            )
            .values(
                attempts=case(
                    (
                        func.coalesce(ScheduledJob.attempts, 1) > 1,
                        func.coalesce(ScheduledJob.attempts, 1) - 1,
                    ),
                    else_=0,
                ),
                status="pending",
                last_error="cancelled",
            )
            .execution_options(synchronize_session=False)
        )
        return (res.rowcount or 0) > 0

    if session is not None:
        return await _apply(session)
    async with get_session() as s:
        return await _apply(s)


async def _mark_job_failure(
    job_id: int, err: str, *, session=None, identity: _JobIdentity | None = None,
) -> None:
    """Park a failed job. Retry (status back to 'pending' with a backoff) while
    attempts remain; otherwise leave it 'error' for inspection."""
    retry_at = datetime.utcnow() + timedelta(seconds=_JOB_RETRY_BACKOFF_S)
    can_retry = func.coalesce(ScheduledJob.attempts, 0) < _MAX_JOB_ATTEMPTS

    async def _apply(s) -> None:
        await s.execute(
            update(ScheduledJob)
            .where(*_identity_conds(s, job_id, identity))
            .values(
                last_error=err[:500],
                status=case((can_retry, "pending"), else_="error"),
                run_at=case((can_retry, retry_at), else_=ScheduledJob.run_at),
            )
            .execution_options(synchronize_session=False)
        )

    if session is not None:
        await _apply(session)
        return
    async with get_session() as s:
        await _apply(s)


async def _has_due_job(account_id: str, kind: str) -> bool:
    now = datetime.utcnow()
    async with get_session() as s:
        is_sq_due = _is_sqlite_session(s)
        row = (await s.execute(
            select(ScheduledJob.id)
            .where(
                ScheduledJob.account_id == str(account_id),
                ScheduledJob.kind.in_(kind_family(kind)),
                ScheduledJob.status == "pending",
                ScheduledJob.run_at <= now,
                _not_instant_like_cond(ScheduledJob.payload_json, is_sqlite=is_sq_due),
            )
            .limit(1)
        )).first()
    return row is not None


async def _due_job_pairs() -> list[tuple[str, str]]:
    """Distinct (account_id, kind) over all pending, due jobs — the supervisor
    spawns one bounded run per pair per tick."""
    now = datetime.utcnow()
    async with get_session() as s:
        is_sq_due = _is_sqlite_session(s)
        rows = (
            await s.execute(
                select(ScheduledJob.account_id, ScheduledJob.kind)
                .where(
                    ScheduledJob.status == "pending",
                    ScheduledJob.run_at <= now,
                    _not_instant_like_cond(ScheduledJob.payload_json, is_sqlite=is_sq_due),
                )
                .group_by(ScheduledJob.account_id, ScheduledJob.kind)
            )
        ).all()
    return [(r[0], r[1]) for r in rows]


def _due_clock_slot(
    now: datetime, times: list, tz_offset_minutes: int, last_job_at: datetime | None
) -> str | None:
    """Clock-time ("cron") trigger: given `times` like ["09:00","20:30"] expressed
    in the user's local zone (`tz_offset_minutes` = minutes to add to UTC for
    local), return the most-recent slot that is DUE — i.e. its target instant
    today has passed AND THIS RULE hasn't already enqueued a job since then — else
    None.

    `now`/`last_job_at` are UTC (datetime.utcnow). `last_job_at` is the rule's OWN
    last job-enqueue time (NOT the last run of the kind): anchoring on the kind's
    last *run* let a one-shot / manual run of the same kind mark today's slot
    "done" and starve the scheduled rule — the same footgun the interval path
    avoids. For each "HH:MM" we build today's local target, convert to UTC
    (target_utc = local - offset), and treat it as due when now ≥ target_utc and
    last_job_at < target_utc."""
    best: tuple[datetime, str] | None = None
    if tz_offset_minutes is None:
        tz_min = 0
    elif isinstance(tz_offset_minutes, bool) or not isinstance(tz_offset_minutes, (int, float)):
        return None
    elif isinstance(tz_offset_minutes, float) and (
        not math.isfinite(tz_offset_minutes) or not tz_offset_minutes.is_integer()
    ):
        return None
    else:
        tz_min = int(tz_offset_minutes)
    try:
        off = timedelta(minutes=tz_min)
    except OverflowError:
        return None
    for raw in times:
        if not isinstance(raw, str) or ":" not in raw:
            continue
        try:
            hh, mm = (int(x) for x in raw.split(":", 1))
        except ValueError:
            continue
        if not (0 <= hh < 24 and 0 <= mm < 60):
            continue
        # today's local target, as a UTC instant
        try:
            local_today = (now + off).replace(hour=hh, minute=mm, second=0, microsecond=0)
            target_utc = local_today - off
        except OverflowError:
            return None
        if now < target_utc:
            continue  # slot hasn't arrived yet today
        if last_job_at is not None and last_job_at >= target_utc:
            continue  # this rule already enqueued a job for this slot
        if best is None or target_utc > best[0]:
            best = (target_utc, raw)
    return None if best is None else best[1]


# Accounts already warned about "quiet hours set, but no clock to evaluate them in".
# The materializer runs every 30s, so this is the difference between one honest
# warning and a log nobody can read. Process-local by design: a restart re-warns,
# which is when someone is looking anyway.
_QUIET_HOURS_NO_CLOCK_WARNED: set[str] = set()

_RULE_ID_CHUNK = 500  # rule ids per IN (...) — well under SQLite's bind limit


class _ParsedRule(NamedTuple):
    """One rule's trigger, validated once so the batch pre-filters and the
    per-rule pass cannot disagree on what counts as set."""
    rule: AutomationRule
    every: int | float | None    # set iff has_interval
    daily_at: list | None        # non-empty clock slots; None when absent/invalid
    tz_off: int
    has_interval: bool
    max_runs: int | None


def _in_quiet_hours(quiet_hours_json: str | None, tz_off_min: int | None,
                    now: datetime) -> bool:
    """Rule-level quiet hours. OPT-IN: a NULL/empty/malformed `quiet_hours_json`
    (every rule's default) returns False → the rule fires 24/7, unchanged. When set
    to `[start, end]` (creator-LOCAL hours, same convention as nudge_online), return
    True when the creator's local hour falls in the band so the materializer holds
    the job until the band ends. `start == end` disables it. The band [start, end)
    wraps midnight when start > end (e.g. [22, 6] = 10pm–6am).

    `tz_off_min` is the creator-local offset in MINUTES, resolved by the ONE clock
    (`rhythm.tz_offset_for`) like every other engine. It used to be the raw
    `utc_offset` COLUMN, read straight out of the row — a second clock, and for any
    account that also had an IANA zone it was a different one: quiet hours held (or
    released) jobs on the legacy number while every message the fan read used the
    zone. Minutes, not hours, so a half-hour zone (Kolkata +5:30) lands on the right
    hour instead of being truncated. None means the account has NO clock, and a
    creator-local band cannot be evaluated without one — so it does not apply, and
    the rule fires 24/7 (the caller warns once). Inventing UTC there is what the
    raw-column read did, and a server clock sold as hers is the bug, not the
    fallback. A `{"start": s, "end": e}` object form is accepted too, for the UI."""
    if not quiet_hours_json:
        return False
    try:
        qh = json.loads(quiet_hours_json)
    except Exception:
        return False
    if isinstance(qh, dict):
        qh = [qh.get("start"), qh.get("end")]
    if not isinstance(qh, (list, tuple)) or len(qh) != 2:
        return False
    try:
        start, end = int(qh[0]), int(qh[1])
    except (TypeError, ValueError):
        return False
    if start == end:                      # disabled (incl. [0, 0])
        return False
    if tz_off_min is None:                # no clock → no local band to be inside
        return False
    hour = ((now.hour * 60 + now.minute + int(tz_off_min)) // 60) % 24
    if start < end:
        return start <= hour < end
    return hour >= start or hour < end     # wraps past midnight


async def _materialize_due_rules() -> int:
    """Turn due `automation_rules` into `scheduled_jobs` rows (the uniform path
    — rules never execute inline, they only enqueue). Conservative: handles a
    `trigger_json` of `{"every_seconds": N}`, enqueues only when the rule's last
    run is older than N AND no pending job for (account, kind) already exists.
    A malformed rule is logged + skipped, never fatal. Returns jobs enqueued."""
    load_automation_plugins()  # runners self-register on import; idempotent
    now = datetime.utcnow()
    enqueued = 0
    offsets: dict[str, int | None] = {}   # account_id → creator-local MINUTES (quiet hours)
    async with get_session() as s:
        rules = (
            await s.execute(
                select(AutomationRule).where(AutomationRule.is_enabled.is_(True))
            )
        ).scalars().all()
        if not rules:
            return 0

        # Pre-filter valid triggers so batched lookups only cover active rules.
        parsed_rules: list[_ParsedRule] = []
        for rule in rules:
            # Unregistered kind: retired rules go inert, UNLESS the module
            # failed to import this process — that stays loud (materialize so
            # run_once writes visible status=error runs every tick).
            if get_automation(rule.kind) is None:
                failed = rule.kind in failed_plugins()
                if (rule.id, rule.kind) not in _UNKNOWN_RULE_WARNED:
                    _UNKNOWN_RULE_WARNED.add((rule.id, rule.kind))
                    if failed:
                        log.error(
                            "automation_rule_kind_import_failed rule_id=%s account=%s"
                            " kind=%s — plugin crashed on import; materializing so"
                            " the error runs stay visible",
                            rule.id, rule.account_id, rule.kind,
                        )
                    else:
                        log.warning(
                            "automation_rule_unknown_kind rule_id=%s account=%s kind=%s"
                            " — rule skipped (no registered runner)",
                            rule.id, rule.account_id, rule.kind,
                        )
                if not failed:
                    continue
            try:
                trigger = json.loads(rule.trigger_json or "{}")
            except Exception:
                log.warning("automation_rule_bad_trigger rule_id=%s", rule.id)
                continue
            every = trigger.get("every_seconds")
            daily_at = trigger.get("daily_at")
            has_interval = isinstance(every, (int, float)) and not isinstance(every, bool) and every > 0
            has_clock = isinstance(daily_at, list) and daily_at
            if not has_interval and not has_clock:
                continue  # neither an interval nor clock trigger — nothing to do
            max_runs = trigger.get("max_runs")
            max_runs_cap = (
                int(max_runs)
                if isinstance(max_runs, (int, float)) and not isinstance(max_runs, bool)
                and max_runs > 0 else None
            )
            parsed_rules.append(_ParsedRule(
                rule,
                every if has_interval else None,
                daily_at if has_clock else None,
                trigger.get("tz_offset_minutes"),
                has_interval,
                max_runs_cap,
            ))

        if not parsed_rules:
            return 0

        # Batch 1: all (account_id, canonical_kind) pairs that already have a DUE
        # pending/running non-instant job (1 query instead of 1 per rule).
        # Only run_at <= now counts so a future one-shot (e.g. auto_stories'
        # delete-later cleanup) never starves a recurring rule; instant jobs are
        # excluded because a single-fan instant reply is not the account sweep;
        # canonical_kind folds pre-0062 legacy rows onto the live kind name.
        is_sq_mat = _is_sqlite_session(s)
        active_due_pairs: set[tuple[str, str]] = {
            (aid, canonical_kind(k))
            for aid, k in (
                await s.execute(
                    select(ScheduledJob.account_id, ScheduledJob.kind)
                    .where(
                        ScheduledJob.status.in_(("pending", "running")),
                        ScheduledJob.run_at <= now,
                        _not_instant_like_cond(ScheduledJob.payload_json, is_sqlite=is_sq_mat),
                    )
                    .distinct()
                )
            ).all()
        }

        eligible_rules = [
            p for p in parsed_rules
            if (p.rule.account_id, canonical_kind(p.rule.kind)) not in active_due_pairs
        ]
        if not eligible_rules:
            return 0

        # Batch 2: cadence anchor for BOTH interval and clock triggers — last
        # time THIS rule enqueued a job (rule_id), NOT the kind's last run (so
        # unrelated one-shots of the same kind cannot reset a rule's clock).
        # Correlated scalar subquery per rule id hits the rule_id index instead
        # of GROUP BY scanning all historical jobs.
        rule_ids = [p.rule.id for p in eligible_rules]
        last_job_by_rule: dict[int, datetime | None] = {}
        if _is_sqlite_session(s):
            last_job_by_rule = await _sqlite_last_jobs_by_rule(s, eligible_rules, now)
        else:
            subq = (
                select(func.max(ScheduledJob.created_at))
                .where(ScheduledJob.rule_id == AutomationRule.id)
                .correlate(AutomationRule)
                .scalar_subquery()
            )
            for i in range(0, len(rule_ids), _RULE_ID_CHUNK):
                chunk = rule_ids[i:i + _RULE_ID_CHUNK]
                for rid, max_ts in (
                    await s.execute(
                        select(AutomationRule.id, subq)
                        .where(AutomationRule.id.in_(chunk))
                    )
                ).all():
                    last_job_by_rule[rid] = max_ts

        # Batch 3 (lazy): run counts only when at least one eligible rule sets max_runs.
        max_runs_rules = [p.rule for p in eligible_rules if p.max_runs is not None]
        run_counts: dict[tuple[str, str], int] = {}
        if max_runs_rules:
            max_runs_accounts = {r.account_id for r in max_runs_rules}
            max_runs_kinds = {k for r in max_runs_rules for k in kind_family(r.kind)}
            for aid, k, cnt in (
                await s.execute(
                    select(AutomationRun.account_id, AutomationRun.kind, func.count())
                    .where(
                        AutomationRun.account_id.in_(list(max_runs_accounts)),
                        AutomationRun.kind.in_(list(max_runs_kinds)),
                    )
                    .group_by(AutomationRun.account_id, AutomationRun.kind)
                )
            ).all():
                key = (aid, canonical_kind(k))
                run_counts[key] = run_counts.get(key, 0) + int(cnt)

        # Batch 4 (lazy): creator clocks only for accounts with quiet_hours_json.
        # Resolved through the ONE clock resolver (`rhythm.tz_offset_for`) using
        # both timezone and utc_offset so IANA-only accounts still get their band
        # and no-clock accounts never fall back to the server's clock.
        quiet_accounts = {p.rule.account_id for p in eligible_rules if p.rule.quiet_hours_json}
        if quiet_accounts:
            clock_rows = (
                await s.execute(
                    select(AccountAiConfig.account_id, AccountAiConfig.utc_offset,
                           AccountAiConfig.timezone)
                    .where(AccountAiConfig.account_id.in_(list(quiet_accounts)))
                )
            ).all()
            clock_map = {aid: (off, tz) for aid, off, tz in clock_rows}
            for acct in quiet_accounts:
                acct_off, acct_tz = clock_map.get(acct, (None, None))
                offsets[acct] = rhythm.tz_offset_for(acct_tz, acct_off, now)

        from automations import _reply_owner

        owner_accounts = {
            p.rule.account_id for p in eligible_rules
            if canonical_kind(p.rule.kind) in _reply_owner.OWNED_CHAT_KINDS
        }
        owner_map: dict[str, tuple[str | None, int]] = {}
        if owner_accounts:
            owner_rows = (
                await s.execute(
                    select(
                        AccountAiConfig.account_id,
                        AccountAiConfig.reply_owner,
                        AccountAiConfig.reply_epoch,
                    ).where(AccountAiConfig.account_id.in_(list(owner_accounts)))
                )
            ).all()
            for aid_o, raw_o, ep_o in owner_rows:
                owner_map[str(aid_o)] = (
                    _reply_owner.norm_reply_owner(raw_o),
                    int(ep_o or 0),
                )

        deferred_sl_by_acct: dict[str, list[int]] = {}
        min_sl_every: float | None = None
        for p in eligible_rules:
            rule = p.rule
            canon_k = canonical_kind(rule.kind)

            if canon_k in _reply_owner.OWNED_CHAT_KINDS:
                mode_o, epoch_o = owner_map.get(str(rule.account_id), (None, 0))
                ok_o, _ep, _why = _reply_owner.decide_account_allows(mode_o, epoch_o, canon_k)
                if not ok_o:
                    continue

            if (rule.account_id, canon_k) in active_due_pairs:
                continue

            last_rule_job_at = last_job_by_rule.get(rule.id)

            # ── run-limit ("how many times to run") ──────────────────────
            if p.max_runs is not None:
                run_count = run_counts.get((rule.account_id, canon_k), 0)
                if run_count >= p.max_runs:
                    rule.is_enabled = False
                    log.info("automation_rule_run_limit_reached rule_id=%s runs=%s/%s",
                             rule.id, run_count, p.max_runs)
                    continue

            # ── due? interval vs. clock-time ─────────────────────────────
            if p.has_interval:
                if last_rule_job_at is not None and (now - last_rule_job_at).total_seconds() < p.every:
                    continue
            else:  # has_clock — fire once per configured "HH:MM" slot per day
                slot = _due_clock_slot(now, p.daily_at, p.tz_off, last_rule_job_at)
                if slot is None:
                    continue

            # ── quiet hours (opt-in; default off) ────────────────────────
            if rule.quiet_hours_json:
                acct = rule.account_id
                if offsets.get(acct) is None and acct not in _QUIET_HOURS_NO_CLOCK_WARNED:
                    _QUIET_HOURS_NO_CLOCK_WARNED.add(acct)
                    log.warning("automation_rule_quiet_hours_no_clock rule_id=%s "
                                "account=%s kind=%s — no clock on the account, so the "
                                "band cannot apply and this rule fires 24/7. Set it in "
                                "the Brain (Creator clock).", rule.id, acct, rule.kind)
                if _in_quiet_hours(rule.quiet_hours_json, offsets.get(acct), now):
                    log.info("automation_rule_quiet_hours rule_id=%s account=%s kind=%s",
                             rule.id, acct, rule.kind)
                    continue

            if canon_k == "auto_follow":
                import smart_list_service as _sls
                try:
                    if not isinstance(rule.steps_json, str) or not rule.steps_json.strip():
                        raise ValueError("rule steps_json is empty or missing")
                    raw_steps = json.loads(rule.steps_json)
                    _sls.validate_auto_follow_targets(raw_steps)
                except (TypeError, ValueError, _sls.SmartListRuleError) as exc:
                    log.warning(
                        "automation_rule_invalid_targets rule_id=%s account=%s (%s) — skipping materialization",
                        rule.id, rule.account_id, exc,
                    )
                    continue

            if canon_k == "smart_list_sync":
                deferred_sl_by_acct.setdefault(str(rule.account_id), []).append(rule.id)
                if p.has_interval and p.every is not None:
                    ev = float(p.every)
                    min_sl_every = ev if min_sl_every is None else min(min_sl_every, ev)
                active_due_pairs.add((rule.account_id, canon_k))
                continue

            raw_steps = rule.steps_json or "{}"
            if canon_k in _reply_owner.OWNED_CHAT_KINDS:
                mode_o, epoch_o = owner_map.get(str(rule.account_id), (None, 0))
                if mode_o is not None or epoch_o > 0 or canon_k == _reply_owner.SCRIPT_CHAT_KIND:
                    try:
                        parsed_steps = json.loads(raw_steps)
                    except Exception:
                        parsed_steps = None
                    # Malformed steps stay as they are: `_parse_claimed_payload`
                    # fails that job loudly instead of running an empty payload.
                    if isinstance(parsed_steps, dict):
                        parsed_steps.setdefault("_reply_epoch", epoch_o)
                        parsed_steps.setdefault("_reply_owner", mode_o)
                        raw_steps = json.dumps(parsed_steps, default=str)

            s.add(
                ScheduledJob(
                    account_id=rule.account_id,
                    kind=canon_k,
                    payload_json=raw_steps,
                    run_at=now,
                    status="pending",
                    rule_id=rule.id,
                )
            )
            active_due_pairs.add((rule.account_id, canon_k))
            enqueued += 1

    if deferred_sl_by_acct:
        import of_list_ownership as _ownership

        sorted_aids = sorted(deferred_sl_by_acct)
        all_rids = [rid for aid_k in sorted_aids for rid in deferred_sl_by_acct[aid_k]]
        async with contextlib.AsyncExitStack() as lock_stack:
            for aid_sl in sorted_aids:
                await lock_stack.enter_async_context(
                    _ownership.account_lifecycle_lock(aid_sl)
                )
            async with get_session() as s_sl:
                await _ownership.lock_accounts_of_lists(
                    s_sl, sorted_aids, sqlite_write_lock=True,
                )
                now_sl = datetime.utcnow()
                is_sq_sl = _is_sqlite_session(s_sl)
                recent_pad = min(5.0, (min_sl_every / 2.0) if min_sl_every else 5.0)
                recent_floor = now - timedelta(seconds=recent_pad)
                recent_ceil = now_sl + timedelta(seconds=60)
                has_active_sq = (
                    select(ScheduledJob.id)
                    .where(
                        ScheduledJob.account_id == AutomationRule.account_id,
                        ScheduledJob.kind.in_(kind_family("smart_list_sync")),
                        ScheduledJob.status.in_(("pending", "running")),
                        ScheduledJob.run_at <= now_sl,
                        _not_instant_like_cond(ScheduledJob.payload_json, is_sqlite=is_sq_sl),
                    )
                    .exists()
                )
                has_recent_sq = (
                    select(ScheduledJob.id)
                    .where(
                        ScheduledJob.rule_id == AutomationRule.id,
                        ScheduledJob.created_at >= recent_floor,
                        ScheduledJob.created_at <= recent_ceil,
                    )
                    .exists()
                )
                fresh_rules: list[AutomationRule] = []
                for idx_c in range(0, len(all_rids), _RULE_ID_CHUNK):
                    chunk_rids = all_rids[idx_c:idx_c + _RULE_ID_CHUNK]
                    fresh_rules.extend(
                        (
                            await s_sl.execute(
                                select(AutomationRule)
                                .where(
                                    AutomationRule.id.in_(chunk_rids),
                                    AutomationRule.is_enabled.is_(True),
                                    ~has_active_sq,
                                    ~has_recent_sq,
                                )
                            )
                        ).scalars().all()
                    )
                seen_accts: set[str] = set()
                for fresh_rule in fresh_rules:
                    aid_r = str(fresh_rule.account_id)
                    if aid_r in seen_accts or canonical_kind(fresh_rule.kind) != "smart_list_sync":
                        continue
                    s_sl.add(
                        ScheduledJob(
                            account_id=aid_r,
                            kind="smart_list_sync",
                            payload_json=fresh_rule.steps_json or "{}",
                            run_at=now_sl,
                            status="pending",
                            rule_id=fresh_rule.id,
                        )
                    )
                    seen_accts.add(aid_r)
                    enqueued += 1
                if seen_accts:
                    await s_sl.flush()
    if enqueued:
        log.info("automation_rules_materialized count=%d", enqueued)
    return enqueued


# ── Automation 01: scrape_chats (the reference) ──────────────────────
#
# Spec: one_section_of_automations/01_scrape_chats.md + its network-rewrite
# mapping (DOM → signed OF REST). DOM scraping is GONE — we page
# `GET /api2/v2/chats/{id}/messages` via of_client and write
# messages/chats/fans + scrape_history. Fast-skip is by `scrape_history`
# last_message_id (OF ids are monotonic), stronger than the legacy text snapshot.


def _make_client(account_id: str) -> OFClient:
    """Client construction seam for the automation lane. Tests override this to
    inject a fake (no network, no session files). Kept tiny so the override
    surface is one name.

    Clients are pinned per account — see service/client_pool.py for why (an
    OFClient per call was an fd per call, and it took the relay to EMFILE).

    Platform branch: mirrors server._load_client. A Fansly account gets the
    OF-shaped shim; without this the executor built an OFClient for an account
    that has no OF session, so every automation on a Fansly account — including
    the `scheduled_send` that fires a chatter's deferred DM — died on
    FileNotFoundError, retried, and left the ghost bubble reading "sending now…"
    forever. The two lanes must resolve a client the same way or the HTTP routes
    work while the executor silently does not."""
    if account_registry.get_platform(account_id) == "fansly":
        import fansly_backend
        return fansly_backend.get_client(account_id)
    return client_pool.get(account_id)


_SCRAPE_UPSERT_CHUNK = 100
_UNSET: Any = object()


def _build_message_row(
    account_id: str,
    fan_id: int,
    own_user_id: str,
    m: dict,
    *,
    mid: int | None = None,
    from_user: dict | None = None,
    is_out: bool | None = None,
    at: Any = _UNSET,
) -> dict[str, Any] | None:
    if mid is None:
        raw_mid = m.get("id")
        if raw_mid is None:
            return None
        mid = int(raw_mid)
    if from_user is None:
        from_user = m.get("fromUser") or {}
    if is_out is None:
        is_out = str(from_user.get("id")) == str(own_user_id)
    if at is _UNSET:
        at = _parse_iso(m.get("createdAt"))
    price_cents = _to_cents(m.get("price"))
    media_ids = _media_ids(m.get("media"))
    is_paid = m.get("isOpened") if price_cents > 0 else None  # NULL = free message
    return dict(
        account_id=str(account_id),
        fan_id=int(fan_id),
        message_id=mid,
        direction="out" if is_out else "in",
        sender_name=(from_user.get("name") or from_user.get("username") or "")[:255],
        body=m.get("text") or "",
        media_ids=json.dumps(media_ids),
        media_count=int(m.get("mediaCount") or 0),
        price_cents=price_cents,
        is_paid=is_paid,
        is_tip=bool(m.get("isTip")),
        purchased_at=_parse_iso(m.get("openedAt")) if is_paid else None,
        is_unsent=bool(m.get("isUnsent")),
        raw_json=dump_capped(m),
        created_at=at or datetime.utcnow(),
    )


def _prepare_scrape_batch(
    account_id: str,
    fan_id: int,
    own_user_id: str,
    collected: list[dict],
    last_seen_id: int | None,
) -> tuple[list[int], int, datetime | None, str | None, datetime | None, datetime | None, list[dict[str, Any]]]:
    """Single-pass parse + JSON serialization for a scraped chat, run off the
    event loop for large batches so background scrapes never stall human sends."""
    ids: list[int] = []
    newest_id = last_seen_id or 0
    newest_at: datetime | None = None
    newest_text: str | None = None
    last_in_at: datetime | None = None
    last_out_at: datetime | None = None
    deduped_rows: dict[int, dict[str, Any]] = {}
    own_str = str(own_user_id)
    acct_str = str(account_id)
    fan_int = int(fan_id)

    for m in collected:
        raw_mid = m.get("id")
        if raw_mid is None:
            continue
        mid = int(raw_mid)
        ids.append(mid)
        from_user = m.get("fromUser") or {}
        is_out = str(from_user.get("id")) == own_str
        at = _parse_iso(m.get("createdAt"))
        if mid > newest_id:
            newest_id = mid
            newest_at = at
            newest_text = _strip_html(m.get("text") or "")[:200]
        if at is not None:
            if is_out:
                last_out_at = at if last_out_at is None else max(last_out_at, at)
            else:
                last_in_at = at if last_in_at is None else max(last_in_at, at)

        row = _build_message_row(
            acct_str, fan_int, own_str, m,
            mid=mid, from_user=from_user, is_out=is_out, at=at,
        )
        if row is not None:
            deduped_rows[mid] = row
    return ids, newest_id, newest_at, newest_text, last_in_at, last_out_at, list(deduped_rows.values())


async def _upsert_messages_bulk(s, rows: list[dict[str, Any]]) -> None:
    for i in range(0, len(rows), _SCRAPE_UPSERT_CHUNK):
        chunk = rows[i:i + _SCRAPE_UPSERT_CHUNK]
        ins = sqlite_insert(Message).values(chunk)
        stmt = ins.on_conflict_do_update(
            index_elements=["account_id", "fan_id", "message_id"],
            set_={
                "body": ins.excluded.body,
                # True never reverts — see is_paid_ratchet.
                "is_paid": is_paid_ratchet(ins.excluded.is_paid),
                "is_tip": ins.excluded.is_tip,
                "is_unsent": ins.excluded.is_unsent,
                "media_count": ins.excluded.media_count,
                "raw_json": ins.excluded.raw_json,
            },
        )
        await s.execute(stmt)


async def _upsert_message(
    s, account_id: str, fan_id: int, own_user_id: str, m: dict
) -> None:
    """Upsert one OF message row. Unlike the WS transcoder (which defers
    OUTBOUND to send-time because the event lacks a recipient), the scrape knows
    the chat partner — fan_id is the chat id — so it persists BOTH directions.
    Direction is 'out' when the sender is us, else 'in'. Idempotent via the
    composite PK; on conflict we refresh the fields OF can flip after the fact
    (body edits, is_paid after unlock)."""
    row = _build_message_row(account_id, fan_id, own_user_id, m)
    if row is not None:
        await _upsert_messages_bulk(s, [row])


async def _upsert_fan_identity(
    s,
    account_id: str,
    fan_id: int,
    own_user_id: str,
    with_user: dict | None,
    collected: list[dict],
    *,
    last_in_at: datetime | None,
    last_out_at: datetime | None,
    is_muted: bool | None = None,
    snapshot_at: datetime | None = None,
) -> None:
    """Ensure the fans row exists + carry identity (username/name/avatar). Prefer
    the chat's `withUser`; else lift it from the newest INBOUND message's
    fromUser (outbound fromUser is us). AI-extracted facts are never touched
    here — only identity + last-message timestamps.

    `is_muted` is the chat-level `isMutedNotifications` (None = unknown, leave the
    column alone). When it flips we reconcile the durable 'muted_creator' skip so
    muting a peer-creator's chat silences every automation (and un-muting frees
    them) — see _common.should_skip_muted_creator. `snapshot_at` is when the chat
    list carrying `is_muted` was fetched (None = just now)."""
    reading: str | None = None
    if is_muted is not None:
        # An operator (un)mute done directly on OF is the same transition as the UI
        # toggle; without it the next inbound re-mutes him (or never mutes again).
        from automations._common import of_mute_reading
        prior = (await s.execute(
            select(Fan.is_muted, Fan.source, Fan.creator_check_status, Fan.creator_check_at).where(
                Fan.account_id == str(account_id), Fan.fan_id == int(fan_id))
        )).first()
        reading = None if prior is None else of_mute_reading(
            chat_muted=is_muted, db_is_muted=prior[0], source=prior[1], status=prior[2],
            check_at=prior[3], snapshot_at=snapshot_at)
        if reading == "stale":
            is_muted = None
    info: dict = {}
    if with_user and with_user.get("id"):
        info = with_user
    else:
        for m in collected:
            fu = m.get("fromUser") or {}
            if fu.get("id") and str(fu.get("id")) != str(own_user_id):
                info = fu
                break

    insert_extra: dict[str, Any] = {}
    if last_in_at is not None:
        insert_extra["last_message_received_at"] = last_in_at
    if last_out_at is not None:
        insert_extra["last_message_sent_at"] = last_out_at

    update_set: dict[str, Any] = {"updated_at": datetime.utcnow()}
    for col, val in (
        ("of_username", info.get("username")),
        ("of_display_name", info.get("name")),
        ("avatar_url", info.get("avatar")),
    ):
        if val is not None:
            update_set[col] = val
    if last_in_at is not None:
        update_set["last_message_received_at"] = last_in_at
    if last_out_at is not None:
        update_set["last_message_sent_at"] = last_out_at
    if is_muted is not None:
        insert_extra["is_muted"] = bool(is_muted)
        update_set["is_muted"] = bool(is_muted)
    # Self-heal a weak/unknown source when the chat's withUser carries OF's
    # subscribedOn/subscribedBy — upgrade-only (never downgrades a known
    # classification). The reconciliation below re-reads source, so a muted
    # creator classified for the first time here is auto-restricted same-tick.
    from automations._common import source_self_heal_set
    update_set.update(source_self_heal_set(
        info.get("subscribedOn"), info.get("subscribedBy")))
    stmt = (
        sqlite_insert(Fan)
        .values(
            account_id=str(account_id),
            fan_id=int(fan_id),
            of_username=info.get("username"),
            of_display_name=info.get("name"),
            avatar_url=info.get("avatar"),
            source=(
                "fan" if info.get("subscribedOn") else
                "creator_we_follow" if info.get("subscribedBy") else
                "onlyfans"
            ),
            **insert_extra,
        )
        .on_conflict_do_update(
            index_elements=["account_id", "fan_id"],
            set_=update_set,
        )
    )
    await s.execute(stmt)

    # Reconcile the durable 'muted_creator' skip as the OF mute state flips. Read
    # the PERSISTED source (list_chats strips subscribedBy via skip_users=all, so
    # the live `info` can't classify a creator) — same source the runtime guard
    # reads. Done on THIS session so it commits atomically with the scrape.
    if reading in ("unmute", "remute"):
        from automations._common import apply_mute_transition
        await apply_mute_transition(s, account_id, fan_id, muted=reading == "remute")
    elif is_muted is not None:
        from automations._common import is_muted_creator, reconcile_muted_creator_skip
        row_meta = (await s.execute(
            select(Fan.source, Fan.creator_check_status).where(
                Fan.account_id == str(account_id), Fan.fan_id == int(fan_id))
        )).first()
        source = row_meta[0] if row_meta else None
        check_status = row_meta[1] if row_meta else None
        want = is_muted_creator(is_muted, source, check_status)
        if want or not is_muted:
            await reconcile_muted_creator_skip(s, account_id, fan_id, want)


async def _upsert_chat_and_history(
    s,
    account_id: str,
    fan_id: int,
    *,
    newest_id: int | None,
    newest_text: str | None,
    newest_at: datetime | None,
) -> None:
    """Advance the inbox chat preview + the scrape_history fast-skip cursor —
    both MONOTONICALLY, so backfilling old history can't clobber a newer preview
    a WS event already wrote (guarded by a WHERE on the conflict update)."""
    if newest_id:
        chat_stmt = (
            sqlite_insert(Chat)
            .values(
                account_id=str(account_id),
                fan_id=int(fan_id),
                last_message_id=newest_id,
                last_message_at=newest_at,
                last_message_preview=newest_text,
            )
            .on_conflict_do_update(
                index_elements=["account_id", "fan_id"],
                set_={
                    "last_message_id": newest_id,
                    "last_message_at": newest_at,
                    "last_message_preview": newest_text,
                },
                where=(
                    (Chat.last_message_id.is_(None))
                    | (Chat.last_message_id < newest_id)
                ),
            )
        )
        await s.execute(chat_stmt)

    hist_stmt = (
        sqlite_insert(ScrapeHistory)
        .values(
            account_id=str(account_id),
            fan_id=int(fan_id),
            last_message_id=newest_id,
            last_message_text=newest_text,
            last_scrape_at=datetime.utcnow(),
        )
        .on_conflict_do_update(
            index_elements=["account_id", "fan_id"],
            set_={
                "last_message_id": newest_id,
                "last_message_text": newest_text,
                "last_scrape_at": datetime.utcnow(),
            },
        )
    )
    await s.execute(hist_stmt)


async def _fetch_recent_end(
    client: OFClient, chat_id: int, *,
    last_seen_id: int | None, page_size: int, cap: int, max_pages: int,
) -> tuple[list[dict], bool]:
    """The newest-end catch-up: page `order=desc` with the `id` older-cursor,
    looping on `hasMore`. Stops at `last_seen_id` (fast skip), once `cap`
    messages are collected, or when OF runs out. Returns (messages,
    long_convo) where `long_convo` is whether page 1 reported more history
    behind it — the spec's cheap "is this a long convo" probe (no messagesCount
    exists). Never assumes the page size equals `limit`."""
    collected: list[dict] = []
    cursor: int | None = None
    pages = 0
    long_convo = False
    while pages < max_pages and len(collected) < cap:
        # Sync curl_cffi call → off-thread so the event loop never blocks
        # (same idiom as transaction_ingest's `await asyncio.to_thread`).
        resp = await asyncio.to_thread(
            client.get_messages, chat_id,
            limit=page_size, order="desc", before_id=cursor,
        )
        rows = resp.get("list") or []
        if not rows:
            break
        has_more = bool(resp.get("hasMore"))
        if pages == 0:
            long_convo = has_more  # detect "long" via hasMore on page 1
        pages += 1
        stop = False
        for m in rows:
            mid = m.get("id")
            if mid is None:
                continue
            if last_seen_id is not None and int(mid) <= int(last_seen_id):
                stop = True
                break
            collected.append(m)
            if len(collected) >= cap:
                break
        if stop or not has_more:
            break
        cursor = rows[-1].get("id")
        if cursor is None:
            break
        await asyncio.sleep(_PAGE_SLEEP_S)
    return collected, long_convo


async def _fetch_oldest_end(
    client: OFClient, chat_id: int, *,
    page_size: int, cap: int, max_pages: int,
) -> list[dict]:
    """The convo START: page `order=asc` from `offset=0` FORWARD. OF honors asc
    paging and returns the true first messages, but ignores `limit` (returns
    fewer), so loop bumping `offset` by the rows actually received until `cap`
    is met or `hasMore` is False. Bounded by `cap` so we grab "how it started",
    never the whole convo."""
    collected: list[dict] = []
    offset = 0
    pages = 0
    while pages < max_pages and len(collected) < cap:
        resp = await asyncio.to_thread(
            client.get_messages, chat_id,
            limit=page_size, order="asc", offset=offset,
        )
        rows = resp.get("list") or []
        if not rows:
            break
        pages += 1
        for m in rows:
            if m.get("id") is None:
                continue
            collected.append(m)
            if len(collected) >= cap:
                break
        if not resp.get("hasMore"):
            break
        offset += len(rows)  # NEVER assume len(rows) == page_size
        await asyncio.sleep(_PAGE_SLEEP_S)
    return collected


async def _stamp_scrape_history(account_id: str, fan_id: int) -> None:
    """Record "we scraped this fan at T" even when the scrape yielded NOTHING —
    an empty chat, a full fast-skip, or a chat that's GONE on OF (404 from a
    deleted/deactivated fan). gen_info's autoscrape re-enqueue gate is exactly
    `ScrapeHistory.last_scrape_at` vs `_SCRAPE_REFRESH_AGE`; without this stamp a
    dead/empty-chat fan was re-deferred and re-scraped every gen_info pass forever
    (the 2026-07-04 storm: ~24 dead fans × 12 404s/hour, every day). The upsert
    leaves last_message_id/text alone so the fast-skip cursor survives."""
    now = datetime.utcnow()
    async with get_session() as s:
        await s.execute(
            sqlite_insert(ScrapeHistory)
            .values(account_id=str(account_id), fan_id=int(fan_id), last_scrape_at=now)
            .on_conflict_do_update(
                index_elements=["account_id", "fan_id"],
                set_={"last_scrape_at": now},
            )
        )


async def _scrape_one_chat(
    account_id: str,
    own_user_id: str,
    client: OFClient,
    chat_id: int,
    with_user: dict | None,
    *,
    page_size: int,
    max_pages: int,
    recent_cap: int = _SCRAPE_RECENT_CAP,
    oldest_cap: int = _SCRAPE_OLDEST_CAP,
    is_muted: bool | None = None,
    snapshot_at: datetime | None = None,
) -> tuple[int, int]:
    """Page one chat and write everything in ONE fresh AsyncSession.

    Recent end always: a bounded newest-first catch-up that stops at the
    last-seen message id (fast skip). On the FIRST scrape of a LONG convo (page
    1 still had history behind it), ALSO grab the convo START via asc/offset so
    the AI gets "how it started" + "where it is now" — the bounded middle is
    intentionally skipped. Capped at ~recent_cap + oldest_cap messages/fan, so a
    long history persists oldest+newest, never thousands. Returns
    (rows_inserted, rows_seen)."""
    fan_id = int(chat_id)

    async with get_session() as s:
        hist = await s.get(ScrapeHistory, (account_id, fan_id))
        last_seen_id = hist.last_message_id if hist else None

    first_scrape = last_seen_id is None
    collected, long_convo = await _fetch_recent_end(
        client, chat_id,
        last_seen_id=last_seen_id, page_size=page_size,
        cap=recent_cap, max_pages=max_pages,
    )

    # Both-ends pull, ONCE: only on the first scrape of a long convo. Later
    # cycles fast-skip the recent end and leave the already-captured start alone.
    if first_scrape and long_convo:
        await asyncio.sleep(_PAGE_SLEEP_S)
        oldest = await _fetch_oldest_end(
            client, chat_id,
            page_size=page_size, cap=oldest_cap, max_pages=max_pages,
        )
        # The two ends can overlap on a medium convo — dedup by id.
        seen_ids = {int(m["id"]) for m in collected if m.get("id") is not None}
        for m in oldest:
            mid = m.get("id")
            if mid is not None and int(mid) not in seen_ids:
                seen_ids.add(int(mid))
                collected.append(m)

    if not collected:
        # Empty chat or complete fast-skip — still a successful "we looked at OF
        # at T" observation. Stamping keeps gen_info's autoscrape from re-deferring
        # this fan on every pass (see _stamp_scrape_history).
        await _stamp_scrape_history(account_id, fan_id)
        return (0, 0)

    if len(collected) >= 30:
        (
            ids, newest_id, newest_at, newest_text, last_in_at, last_out_at, prepared_rows
        ) = await asyncio.to_thread(
            _prepare_scrape_batch, account_id, fan_id, own_user_id, collected, last_seen_id
        )
    else:
        (
            ids, newest_id, newest_at, newest_text, last_in_at, last_out_at, prepared_rows
        ) = _prepare_scrape_batch(account_id, fan_id, own_user_id, collected, last_seen_id)

    async with get_session() as s:
        existing = set()
        if ids:
            res = await s.execute(
                select(Message.message_id).where(
                    Message.account_id == account_id,
                    Message.fan_id == fan_id,
                    Message.message_id.in_(ids),
                )
            )
            existing = {r[0] for r in res}
        inserted = sum(1 for i in ids if i not in existing)

        await _upsert_fan_identity(
            s, account_id, fan_id, own_user_id, with_user, collected,
            last_in_at=last_in_at, last_out_at=last_out_at,
            is_muted=is_muted, snapshot_at=snapshot_at,
        )
        await _upsert_messages_bulk(s, prepared_rows)
        # The scrape is where an un-echoed optimistic send (ppv_send, list/online
        # audiences) finally meets OF's real row — fold the stubs in now, or the
        # thread keeps BOTH rows forever and the real one reads as a human send.
        # Once per thread, after the rows land: the pairing key is body-within-
        # thread, so it was never per-message work.
        from attribution import adopt_thread_placeholders  # local: circular import
        await adopt_thread_placeholders(s, account_id=str(account_id),
                                        fan_id=int(fan_id))
        await _upsert_chat_and_history(
            s, account_id, fan_id,
            newest_id=newest_id, newest_text=newest_text, newest_at=newest_at,
        )

    return (inserted, len(collected))


@register("scrape_chats")
async def _automation_scrape_chats(
    account_id: str, payload: dict, *, run_id: int
) -> dict:
    """Reference automation. Targets come from the job payload
    (`chat_ids`/`fan_ids`) or, when absent, a sweep of the most-recent chats
    (`limit`). Each chat is scraped into its own session; one slow/broken chat
    is logged and skipped, never failing the whole run."""
    client = await asyncio.to_thread(_make_client, account_id)
    own_user_id = client.user_id

    page_size = int(payload.get("page_size") or _SCRAPE_PAGE_SIZE)
    max_pages = int(payload.get("max_pages") or _SCRAPE_MAX_PAGES)
    recent_cap = int(payload.get("recent_cap") or _SCRAPE_RECENT_CAP)
    oldest_cap = int(payload.get("oldest_cap") or _SCRAPE_OLDEST_CAP)

    explicit = payload.get("chat_ids") or payload.get("fan_ids")
    # (chat_id, withUser, is_muted, snapshot_at) — is_muted is the chat-level
    # `isMutedNotifications` (creator-side mute). None when unknown (explicit-id
    # scrapes don't list the chat object) → identity upsert leaves is_muted alone.
    # snapshot_at = when that list page was fetched (a mute may land after it).
    targets: list[tuple[int, dict | None, bool | None, datetime | None]] = []
    if explicit:
        targets = [(int(c), None, None, None) for c in explicit]
    else:
        # OF's /chats returns ~10 per page regardless of `limit`, so PAGINATE by
        # offset until we've collected `limit` chats or OF runs dry — a single call
        # would only ever cover the first 10 sidebar chats (the bug that left most
        # fans un-scraped). `_SCRAPE_CHAT_LIMIT` bounds the sweep; a page cap guards
        # against a misbehaving hasMore.
        limit = int(payload.get("limit") or _SCRAPE_CHAT_LIMIT)
        seen_chat_ids: set[int] = set()
        offset = 0
        for _ in range(_SCRAPE_MAX_PAGES):
            if len(targets) >= limit:
                break
            page_at = datetime.utcnow()
            page = await asyncio.to_thread(
                client.list_chats, limit=_SCRAPE_PAGE_SIZE, offset=offset,
                order="recent",
                # skip_users=None → full withUser incl. subscribedOn/subscribedBy
                # so _upsert_fan_identity can classify (and self-heal) the source.
                skip_users=None,
            )
            rows = page.get("list") or []
            if not rows:
                break
            for ch in rows:
                wu = ch.get("withUser") or {}
                cid = wu.get("id") or ch.get("id")
                if cid is None or int(cid) in seen_chat_ids:
                    continue
                seen_chat_ids.add(int(cid))
                # `isMutedNotifications` lives on the top-level chat object (NOT
                # on withUser — confirmed live); a missing key is unknown, not False.
                muted = ch.get("isMutedNotifications")
                targets.append((int(cid), wu, None if muted is None else bool(muted), page_at))
            offset += len(rows)
            if page.get("hasMore") is False:
                break
        targets = targets[:limit]

    chats_scanned = 0
    chats_failed = 0
    messages_inserted = 0
    messages_seen = 0
    for chat_id, with_user, is_muted, snapshot_at in targets:
        try:
            ins, seen = await _scrape_one_chat(
                account_id, own_user_id, client, chat_id, with_user,
                page_size=page_size, max_pages=max_pages,
                recent_cap=recent_cap, oldest_cap=oldest_cap,
                is_muted=is_muted, snapshot_at=snapshot_at,
            )
            messages_inserted += ins
            messages_seen += seen
            chats_scanned += 1
        except Exception as e:
            chats_failed += 1
            # 404 = the chat no longer exists on OF (fan deleted/deactivated).
            # Not transient — stamp scrape_history so gen_info's autoscrape
            # stops re-enqueueing the fan every pass, and skip the traceback
            # (one info line instead of 30 lines × 12/hour × 24 dead fans).
            status = getattr(getattr(e, "response", None), "status_code", None)
            if isinstance(e, OFAPIError) and status == 404:
                log.info("scrape_chat_gone account=%s chat=%s (404 — fan gone; "
                         "stamping scrape_history)", account_id, chat_id)
                try:
                    await _stamp_scrape_history(account_id, int(chat_id))
                except Exception:
                    log.warning("stamp_scrape_history failed account=%s chat=%s",
                                account_id, chat_id, exc_info=True)
            else:
                log.warning(
                    "scrape_chat_failed account=%s chat=%s",
                    account_id, chat_id, exc_info=True,
                )
        await asyncio.sleep(_PAGE_SLEEP_S)

    return {
        "targets": len(targets),
        "chats_scanned": chats_scanned,
        "chats_failed": chats_failed,
        "messages_inserted": messages_inserted,
        "messages_seen": messages_seen,
    }


# Registry lives in automation_registry.py. `scrape_chats` self-registers via
# the @register decorator above; P4 automations (02..12) drop one file each into
# service/automations/ and self-register the same way — NO edit to this file, so
# they can be built in parallel without colliding on a shared dict.


# ── The testable seam: run exactly one automation run ────────────────

# ── Dead-session pause (see account_health.py) ──────────────────────

# account_id → time.monotonic() of the last "paused" log line. The gate in
# run_once fires every tick for every due (account, kind) pair, so without a
# throttle a paused account would log twice a minute per kind.
_session_skip_log_last: dict[str, float] = {}
_session_probe_task: asyncio.Task | None = None


def _log_session_dead_skip(account_id: str, kind: str) -> None:
    now = time.monotonic()
    last = _session_skip_log_last.get(account_id)
    if last is not None and now - last < _SESSION_PROBE_INTERVAL_S:
        return
    _session_skip_log_last[account_id] = now
    # Don't quote a probe period here: it WIDENS with how long the account has
    # been dead (account_health._PROBE_BACKOFF), so a fixed number would read as
    # a promise this line cannot keep for a month-dead account.
    log.info(
        "automation_paused_session_dead account=%s kind=%s — runs skipped "
        "until the recovery probe or a re-capture clears it",
        account_id, kind,
    )


async def _probe_dead_sessions() -> None:
    """Recovery sweep: for each flagged account due under the backoff ladder
    (account_health.probe_interval_s — _SESSION_PROBE_INTERVAL_S while the death
    is fresh, widening toward 6-hourly once it is a week old), try a
    fresh-from-disk `client.me()` — evict
    first, because a re-captured session on disk must be picked up. Evicting
    (rather than bypassing the pool) is load-bearing: a probe that proved the
    session healthy while automations kept the stale pooled client would clear
    the flag, fail, and re-flag forever. The first success clears the flag;
    its parked jobs run on the next tick."""
    try:
        aids = await account_health.due_probe_ids(_SESSION_PROBE_INTERVAL_S)
        for aid in aids:
            await account_health.stamp_probe(aid)
            gen = account_page.generation(aid)
            try:
                client_pool.evict(aid)
                client = _make_client(aid)
                me = await asyncio.to_thread(client.me)
            except Exception as e:
                log.info("session_probe_still_dead account=%s err=%s", aid, repr(e)[:200])
                continue
            # Free-run: this probe already holds the profile the paid-post gate
            # needs, and a recovered account is exactly when it went stale.
            account_page.prime(aid, me, gen=gen)
            if await account_health.clear_session_dead(aid):
                log.info("account_session_recovered account=%s — automations resume", aid)
    except Exception:
        log.warning("session_probe_sweep_failed", exc_info=True)


async def run_once(
    account_id: str,
    kind: str,
    *,
    payload: dict | None = None,
    job_id: int | None = None,
    instant_job_id: int | None = None,
    require_job: bool = False,
) -> dict:
    """Execute exactly one automation run for (account_id, kind) and return a
    summary dict. No loop, no sleeping, no supervisor — tests call this
    directly.

    Job binding: when neither `payload` nor `job_id` is given, the earliest due
    `scheduled_jobs` row for (account, kind) is CLAIMED and its payload used (so
    "enqueue a scrape job → run_once → it executes" works). A test may also pass
    an explicit `payload` to bypass the queue. Every run writes an
    `automation_runs` row; a bound job is marked done/error/requeued.

    `instant_job_id` runs that ONE job outside the (account, kind) lock: it is
    scoped to a single fan, so it may overlap the sweep and other fans' replies.
    """
    load_automation_plugins()  # ensure P4 plugin modules under service/automations/ self-registered
    # Canonical from here down: the run row, the (account, kind) locks and the
    # stats vocabulary all speak the live name even when the caller (a legacy
    # rule/job row migration 0062 hasn't rewritten) still says the old one.
    kind = canonical_kind(kind)
    fn = get_automation(kind)
    if fn is None:
        # Truthful per-tick artifact: a plugin that CRASHED on import is not a
        # retired kind, and the run row is what the ops surfaces show.
        # Consume the bound job (if any) AND insert the finalized error
        # `AutomationRun` inside ONE atomic transaction so a DB lock, cancel,
        # or competing cancellation can never leave a job stranded `running/1`,
        # produce a phantom `error` run, or leave an orphaned `running` audit row.
        err = (f"automation plugin failed to import: {kind}"
               if kind in failed_plugins()
               else f"unknown automation kind: {kind}")
        log.warning("automation_unknown_kind account=%s kind=%s", account_id, kind)
        inst_meta = _current_instant_claim_meta.get() if instant_job_id is not None else None
        now_unk = datetime.utcnow()
        async with get_session() as s_unk:
            if instant_job_id is not None:
                if (
                    inst_meta is not None
                    and inst_meta[0].id == instant_job_id
                    and inst_meta[0].account_id == account_id
                    and canonical_kind(inst_meta[0].kind) == kind
                ):
                    inst_ident, inst_pj = inst_meta
                else:
                    inst_ident = _JobIdentity(
                        id=instant_job_id, account_id=account_id, kind=kind,
                    )
                    inst_pj = None
                iconds = _identity_conds(s_unk, instant_job_id, inst_ident) + [
                    ScheduledJob.status == "pending",
                    ScheduledJob.run_at <= now_unk,
                    _instant_like_cond(
                        ScheduledJob.payload_json, is_sqlite=_is_sqlite_session(s_unk)
                    ),
                ]
                if inst_pj is not None:
                    iconds.append(ScheduledJob.payload_json == inst_pj)
                won_i = (
                    await s_unk.execute(
                        update(ScheduledJob)
                        .where(*iconds)
                        .values(
                            status="error",
                            attempts=func.coalesce(ScheduledJob.attempts, 0) + 1,
                            last_error=err[:500],
                        )
                        .execution_options(synchronize_session=False)
                    )
                ).rowcount
                if not won_i:
                    return {"status": "skipped", "reason": "claimed_elsewhere"}
            elif payload is None and job_id is None:
                is_sq_u = _is_sqlite_session(s_unk)
                ucat_col = (
                    _sqlite_created_at_ident(ScheduledJob.created_at).label("created_at_sel")
                    if is_sq_u
                    else ScheduledJob.created_at.label("created_at_sel")
                )
                row_sel_u = (
                    await s_unk.execute(
                        select(
                            ScheduledJob.id,
                            ScheduledJob.attempts,
                            ucat_col,
                        )
                        .where(
                            ScheduledJob.account_id == account_id,
                            ScheduledJob.kind.in_(kind_family(kind)),
                            ScheduledJob.status == "pending",
                            ScheduledJob.run_at <= now_unk,
                            _not_instant_like_cond(
                                ScheduledJob.payload_json, is_sqlite=is_sq_u
                            ),
                        )
                        .order_by(ScheduledJob.run_at)
                        .limit(1)
                    )
                ).first()
                if row_sel_u is None:
                    if require_job:
                        return {"status": "skipped", "reason": "claimed_elsewhere"}
                else:
                    urow_id, urow_att, ucat_val = row_sel_u
                    urow_created_at: datetime | None = None if is_sq_u else ucat_val
                    ucat_raw: str | None = ucat_val if is_sq_u else None
                    uatt_cond = (
                        ScheduledJob.attempts.is_(None)
                        if urow_att is None
                        else ScheduledJob.attempts == urow_att
                    )
                    uconds = _job_scope_conds(
                        s_unk,
                        urow_id,
                        account_id=account_id,
                        kind=kind,
                        created_at=urow_created_at,
                        created_at_raw=ucat_raw,
                        match_created_at=True,
                    ) + [
                        ScheduledJob.status == "pending",
                        ScheduledJob.run_at <= now_unk,
                        uatt_cond,
                    ]
                    won_u = (
                        await s_unk.execute(
                            update(ScheduledJob)
                            .where(*uconds)
                            .values(
                                status="error",
                                attempts=(urow_att or 0) + 1,
                                last_error=err[:500],
                            )
                            .execution_options(synchronize_session=False)
                        )
                    ).rowcount
                    if not won_u:
                        return {"status": "skipped", "reason": "claimed_elsewhere"}
            elif job_id is not None:
                uident = _JobIdentity(id=job_id, account_id=account_id, kind=kind)
                won_j = (
                    await s_unk.execute(
                        update(ScheduledJob)
                        .where(
                            *_identity_conds(s_unk, job_id, uident),
                            ScheduledJob.status.in_(("pending", "running")),
                        )
                        .values(status="error", last_error=err[:500])
                        .execution_options(synchronize_session=False)
                    )
                ).rowcount
                if not won_j:
                    return {"status": "skipped", "reason": "claimed_elsewhere"}

            unk_run = AutomationRun(
                account_id=account_id,
                kind=kind,
                started_at=now_unk,
                completed_at=now_unk,
                status="error",
                error_text=err[:2000],
            )
            s_unk.add(unk_run)
            await s_unk.flush()
            run_id = unk_run.id
        return {"status": "error", "reason": "unknown_kind", "run_id": run_id}

    # Don't stack a second run of the same (account, kind) over a slow one.
    lock = _run_locks[(account_id, kind)]
    if instant_job_id is None and lock.locked():
        return {"status": "skipped", "reason": "in_flight"}

    # Dead-session account (OF "Wrong user." — creator got unlinked): paused
    # wholesale. Don't claim the job (it stays pending and simply runs on the
    # first tick after the session recovers) and don't write a run row (one
    # per 30s tick per kind would be pure noise). See account_health.py.
    try:
        if await account_health.is_session_dead(account_id):
            _log_session_dead_skip(account_id, kind)
            return {"status": "skipped", "reason": "session_unlinked"}
    except Exception:
        log.warning("session_dead_check_failed account=%s", account_id, exc_info=True)

    if instant_job_id is not None and kind in _NON_INSTANT_KINDS:
        inst_meta = _current_instant_claim_meta.get()
        if (
            inst_meta is not None
            and inst_meta[0].id == instant_job_id
            and inst_meta[0].account_id == account_id
            and canonical_kind(inst_meta[0].kind) == kind
        ):
            inst_ident, inst_pj = inst_meta
        else:
            inst_ident = _JobIdentity(id=instant_job_id, account_id=account_id, kind=kind)
            inst_pj = None
        async with get_session() as s_ni:
            is_sq_ni = _is_sqlite_session(s_ni)
            sel_conds = _identity_conds(s_ni, instant_job_id, inst_ident) + [
                ScheduledJob.status == "pending",
            ]
            if inst_pj is not None:
                sel_conds.append(ScheduledJob.payload_json == inst_pj)
            if is_sq_ni:
                ni_row = (await s_ni.execute(
                    select(
                        func.hex(ScheduledJob.payload_json),
                        func.typeof(ScheduledJob.payload_json),
                    ).where(*sel_conds).limit(1)
                )).first()
                if ni_row is None:
                    cur_pj, pj_ok, ni_hex, ni_type = None, False, None, None
                else:
                    ni_hex, ni_type = ni_row
                    cur_pj, pj_ok = _decode_sqlite_payload_cell(ni_hex, ni_type)
            else:
                cur_pj = (await s_ni.execute(
                    select(ScheduledJob.payload_json).where(*sel_conds).limit(1)
                )).scalar_one_or_none()
                pj_ok = isinstance(cur_pj, str)
                ni_hex, ni_type = None, None
            is_inst_row = False
            if pj_ok and cur_pj is not None:
                if _INSTANT_NEEDLE in cur_pj:
                    is_inst_row = True
                else:
                    try:
                        is_inst_row = is_instant_run(json.loads(cur_pj))
                    except Exception:
                        is_inst_row = False
            elif is_sq_ni and ni_type is not None and ni_type != "null":
                is_inst_row = True
            if is_inst_row:
                ni_conds = _identity_conds(s_ni, instant_job_id, inst_ident) + [
                    ScheduledJob.status == "pending",
                ]
                if is_sq_ni and not pj_ok and ni_type is not None:
                    ni_conds.append(func.typeof(ScheduledJob.payload_json) == ni_type)
                    if ni_hex is not None:
                        ni_conds.append(func.hex(ScheduledJob.payload_json) == ni_hex)
                else:
                    ni_conds.append(ScheduledJob.payload_json == cur_pj)
                await s_ni.execute(
                    update(ScheduledJob)
                    .where(*ni_conds)
                    .values(
                        status="error",
                        last_error=f"instant lane not permitted for {kind}",
                    )
                    .execution_options(synchronize_session=False)
                )
        return {"status": "error", "reason": "instant_not_permitted"}

    if instant_job_id is not None:
        inst_meta = _current_instant_claim_meta.get()
        if (
            inst_meta is not None
            and inst_meta[0].id == instant_job_id
            and inst_meta[0].account_id == account_id
            and canonical_kind(inst_meta[0].kind) == kind
        ):
            inst_ident, inst_pj = inst_meta
        else:
            inst_ident = _JobIdentity(id=instant_job_id, account_id=account_id, kind=kind)
            inst_pj = None
        inst_run_holder: list[int] = []
        inst_raw_holder: list[str | None] = []
        claimed_inst = await _claim_job_by_id_meta(
            instant_job_id,
            identity=inst_ident,
            instant=True,
            expected_payload_json=inst_pj,
            open_run=True,
            run_id_out=inst_run_holder,
            raw_payload_out=inst_raw_holder,
        )
        if claimed_inst is None:
            return {"status": "skipped", "reason": "claimed_elsewhere"}
        _, inst_full_ident = claimed_inst
        inst_run_id = inst_run_holder[0] if inst_run_holder else None
        raw_inst_pj = inst_raw_holder[0] if inst_raw_holder else None
        inst_decoded, inst_err = _parse_claimed_payload(raw_inst_pj)
        if inst_err is not None:
            err_rid = await _fail_malformed_claimed_job(
                inst_run_id, instant_job_id, account_id, kind, inst_err,
                identity=inst_full_ident,
            )
            return {"status": "error", "run_id": err_rid, "job_id": instant_job_id, "error": inst_err}
        return await _admit_and_execute(
            fn, account_id, kind, inst_decoded, instant_job_id,
            run_id=inst_run_id, job_identity=inst_full_ident,
        )

    async with lock:
        preopened_run_id: int | None = None
        job_identity: _JobIdentity | None = None
        if payload is None and job_id is None:
            claimed = await _claim_due_job(account_id, kind, open_run=True)
            if claimed is _CLAIM_LOST or (require_job and claimed is None):
                return {"status": "skipped", "reason": "claimed_elsewhere"}
            if claimed is not None:
                job_id = claimed.id
                preopened_run_id = claimed.run_id
                job_identity = _JobIdentity(
                    id=claimed.id,
                    account_id=account_id,
                    kind=kind,
                    created_at=claimed.created_at,
                    created_at_raw=claimed.created_at_raw,
                    has_created_at=True,
                )
                decoded, pay_err = _parse_claimed_payload(claimed.payload_json)
                if pay_err is None and kind in _NON_INSTANT_KINDS and is_instant_run(decoded):
                    err_msg = f"instant lane not permitted for {kind}"
                    err_rid = await _fail_malformed_claimed_job(
                        preopened_run_id, job_id, account_id, kind, err_msg,
                        identity=job_identity,
                    )
                    return {
                        "status": "error",
                        "reason": "instant_not_permitted",
                        "run_id": err_rid,
                        "job_id": job_id,
                        "error": err_msg,
                    }
                if pay_err is not None:
                    err_rid = await _fail_malformed_claimed_job(
                        preopened_run_id, job_id, account_id, kind, pay_err,
                        identity=job_identity,
                    )
                    return {"status": "error", "run_id": err_rid, "job_id": job_id, "error": pay_err}
                payload = decoded
        elif job_id is not None:
            job_identity = _JobIdentity(id=job_id, account_id=account_id, kind=kind)
        exec_payload = {} if payload is None else payload
        if kind in _NON_INSTANT_KINDS and is_instant_run(exec_payload):
            err_msg = f"instant lane not permitted for {kind}"
            if job_id is not None:
                err_rid = await _fail_malformed_claimed_job(
                    preopened_run_id, job_id, account_id, kind, err_msg,
                    identity=job_identity,
                )
                return {
                    "status": "error",
                    "reason": "instant_not_permitted",
                    "run_id": err_rid,
                    "job_id": job_id,
                    "error": err_msg,
                }
            return {"status": "error", "reason": "instant_not_permitted"}
        return await _admit_and_execute(
            fn, account_id, kind, exec_payload, job_id,
            run_id=preopened_run_id, job_identity=job_identity,
        )


def _parse_claimed_payload(raw_pj: Any) -> tuple[dict, str | None]:
    if not isinstance(raw_pj, str) or not raw_pj.strip():
        return {}, "ValueError('job payload_json is empty or missing')"
    try:
        decoded = json.loads(raw_pj)
    except Exception as exc:
        return {}, f"ValueError('invalid job payload_json: {exc}')"[:2000]
    if not isinstance(decoded, dict):
        return {}, "ValueError('job payload_json must be a JSON object')"
    return decoded, None


async def _fail_malformed_claimed_job(
    run_id: int | None,
    job_id: int,
    account_id: str,
    kind: str,
    err: str,
    *,
    identity: _JobIdentity | None,
) -> int:
    """Atomically finalize `AutomationRun` and mark `ScheduledJob` as `error`
    inside one shielded transaction so cancellation cannot finalize the audit
    while stranding the job `running/1`."""
    now = datetime.utcnow()
    out_run_id: list[int] = [run_id] if run_id is not None else []

    async def _commit_error() -> None:
        async with get_session() as s:
            if run_id is not None:
                await s.execute(
                    update(AutomationRun)
                    .where(AutomationRun.id == run_id)
                    .values(
                        status="error",
                        completed_at=now,
                        stats_json=None,
                        error_text=err[:2000],
                    )
                    .execution_options(synchronize_session=False)
                )
            else:
                r = AutomationRun(
                    account_id=account_id,
                    kind=kind,
                    started_at=now,
                    completed_at=now,
                    status="error",
                    error_text=err[:2000],
                )
                s.add(r)
                await s.flush()
                out_run_id.append(r.id)
            await _mark_job(job_id, "error", err, session=s, identity=identity)

    await _await_bookkeeping(_commit_error())
    return out_run_id[0]


async def _admit_and_execute(
    fn,
    account_id: str,
    kind: str,
    payload: dict,
    job_id: int | None,
    *,
    run_id: int | None = None,
    job_identity: _JobIdentity | None = None,
) -> dict:
    """Reply-owner admission in front of `_execute_run`. The claim has already
    opened the run row, so every early exit closes run and job together."""
    from automations import _reply_owner

    if kind not in _reply_owner.OWNED_CHAT_KINDS:
        return await _execute_run(
            fn, account_id, kind, payload, job_id,
            run_id=run_id, job_identity=job_identity,
        )

    async def _close(run_status: str, why: str, park_job) -> None:
        async with get_session() as s:
            if run_id is not None:
                await s.execute(
                    update(AutomationRun)
                    .where(AutomationRun.id == run_id)
                    .values(
                        status=run_status,
                        completed_at=datetime.utcnow(),
                        error_text=why[:2000],
                    )
                    .execution_options(synchronize_session=False)
                )
            if job_id is not None:
                await park_job(s)

    async with _reply_owner.track_admitted_run(account_id, kind):
        try:
            ok, reason, clean_payload = await _reply_owner.validate_job_admission(
                account_id, kind, payload
            )
        except asyncio.CancelledError:
            await _await_bookkeeping(_close(
                "error", "cancelled",
                lambda s: _requeue_cancelled_job(job_id, session=s, identity=job_identity),
            ))
            raise
        except Exception as exc:
            err = repr(exc)[:2000]
            log.warning("automation_admission_failed account=%s kind=%s job=%s",
                        account_id, kind, job_id, exc_info=True)
            await _await_bookkeeping(_close(
                "error", err,
                lambda s: _mark_job_failure(job_id, err, session=s, identity=job_identity),
            ))
            return {"status": "error", "reason": "admission_error",
                    "run_id": run_id, "job_id": job_id, "error": err}
        if not ok:
            why = reason or "reply_owner_blocked"
            await _await_bookkeeping(_close(
                "skipped", why,
                lambda s: _mark_job(job_id, "cancelled", why, session=s, identity=job_identity),
            ))
            return {"status": "skipped", "reason": why, "run_id": run_id, "job_id": job_id}
        with _reply_owner.trusted_admission_context(
            account_id, kind, clean_payload.get("_admitted_epoch")
        ):
            return await _execute_run(
                fn, account_id, kind, clean_payload, job_id,
                run_id=run_id, job_identity=job_identity,
            )


def is_pre_dispatch_abort(exc: BaseException) -> bool:
    """The write was stopped before it left this process."""
    import of_client as _ofc

    return (isinstance(exc, (_PreDispatchAbort, _ofc.OFShutdownAbort))
            or bool(getattr(exc, "_of_pre_dispatch", False)))


def _was_redirected(resp) -> bool:
    rc = getattr(resp, "redirect_count", 0)
    return bool(getattr(resp, "history", None)
                or (isinstance(rc, int) and not isinstance(rc, bool) and rc > 0))


def _is_provably_unsent_error(exc: BaseException) -> bool:
    """True when an upstream write failure provably did not deliver a message:
    explicit pre-dispatch abort (`_PreDispatchAbort` / `OFShutdownAbort`),
    pre-dispatch prep failure (`_of_pre_dispatch`, e.g. OF warmup or Fansly
    group/media-grant/signing failure before `/message`), or explicit upstream
    4xx rejection (400/401/403/429) from OF (`OFAPIError`) or Fansly
    (`FanslyAPIError`). Ambiguous 5xx/timeouts on `/message` return False so
    delivered DMs are never auto-retried."""
    import of_client as _ofc

    if is_pre_dispatch_abort(exc):
        return True
    resp = getattr(exc, "response", None)
    if _was_redirected(resp):
        return False
    status = getattr(resp, "status_code", None)
    if status not in (400, 401, 403, 429):
        return False
    if isinstance(exc, _ofc.OFAPIError):
        return True
    for mod_name in ("fansly_client", "fansly.fansly_client"):
        mod = sys.modules.get(mod_name)
        f_err = getattr(mod, "FanslyAPIError", None) if mod is not None else None
        if isinstance(f_err, type) and issubclass(f_err, BaseException) and isinstance(exc, f_err):
            return True
    return False


def is_refused_send(exc: BaseException) -> bool:
    """`exc` proves nothing was delivered: stopped before the wire, no CONNECT
    tunnel, or a clear 4xx. 408 and 409 are not clear: OF may have taken the send.
    Wider than `_is_provably_unsent_error`, which decides what the executor requeues."""
    if _is_provably_unsent_error(exc) or (
        "proxyerror" in type(exc).__name__.lower() and "CONNECT tunnel failed" in str(exc)
    ):
        return True
    resp = getattr(exc, "response", None)
    if _was_redirected(resp):
        return False
    status = getattr(exc, "status_code", None)
    if status is None:
        status = getattr(resp, "status_code", None)
    return isinstance(status, int) and 400 <= status < 500 and status not in (408, 409)


def is_uncertain_send(exc: BaseException) -> bool:
    """This run put a write on the wire and `exc` does not prove OF refused it."""
    ref = _current_run_dispatched.get()
    return bool(ref and ref[0]) and not is_refused_send(exc)


def may_have_sent(exc: BaseException) -> bool:
    """`is_uncertain_send` that also answers in an HTTP route, where no run flag exists.
    There `server._proxy` chains OF's own error as `__cause__`; an HTTPException
    without one is our refusal, raised before the wire."""
    if _current_run_dispatched.get() is not None:
        return is_uncertain_send(exc)
    from fastapi import HTTPException

    if isinstance(exc, HTTPException):
        if exc.__cause__ is None:
            return False
        exc = exc.__cause__
    return not is_refused_send(exc)


async def _execute_run(
    fn,
    account_id: str,
    kind: str,
    payload: dict,
    job_id: int | None,
    *,
    run_id: int | None = None,
    job_identity: _JobIdentity | None = None,
) -> dict:
    """The run itself, once the job is ours: run row, engine, bookkeeping."""
    if job_id is not None and job_identity is None:
        job_identity = _JobIdentity(id=job_id, account_id=account_id, kind=kind)
    if run_id is None:
        try:
            run_id = await _open_run(account_id, kind)
        except asyncio.CancelledError:
            if job_id is not None:
                async def _requeue_open_cancel() -> None:
                    try:
                        await _requeue_cancelled_job(job_id, identity=job_identity)
                    except Exception:
                        log.warning("automation_requeue_open_cancel_failed job=%s", job_id, exc_info=True)
                await _await_bookkeeping(_requeue_open_cancel())
            raise
        except Exception as e:
            err = repr(e)[:2000]
            log.warning(
                "automation_open_run_failed account=%s kind=%s job=%s",
                account_id, kind, job_id, exc_info=True,
            )
            if job_id is not None:
                try:
                    await _mark_job_failure(job_id, err, identity=job_identity)
                except Exception:
                    log.warning("automation_requeue_open_failed job=%s", job_id, exc_info=True)
            return {"status": "error", "run_id": None, "job_id": job_id, "error": err}
    t0 = time.monotonic()
    from automations._common import account_ai_config_scope
    dispatched_flag = [False]
    tok_d = _current_run_dispatched.set(dispatched_flag)
    tok_j = _current_job_id.set(job_id)
    tok_ji = _current_job_identity.set(job_identity)
    try:
        with account_ai_config_scope():
            stats = await fn(account_id, payload, run_id=run_id) or {}
    except asyncio.CancelledError:
        async def _record_cancel_bookkeeping() -> None:
            try:
                await _finalize_run(run_id, "error", None, "cancelled")
            except Exception:
                log.warning("automation_finalize_cancel_failed run_id=%s", run_id, exc_info=True)
            if job_id is not None:
                if dispatched_flag[0] and kind not in _BULK_KINDS:
                    # Non-bulk write already left the process: never auto-requeue
                    # as `pending` (would duplicate DMs on restart). Conditional on
                    # `running` so a post-cancel completion callback can upgrade it
                    # to `done` (or `pending` on proven non-delivery) without racing.
                    await _hand_rest_forward(job_id, kind)
                    await _mark_job_if_running(
                        job_id,
                        "error",
                        "cancelled after upstream dispatch — verify before retrying",
                        identity=job_identity,
                    )
                else:
                    await _requeue_cancelled_job(job_id, identity=job_identity)

        await _await_bookkeeping(_record_cancel_bookkeeping())
        raise
    except Exception as e:
        import of_client as _ofc
        if isinstance(e, _ofc.OFShutdownAbort):
            async def _record_abort_bookkeeping() -> None:
                try:
                    await _finalize_run(run_id, "error", None, "cancelled")
                except Exception:
                    log.warning("automation_finalize_abort_failed run_id=%s", run_id, exc_info=True)
                if job_id is not None:
                    await _requeue_cancelled_job(job_id, identity=job_identity)

            await _await_bookkeeping(_record_abort_bookkeeping())
            raise asyncio.CancelledError(str(e)) from e
        err = repr(e)[:2000]
        log.warning(
            "automation_run_failed account=%s kind=%s run_id=%s",
            account_id, kind, run_id, exc_info=True,
        )
        dead_reason = account_health.is_session_dead_error(e)
        provably_unsent = _is_provably_unsent_error(e)

        async def _record_error_bookkeeping() -> None:
            if dispatched_flag[0] and not provably_unsent:
                await _hand_rest_forward(job_id, kind)
            if dead_reason:
                # Persist dead-session health and job transition atomically in
                # ONE transaction so a SQLite lock timeout failing health can
                # never requeue the job into an unpaused dead session, and
                # loop teardown can never commit health while leaving the job
                # stranded `running`.
                try:
                    async with get_session() as s_err:
                        newly = await account_health._mark_dead_in_tx(
                            s_err, account_id, dead_reason,
                        )
                        if job_id is not None:
                            if (
                                dispatched_flag[0]
                                and kind in _ORPHAN_ERROR_KINDS
                                and not provably_unsent
                            ):
                                await _mark_job_if_running(
                                    job_id,
                                    "error",
                                    f"failed after upstream dispatch: {err}"[:500],
                                    session=s_err,
                                    identity=job_identity,
                                )
                            else:
                                await _mark_job_failure(
                                    job_id, err, session=s_err, identity=job_identity,
                                )
                    if newly:
                        log.warning(
                            "account_session_dead account=%s kind=%s reason=%s — "
                            "pausing this account's automations until the session probe recovers",
                            account_id, kind, dead_reason,
                        )
                except Exception:
                    log.warning("mark_session_dead_failed account=%s", account_id, exc_info=True)
                    if job_id is not None:
                        try:
                            await _mark_job_if_running(
                                job_id,
                                "error",
                                f"session dead ({dead_reason}), health persist failed: {err}"[:500],
                                identity=job_identity,
                            )
                        except Exception:
                            log.warning("mark_job_error_after_health_fail job=%s", job_id, exc_info=True)
                try:
                    await _finalize_run(run_id, "error", None, err)
                except Exception:
                    log.warning("automation_finalize_error_failed run_id=%s", run_id, exc_info=True)
                return
            try:
                await _finalize_run(run_id, "error", None, err)
            except Exception:
                log.warning("automation_finalize_error_failed run_id=%s", run_id, exc_info=True)
            if job_id is not None:
                if (
                    dispatched_flag[0]
                    and kind in _ORPHAN_ERROR_KINDS
                    and not provably_unsent
                ):
                    # Upstream send was dispatched and the outcome is ambiguous or
                    # succeeded (e.g. 5xx gateway error, post-POST timeout, or
                    # local DB lock): never auto-requeue to `pending`.
                    await _mark_job_if_running(
                        job_id,
                        "error",
                        f"failed after upstream dispatch: {err}"[:500],
                        identity=job_identity,
                    )
                else:
                    await _mark_job_failure(job_id, err, identity=job_identity)

        await _await_bookkeeping(_record_error_bookkeeping())
        return {"status": "error", "run_id": run_id, "job_id": job_id, "error": err}
    finally:
        _current_run_dispatched.reset(tok_d)
        _current_job_id.reset(tok_j)
        _current_job_identity.reset(tok_ji)

    # `fn` returned normally: bookkeeping failures (e.g. transient SQLite write
    # lock on `_finalize_run`) must NEVER fall into `_mark_job_failure` and
    # requeue an already-delivered job back to `pending`. Both `_mark_job` and
    # `_finalize_run` run inside one shielded completion task so cancellation
    # during job completion cannot leave an orphaned `running` audit row.
    stats["duration_ms"] = int((time.monotonic() - t0) * 1000)
    raw_status = stats.get("status") if isinstance(stats, dict) else None
    run_status = raw_status if raw_status in ("ok", "partial", "error", "skipped") else "ok"
    run_err: str | None = None
    if run_status == "error":
        for _k in ("error_detail", "error", "reason"):
            _v = stats.get(_k)
            if isinstance(_v, str) and _v.strip():
                run_err = _v.strip()[:2000]
                break

    async def _complete_success() -> None:
        if job_id is not None:
            await retry_post_wire(
                lambda: _mark_job(job_id, "done", None, identity=job_identity),
                label=(
                    f"automation_executor._mark_job(done) account={account_id} "
                    f"kind={kind} run_id={run_id} job={job_id}"
                ),
            )
        await retry_post_wire(
            lambda: _finalize_run(run_id, run_status, stats, run_err),
            label=(
                f"automation_executor._finalize_run({run_status}) account={account_id} "
                f"kind={kind} run_id={run_id} job={job_id}"
            ),
        )

    await _await_bookkeeping(_complete_success())
    log.info(
        "automation_run_ok account=%s kind=%s status=%s run_id=%s job=%s stats=%s",
        account_id, kind, run_status, run_id, job_id, stats,
    )
    return {"status": run_status, "run_id": run_id, "job_id": job_id, **stats}


# ── Supervisor ───────────────────────────────────────────────────────

async def _reconcile_orphans() -> None:
    """Boot-time self-heal. A fresh process owns ZERO in-flight work, so any row
    still marked 'running' was orphaned by the previous process's restart/crash:
      • a stuck `ScheduledJob.status='running'` makes _materialize_due_rules skip
        that (account, kind) forever — it looks like work is still in progress, so
        the rule silently stops materializing new jobs (a real clog);
      • a stuck `AutomationRun.status='running'` shows as forever-running in the UI
        and inflates the max_runs count (cosmetic).
    Requeue the jobs (the work never finished), except `_ORPHAN_ERROR_KINDS`, which
    park as `error` because they may have sent. Mark the runs interrupted.
    Idempotent; called once before the supervisor's first tick, so it can never
    touch a legitimately in-flight run (none exist yet at this point)."""
    now = datetime.utcnow()
    async with get_session() as s:
        # Probe first: a bare UPDATE takes the SQLite write lock even when it
        # matches nothing, and the clean boot is the common case.
        orphaned = (await s.execute(
            select(ScheduledJob.id, ScheduledJob.kind)
            .where(ScheduledJob.status == "running")
            .union_all(select(null(), literal("")).where(
                exists().where(AutomationRun.status == "running")))
        )).all()
    if not orphaned:
        return
    for job_id, kind in orphaned:
        await _hand_rest_forward(job_id, kind)
    async with get_session() as s:
        jobs = await s.execute(
            update(ScheduledJob)
            .where(ScheduledJob.status == "running")
            .values(
                status=case(
                    (ScheduledJob.kind.in_(_ORPHAN_ERROR_KINDS), "error"),
                    else_="pending",
                ),
                last_error=case(
                    (
                        ScheduledJob.kind.in_(_ORPHAN_ERROR_KINDS),
                        "interrupted while sending (relay restart) — verify before retrying",
                    ),
                    else_=ScheduledJob.last_error,
                ),
            )
        )
        runs = await s.execute(
            update(AutomationRun)
            .where(AutomationRun.status == "running")
            .values(status="error", completed_at=now,
                    error_text="interrupted (relay restart)")
        )
    if jobs.rowcount or runs.rowcount:
        log.info("reconciled_orphans requeued_jobs=%s interrupted_runs=%s",
                 jobs.rowcount, runs.rowcount)


async def _spawn_instant_runs() -> None:
    """Start every due instant reply there is room for. Not queued on a semaphore:
    what does not fit stays pending in the DB, and the wake at the end of each run
    brings us straight back here to pick the oldest one."""
    for job_id, aid, kind, fan, ident, raw_pj in await _due_instant_jobs_with_meta():
        if len(_inflight_instant) >= _MAX_CONCURRENT_INSTANT:
            return
        key = (aid, kind, fan)
        if (key in _inflight_instant
                or sum(k[0] == aid for k in _inflight_instant) >= _MAX_INSTANT_PER_ACCOUNT):
            continue
        _inflight_instant.add(key)
        released = [False]

        def _release_key(_k=key, _r=released) -> None:
            if not _r[0]:
                _r[0] = True
                _inflight_instant.discard(_k)

        t = asyncio.create_task(
            _run_instant(job_id, key, meta=(ident, raw_pj), release_key=_release_key)
        )
        _inflight_tasks.add(t)
        _inflight_task_kinds[t] = kind
        t.add_done_callback(
            lambda _t, _rel=_release_key: (_discard_inflight_task(_t), _rel())
        )


async def _run_instant(
    job_id: int,
    key: tuple[str, str, int],
    *,
    meta: tuple[_JobIdentity, str | None] | None = None,
    release_key: Callable[[], None] | None = None,
) -> None:
    aid, kind, fan = key
    paused = False
    tok_meta = _current_instant_claim_meta.set(meta)
    try:
        if _shutting_down:
            return
        res = await run_once(aid, kind, instant_job_id=job_id)
        paused = res.get("reason") == "session_unlinked"
        if res.get("skipped_locked") or res.get("skipped_cooldown"):
            retry_payload: dict | None = None
            retry_ident: _JobIdentity | None = None
            if meta is not None:
                retry_ident = meta[0]
                if meta[1] is not None:
                    try:
                        parsed = json.loads(meta[1])
                        if isinstance(parsed, dict):
                            retry_payload = parsed
                    except (ValueError, RecursionError):
                        retry_payload = None
            await _retry_instant(
                job_id, aid, kind,
                payload=retry_payload, identity=retry_ident, expected_fan=fan,
            )
    except asyncio.CancelledError:
        raise
    except Exception:
        log.warning("instant_run_failed account=%s kind=%s fan=%s",
                    aid, kind, fan, exc_info=True)
    finally:
        _current_instant_claim_meta.reset(tok_meta)
        if release_key is not None:
            release_key()
        else:
            _inflight_instant.discard(key)
        if not paused and not _shutting_down:  # its job stays pending; waking now would spin on it
            wake_supervisor()


async def _retry_instant(
    job_id: int,
    account_id: str,
    kind: str,
    *,
    payload: dict | None = None,
    identity: _JobIdentity | None = None,
    expected_fan: int | None = None,
) -> None:
    from automations import _instant_hours
    if payload is None:
        ident = identity or _JobIdentity(id=job_id, account_id=account_id, kind=kind)
        async with get_session() as s:
            raw_row = (
                await s.execute(
                    select(ScheduledJob.payload_json).where(*_identity_conds(s, job_id, ident))
                )
            ).first()
        if raw_row is None:
            return
        try:
            parsed = json.loads(raw_row[0] or "{}")
        except (ValueError, RecursionError):
            return
        if not isinstance(parsed, dict):
            return
        payload = parsed
    fan = _instant_hours.instant_fan(payload)
    if fan is None or (expected_fan is not None and fan != expected_fan):
        return
    raw_tries = payload.get("instant_try") or 0
    if isinstance(raw_tries, bool):
        raw_tries = 0
    try:
        tries = int(raw_tries) + 1
    except (TypeError, ValueError, OverflowError):
        return
    from automations import _reply_owner
    ok, _why, _clean = await _reply_owner.validate_job_admission(account_id, kind, payload)
    if not ok:
        return
    if tries > _INSTANT_MAX_TRIES:
        return  # the sweep still sees him
    if fan in await _instant_hours.jobs_by_fan(account_id, kind, ("pending",),
                                               timedelta(days=1)):
        return  # a newer instant job already answers him
    await enqueue_job(account_id, kind, payload={**payload, "instant_try": tries},
                      run_at=datetime.utcnow() + timedelta(seconds=_INSTANT_RETRY_S))
    if not _shutting_down:
        asyncio.get_running_loop().call_later(_INSTANT_RETRY_S, wake_supervisor)


async def _drain_due_jobs_once() -> None:
    """One supervisor pass: materialize due rules → jobs, sweep expired leases,
    then spawn ONE bounded `run_once` per due (account, kind) pair. Bounded by
    `_MAX_CONCURRENT_RUNS`; the per-(account, kind) lock inside run_once keeps a
    slow run from stacking with the next tick."""
    try:
        await _materialize_due_rules()
    except Exception:
        log.warning("automation_rule_materialize_failed", exc_info=True)
    try:
        await _sweep_expired_leases()
    except Exception:
        log.warning("automation_lease_sweep_failed", exc_info=True)

    # Dead-session recovery probe — detached so a slow OF round-trip can't
    # stall dispatch; internally rate-limited per account, so spawning it
    # every tick is a no-op between probe windows.
    global _session_probe_task
    if _session_probe_task is None or _session_probe_task.done():
        _session_probe_task = asyncio.create_task(_probe_dead_sessions())

    try:
        await _spawn_instant_runs()
    except Exception:
        log.warning("automation_spawn_instant_failed", exc_info=True)

    pairs = await _due_job_pairs()
    if not pairs:
        return

    # Priority dispatch (W3): higher-priority kinds are spawned first so on the
    # rare same-fan overlap they win the lease race (a new sub gets welcome, not
    # followup). Ties broken by account_id for determinism.
    pairs.sort(key=lambda p: (kind_priority(p[1]), p[0]))

    global _run_sem, _bulk_sem
    if _run_sem is None:
        _run_sem = asyncio.Semaphore(_MAX_CONCURRENT_RUNS)
    if _bulk_sem is None:
        _bulk_sem = asyncio.Semaphore(_MAX_CONCURRENT_BULK)

    async def _one(
        aid: str, kind: str, release_pair: Callable[[], None],
    ) -> None:
        # Long bulk sweeps run in their own lane so they can't starve real-time
        # senders of a slot (see _BULK_KINDS).
        sem = _bulk_sem if kind in _BULK_KINDS else _run_sem
        ran_job = False
        try:
            async with sem:
                if _shutting_down:
                    return
                res = await run_once(aid, kind, require_job=True)
                ran_job = isinstance(res, dict) and res.get("job_id") is not None
        except asyncio.CancelledError:
            raise
        except Exception:
            log.warning(
                "automation_run_dispatch_failed account=%s kind=%s",
                aid, kind, exc_info=True,
            )
        finally:
            release_pair()
            if ran_job and not _shutting_down:
                try:
                    if await _has_due_job(aid, kind):
                        wake_supervisor()
                except Exception:
                    log.debug("due_job_wake_check_failed account=%s kind=%s",
                              aid, kind, exc_info=True)

    # Spawn DETACHED, tracked tasks — do NOT await. The supervisor loop returns
    # immediately and keeps ticking/waking, so a slow run can't stall real-time
    # dispatch. The in-flight guard skips a pair already running (no stacking);
    # the shared semaphore bounds total concurrency across overlapping drains.
    for a, k in pairs:
        if (a, k) in _inflight_pairs:
            continue
        _inflight_pairs.add((a, k))
        released_p = [False]

        def _release_pair(_p=(a, k), _r=released_p) -> None:
            if not _r[0]:
                _r[0] = True
                _inflight_pairs.discard(_p)

        t = asyncio.create_task(_one(a, k, _release_pair))
        _inflight_tasks.add(t)
        _inflight_task_kinds[t] = k
        t.add_done_callback(
            lambda _t, _rel=_release_pair: (_discard_inflight_task(_t), _rel())
        )


async def shutdown_automation_executor(
    timeout_s: float = DEFAULT_SHUTDOWN_TIMEOUT_S,
) -> None:
    """Gracefully drain in-flight automation runs and shielded post-cancel
    cleanup tasks before the event loop exits.

    Bulk sweeps (e.g. `smart_list_sync`, `scrape_chats`) are cancelled
    immediately so they stop starting new work and hand off any already-started
    upstream write (`create_list`/`delete_list`) to shielded cleanup tasks.
    Non-bulk tasks (e.g. `scheduled_send`) finish naturally within `timeout_s`
    so dispatched DMs commit their DB rows instead of being requeued and
    duplicated on restart.
    """
    global _shutting_down
    _shutting_down = True
    _wake_shutdown_waiters()
    try:
        import of_client as _ofc
        _ofc.set_shutting_down(True)
    except Exception:
        pass
    deadline = time.monotonic() + max(0.5, float(timeout_s))
    cancelled_bulk: set[asyncio.Task] = set()
    yielded_empty = False

    def _collect_cleanups() -> list[asyncio.Task]:
        out = [t for t in list(_pending_paced_cleanups) if not t.done()]
        try:
            from automations import smart_list_sync as _sls_sync
            out.extend(
                t for t in list(_sls_sync._pending_sync_cleanups)
                if not t.done()
            )
        except Exception:
            pass
        return out

    def _any_tracked_remaining() -> bool:
        if _inflight_tasks or _pending_paced_cleanups:
            return True
        try:
            from automations import smart_list_sync as _sls_sync
            return bool(_sls_sync._pending_sync_cleanups)
        except Exception:
            return False

    try:
        while True:
            for t in list(_inflight_tasks):
                if (
                    not t.done()
                    and t not in cancelled_bulk
                    and _inflight_task_kinds.get(t) in _BULK_KINDS
                ):
                    t.cancel()
                    cancelled_bulk.add(t)

            pending: list[asyncio.Task] = [
                t for t in list(_inflight_tasks) if not t.done()
            ]
            pending.extend(_collect_cleanups())
            if not pending:
                if not yielded_empty and _any_tracked_remaining():
                    yielded_empty = True
                    await asyncio.sleep(0)
                    continue
                return
            yielded_empty = False

            rem = deadline - time.monotonic()
            if rem <= 0:
                break
            await asyncio.wait(
                pending,
                timeout=rem,
                return_when=asyncio.FIRST_COMPLETED,
            )

        # Deadline expired: cancel any remaining in-flight tasks and give them
        # plus any newly spawned cleanups a DB-commit settle window (covers
        # transient SQLite writer locks without hanging indefinitely).
        settle_s = min(15.0, max(2.0, float(timeout_s)))
        settle_deadline = time.monotonic() + settle_s
        rem_inflight = [t for t in list(_inflight_tasks) if not t.done()]
        for t in rem_inflight:
            t.cancel()
        if rem_inflight:
            await asyncio.wait(rem_inflight, timeout=settle_s)
        while True:
            rem_cleanups = _collect_cleanups()
            if not rem_cleanups:
                break
            rem_s = settle_deadline - time.monotonic()
            if rem_s <= 0:
                break
            await asyncio.wait(
                rem_cleanups,
                timeout=rem_s,
                return_when=asyncio.FIRST_COMPLETED,
            )
    finally:
        _shutting_down = False
        try:
            import of_client as _ofc
            _ofc.set_shutting_down(False)
        except Exception:
            pass


async def automation_supervisor() -> None:
    """Async supervisor loop — mirror of transaction_ingest.start_supervisor /
    server._pump_supervisor: drain a tick, sleep AT END so cadence holds
    regardless of tick duration, return on CancelledError, log+continue on
    anything else. Spawned from server._start_event_pumps and cancelled in
    _stop_event_pumps alongside the other supervisors."""
    global _wake_event, _wake_loop, _wake_loop_event
    my_loop = asyncio.get_running_loop()
    my_ev = asyncio.Event()  # created on the running loop (W7 wake)
    _wake_loop = my_loop
    _wake_event = my_ev
    _wake_loop_event = my_ev
    log.info(
        "automation_supervisor_started tick=%ds max_concurrent=%d",
        _TICK_INTERVAL_S, _MAX_CONCURRENT_RUNS,
    )
    try:
        # Self-heal orphaned 'running' rows from the previous process before the
        # first tick, so a crash/restart mid-run can't permanently starve a rule.
        try:
            await _reconcile_orphans()
        except Exception:
            log.warning("reconcile_orphans_failed", exc_info=True)
        # Warm plugin imports off the event loop so the first inbox request at t=0
        # rarely waits on ~60 module imports. Not never: a loop-side
        # `is_registered` call during the warm-up still blocks on the registry
        # RLock until the import thread releases it.
        try:
            await asyncio.to_thread(load_automation_plugins)
        except Exception:
            log.warning("automation_plugin_warm_failed", exc_info=True)
        while True:
            try:
                cycle_started = time.monotonic()
                await _drain_due_jobs_once()
                elapsed = time.monotonic() - cycle_started
                # W7: wake early on an inbound event, else hold the 30s cadence.
                # Wait FIRST, clear AFTER: a wake that landed during the drain above
                # leaves the event set, so wait_for returns immediately and we
                # re-drain it on the next cycle instead of losing it.
                try:
                    await asyncio.wait_for(
                        my_ev.wait(), timeout=max(0.0, _TICK_INTERVAL_S - elapsed)
                    )
                except asyncio.TimeoutError:
                    pass  # normal fallback tick
                my_ev.clear()
            except asyncio.CancelledError:
                return
            except Exception:
                log.warning("automation supervisor cycle failed", exc_info=True)
                await asyncio.sleep(_TICK_INTERVAL_S)
    finally:
        if _wake_event is my_ev:
            _wake_event = None
        if _wake_loop_event is my_ev:
            _wake_loop = None
            _wake_loop_event = None
