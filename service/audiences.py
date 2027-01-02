"""service/audiences.py — build mass-send audiences from the local DB.

These return plain `list[int]` fan-id lists meant to be handed to
`OFClient.send_mass_message(included_users=...)` (the `userIds` body field).
DB-first: no OF call needed — we already have every message in `messages`.

It is also the one home for the house broadcast POLICY constants below (the
default contact-guard windows, and the OF-side list names a "reach everyone"
send targets) — those are audience decisions too, they just resolve OF-side
rather than from our tables.
"""
from __future__ import annotations

import asyncio
import json
import logging
from datetime import datetime, timedelta, timezone
from typing import Iterable

from sqlalchemy import func, literal_column, or_, select
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

from db.engine import get_session
from db.models import (
    Blacklist, Fan, FanLease, FunnelResponder, FunnelState, List as ListModel, ListMember,
    MassRun, Message, NudgeState, ScheduledJob,
)
from of_client import LIST_ADD_BATCH
from of_list_ownership import BROADCAST_LIST_HOLD_WINDOW, leased_until as _leased_until

log = logging.getLogger("of-relay.audiences")

# Default contact-guard windows for LIST/ONLINE broadcasts (send_mass_message,
# mass_premade, the UI composer). Absent → these; explicit 0 → off — the same
# convention as online_blast's 8h and mass_nudge's 12h defaults.
BROADCAST_DEFAULT_OUTBOUND_H = 6.0  # skip fans WE touched in the last 6h
BROADCAST_DEFAULT_INBOUND_H = 2.0   # skip fans who messaged US in the last 2h

# The house "everyone" audience — OF's two built-in buckets, resolved server-side
# at send time. BOTH, always: "fans" alone is only the ACTIVE paid subs, and on a
# free page that is a fraction of the reachable list — the same day's fans+following
# blasts reached ~3,000 recipients (live 2026-08-11). Nothing else is targeted: a
# userLists send reaches exactly the named lists, so every other audience is
# excluded by omission.
# A tuple so a caller can't mutate the house default; copy it into payloads.
BROADCAST_LISTS: tuple[str, ...] = ("fans", "following")

# One lock per account around the Auto_Exclude sync + OF send: two concurrent
# broadcasts rewriting the same OF list would attach each other's exclude sets.
# Module-level is process-wide — the relay runs the executor AND the API.
_broadcast_locks: dict[str, asyncio.Lock] = {}


def broadcast_lock(account_id: str) -> asyncio.Lock:
    return _broadcast_locks.setdefault(str(account_id), asyncio.Lock())


async def recent_chat_fan_ids(
    account_id: str,
    *,
    hours: float = 2.0,
    direction: str | None = None,
    limit: int | None = None,
    exclude_bots: bool = True,
    exclude_blacklisted: bool = True,
) -> list[int]:
    """Fan ids we exchanged a message with in the last `hours`, newest first.

    `direction`: None = either side (default), 'in' = fans who messaged us,
    'out' = fans we messaged. `limit` caps the list (the "N ids" cap).
    Bots and blacklisted fans are dropped by default.
    """
    since = datetime.now(timezone.utc) - timedelta(hours=hours)
    async with get_session() as s:
        # Newest activity per fan, so a `limit` keeps the MOST recent chatters.
        q = (
            select(Message.fan_id)
            .where(Message.account_id == account_id, Message.created_at >= since)
        )
        group_key = Message.fan_id
        if direction in ("in", "out"):
            q = q.where(Message.direction == direction)
            # Unary + : SQLite 3.46.1 (prod image) otherwise walks a fan_id-ordered
            # index over the whole account instead of seeking the time range.
            group_key = literal_column("+messages.fan_id")
        q = (
            q.group_by(group_key)
            .order_by(func.max(Message.created_at).desc())
        )
        if limit:
            q = q.limit(int(limit))
        ids = [int(r) for r in (await s.execute(q)).scalars().all() if r]
        if not ids:
            return []

        drop: set[int] = set()
        if exclude_bots:
            bots = (await s.execute(
                select(Fan.fan_id).where(
                    Fan.account_id == account_id,
                    Fan.fan_id.in_(ids),
                    Fan.is_bot.is_(True),
                )
            )).scalars().all()
            drop.update(int(b) for b in bots)
        if exclude_blacklisted:
            # Blacklist is global (no account scoping) — just fan_id.
            bl = (await s.execute(
                select(Blacklist.fan_id).where(Blacklist.fan_id.in_(ids))
            )).scalars().all()
            drop.update(int(b) for b in bl)

        return [i for i in ids if i not in drop]


def resolve_window_hours(value, default: float) -> float:
    """The shared None→default / 0→off convention for contact-guard windows
    (pioneered by mass_nudge): key absent/None → `default` hours; an explicit
    0 (or negative) → 0.0 = guard off; unparseable → `default`."""
    if value is None:
        return float(default)
    try:
        return max(0.0, float(value))
    except (TypeError, ValueError):
        return float(default)


async def _recent_nudged_ids(account_id: str, hours: float) -> set[int]:
    """Fan ids stamped in `NudgeState.last_nudged_at` within `hours` — the
    proactive-touch ledger mass_nudge / nudge_online / online_blast write
    INSTEAD of a `messages` row. Naive-UTC cutoff to match the stored stamps.
    `hours` None/0 → empty."""
    if not hours or hours <= 0:
        return set()
    cutoff = datetime.utcnow() - timedelta(hours=float(hours))
    async with get_session() as s:
        nudged = (await s.execute(
            select(NudgeState.fan_id).where(
                NudgeState.account_id == str(account_id),
                NudgeState.last_nudged_at.is_not(None),
                NudgeState.last_nudged_at >= cutoff,
            )
        )).scalars().all()
    return {int(n) for n in nudged}


async def _active_lease_ids(account_id: str) -> set[int]:
    """Fan ids currently holding a live FanLease (e.g. 1:1 typing hold before
    wire) so a concurrent blast never collides with an in-flight 1:1 send."""
    now = datetime.utcnow()
    async with get_session() as s:
        rows = (await s.execute(
            select(FanLease.fan_id).where(
                FanLease.account_id == str(account_id),
                FanLease.leased_until > now,
            )
        )).scalars().all()
    return {int(r) for r in rows}


async def contact_guard_excludes(
    account_id: str,
    *,
    outbound_hours: float | None = None,
    inbound_hours: float | None = None,
    either_hours: float | None = None,
    extra_ids: Iterable[int] | None = None,
    include_leases: bool = False,
) -> set[int]:
    """Fan ids a PROACTIVE touch must skip — the cross-automation contact guard.

    Unions every "we already touched them / they're already engaged" ledger:
      • `messages` outbound within `outbound_hours` — 1:1 sends AND explicit-id
        mass sends (those write optimistic rows the moment they fire),
      • `NudgeState.last_nudged_at` within `outbound_hours` — mass_nudge /
        nudge_online stamp NudgeState INSTEAD of messages (deliberate: per-fan
        rows for every nudge would reshuffle inbox previews constantly), and
        online_blast stamps its online snapshot here too
        (`stamp_broadcast_touch` — OF echoes no per-fan ids for a list send),
      • `messages` inbound within `inbound_hours` — active repliers,
      • `messages` in EITHER direction within `either_hours` — "last chatted"
        (the send-side `exclude_last_chat_hours`): a fan we OR they messaged
        recently, so a still-warm two-way chat isn't interrupted by a blast.
        Also folds in the nudge ledger (a nudge is an outbound contact),
      • with `include_leases`, fans another sender holds right now — also when
        every window is off,
      • any `extra_ids` (explicit excludes, exclude-list members, …).

    Bots/blacklisted are NOT filtered out here — this builds an EXCLUDE set,
    not an audience; dropping a blacklisted fan from the excludes would let a
    broadcast reach them. (`recent_chat_fan_ids`' defaults are for includes.)
    A window that is None/0 is off. Returns a plain set[int].
    """
    out: set[int] = {int(x) for x in (extra_ids or [])}
    if outbound_hours and outbound_hours > 0:
        out |= set(await recent_chat_fan_ids(
            account_id, hours=float(outbound_hours), direction="out",
            exclude_bots=False, exclude_blacklisted=False,
        ))
        out |= await _recent_nudged_ids(account_id, float(outbound_hours))
    if inbound_hours and inbound_hours > 0:
        out |= set(await recent_chat_fan_ids(
            account_id, hours=float(inbound_hours), direction="in",
            exclude_bots=False, exclude_blacklisted=False,
        ))
    if either_hours and either_hours > 0:
        # BOTH directions — the inbound guard above only drops fans who messaged
        # US; a warm two-way chat needs the outbound side too.
        out |= set(await recent_chat_fan_ids(
            account_id, hours=float(either_hours), direction=None,
            exclude_bots=False, exclude_blacklisted=False,
        ))
        out |= await _recent_nudged_ids(account_id, float(either_hours))
    if include_leases:
        out |= await _active_lease_ids(account_id)
    return out


def mid_funnel_fans(account_id: str, now: datetime):
    """SELECT of the fans mid-funnel. A step overdue by more than a day is stuck, not a
    conversation (#220)."""
    return (select(FunnelState.fan_id)
            .join(MassRun, FunnelState.mass_run_id == MassRun.id)
            .where(MassRun.account_id == str(account_id), FunnelState.status == "pending",
                   or_(FunnelState.next_check_at.is_(None),
                       FunnelState.next_check_at >= now - timedelta(hours=24))))


async def proactive_exclude_ids(account_id: str, *, for_of_list: bool = False) -> set[int]:
    """Fans no PROACTIVE send may touch, whatever its contact windows: hard skips,
    the global blacklist, paused, owed a custom, in a make-right, fresh mid-funnel.

    `for_of_list`: the set is mirrored into an OF list for a "fans" broadcast, so
    leave out blacklisted fans of other accounts and blacklisted/paused fans whose
    sub has expired: that broadcast cannot reach them."""
    from automations import _customs
    from automations._common import load_hard_skip_ids, load_in_resolution_fan_ids
    now = datetime.utcnow()
    blacklisted = select(Blacklist.fan_id)
    paused = select(Fan.fan_id).where(
        Fan.account_id == str(account_id), Fan.automation_paused_until > now)
    if for_of_list:
        reachable = func.coalesce(Fan.subscription_status, "") != "expired"
        blacklisted = blacklisted.join(Fan, Fan.fan_id == Blacklist.fan_id).where(
            Fan.account_id == str(account_id), reachable)
        paused = paused.where(reachable)
    out: set[int] = set()
    async with get_session() as s:
        for q in (blacklisted, paused, mid_funnel_fans(account_id, now)):
            out |= {int(x) for x in (await s.execute(q)).scalars().all()}
    return (out | await load_hard_skip_ids(account_id)
            | await load_in_resolution_fan_ids(account_id)
            | await _customs.owed_fan_ids(account_id))


# The two system exclude lists (kind='exclude'), applied by SEND TYPE:
#   MASSppvEXCLUDE — skipped from mass PPV sends (priced broadcasts)
#   MASSdmEXCLUDE  — skipped from mass DM sends (unpriced text + online blast + nudge)
# A fan on both is excluded from all mass. Mirrored to same-named pinned OF lists
# by service/lists.py.
MASSPPVEXCLUDE_LIST = "MASSppvEXCLUDE"
MASSDMEXCLUDE_LIST = "MASSdmEXCLUDE"


async def exclude_list_fan_ids(account_id: str, name: str) -> set[int]:
    """Fan ids on the account's kind='exclude' list with the given NAME
    (MASSPPVEXCLUDE or MASSDMEXCLUDE). Subtracted from the matching mass-send
    type so a flagged fan never receives that kind of broadcast.
    Local-only (of_list_id is NULL) — no OF round-trip."""
    async with get_session() as s:
        rows = (await s.execute(
            select(ListMember.fan_id).where(
                ListMember.list_id.in_(
                    select(ListModel.id).where(
                        ListModel.account_id == str(account_id),
                        ListModel.kind == "exclude",
                        ListModel.name == name,
                    )
                )
            )
        )).scalars().all()
    return {int(x) for x in rows if x is not None}


# Pending-job kinds whose payload names its recipients. These jobs sit in
# `scheduled_jobs` with a future `run_at` and write NO `messages` row until they
# fire — so the time-window contact guard (which reads `messages`) is blind to
# them. `pending_send_fan_ids` extracts their targets so a broadcast fired NOW
# doesn't double-hit a fan a ≤15-min scheduled/drip send is about to reach.
_PENDING_SEND_KINDS = ("scheduled_send", "send_mass_message", "mass_premade")


def _payload_recipient_ids(payload: dict) -> set[int]:
    """Fan ids a queued send payload targets: `fan_id` (scheduled_send 1:1) +
    `included_users`/`fan_ids` (explicit mass) + the same, nested per message
    in a mass_premade `messages` list. Non-numeric entries are dropped."""
    ids: set[int] = set()
    fid = payload.get("fan_id")
    if fid is not None:
        try:
            ids.add(int(fid))
        except (TypeError, ValueError):
            pass
    for key in ("included_users", "fan_ids"):
        for v in payload.get(key) or []:
            try:
                ids.add(int(v))
            except (TypeError, ValueError):
                pass
    for m in payload.get("messages") or []:
        if isinstance(m, dict):
            ids |= _payload_recipient_ids(m)
    return ids


async def pending_send_fan_ids(account_id: str) -> set[int]:
    """Fan ids ALREADY QUEUED for an outbound send whose `messages` row doesn't
    exist yet — the not-yet-fired scheduled / drip jobs the time-window contact
    guard can't see. Reads PENDING `scheduled_jobs` of `_PENDING_SEND_KINDS` and
    unions each payload's named recipients.

    Closes the "15-min-delay sends aren't tracked → re-runs double-hit" gap: a
    chatter's ≤15-min deferred 1:1 (`scheduled_send`) or a queued/drip broadcast
    that hasn't sent yet would otherwise slip past the guard, so a blast fired
    now re-hits a fan who is about to receive one. A job that is already firing
    is 'running' (not 'pending'), so this never cannibalises the caller's own
    recipients."""
    out: set[int] = set()
    async with get_session() as s:
        rows = (await s.execute(
            select(ScheduledJob.payload_json).where(
                ScheduledJob.account_id == str(account_id),
                ScheduledJob.status == "pending",
                ScheduledJob.kind.in_(_PENDING_SEND_KINDS),
            )
        )).scalars().all()
    for payload_json in rows:
        try:
            payload = json.loads(payload_json or "{}")
        except (ValueError, TypeError):
            continue
        if isinstance(payload, dict):
            out |= _payload_recipient_ids(payload)
    return out


async def funnel_responder_ids(account_id: str, funnel_id: int) -> set[int]:
    """Fans who ALREADY ANSWERED this funnel — the durable per-funnel dedup set
    (R1/R2). Union of:
      • the `funnel_responders` ledger (written by reply_mass_funnel at discovery
        for every confirmed opener-replier — precise + survives pruning/unsend),
      • `funnel_state` fans for any run of this funnel (belt-and-suspenders for
        fans mid-funnel whose ledger row predates this feature).
    A funnel Send subtracts these so a responder is never re-sent the opener,
    while a brand-new funnel (no rows) is unaffected. Keyed on funnel_id, so
    re-running the SAME funnel to a fresh audience still skips prior answerers
    (a future 'reset responders' action would DELETE the ledger rows)."""
    out: set[int] = set()
    async with get_session() as s:
        led = (await s.execute(
            select(FunnelResponder.fan_id).where(
                FunnelResponder.account_id == str(account_id),
                FunnelResponder.funnel_id == int(funnel_id),
            )
        )).scalars().all()
        out |= {int(x) for x in led}
        st = (await s.execute(
            select(FunnelState.fan_id)
            .join(MassRun, FunnelState.mass_run_id == MassRun.id)
            .where(
                MassRun.account_id == str(account_id),
                MassRun.funnel_id == int(funnel_id),
            )
        )).scalars().all()
        out |= {int(x) for x in st}
    return out


async def close_funnel_discovery_for_queue(
    account_id: str, queue_id: int | None = None, mass_run_id: int | None = None,
) -> int | None:
    """Stamp a funnel `mass_run`'s `discovery_closed_at` (idempotent) when its
    first mass is unsent/deleted — so reply_mass_funnel STOPS enrolling NEW
    repliers off it (#R4). The walker keeps advancing already-engaged fans until
    a purchase halts them (#30). Resolve by `mass_run_id` (validated to the
    account) if given, else the most recent funnel `MassRun` by
    (account_id, queue_id, funnel_id IS NOT NULL). Non-funnel runs are a no-op.
    Returns the closed mass_run_id, or None if unresolved (logged, never raises).
    Called from every unsend path (unsend_messages per-target + cache sweep, and
    the manual DELETE /messages/queue endpoint)."""
    async with get_session() as s:
        run = None
        if mass_run_id is not None:
            run = await s.get(MassRun, int(mass_run_id))
            if run is not None and run.account_id != str(account_id):
                run = None
        if run is None and queue_id is not None:
            run = (await s.execute(
                select(MassRun).where(
                    MassRun.account_id == str(account_id),
                    MassRun.queue_id == int(queue_id),
                    MassRun.funnel_id.is_not(None),
                ).order_by(MassRun.id.desc())
            )).scalars().first()
        if run is None:
            log.info("close_funnel_discovery unresolved account=%s queue=%s run=%s",
                     account_id, queue_id, mass_run_id)
            return None
        if run.funnel_id is None:
            return None  # not a funnel run → nothing to close
        if run.discovery_closed_at is None:  # idempotent
            run.discovery_closed_at = datetime.utcnow()
        return int(run.id)


async def resolve_mass_audience(
    account_id: str,
    *,
    included_users: list[int] | None = None,
    excluded_users: list[int] | None = None,
    recent_chat_hours: float | None = None,
    recent_chat_limit: int | None = None,
    exclude_replied_hours: float | None = None,
    exclude_inbound_hours: float | None = None,
    exclude_last_chat_hours: float | None = None,
    exclude_funnel_responders: int | None = None,
    unread_limit: int | None = None,
    exclude_pending_sends: bool = True,
    exclude_list_name: str | None = None,
    client=None,
) -> dict:
    """Merge the DB/OF-sourced audience knobs into explicit include/exclude
    fan-id lists — the SAME resolution the relay's `/messages/queue` handler
    does, lifted out so the automation path (mass_premade → send_mass_message)
    targets the identical audience as the Mass Online composer.

    ADD to the include set:
      • `recent_chat_hours` (capped to `recent_chat_limit`) — fans we exchanged
        a message with recently (newest first, from the local `messages` table),
      • `unread_limit` — fans with unread messages (the OF "Unread" inbox tab;
        needs an OF `client` — one is built lazily off-thread if not given).
    ADD to the exclude set (via `contact_guard_excludes` — any outbound TOUCH,
    so nudges stamped only in NudgeState count too, and bots/blacklisted are
    kept in the excludes):
      • `exclude_replied_hours` — fans we sent an OUTBOUND message to (or
        nudged) recently,
      • `exclude_inbound_hours` — fans who messaged us INBOUND recently.

    Bots + blacklisted fans are dropped from the INCLUDE side by
    `recent_chat_fan_ids`. Returns `{"included_users": [...],
    "excluded_users": [...]}` (deduped, order kept).
    """
    included = list(included_users or [])
    excluded = list(excluded_users or [])

    if recent_chat_hours:
        recent_ids = await recent_chat_fan_ids(
            account_id, hours=recent_chat_hours, limit=recent_chat_limit,
        )
        included = list(dict.fromkeys([*included, *recent_ids]))

    if unread_limit:
        c = client
        if c is None:
            # Off-thread: building the client + the unread lookup are blocking.
            import automation_executor as ax
            c = await asyncio.to_thread(ax._make_client, account_id)
        unread_ids = await asyncio.to_thread(
            lambda: c.unread_chat_fan_ids(max_fans=int(unread_limit))
        )
        included = list(dict.fromkeys([*included, *unread_ids]))

    if exclude_replied_hours or exclude_inbound_hours or exclude_last_chat_hours:
        guard = await contact_guard_excludes(
            account_id,
            outbound_hours=exclude_replied_hours,
            inbound_hours=exclude_inbound_hours,
            either_hours=exclude_last_chat_hours,
            include_leases=True,
        )
        excluded += sorted(guard)

    # Type-specific opt-out: subtract the matching mass-exclude list's members
    # (MASSPPVEXCLUDE for priced sends, MASSDMEXCLUDE for DM sends). Added to
    # `excluded` so they drop from the explicit userIds set below AND feed
    # `ensure_exclude_list` for list/online audiences. Caller passes the name by
    # send type; None → no list applied.
    opt_out_excluded: list[int] = []
    if exclude_list_name:
        opt_out_excluded = sorted(await exclude_list_fan_ids(account_id, exclude_list_name))
        excluded += opt_out_excluded

    # Pending/queued sends the messages-based guards can't see yet: a ≤15-min
    # scheduled 1:1 or a drip/queued broadcast writes no `messages` row until it
    # fires, so a blast now would double-hit a fan who's already about to be
    # reached. Exclude their queued targets. Always-on; pass
    # exclude_pending_sends=False to skip. See `pending_send_fan_ids`.
    if exclude_pending_sends:
        excluded += sorted(await pending_send_fan_ids(account_id))

    # ── Funnel-responder dedup (R1/R2): drop fans who already answered THIS
    #    funnel. `skipped_funnel_responders` = the ones actually about to be sent
    #    (in the resolved include set) — that's the count the UI prints. The full
    #    responder set is added to `excluded` so the caller's list-exclude path
    #    (Auto_Exclude) also drops them for a list/online audience. For a list
    #    send the caller materializes members into `included` first (D6), so the
    #    intersection below reflects the real skipped recipients.
    skipped_responders: list[int] = []
    responders_total = 0
    if exclude_funnel_responders:
        resp = await funnel_responder_ids(account_id, int(exclude_funnel_responders))
        if resp:
            responders_total = len(resp)
            inc_set = {int(i) for i in included}
            skipped_responders = sorted(inc_set & resp)
            excluded += sorted(resp)
    excluded = list(dict.fromkeys(excluded))

    # Subtract excludes from the explicit include set HERE — OF's queue body
    # has no per-user exclusion field (`excludedUsers` is silently dropped;
    # verified live 2026-06-12), so excluded ids left inside `userIds` WOULD
    # receive the blast. List/online audiences need `ensure_exclude_list`.
    excl_set = {int(x) for x in excluded}
    included = [i for i in included if int(i) not in excl_set]

    return {
        "included_users": included,
        "excluded_users": excluded,
        "opt_out_excluded": opt_out_excluded,
        # Precise "removed from THIS send" (responders ∩ explicit includes).
        "skipped_funnel_responders": skipped_responders,
        # All known answerers for the funnel (ALL are excluded, incl. via the
        # Auto_Exclude list for OF-native audiences we can't enumerate locally) —
        # the honest "N already answered" number for a list/online funnel launch.
        "funnel_responders_total": responders_total,
    }


# A pool of OF lists WE created, one `lists` row (kind auto_exclude) each, found
# by the recorded id only. A broadcast leases one until its send time + the lease
# (OF may resolve `excludedLists` after the POST returns); a leased list is never
# emptied. The lease is never shortened, so a failed or cancelled refill keeps it,
# except one OF refused outright (`_release_exclude_list`).
AUTO_EXCLUDE_KIND = "auto_exclude"
AUTO_EXCLUDE_LEASE = BROADCAST_LIST_HOLD_WINDOW
AUTO_EXCLUDE_POOL_CAP = 8
# OF refuses a whole bulk add over one unlistable fan and names him. More than
# this share refused is not stragglers: fail closed (PR #140 live: 97 of 695).
_REFUSED_MAX_SHARE = 0.25


_LIST_PAGE = 100
_MAX_INT64 = (1 << 63) - 1


def _valid_pos_int(v) -> int | None:
    if isinstance(v, bool):
        return None
    if isinstance(v, int):
        return v if 0 < v <= _MAX_INT64 else None
    if isinstance(v, str) and v.isascii() and v.isdigit():
        if len(v) > 20:
            return None
        iv = int(v)
        return iv if 0 < iv <= _MAX_INT64 else None
    return None


def _valid_nonneg_int(v) -> int | None:
    if isinstance(v, bool):
        return None
    if isinstance(v, int):
        return v if v >= 0 else None
    if isinstance(v, str) and v.isascii() and v.isdigit():
        return int(v)
    return None


def _valid_row_id(v) -> int | str | None:
    pos = _valid_pos_int(v)
    if pos is not None:
        return pos
    if isinstance(v, str):
        s = v.strip()
        if s:
            return s
    return None


def _valid_int_id(v) -> int | None:
    return _valid_pos_int(v)


def _page_items_strict(r) -> tuple[list[dict] | None, bool | None]:
    """Validate a single paged OF response. Returns (items, has_more) or (None, None)
    if the page is malformed (None, error envelope, wrong type, non-dict items).
    `has_more=None` means the response gave no pagination flag (bare list or dict
    missing `hasMore`) so the pager MUST keep paging until an empty page."""
    if isinstance(r, list):
        items = r
        has_more: bool | None = None
    elif isinstance(r, dict):
        if (
            "error" in r
            or "errors" in r
            or ("success" in r and r["success"] is not True)
            or ("skipped" in r and r["skipped"] is not False and r["skipped"] is not None)
            or "list" not in r
            or not isinstance(r["list"], list)
        ):
            return None, None
        if "hasMore" in r:
            hm = r["hasMore"]
            if not isinstance(hm, bool):
                return None, None
            has_more = hm
        else:
            has_more = None
        items = r["list"]
    else:
        return None, None
    for it in items:
        if not isinstance(it, dict):
            return None, None
    return items, has_more


def _page_all_detailed(
    fetch, *, require_int_ids: bool = False, require_row_ids: bool = False,
    max_pages: int = 200,
) -> tuple[list[dict], bool, str | None]:
    """Paged OF reader returning `(rows, incomplete, reason)`.
    `reason` is None when complete, or one of `malformed_page`, `invalid_id`,
    `duplicate_in_page`, `empty_with_has_more`, `empty_after_has_more`,
    `overlap`, `repeated_page`, `backstop`."""
    import of_client as _ofc
    start_epoch = _ofc.shutdown_epoch()
    out: list[dict] = []
    seen_ids: set = set()
    offset = 0
    prev_has_more: bool | None = None
    for page in range(max_pages):   # backstop in PAGES: 200 is 20k rows at 100 a page, 10k at 50
        if _ofc.was_shutdown_since(start_epoch):
            return out, True, "shutdown"
        r = fetch(offset)
        items, has_more = _page_items_strict(r)
        if items is None:
            log.warning("_page_all_checked: page %d (offset %d) malformed (%s) — marked incomplete",
                        page, offset, type(r).__name__)
            return out, True, "malformed_page"
        prior_seen = set(seen_ids)
        page_seen: set = set()
        added = 0
        cross_page_dup = False
        for it in items:
            raw_iid = it.get("id")
            if require_int_ids:
                iid = _valid_pos_int(raw_iid)
                if iid is None:
                    log.warning("_page_all_checked: page %d (offset %d) invalid row id=%r — marked incomplete",
                                page, offset, raw_iid)
                    return out, True, "invalid_id"
            elif require_row_ids:
                iid = _valid_row_id(raw_iid)
                if iid is None:
                    log.warning("_page_all_checked: page %d (offset %d) missing/invalid list id=%r — marked incomplete",
                                page, offset, raw_iid)
                    return out, True, "invalid_id"
            else:
                iid = raw_iid
            if iid is not None:
                if iid in page_seen:
                    if require_int_ids or require_row_ids:
                        log.warning("_page_all_checked: page %d (offset %d) duplicate id=%r within page — marked incomplete",
                                    page, offset, iid)
                        return out, True, "duplicate_in_page"
                    continue
                page_seen.add(iid)
                if iid in prior_seen:
                    cross_page_dup = True
                    continue
                seen_ids.add(iid)
            out.append(it)
            added += 1
        if not items:
            if has_more is True:
                log.warning("_page_all_checked: page %d (offset %d) empty with hasMore "
                            "(%d rows read) — marked incomplete", page, offset, len(out))
                return out, True, "empty_with_has_more"
            if prev_has_more is True:
                log.warning("_page_all_checked: page %d (offset %d) empty after prior hasMore=True "
                            "(%d rows read) — marked incomplete", page, offset, len(out))
                return out, True, "empty_after_has_more"
            return out, False, None
        if added == 0:
            log.warning("_page_all_checked: page %d (offset %d) added nothing new "
                        "(%d rows read) — repeated page, marked incomplete", page, offset, len(out))
            return out, True, "repeated_page"
        if cross_page_dup:
            log.warning("_page_all_checked: page %d (offset %d) overlapped earlier page while adding "
                        "%d row(s) — shifting pagination, marked incomplete", page, offset, added)
            return out, True, "overlap"
        if has_more is False:
            return out, False, None
        prev_has_more = has_more
        offset += len(items)
    log.warning("_page_all hit the %d-page backstop (%d rows) — repeated-page "
                "guard never fired; result may be truncated", max_pages, len(out))
    return out, True, "backstop"


def _page_all_checked(
    fetch, *, require_int_ids: bool = False, require_row_ids: bool = False,
) -> tuple[list[dict], bool]:
    """`_page_all` plus an explicit truncation/incomplete flag: (rows, incomplete).
    Callers acting on exclusions/rosters/list-creation must treat an incomplete
    crawl as a FAILED read, never as a complete snapshot."""
    rows, incomplete, _ = _page_all_detailed(
        fetch, require_int_ids=require_int_ids, require_row_ids=require_row_ids,
    )
    return rows, incomplete


def read_all_of_lists(client) -> tuple[list[dict], bool]:
    """Every OF list of the account: (rows, incomplete). Blocking. Create a list only
    after a complete read, or it may be a duplicate."""
    return _page_all_checked(
        lambda off: client.get_lists(limit=_LIST_PAGE, offset=off),
        require_row_ids=True,
    )


class AudienceUnknown(ValueError):
    """Fail-closed error when an exclude/include list cannot be read completely."""


class _RefillRefused(RuntimeError):
    """OF answered every write of a refill, but the guard list is not usable."""


_BROADCAST_LISTS = frozenset({"fans", "following"})


def split_excluded_lists(user_lists, excluded_lists) -> tuple[list, list[str], list[str]]:
    """Validate and split `excluded_lists` into `(kept_user_lists, custom_ids, builtins)`.
    Rejects blank entries and invalid numeric ids (`0`, `000`) in either list
    and unknown entries in `excluded_lists`. Canonicalizes numeric list ids
    (e.g. `"0123"` -> `"123"`) so identical include/exclude pairs always cancel.
    OF silently drops built-in names in `excludedLists`, so built-ins are stripped
    from `user_lists` and returned separately for member-level mirroring."""
    norm_user_lists: list[str] = []
    for raw in (user_lists or ()):
        s = str(raw).strip()
        if not s:
            raise AudienceUnknown("user_lists cannot contain blank entries — nothing was sent.")
        if s.isascii() and s.isdigit():
            pos = _valid_pos_int(s)
            if pos is None:
                raise AudienceUnknown(f"Invalid list id {raw!r} in user_lists — nothing was sent.")
            norm_user_lists.append(str(pos))
        else:
            norm_user_lists.append(s)

    custom: list[str] = []
    builtins: list[str] = []
    seen_custom: set[str] = set()
    seen_builtins: set[str] = set()
    for raw in (excluded_lists or ()):
        s = str(raw).strip()
        if not s:
            raise AudienceUnknown("excluded_user_lists cannot contain blank entries — nothing was sent.")
        low = s.lower()
        if low in _BROADCAST_LISTS:
            if low not in seen_builtins:
                seen_builtins.add(low)
                builtins.append(low)
        elif s.isascii() and s.isdigit():
            pos = _valid_pos_int(s)
            if pos is None:
                raise AudienceUnknown(f"Invalid excluded list id {raw!r} — nothing was sent.")
            canon = str(pos)
            if canon not in seen_custom:
                seen_custom.add(canon)
                custom.append(canon)
        else:
            raise AudienceUnknown(
                f"Unknown excluded list {raw!r} — audience can't be resolved. Nothing was sent.")
    kept = [
        u for u in norm_user_lists
        if u.lower() not in seen_builtins and u not in seen_custom
    ]
    return kept, custom, builtins


def nobody_left_refusal(asked: int, listed_out: int) -> str:
    if listed_out:
        return (f"nobody left to send to: the excluded lists hold all {listed_out} fan(s) "
                "left after exclude checks; nothing was sent")
    if asked:
        return (f"nobody left to send to: {asked} of {asked} fan(s) skipped "
                "(excluded, opted out, or already queued); nothing was sent")
    return "nobody left to send to: no fan, list or online audience picked; nothing was sent"


def list_member_ids_blocking(client, list_id: int) -> tuple[set[int], bool]:
    """Read custom OF list members; tolerates OF's tail-repeat quirk ONLY when
    the crawl stopped strictly on a clean repeated page AND `get_list(list_id)`
    returns valid non-error metadata for this exact `list_id` whose `usersCount`
    matches the exact number of unique ids read."""
    import of_client as _ofc
    start_epoch = _ofc.shutdown_epoch()
    pages: list[list[int]] = []

    def fetch(off):
        r = client.list_users_in(list_id, limit=_LIST_PAGE, offset=off)
        items, _ = _page_items_strict(r)
        if items is not None:
            parsed = [_valid_pos_int(it.get("id")) for it in items]
            if all(p is not None for p in parsed):
                pages[:] = [*pages[-1:], [int(p) for p in parsed if p is not None]]
        return r

    rows, incomplete, reason = _page_all_detailed(fetch, require_int_ids=True)
    ids: set[int] = set()
    for u in rows:
        uid = _valid_pos_int(u.get("id"))
        if uid is None:
            return ids, True
        ids.add(uid)

    tail_repeat = (
        reason == "repeated_page"
        and len(pages) == 2
        and bool(pages[1])
        and pages[0] == pages[1]
    )
    if (
        incomplete
        and tail_repeat
        and not _ofc.was_shutdown_since(start_epoch)
        and callable(getattr(client, "get_list", None))
    ):
        # Propagate upstream errors (429, 404, 401/dead session) identically to
        # `list_users_in` so callers classify rate limits, missing lists, and
        # dead sessions instead of silently downgrading them to incomplete.
        meta = client.get_list(list_id)
        if (
            isinstance(meta, dict)
            and "error" not in meta
            and "errors" not in meta
            and ("success" not in meta or meta["success"] is True)
            and ("skipped" not in meta or meta["skipped"] is False or meta["skipped"] is None)
            and _valid_pos_int(meta.get("id")) == int(list_id)
        ):
            count = _valid_nonneg_int(meta.get("usersCount"))
            if count is not None and count == len(ids):
                incomplete = False
    return ids, incomplete


def _read_exclude_list_members_blocking(client, names: list[str]) -> set[int]:
    drop: set[int] = set()
    for raw in names:
        name = str(raw).strip().lower()
        try:
            if name == "fans":
                got, incomplete = _ids_from_pages(
                    lambda off: client.subscribers(type="active", limit=_ROSTER_PAGE, offset=off))
            elif name == "following":
                got, incomplete = _ids_from_pages(
                    lambda off: client.following(type="active", limit=_ROSTER_PAGE, offset=off))
            elif name.isascii() and name.isdigit():
                got, incomplete = list_member_ids_blocking(client, int(name))
            else:
                raise AudienceUnknown(
                    f"Unknown excluded list {raw!r} — audience can't be resolved. Nothing was sent.")
        except AudienceUnknown:
            raise
        except Exception as e:
            raise AudienceUnknown(
                f"Couldn't read who is on excluded list {raw!r} ({e}) — nothing was sent."
            ) from e
        if incomplete:
            raise AudienceUnknown(
                f"Couldn't read excluded list {raw!r} in full (incomplete crawl) — nothing was sent.")
        drop |= got
    return drop


async def read_exclude_list_members(client, excluded_lists) -> set[int]:
    excl = [str(n).strip() for n in (excluded_lists or []) if str(n).strip()]
    if not excl:
        return set()
    return await asyncio.to_thread(_read_exclude_list_members_blocking, client, excl)


async def drop_exclude_list_members(client, ids: Iterable, excluded_lists) -> list[int]:
    """Subtract members of `excluded_lists` from explicit `ids`, fail-closed.
    OF's `excludedLists` is verified on list audiences only, not explicit `userIds`."""
    id_list = [int(i) for i in ids]
    excl = [str(n).strip() for n in (excluded_lists or []) if str(n).strip()]
    if not excl or not id_list:
        return id_list
    drop = await read_exclude_list_members(client, excl)
    return [i for i in id_list if i not in drop]


def _page_all(fetch):
    """Page an OF list endpoint to exhaustion, CAP-AGNOSTIC. `fetch(offset)`
    returns one page. Two shapes (both verified live 2026-06-12):
      • `/lists?format=infinite` → `{list, hasMore}` envelope — trust hasMore
        (OF honours limit=100 but may page; never guess from page length).
      • `/lists/{id}/users` → a BARE list with NO hasMore — page until an EMPTY
        page, so it's correct whatever page size OF actually honours (a short-
        page stop would under-read if OF ever caps below our requested limit).
    Without exhaustive paging, an exclude list with >1 page of members would
    only read page 1 and wrongly drop everyone past it as 'stale'.

    Guards (2026-07-04): some OF endpoints IGNORE `offset` and report
    hasMore=true forever (verified live on /users/me/stats/messages/group) —
    an unguarded exhaustion loop then spins forever inside a to_thread worker
    on the mass-broadcast hot path. Dedup by item id and stop on a page that
    adds nothing new, plus a hard page ceiling as the backstop."""
    return _page_all_checked(fetch)[0]


_ROSTER_PAGE = 50            # OF caps subscriber pages low; offset math is len-based


def _ids_from_pages(fetch) -> tuple[set[int], bool]:
    """(user ids, incomplete) for any paged OF user list. Blocking.
    Marks incomplete immediately if the pager reports truncation/malformed shape
    OR if any returned row lacks a valid integer `id`."""
    rows, truncated = _page_all_checked(fetch, require_int_ids=True)
    ids: set[int] = set()
    for u in rows:
        uid = _valid_int_id(u.get("id"))
        if uid is None:
            return ids, True
        ids.add(uid)
    return ids, truncated


def resolve_recipients_blocking(
    client,
    *,
    user_lists: Iterable | None = None,
    included_users: Iterable[int] | None = None,
    excluded_users: Iterable[int] | None = None,
    excluded_user_lists: Iterable | None = None,
    filters: dict | None = None,
    online_only: bool = False,
) -> list[int] | None:
    """WHO OF WILL ACTUALLY SEND THIS BLAST TO — read off OF's own rosters at send
    time — or `None` when that cannot be known. Blocking; call via
    `asyncio.to_thread`. Recorded on `mass_runs.recipients_json` so the chat engine
    can splice the blast into a replier's history within a second of the send.

    WHY IT IS READ AND NOT INFERRED. A `userLists` send writes no per-fan rows, so
    the obvious cheap answer is "everyone in our `fans` table minus
    `excluded_users`". Measured on prod (plans/blast-splice §0.3) that answer is
    wrong for 4 of the 27 chat fans on the incident account — expired subscribers
    OF silently skips, with nothing local that says so: `fans.subscription_status`
    is NULL on all 866 fans of the two blast accounts and `fans.source` is
    upgrade-only. Splicing a man a blast he never received puts words in his mouth
    in HER prompt, which is worse than splicing nothing at all.

    FAILS CLOSED, always, and every branch below is a refusal rather than a
    best-effort answer:
      • `filters` / `online_only` — "online right now" is a moment, not a roster;
        by the time we could page it the set has moved,
      • a `user_lists` entry that is neither `fans`/`following` nor a numeric OF
        list id — we do not know what OF resolved it to,
      • ANY crawl that reports truncation (`_page_all_checked`'s flag) or raises —
        a short read would silently drop everyone past the ceiling and mark them
        non-recipients.
    A refusal returns None, the caller leaves `recipients_json` NULL, and the run is
    simply never spliced (ai_chatter counts it as `blast_splice_unknown_audience`).
    NEVER a partial set: a half-recorded audience is indistinguishable from a
    complete one at read time.

    The remaining over-approximation is a fan on the roster whom OF still skipped
    (blocked, restricted, un-DMable) — the same permanent stragglers
    `_refill_exclude_list_blocking` below already tolerates, and the reason §7's live
    check compares `len(recipients)` against the `chat_queue_finish.total` frame
    rather than demanding equality."""
    if filters or online_only:
        # Not a failure — a deliberate refusal, and the common one (Mass Online).
        log.info("resolve_recipients: online/filtered audience is not a roster "
                 "— leaving the run unrecorded")
        return None
    try:
        ids: set[int] = {int(x) for x in (included_users or []) if x is not None}
        for raw in (user_lists or []):
            name = str(raw).strip().lower()
            if name == "fans":
                got, truncated = _ids_from_pages(
                    lambda off: client.subscribers(
                        type="active", limit=_ROSTER_PAGE, offset=off))
            elif name == "following":
                got, truncated = _ids_from_pages(
                    lambda off: client.following(
                        type="active", limit=_ROSTER_PAGE, offset=off))
            elif name.isdigit():
                # A custom OF list id passed straight through to `userLists`.
                got, truncated = list_member_ids_blocking(client, int(name))
            else:
                log.warning("resolve_recipients: unknown user_list %r — audience "
                            "not recorded", raw)
                return None
            if truncated:
                log.warning("resolve_recipients: %r crawl hit the paging backstop "
                            "— audience not recorded", raw)
                return None
            ids |= got

        # Every exclusion WE sent, crawled rather than assumed — `excluded_user_lists`
        # holds the AUTOFENCE list and Auto_Exclude (which is where the per-fan
        # `excluded_users` of a list audience actually land: OF's queue body has no
        # per-user exclusion field, see `ensure_exclude_list`).
        excl: set[int] = {int(x) for x in (excluded_users or []) if x is not None}
        for lid in (excluded_user_lists or []):
            got, truncated = list_member_ids_blocking(client, int(lid))
            if truncated:
                log.warning("resolve_recipients: exclude list %r crawl hit the "
                            "paging backstop — audience not recorded", lid)
                return None
            excl |= got

        return sorted(ids - excl)
    except Exception:
        # The send already succeeded by the time we are called. A roster we could
        # not read costs a splice and nothing else, so it is a WARNING and a None.
        log.warning("resolve_recipients failed — audience not recorded",
                    exc_info=True)
        return None


def _refused_ids(e: Exception, list_id: int) -> dict[int, str]:
    """Fan ids OF named in a refused bulk add, with its reason:
    400 {errors: {list: {fan: [why]}}}."""
    resp = getattr(e, "response", None)
    if getattr(resp, "status_code", None) != 400:
        return {}
    try:
        named = resp.json()["errors"][str(list_id)]
        return {int(k): str(v)[:120] for k, v in named.items()}
    except (ValueError, TypeError, KeyError, AttributeError):
        return {}


def _name_ids(ids: list[int]) -> str:
    more = f" and {len(ids) - 20} more" if len(ids) > 20 else ""
    return ", ".join(map(str, ids[:20])) + more


def _refill_exclude_list_blocking(
    client, list_id: int, ids: set[int], *, strict_ids: set[int] | None = None,
) -> None:
    """Empty OF list `list_id` (one WE created) and fill it with `ids`.
    Blocking (sync OF client), call via asyncio.to_thread.

    A bulk add is all-or-nothing: one fan OF will not list (deleted, blocked, the
    creator herself) refuses the whole chunk, and the 400 names him (verified live
    2026-12-27). Soft background guard stragglers are dropped and the chunk resent,
    subject to _REFUSED_MAX_SHARE. Any id in `strict_ids` (operator-selected
    exclusions such as Smart List excludes or built-in list excludes) MUST land
    on the exclude list — if OF refuses one, fail closed with AudienceUnknown."""
    list_id = int(list_id)
    strict = {int(x) for x in (strict_ids or ())}
    client.clear_list(list_id)

    todo = sorted(ids)
    refused: dict[int, str] = {}
    for i in range(0, len(todo), LIST_ADD_BATCH):
        chunk = todo[i:i + LIST_ADD_BATCH]
        while chunk:
            try:
                added = client.add_users_to_list(list_id, chunk)
            except Exception as e:  # noqa: BLE001 — re-raised unless OF named the fans
                bad = {u: why for u, why in _refused_ids(e, list_id).items() if u in chunk}
                if not bad:
                    raise
                strict_bad = sorted(strict & set(bad))
                if strict_bad:
                    raise AudienceUnknown(
                        f"OnlyFans will not list excluded fan(s) {_name_ids(strict_bad)} "
                        f"({bad[strict_bad[0]]}). Remove them from the exclude list and "
                        "send again. Nothing was sent."
                    ) from e
                refused.update(bad)
                if len(refused) > max(5, _REFUSED_MAX_SHARE * len(ids)):
                    raise _RefillRefused(
                        f"auto_exclude: OF refused {len(refused)} of {len(ids)} ids "
                        f"(e.g. {next(iter(refused.values()))!r}) — guard not trusted") from e
                chunk = [u for u in chunk if u not in bad]
                continue
            missing = set(chunk) - added
            if missing:
                strict_miss = sorted(strict & missing)
                if strict_miss:
                    raise AudienceUnknown(
                        f"OnlyFans did not confirm excluded fan(s) {_name_ids(strict_miss)}. If this "
                        "repeats, remove them from the exclude list. Nothing was sent."
                    )
                raise _RefillRefused(
                    f"auto_exclude: OF did not confirm {len(missing)} of {len(chunk)} adds")
            break
    if len(refused) == len(ids):
        raise _RefillRefused("auto_exclude: no ids could be listed — exclude guard is empty")
    if refused:
        log.warning("auto_exclude partial of-list=%s added=%d refused=%d reasons=%s",
                    list_id, len(ids) - len(refused), len(refused),
                    sorted(set(refused.values()))[:5])


def _list_gone(e: Exception) -> bool:
    return getattr(getattr(e, "response", None), "status_code", None) == 404


async def hold_exclude_lists(account_id: str, list_ids: Iterable,
                             *, hold_until: datetime | None = None) -> datetime:
    """Extend the lease of every pool list among `list_ids` (OF ids; names and
    other lists are ignored) to max(now, hold_until) + AUTO_EXCLUDE_LEASE, never
    shortening it. A send that picks a pool list itself (user_lists /
    excluded_user_lists) calls this under broadcast_lock, or the next broadcast
    refills that list before OF resolves the send. Returns the lease end."""
    until = max(datetime.utcnow(), hold_until or datetime.min) + AUTO_EXCLUDE_LEASE
    ids = {int(x) for x in (list_ids or []) if str(x).strip().isdigit()}
    if ids:
        meta = json.dumps({"leased_until": until.isoformat()})
        async with get_session() as s:
            for r in (await s.execute(select(ListModel).where(
                    ListModel.account_id == str(account_id),
                    ListModel.kind == AUTO_EXCLUDE_KIND,
                    ListModel.of_list_id.in_(ids)))).scalars():
                if (cur := _leased_until(r)) is not None and cur < until:
                    r.sync_meta_json = meta
    return until


async def _lease_exclude_list(account_id: str, client, until: datetime) -> tuple[int, int]:
    """Lease a free pool list until `until` and COMMIT that before it is touched.
    Returns (row id, OF list id). Callers hold broadcast_lock(account_id).
    synced_at is stamped on the claim so a list whose refill keeps failing goes
    behind the other free ones."""
    import of_list_ownership as _ownership

    now = datetime.utcnow()
    meta = json.dumps({"leased_until": until.isoformat()})
    async with get_session() as s:
        await _ownership.lock_account_of_lists(s, str(account_id))
        rows = (await s.execute(select(ListModel).where(
            ListModel.account_id == str(account_id),
            ListModel.kind == AUTO_EXCLUDE_KIND,
            ListModel.of_list_id.isnot(None)))).scalars().all()
        pool = [r for r in rows if _leased_until(r) is not None]
        free = sorted((r for r in pool if _leased_until(r) <= now),
                      key=lambda r: r.synced_at or datetime.min)
        for cand in free:
            conflict = await _ownership.of_list_ownership_conflict(
                s,
                str(account_id),
                int(cand.of_list_id),
                caller_kind=AUTO_EXCLUDE_KIND,
                exclude_list_row_id=int(cand.id),
            )
            if conflict is not None:
                log.error(
                    "auto_exclude: skipping conflicting pool row %s (%s) — %s",
                    cand.id, cand.name, conflict,
                )
                continue
            cand.sync_meta_json, cand.synced_at = meta, now
            return cand.id, int(cand.of_list_id)
        if len(pool) >= AUTO_EXCLUDE_POOL_CAP:
            raise RuntimeError(f"auto_exclude: all {len(pool)} exclude lists are leased")
        names = {r.name for r in rows}
        name = next(n for i in range(1, len(rows) + 2) if (n := f"Auto_Exclude_{i}") not in names)
    created = await asyncio.to_thread(client.create_list, name)
    of_id = _valid_pos_int(created.get("id") if isinstance(created, dict) else None)
    if of_id is None:
        raise RuntimeError(f"auto_exclude: OF create_list({name!r}) returned invalid list id")
    async with get_session() as s:
        await _ownership.lock_account_of_lists(s, str(account_id))
        conflict = await _ownership.of_list_ownership_conflict(
            s, str(account_id), of_id, caller_kind=AUTO_EXCLUDE_KIND,
        )
        if conflict is not None:
            raise RuntimeError(f"auto_exclude: refusing to claim {conflict}")
        row = ListModel(account_id=str(account_id), kind=AUTO_EXCLUDE_KIND, is_system=True,
                        name=name, of_list_id=of_id, sync_meta_json=meta, synced_at=now)
        s.add(row)
        await s.flush()
        post_conflict = await _ownership.of_list_ownership_conflict(
            s, str(account_id), of_id, caller_kind=AUTO_EXCLUDE_KIND,
            exclude_list_row_id=int(row.id),
        )
        if post_conflict is not None:
            raise RuntimeError(f"auto_exclude: refusing to claim {post_conflict}")
        return row.id, of_id


async def _release_exclude_list(row_id: int) -> None:
    """End the lease of a list no send will use: kept 30 min, eight refused tries
    would lease the whole pool."""
    try:
        async with get_session() as s:
            row = await s.get(ListModel, row_id)
            if row is not None:
                row.sync_meta_json = json.dumps({"leased_until": datetime.utcnow().isoformat()})
    except Exception:
        log.warning("auto_exclude: lease release failed row=%s", row_id, exc_info=True)


async def ensure_exclude_list(
    account_id: str,
    ids: Iterable[int],
    *,
    client=None,
    hold_until: datetime | None = None,
    strict_ids: Iterable[int] | None = None,
) -> int | None:
    """Put exactly `ids` on a leased Auto_Exclude OF list and return its id —
    the ONLY way to exclude individual fans from a `userLists`/online
    broadcast. OF's queue endpoint has no per-user exclusion field (verified
    live 2026-06-12: `excludedUsers` is silently dropped) but DOES honor
    `excludedLists`, so callers pass the returned id via `excluded_user_lists`.

    `hold_until` (naive UTC) is a scheduled send's fire time: the list stays
    leased until then + AUTO_EXCLUDE_LEASE. Call under broadcast_lock.

    Returns None for an empty `ids` (nothing to exclude — don't attach the
    list, it may hold stale members from a previous run). Raises on OF
    errors and when every pool list is leased: callers decide whether to fail
    the broadcast (recommended — a blast without its guard is exactly the bug
    this exists to fix) or warn.
    """
    idset = {int(x) for x in (ids or set())}
    if not idset:
        return None
    import automation_executor as ax
    c = client
    if c is None:
        c = await asyncio.to_thread(ax._make_client, account_id)
    until = max(datetime.utcnow(), hold_until or datetime.min) + AUTO_EXCLUDE_LEASE
    strict_set = {int(x) for x in (strict_ids or ())}
    for retry in (False, True):
        row_id, of_id = await _lease_exclude_list(account_id, c, until)
        try:
            await asyncio.to_thread(
                _refill_exclude_list_blocking, c, of_id, idset, strict_ids=strict_set,
            )
            # A long refill can outlast the claim-time lease: restart it from now.
            until = await hold_exclude_lists(account_id, [of_id], hold_until=hold_until)
            break
        except Exception as e:
            if retry or not _list_gone(e):
                # Only when OF answered every write: after a timeout or a 5xx an add
                # may still land on this list, so it keeps its lease.
                if isinstance(e, (AudienceUnknown, _RefillRefused)) or ax.is_refused_send(e):
                    await _release_exclude_list(row_id)
                raise
            # Deleted on OF: retire the row, or it stays oldest-free and fails every send.
            log.warning("auto_exclude list %s gone on OF (account=%s) — retired", of_id, account_id)
            async with get_session() as s:
                row = await s.get(ListModel, row_id)
                if row is not None:
                    await s.delete(row)
    log.info("auto_exclude synced account=%s list=%s ids=%d leased_until=%s",
             account_id, of_id, len(idset), until.isoformat())
    return of_id


async def stamp_broadcast_touch(
    account_id: str,
    fan_ids: Iterable[int],
    *,
    now: datetime | None = None,
) -> int:
    """Record a list/online broadcast's send-time audience snapshot in
    NudgeState.last_nudged_at so the NEXT proactive touch sees it through
    `contact_guard_excludes`. OF echoes no per-fan ids for list sends and the
    scrape reconciler is hours late — without this, broadcasts are invisible
    to each other. Touches ONLY last_nudged_at/updated_at: nudge_count,
    no_reply_streak and the slot rotation belong to mass_nudge/nudge_online.

    Slightly over-broad by design (a fan who churned between our snapshot and
    OF's resolution gets stamped anyway) — over-broad on a cooldown is the
    safe direction. Returns the number of fans stamped.

    COUPLING: insert leaves last_seen_online_at NULL (we don't claim a live
    sighting), so nudge_online's `_account_warmed` still runs its silent warm-up
    and a stamped fan re-qualifies for its online diff."""
    ids = sorted({int(x) for x in (fan_ids or [])})
    if not ids:
        return 0
    ts = now or datetime.utcnow()
    async with get_session() as s:
        for fid in ids:
            await s.execute(
                sqlite_insert(NudgeState)
                .values(account_id=str(account_id), fan_id=fid,
                        last_nudged_at=ts, nudge_count=0, updated_at=ts)
                .on_conflict_do_update(
                    index_elements=["account_id", "fan_id"],
                    set_={"last_nudged_at": ts, "updated_at": ts})
            )
    return len(ids)
