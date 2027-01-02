"""Managed OnlyFans list ownership & active-broadcast interlock guards.

Prevents Smart Lists and system-managed OnlyFans lists (`MASSppvEXCLUDE`,
`MASSdmEXCLUDE`, `Auto_Exclude*`, `AUTOFENCE`, `automation_include`) from
colliding by name or `of_list_id`, and prevents destructive OF list mutations
(`clear_list`, `delete_list`, full rebuild) while an in-flight, scheduled,
recently queued, or pending-job broadcast references that OF list.
"""
from __future__ import annotations

import asyncio
from collections import deque
import json
import threading
import unicodedata
from datetime import datetime, timedelta, timezone
from typing import Any

from sqlalchemy import and_, bindparam, func, or_, select, text as sa_text, update

from db.models import (
    AccountAiConfig,
    List as ListModel,
    MassRun,
    ScheduledJob,
    SmartList,
)

SYSTEM_MANAGED_LIST_KINDS: frozenset[str] = frozenset({
    "exclude",
    "auto_exclude",
    "automation_include",
    "autofence",
})

# OF resolves list audiences asynchronously for several minutes after
# `/messages/queue` returns 200 or a scheduled send fires: how long a list stays
# held after a broadcast, and how long audiences leases an Auto_Exclude list.
BROADCAST_LIST_HOLD_WINDOW = timedelta(minutes=30)

# A run still `running` after this lost its process; it would hold its lists forever.
_RUNNING_HOLD_WINDOW = timedelta(hours=24)

MASS_BROADCAST_JOB_KINDS: frozenset[str] = frozenset({
    "send_mass_message",
    "mass_premade",
    "online_blast",
    "ppv_send",
    "reply_mass_funnel",
    "mass_nudge",
    "arc_tease",
    "vault_daily_reminder",
})

_SYSTEM_EXACT_NAMES: frozenset[str] = frozenset({
    # App-managed system OF lists
    "autofence",
    "massdmexclude",
    "massppvexclude",
    "auto_exclude",
    "do not mass",
})

_RESERVED_EXACT_NAMES: frozenset[str] = _SYSTEM_EXACT_NAMES | frozenset({
    # OnlyFans built-in / virtual lists
    "fans",
    "following",
    "friends",
    "recent",
    "restricted",
    "blocked",
    "muted",
    "bookmarks",
    "starred",
})

_RESERVED_PREFIXES: tuple[str, ...] = (
    "auto_exclude_",
    "auto_exclude ",
)

_BROADCAST_LIST_KEYS: frozenset[str] = frozenset({
    "user_lists",
    "excluded_user_lists",
    "custom_excluded_user_lists",
    "userLists",
    "excludedLists",
})

_MAX_INT64 = (1 << 63) - 1
_LIVE_SMART_LIST = or_(SmartList.sync_state.is_(None), SmartList.sync_state != "deleting")


def _has_control_chars(raw: str) -> bool:
    """True if `raw` contains any Unicode C0, DEL, or C1 control character
    (category `Cc`, covering `\\x00-\\x1f`, `\\x7f`, and `\\x80-\\x9f` incl. U+0085)."""
    return any(unicodedata.category(ch) == "Cc" for ch in raw)


def normalize_list_name(name: str | None) -> str:
    """Case-insensitive, whitespace-collapsed name key matching OF collisions
    (ignoring invisible Unicode format characters `Cf` so zero-width chars cannot
    bypass reserved or duplicate checks)."""
    cleaned = "".join(
        ch for ch in str(name or "")
        if unicodedata.category(ch) != "Cf"
    )
    return " ".join(cleaned.split()).lower()


def reserved_system_list_name_reason(name: str | None) -> str | None:
    """Return a refusal message if `name` contains control characters or collides
    with an app-managed system OF list name."""
    raw = str(name or "")
    if _has_control_chars(raw):
        return "list name cannot contain control characters"
    norm = normalize_list_name(raw)
    if not norm:
        return None
    if norm in _SYSTEM_EXACT_NAMES:
        return f"name {raw.strip()!r} is reserved for a system-managed list"
    for prefix in _RESERVED_PREFIXES:
        if norm.startswith(prefix):
            return f"name {raw.strip()!r} uses the reserved system prefix 'Auto_Exclude'"
    return None


def reserved_smart_list_name_reason(name: str | None) -> str | None:
    """Return a refusal message if `name` contains control characters (checked on
    the raw value before stripping) or collides with a reserved system or OF
    built-in list name."""
    raw = str(name or "")
    if _has_control_chars(raw):
        return "smart list name cannot contain control characters"
    norm = normalize_list_name(raw)
    if not norm:
        return "smart list name cannot be blank"
    if norm in _RESERVED_EXACT_NAMES:
        return f"name {raw.strip()!r} is reserved for a system or OnlyFans built-in list"
    for prefix in _RESERVED_PREFIXES:
        if norm.startswith(prefix):
            return f"name {raw.strip()!r} uses the reserved system prefix 'Auto_Exclude'"
    return None


class _CrossLoopAccountLock:
    """Per-account async lock that serializes coroutines both within a single
    event loop and across distinct event loops / threads in the same process
    without blocking any event loop while waiting.

    Uses signal-and-recompete (`_held` is cleared immediately in `release()`
    and re-acquired only on a live resuming loop) so closing or stopping a
    waiting loop after handoff can never wedge the lock."""

    def __init__(self) -> None:
        self._mu = threading.Lock()
        self._held = False
        self._waiters: deque[tuple[asyncio.AbstractEventLoop, asyncio.Future[None]]] = deque()

    def locked(self) -> bool:
        with self._mu:
            return self._held

    async def acquire(self) -> None:
        loop = asyncio.get_running_loop()
        while True:
            with self._mu:
                if not self._held:
                    self._held = True
                    return
                fut: asyncio.Future[None] = loop.create_future()
                self._waiters.append((loop, fut))
            try:
                await fut
            except BaseException:
                with self._mu:
                    try:
                        self._waiters.remove((loop, fut))
                    except ValueError:
                        pass
                raise

    def release(self) -> None:
        with self._mu:
            self._held = False
            to_wake = list(self._waiters)
            self._waiters.clear()
        for w_loop, w_fut in to_wake:
            if w_fut.cancelled() or w_loop.is_closed():
                continue

            def _wake(f: asyncio.Future[None] = w_fut) -> None:
                if not f.done():
                    f.set_result(None)

            try:
                w_loop.call_soon_threadsafe(_wake)
            except RuntimeError:
                continue

    async def __aenter__(self) -> "_CrossLoopAccountLock":
        await self.acquire()
        return self

    async def __aexit__(self, *exc: Any) -> bool:
        self.release()
        return False


_lifecycle_locks_mu = threading.Lock()
_lifecycle_locks: dict[str, _CrossLoopAccountLock] = {}


def account_lifecycle_lock(account_id: str) -> _CrossLoopAccountLock:
    """Process-wide, cross-event-loop per-account lock serializing smart-list
    lifecycle writes (activate/deactivate/edit/delete/park/materialize) cleanly
    alongside PostgreSQL `lock_account_of_lists` and SQLite write locks."""
    aid = str(account_id)
    with _lifecycle_locks_mu:
        lock = _lifecycle_locks.get(aid)
        if lock is None:
            lock = _CrossLoopAccountLock()
            _lifecycle_locks[aid] = lock
        return lock


def _session_dialect_name(s) -> str:
    bind = getattr(s, "bind", None)
    if bind is None and hasattr(s, "get_bind"):
        try:
            bind = s.get_bind()
        except Exception:
            bind = None
    return (bind.dialect.name if bind is not None else "").lower()


async def _acquire_sqlite_write_lock(s) -> None:
    """Acquire SQLite's RESERVED write lock BEFORE reading so concurrent
    lifecycle transactions across separate event loops, threads, or processes
    wait on busy_timeout and start their WAL snapshot after prior commits."""
    await s.execute(
        update(SmartList)
        .where(SmartList.id == -1)
        .values(id=SmartList.id)
        .execution_options(synchronize_session=False)
    )


async def lock_account_of_lists(
    s, account_id: str, *, sqlite_write_lock: bool = False,
) -> None:
    """Serialize per-account OF list ownership and lifecycle claims on
    PostgreSQL via a transaction-scoped advisory lock, and (when called at the
    start of a write transaction with `sqlite_write_lock=True`) via an immediate
    SQLite RESERVED write lock across event loops, threads, and processes."""
    dialect = _session_dialect_name(s)
    if dialect == "postgresql":
        await s.execute(
            select(
                func.pg_advisory_xact_lock(
                    func.hashtext(f"of_list_owner:{account_id}")
                )
            )
        )
    elif sqlite_write_lock and dialect == "sqlite":
        await _acquire_sqlite_write_lock(s)


async def lock_accounts_of_lists(
    s, account_ids, *, sqlite_write_lock: bool = False,
) -> None:
    """Batch-acquire per-account lifecycle locks in deterministic sorted order
    inside ONE SQL statement (O(1) queries on PostgreSQL and SQLite)."""
    sorted_aids = sorted({str(a) for a in account_ids})
    if not sorted_aids:
        return
    if len(sorted_aids) == 1:
        await lock_account_of_lists(
            s, sorted_aids[0], sqlite_write_lock=sqlite_write_lock,
        )
        return
    dialect = _session_dialect_name(s)
    if dialect == "postgresql":
        from sqlalchemy.dialects.postgresql import ARRAY, TEXT

        keys = [f"of_list_owner:{a}" for a in sorted_aids]
        stmt = sa_text(
            "SELECT pg_advisory_xact_lock(hashtext(sub.k)) "
            "FROM (SELECT k FROM unnest(:keys) WITH ORDINALITY AS t(k, ord) ORDER BY ord) AS sub"
        ).bindparams(bindparam("keys", value=keys, type_=ARRAY(TEXT)))
        await s.execute(stmt)
    elif sqlite_write_lock and dialect == "sqlite":
        await _acquire_sqlite_write_lock(s)


def _valid_pos_list_id(raw: Any) -> int | None:
    if isinstance(raw, bool) or raw is None:
        return None
    if isinstance(raw, int):
        return raw if 0 < raw <= _MAX_INT64 else None
    if isinstance(raw, str):
        s = raw.strip()
        if not s or len(s) > 20 or not (s.isascii() and s.isdigit()):
            return None
        val = int(s)
        return val if 0 < val <= _MAX_INT64 else None
    return None


def _extract_numeric_list_ids(raw: Any) -> set[int]:
    out: set[int] = set()
    if isinstance(raw, (list, tuple, set)):
        items = raw
    elif raw is None:
        return out
    else:
        items = [raw]
    for item in items:
        lid = _valid_pos_list_id(item)
        if lid is not None:
            out.add(lid)
    return out


def _collect_broadcast_list_ids(obj: Any) -> set[int]:
    """Recursively collect numeric OF list IDs from broadcast list-reference keys."""
    found: set[int] = set()
    if isinstance(obj, dict):
        for k, v in obj.items():
            if k in _BROADCAST_LIST_KEYS:
                found.update(_extract_numeric_list_ids(v))
            elif isinstance(v, (dict, list, tuple)):
                found.update(_collect_broadcast_list_ids(v))
    elif isinstance(obj, (list, tuple)):
        for item in obj:
            if isinstance(item, (dict, list, tuple)):
                found.update(_collect_broadcast_list_ids(item))
    return found


def _parse_utc_naive(raw: Any) -> datetime | None:
    if isinstance(raw, datetime):
        if raw.tzinfo is not None:
            try:
                return raw.astimezone(timezone.utc).replace(tzinfo=None)
            except OverflowError:
                return None
        return raw
    if not isinstance(raw, str) or not raw.strip():
        return None
    s = raw.strip()
    if s.endswith(("Z", "z")):
        s = s[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(s)
    except ValueError:
        return None
    if dt.tzinfo is not None:
        try:
            dt = dt.astimezone(timezone.utc).replace(tzinfo=None)
        except OverflowError:
            return None
    return dt


async def account_managed_list_name_conflict(
    s, account_id: str, name: str,
) -> str | None:
    """Return a conflict message if `name` matches any system-managed `lists`
    row on `account_id` (including the account's `automation_include` folder)."""
    want = normalize_list_name(name)
    if not want:
        return None
    rows = (await s.execute(
        select(ListModel.id, ListModel.name, ListModel.kind, ListModel.is_system)
        .where(
            ListModel.account_id == str(account_id),
            or_(
                ListModel.is_system.is_(True),
                ListModel.kind.in_(SYSTEM_MANAGED_LIST_KINDS),
            ),
        )
    )).all()
    for row in rows:
        if normalize_list_name(row.name) == want:
            return (
                f"name {name.strip()!r} conflicts with managed list "
                f"{row.name!r} ({row.kind})"
            )
    cfg = await s.get(AccountAiConfig, str(account_id))
    aud_lid = getattr(cfg, "audience_list_id", None) if cfg else None
    if aud_lid is not None:
        aud_row = await s.get(ListModel, int(aud_lid))
        if (
            aud_row is not None
            and str(aud_row.account_id) == str(account_id)
            and normalize_list_name(aud_row.name) == want
        ):
            return (
                f"name {name.strip()!r} conflicts with automation audience "
                f"folder {aud_row.name!r}"
            )
    return None


async def smart_list_name_conflict(
    s,
    account_id: str,
    name: str,
    *,
    exclude_smart_list_id: int | None = None,
) -> str | None:
    """Return a conflict message if `name` matches any live Smart List name on
    `account_id` (case- and whitespace-insensitive)."""
    want = normalize_list_name(name)
    if not want:
        return None
    q = select(SmartList.id, SmartList.name).where(
        SmartList.account_id == str(account_id),
        _LIVE_SMART_LIST,
    )
    if exclude_smart_list_id is not None:
        q = q.where(SmartList.id != int(exclude_smart_list_id))
    for _row_id, existing_name in (await s.execute(q)).all():
        if normalize_list_name(existing_name) == want:
            return f"a smart list named {name.strip()!r} already exists"
    return None


async def system_owner_of_list_id(
    s,
    account_id: str,
    of_list_id: int,
    *,
    caller_kind: str | None = None,
    exclude_kind: str | None = None,
    exclude_list_row_id: int | None = None,
) -> str | None:
    """Return owner label if `of_list_id` is owned by a system-managed `lists`
    row or `AccountAiConfig.audience_list_id` for `account_id`."""
    lid = _valid_pos_list_id(of_list_id)
    if lid is None:
        return f"invalid OF list id {of_list_id!r}"
    q = select(ListModel).where(
        ListModel.account_id == str(account_id),
        ListModel.of_list_id == lid,
        or_(
            ListModel.is_system.is_(True),
            ListModel.kind.in_(SYSTEM_MANAGED_LIST_KINDS),
        ),
    )
    if exclude_list_row_id is not None:
        q = q.where(ListModel.id != int(exclude_list_row_id))
    if exclude_kind is not None:
        q = q.where(ListModel.kind != exclude_kind)
    row = (await s.execute(q.order_by(ListModel.id).limit(1))).scalar_one_or_none()
    if row is not None:
        return f"system list {row.kind!r} ({row.name!r})"

    cfg = await s.get(AccountAiConfig, str(account_id))
    aud_lid = getattr(cfg, "audience_list_id", None) if cfg else None
    if aud_lid is not None:
        aud_row = await s.get(ListModel, int(aud_lid))
        if (
            aud_row is not None
            and str(aud_row.account_id) == str(account_id)
            and aud_row.of_list_id is not None
            and int(aud_row.of_list_id) == lid
        ):
            # Only skip the audience_list_id row when the caller IS
            # automation_include operating on its own genuine include row.
            is_self_include = (
                caller_kind == "automation_include"
                and exclude_list_row_id is not None
                and int(aud_lid) == int(exclude_list_row_id)
                and aud_row.kind == "automation_include"
            )
            if not is_self_include:
                return f"automation audience folder ({aud_row.name!r})"
    return None


async def smart_list_owner_of_list_id(
    s,
    account_id: str,
    of_list_id: int,
    *,
    exclude_smart_list_id: int | None = None,
) -> str | None:
    """Return owner label if `of_list_id` is owned by ANY `SmartList` row
    (live or `deleting` tombstone) for `account_id`."""
    lid = _valid_pos_list_id(of_list_id)
    if lid is None:
        return f"invalid OF list id {of_list_id!r}"
    q = select(SmartList).where(
        SmartList.account_id == str(account_id),
        SmartList.of_list_id == lid,
    )
    if exclude_smart_list_id is not None:
        q = q.where(SmartList.id != int(exclude_smart_list_id))
    row = (await s.execute(q.order_by(SmartList.id).limit(1))).scalar_one_or_none()
    if row is not None:
        tag = "deleting tombstone" if row.sync_state == "deleting" else "smart list"
        return f"{tag} #{row.id} ({row.name!r})"
    return None


async def of_list_ownership_conflict(
    s,
    account_id: str,
    of_list_id: int,
    *,
    caller_kind: str,
    exclude_list_row_id: int | None = None,
    exclude_smart_list_id: int | None = None,
) -> str | None:
    """Unified ownership check for claiming, writing, clearing, or deleting an
    OnlyFans list id on `account_id`.

    `caller_kind` is `"smart_list"` or one of `SYSTEM_MANAGED_LIST_KINDS`.
    """
    lid = _valid_pos_list_id(of_list_id)
    if lid is None:
        return f"OF list id {of_list_id!r} is invalid"

    if caller_kind == "smart_list":
        sys_owner = await system_owner_of_list_id(s, account_id, lid, caller_kind="smart_list")
        if sys_owner is not None:
            return f"OF list {lid} is owned by {sys_owner}"
        sl_owner = await smart_list_owner_of_list_id(
            s, account_id, lid, exclude_smart_list_id=exclude_smart_list_id,
        )
        if sl_owner is not None:
            return f"OF list {lid} is already owned by {sl_owner}"
        return None

    # Verify an excluded self row actually belongs to `account_id` and `caller_kind`
    # so a corrupted FK (e.g. audience_list_id pointing at an exclude/auto_exclude row)
    # can never bypass ownership checks.
    if exclude_list_row_id is not None:
        self_row = await s.get(ListModel, int(exclude_list_row_id))
        if self_row is not None:
            if str(self_row.account_id) != str(account_id):
                return f"list row #{self_row.id} belongs to another account"
            if self_row.kind != caller_kind:
                return (
                    f"list row #{self_row.id} ({self_row.name!r}) has kind "
                    f"{self_row.kind!r}, not {caller_kind!r}"
                )

    sl_owner = await smart_list_owner_of_list_id(s, account_id, lid)
    if sl_owner is not None:
        return f"OF list {lid} is owned by {sl_owner}"
    sys_owner = await system_owner_of_list_id(
        s,
        account_id,
        lid,
        caller_kind=caller_kind,
        exclude_list_row_id=exclude_list_row_id,
    )
    if sys_owner is not None:
        return f"OF list {lid} is already owned by {sys_owner}"
    return None


async def forbidden_of_list_ids(
    s,
    account_id: str,
    *,
    caller_kind: str,
    exclude_list_row_ids: set[int] | None = None,
    exclude_smart_list_id: int | None = None,
) -> set[int]:
    """Snapshot all `of_list_id`s on `account_id` that `caller_kind` must NOT
    adopt or mutate (used before off-thread OF `/lists` lookups)."""
    excl_lids = {int(x) for x in (exclude_list_row_ids or ())}
    out: set[int] = set()

    sl_q = select(SmartList.id, SmartList.of_list_id).where(
        SmartList.account_id == str(account_id),
        SmartList.of_list_id.isnot(None),
    )
    if exclude_smart_list_id is not None:
        sl_q = sl_q.where(SmartList.id != int(exclude_smart_list_id))
    for _sid, of_lid in (await s.execute(sl_q)).all():
        lid = _valid_pos_list_id(of_lid)
        if lid is not None:
            out.add(lid)

    sys_q = select(ListModel.id, ListModel.of_list_id, ListModel.kind).where(
        ListModel.account_id == str(account_id),
        ListModel.of_list_id.isnot(None),
        or_(
            ListModel.is_system.is_(True),
            ListModel.kind.in_(SYSTEM_MANAGED_LIST_KINDS),
        ),
    )
    for row_id, of_lid, kind in (await s.execute(sys_q)).all():
        if int(row_id) in excl_lids and kind == caller_kind:
            continue
        lid = _valid_pos_list_id(of_lid)
        if lid is not None:
            out.add(lid)

    cfg = await s.get(AccountAiConfig, str(account_id))
    aud_lid = getattr(cfg, "audience_list_id", None) if cfg else None
    if aud_lid is not None:
        aud_row = await s.get(ListModel, int(aud_lid))
        if (
            aud_row is not None
            and str(aud_row.account_id) == str(account_id)
            and aud_row.of_list_id is not None
        ):
            is_self_include = (
                caller_kind == "automation_include"
                and int(aud_lid) in excl_lids
                and aud_row.kind == "automation_include"
            )
            if not is_self_include:
                lid = _valid_pos_list_id(aud_row.of_list_id)
                if lid is not None:
                    out.add(lid)
    return out


def leased_until(row: ListModel) -> datetime | None:
    """Lease end of an Auto_Exclude pool row; None for a row with no lease recorded
    (the one #140 wrote): a send scheduled before the upgrade may still rely on it,
    so it is never reused, never counted toward the cap, and keeps its name."""
    try:
        return _parse_utc_naive(json.loads(row.sync_meta_json)["leased_until"])
    except (TypeError, ValueError, KeyError):
        return None


async def of_list_active_broadcast_reason(
    s,
    account_id: str,
    of_list_id: int,
    *,
    now: datetime | None = None,
) -> str | None:
    """Return a hold reason if `of_list_id` is currently referenced by:
      1. an in-flight (`running`, for `_RUNNING_HOLD_WINDOW`), scheduled (`scheduled`), or recently queued /
         future-scheduled (`ok` within `BROADCAST_LIST_HOLD_WINDOW` or carrying a
         future `scheduled_date`) non-unsent `MassRun`;
      2. an active or legacy-unleased `Auto_Exclude` pool lease; or
      3. a `pending`/`running` mass-broadcast `ScheduledJob`.
    Fails closed if an active broadcast row has empty or unreadable JSON.
    """
    lid = _valid_pos_list_id(of_list_id)
    if lid is None:
        return f"invalid OF list id {of_list_id!r}"
    ref_now = _parse_utc_naive(now) or datetime.utcnow()
    recent_cutoff = ref_now - BROADCAST_LIST_HOLD_WINDOW

    # 1) MassRun rows (running, scheduled, recently accepted immediate sends, or
    #    legacy `ok` rows carrying a `scheduled_date` still in the future).
    runs = (await s.execute(
        select(MassRun).where(
            MassRun.account_id == str(account_id),
            MassRun.unsent_at.is_(None),
            or_(
                MassRun.status.in_(("running", "scheduled")),
                (
                    (MassRun.status == "ok")
                    & or_(
                        MassRun.completed_at >= recent_cutoff,
                        MassRun.sent_at >= recent_cutoff,
                        MassRun.completed_at.is_(None) & (MassRun.started_at >= recent_cutoff),
                        and_(
                            MassRun.audience_filter.like("%scheduled_date%"),
                            MassRun.audience_filter.not_like('%"scheduled_date": null%'),
                            MassRun.audience_filter.not_like('%"scheduled_date":null%'),
                        ),
                    )
                ),
            ),
        )
    )).scalars().all()
    for run in runs:
        raw_af = run.audience_filter
        if not isinstance(raw_af, str) or not raw_af.strip():
            return f"mass run #{run.id} ({run.status}) has empty audience_filter"
        try:
            af = json.loads(raw_af)
            if not isinstance(af, dict):
                return f"mass run #{run.id} ({run.status}) has non-object audience_filter"
        except (TypeError, ValueError):
            return f"mass run #{run.id} ({run.status}) has unreadable audience_filter"

        has_sched_key = "scheduled_date" in af and af.get("scheduled_date") not in (None, "")
        sched_dt = _parse_utc_naive(af.get("scheduled_date")) if has_sched_key else None

        if run.status == "scheduled":
            if has_sched_key and sched_dt is not None and sched_dt <= recent_cutoff:
                continue
        elif run.status == "running":
            sched_active = has_sched_key and (sched_dt is None or sched_dt > recent_cutoff)
            if run.started_at < ref_now - _RUNNING_HOLD_WINDOW and not sched_active:
                continue
        elif run.status == "ok":
            in_recent_window = (
                (run.completed_at is not None and run.completed_at >= recent_cutoff)
                or (run.sent_at is not None and run.sent_at >= recent_cutoff)
                or (run.completed_at is None and run.started_at is not None and run.started_at >= recent_cutoff)
            )
            sched_active = has_sched_key and (sched_dt is None or sched_dt > recent_cutoff)
            if not in_recent_window and not sched_active:
                continue

        if lid in _collect_broadcast_list_ids(af):
            if run.status == "running":
                return f"OF list {lid} is referenced by in-flight mass run #{run.id}"
            if run.status == "scheduled" or (has_sched_key and (sched_dt is None or sched_dt > recent_cutoff)):
                return f"OF list {lid} is referenced by scheduled mass run #{run.id}"
            return f"OF list {lid} is within the post-queue hold window of mass run #{run.id}"

    # 2) Auto_Exclude pool rows with active or legacy (unbounded) leases
    ae_rows = (await s.execute(
        select(ListModel).where(
            ListModel.account_id == str(account_id),
            ListModel.kind == "auto_exclude",
            ListModel.of_list_id == lid,
        )
    )).scalars().all()
    for ae in ae_rows:
        until = leased_until(ae)
        if until is None or until > ref_now:
            return f"OF list {lid} holds an active Auto_Exclude lease ({ae.name!r})"

    # 3) Pending or running mass-broadcast ScheduledJob rows
    jobs = (await s.execute(
        select(ScheduledJob).where(
            ScheduledJob.account_id == str(account_id),
            ScheduledJob.status.in_(("pending", "running")),
            ScheduledJob.kind.in_(MASS_BROADCAST_JOB_KINDS),
        )
    )).scalars().all()
    for job in jobs:
        raw_pj = job.payload_json
        if not isinstance(raw_pj, str) or not raw_pj.strip():
            return f"queued {job.kind} job #{job.id} has empty payload"
        try:
            payload = json.loads(raw_pj)
            if not isinstance(payload, dict):
                return f"queued {job.kind} job #{job.id} has unreadable payload"
        except (TypeError, ValueError):
            return f"queued {job.kind} job #{job.id} has unreadable payload"
        if lid in _collect_broadcast_list_ids(payload):
            return f"OF list {lid} is referenced by {job.status} {job.kind} job #{job.id}"

    return None


async def smart_list_of_list_refusal(
    s,
    account_id: str,
    of_list_id: int,
    *,
    operation: str,
    exclude_smart_list_id: int | None = None,
    now: datetime | None = None,
) -> str | None:
    """Single guard for Smart List OF-list mutations (`adopt`, `sync`, `rename`,
    `clear`, `rebuild`, `delete`). Always checks ownership; also enforces the
    active-broadcast interlock on destructive/bulk or unrecognized operations."""
    conflict = await of_list_ownership_conflict(
        s,
        account_id,
        of_list_id,
        caller_kind="smart_list",
        exclude_smart_list_id=exclude_smart_list_id,
    )
    if conflict is not None:
        return conflict
    if operation not in ("adopt", "sync", "rename"):
        return await of_list_active_broadcast_reason(
            s, account_id, of_list_id, now=now,
        )
    return None
