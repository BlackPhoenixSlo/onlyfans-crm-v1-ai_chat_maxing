"""Active subscriber roster snapshots and verified fan online observations.

Single owner for `subscriber_snapshot` / `subscriber_crawl` refreshes and
monotonic `fans.last_online_at` persistence across OnlyFans and Fansly.
"""
from __future__ import annotations

import asyncio
import logging
from collections.abc import Mapping
from datetime import datetime, timedelta, timezone
from typing import Any

from sqlalchemy import func, or_, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

import accounts
from audiences import _page_all_detailed, _page_items_strict, _valid_pos_int
from db.engine import get_session
from db.models import Account, Fan, SubscriberCrawl, SubscriberSnapshot

log = logging.getLogger("of-relay.subscriber_roster")

CRAWL_TTL_S = 25 * 60
_CRAWL_TTL_S = CRAWL_TTL_S
ROSTER_PAGE = 50
ROSTER_MAX_PAGES = 400     # 20k active subscribers
ROSTER_MAX_AGE_S = 24 * 3600
ROSTER_MAX_AGE = timedelta(seconds=ROSTER_MAX_AGE_S)
_KNOWN_BEFORE = timedelta(days=1)
_STALE_H = 24
_FUTURE_ONLINE_SKEW = timedelta(minutes=5)
_MAX_INT64 = (1 << 63) - 1

_SUPPORTED_PLATFORMS = frozenset({"onlyfans", "fansly"})
_CONFIRMS_EMPTY_PLATFORMS = frozenset({"fansly"})

_roster_locks: dict[str, asyncio.Lock] = {}


def normalize_platform(raw: Any) -> str:
    if raw is None:
        return "onlyfans"
    if not isinstance(raw, str):
        return str(raw).strip().lower()
    norm = raw.strip().lower()
    return norm or "onlyfans"


def account_platform(account_id: str) -> str:
    return normalize_platform(accounts.get_platform(str(account_id)))


def is_supported_platform(platform: str) -> bool:
    return normalize_platform(platform) in _SUPPORTED_PLATFORMS


def confirms_empty_active_roster(platform: str) -> bool:
    return normalize_platform(platform) in _CONFIRMS_EMPTY_PLATFORMS


def naive_utc(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    if dt.tzinfo is not None:
        try:
            return dt.astimezone(timezone.utc).replace(tzinfo=None)
        except OverflowError:
            return None
    return dt


def parse_iso_utc(raw: Any) -> datetime | None:
    if not isinstance(raw, str):
        return None
    s = raw.strip()
    if not s:
        return None
    if s.endswith(("Z", "z")):
        s = s[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(s)
    except (ValueError, OverflowError):
        return None
    return naive_utc(dt)


def valid_fan_id(v: Any) -> int | None:
    fid = _valid_pos_int(v)
    if fid is None or fid > _MAX_INT64:
        return None
    return fid


def _dialect_name(session) -> str:
    bind = getattr(session, "bind", None)
    if bind is None:
        try:
            bind = session.get_bind()
        except Exception:
            bind = None
    return (bind.dialect.name if bind is not None else "sqlite").lower()


def upsert_insert(session, model):
    if _dialect_name(session) == "postgresql":
        return pg_insert(model)
    return sqlite_insert(model)


def _clamp_verified_online(ts: datetime | None, now: datetime) -> datetime | None:
    dt = naive_utc(ts)
    if dt is None:
        return None
    if dt > now + _FUTURE_ONLINE_SKEW:
        return None
    return now if dt > now else dt


def verified_online_timestamp(
    account_id: str,
    user: Mapping[str, Any] | None = None,
    *,
    event_type: str = "",
    payload: Mapping[str, Any] | None = None,
    message_at: datetime | None = None,
    platform: str | None = None,
    now: datetime | None = None,
) -> datetime | None:
    """Return a verified naive-UTC online observation timestamp, or None.

    OnlyFans `isOnline=True`, explicit `lastSeen` ISO strings, real-time typing
    events, and inbound fan messages count as verified presence. Fansly's
    `isOnline` derives from `statusId == 1`, which dormant accounts also carry,
    so it is intentionally ignored.
    """
    now_utc = naive_utc(now) if now is not None else datetime.utcnow()
    if now_utc is None:
        return None
    plat = normalize_platform(platform) if platform is not None else account_platform(account_id)
    et = str(event_type or "").strip().lower()
    u = user if isinstance(user, Mapping) else {}
    p = payload if isinstance(payload, Mapping) else {}
    data_map = p.get("data") if isinstance(p.get("data"), Mapping) else {}

    levels: list[Mapping[str, Any]] = []
    for m in (p, data_map, u):
        if m and not any(m is prev for prev in levels):
            levels.append(m)

    cands: list[datetime] = []

    def _add(dt: datetime | None) -> None:
        clamped = _clamp_verified_online(dt, now_utc)
        if clamped is not None:
            cands.append(clamped)

    for m in levels:
        _add(parse_iso_utc(m.get("lastSeen")))
    _add(message_at)

    _OFFLINE_STATES = ("offline", "disconnected", "invisible")

    def _level_offline(m: Mapping[str, Any]) -> bool:
        if "isOnline" in m and m["isOnline"] is not True:
            return True
        if "online" in m and m["online"] is not True:
            return True
        if m.get("isOffline") is True or m.get("offline") is True:
            return True
        for key in ("status", "state", "presence"):
            v = m.get(key)
            if isinstance(v, str) and v.strip().lower() in _OFFLINE_STATES:
                return True
        return False

    explicit_offline = any(_level_offline(m) for m in levels)
    explicit_online = any(
        (m.get("isOnline") is True or m.get("online") is True)
        for m in levels
    )
    explicit_typing_off = any(
        ("isTyping" in m and m["isTyping"] is not True)
        or ("typing" in m and not isinstance(m["typing"], Mapping) and m["typing"] is not True)
        for m in levels
    )

    if plat == "onlyfans" and not explicit_offline and explicit_online:
        cands.append(now_utc)

    if et in ("typing", "chat_typing"):
        if not explicit_typing_off and not explicit_offline:
            cands.append(now_utc)
    elif et in ("online", "user_online") and plat == "onlyfans":
        if not explicit_offline:
            cands.append(now_utc)

    return max(cands) if cands else None


async def record_fan_online_observations(
    account_id: str,
    observations: Mapping[Any, datetime],
    *,
    now: datetime | None = None,
) -> int:
    """Monotonically advance `fans.last_online_at` for existing rows only.

    Never inserts phantom `Fan` rows, never moves `last_online_at` backwards,
    and rejects invalid IDs, self-account IDs, and far-future timestamps.
    """
    if not account_id or not observations:
        return 0
    aid = str(account_id)
    now_utc = naive_utc(now) if now is not None else datetime.utcnow()

    best_by_fan: dict[int, datetime] = {}
    for raw_fid, raw_ts in observations.items():
        fid = valid_fan_id(raw_fid)
        if fid is None or str(fid) == aid:
            continue
        if not isinstance(raw_ts, datetime):
            continue
        ts = _clamp_verified_online(raw_ts, now_utc)
        if ts is None:
            continue
        prev = best_by_fan.get(fid)
        if prev is None or ts > prev:
            best_by_fan[fid] = ts

    if not best_by_fan:
        return 0

    updated = 0
    fids = sorted(best_by_fan)
    for i in range(0, len(fids), 500):
        # Its own short transaction, which only turns into a write when a row moves.
        async with get_session() as s:
            by_ts: dict[datetime, list[int]] = {}
            for fid, last in (await s.execute(
                select(Fan.fan_id, Fan.last_online_at).where(
                    Fan.account_id == aid, Fan.fan_id.in_(fids[i:i + 500]),
                )
            )).all():
                ts = best_by_fan[int(fid)]
                if last is None or naive_utc(last) < ts:
                    by_ts.setdefault(ts, []).append(int(fid))
            for ts, due in by_ts.items():
                res = await s.execute(
                    update(Fan)
                    .where(
                        Fan.account_id == aid,
                        Fan.fan_id.in_(due),
                        or_(Fan.last_online_at.is_(None), Fan.last_online_at < ts),
                    )
                    .values(last_online_at=ts, updated_at=now_utc)
                )
                updated += int(res.rowcount or 0)
    return updated


def _parse_sub_data(
    u: Mapping[str, Any], *, platform: str = "onlyfans",
) -> tuple[datetime | None, datetime | None, bool | None, bool, bool]:
    """Parse and validate `subscribedOnData` -> (sub_at, exp_at, renew_on, renewed, valid).

    Malformed containers, unparseable non-empty dates, or non-string OF status
    values fail closed (`valid=False`) so broken upstream payloads never wipe
    historical subscription facts.
    """
    raw_d = u.get("subscribedOnData")
    if raw_d is None:
        return None, None, None, False, True
    if not isinstance(raw_d, Mapping):
        return None, None, None, False, False

    def _opt_dt(key: str) -> tuple[datetime | None, bool]:
        if key not in raw_d:
            return None, True
        v = raw_d[key]
        if v is None or v == "":
            return None, True
        dt = parse_iso_utc(v)
        return dt, dt is not None

    sub, sub_ok = _opt_dt("subscribeAt")
    exp, exp_ok = _opt_dt("expiredAt")
    if not (sub_ok and exp_ok):
        return None, None, None, False, False

    renew_on: bool | None = None
    if normalize_platform(platform) == "onlyfans" and "status" in raw_d:
        status = raw_d["status"]
        if status is not None and status != "":
            if not isinstance(status, str):
                return None, None, None, False, False
            st_norm = status.strip().lower()
            if st_norm:
                renew_on = st_norm == "active"

    renewed = False
    if "renewedAt" in raw_d:
        raw_renewed = raw_d["renewedAt"]
        if raw_renewed is None or raw_renewed == "" or raw_renewed is False:
            renewed = False
        elif raw_renewed is True:
            renewed = True
        elif isinstance(raw_renewed, str):
            if parse_iso_utc(raw_renewed) is None:
                return None, None, None, False, False
            renewed = True
        else:
            return None, None, None, False, False

    return sub, exp, renew_on, renewed, True


def _sub_data(
    u: Mapping[str, Any], *, platform: str = "onlyfans",
) -> tuple[datetime | None, datetime | None, bool | None, bool]:
    sub, exp, renew_on, renewed, _valid = _parse_sub_data(u, platform=platform)
    return sub, exp, renew_on, renewed


def _crawl_blocking(client) -> tuple[list[dict], bool, bool]:
    """Return `(rows, incomplete, confirmed_empty)`."""
    single_page = getattr(client, "ROSTER_SINGLE_PAGE", False) is True
    page_limit = 0 if single_page else ROSTER_PAGE
    confirmed_empty = False
    calls = 0

    def fetch(off):
        nonlocal confirmed_empty, calls
        if single_page and (calls > 0 or off > 0):
            return {"error": "single_page_overflow"}
        calls += 1
        r = client.subscribers(type="active", limit=page_limit, offset=off)
        if calls == 1 and isinstance(r, dict):
            items, has_more = _page_items_strict(r)
            if single_page and has_more is not False:
                return {"error": "single_page_incomplete"}
            if (
                items is not None
                and len(items) == 0
                and has_more is False
                and r.get("confirmedEmpty") is True
            ):
                confirmed_empty = True
        return r

    rows, incomplete, _reason = _page_all_detailed(
        fetch, require_int_ids=True, max_pages=ROSTER_MAX_PAGES)
    if incomplete:
        return rows, True, False
    for u in rows:
        if valid_fan_id(u.get("id")) is None:
            return rows, True, False
    return rows, False, (confirmed_empty and len(rows) == 0)


async def last_crawl_at(account_id: str, *, session=None) -> datetime | None:
    aid = str(account_id)
    crawl_at = (
        select(SubscriberCrawl.crawled_at)
        .where(SubscriberCrawl.account_id == aid)
        .scalar_subquery()
    )
    snap_at = (
        select(func.max(SubscriberSnapshot.seen_at))
        .where(SubscriberSnapshot.account_id == aid)
        .scalar_subquery()
    )
    if session is not None:
        return (await session.execute(select(func.coalesce(crawl_at, snap_at)))).scalar()
    async with get_session() as s:
        return (await s.execute(select(func.coalesce(crawl_at, snap_at)))).scalar()


_last_crawl = last_crawl_at


async def is_roster_fresh(
    account_id: str,
    *,
    now: datetime | None = None,
    max_age_s: float = ROSTER_MAX_AGE_S,
    session=None,
) -> bool:
    now_utc = naive_utc(now) if now is not None else datetime.utcnow()
    last = await last_crawl_at(account_id, session=session)
    return last is not None and (now_utc - last).total_seconds() < float(max_age_s)


async def last_crawl_was_empty(account_id: str, *, session=None) -> bool:
    aid = str(account_id)
    active = (
        select(SubscriberSnapshot.fan_id)
        .where(
            SubscriberSnapshot.account_id == SubscriberCrawl.account_id,
            SubscriberSnapshot.seen_at == SubscriberCrawl.crawled_at,
        )
        .exists()
    )
    stmt = select(SubscriberCrawl.account_id).where(
        SubscriberCrawl.account_id == aid,
        ~active,
    )
    if session is not None:
        return (await session.scalar(stmt)) is not None
    async with get_session() as s:
        return (await s.scalar(stmt)) is not None


async def roster_status(
    account_id: str,
    *,
    now: datetime | None = None,
    max_age_s: float = ROSTER_MAX_AGE_S,
    session=None,
) -> dict[str, Any]:
    aid = str(account_id)
    now_utc = naive_utc(now) if now is not None else datetime.utcnow()
    plat = account_platform(aid)

    async def _read(s) -> dict[str, Any]:
        # Compute every status field inside one SQL statement so concurrent
        # PostgreSQL READ COMMITTED commits cannot split the snapshot.
        crawl_sq = (
            select(SubscriberCrawl.crawled_at)
            .where(SubscriberCrawl.account_id == aid)
            .scalar_subquery()
        )
        max_seen_sq = (
            select(func.max(SubscriberSnapshot.seen_at))
            .where(SubscriberSnapshot.account_id == aid)
            .scalar_subquery()
        )
        effective_last = func.coalesce(crawl_sq, max_seen_sq)
        total_sq = (
            select(func.count(SubscriberSnapshot.fan_id))
            .where(SubscriberSnapshot.account_id == aid)
            .scalar_subquery()
        )
        active_sq = (
            select(func.count(SubscriberSnapshot.fan_id))
            .where(
                SubscriberSnapshot.account_id == aid,
                SubscriberSnapshot.seen_at == effective_last,
            )
            .scalar_subquery()
        )
        has_crawl_sq = (
            select(func.count(SubscriberCrawl.account_id))
            .where(SubscriberCrawl.account_id == aid)
            .scalar_subquery()
        )
        row = (await s.execute(
            select(
                effective_last.label("last_at"),
                total_sq.label("total_cnt"),
                active_sq.label("active_cnt"),
                has_crawl_sq.label("has_crawl"),
            )
        )).one()
        last = row.last_at
        total = int(row.total_cnt or 0)
        if last is None:
            active_count = 0
            empty = False
            age_s: float | None = None
            fresh = False
        else:
            active_count = int(row.active_cnt or 0)
            empty = bool(int(row.has_crawl or 0) > 0 and active_count == 0)
            age_s = round((now_utc - last).total_seconds(), 3)
            fresh = age_s < float(max_age_s)
        lock = _roster_locks.get(aid)
        return {
            "account_id": aid,
            "platform": plat,
            "fresh": fresh,
            "crawled_at": last.isoformat() if last is not None else None,
            "age_seconds": age_s,
            "last_crawl_was_empty": empty,
            "active_count": active_count,
            "total_snapshot_count": total,
            "in_progress": bool(lock is not None and lock.locked()),
        }

    if session is not None:
        return await _read(session)
    async with get_session() as s:
        return await _read(s)


async def refresh_roster(
    account_id: str,
    client,
    *,
    now: datetime | None = None,
    force: bool = False,
) -> dict[str, Any]:
    aid = str(account_id)
    plat = account_platform(aid)
    if not is_supported_platform(plat):
        return {"roster": "unsupported_platform", "platform": plat}
    lock = _roster_locks.setdefault(aid, asyncio.Lock())
    if force and lock.locked():
        return {"roster": "in_progress"}
    async with lock:
        now_utc = naive_utc(now) if now is not None else datetime.utcnow()
        return await _refresh_roster(aid, client, platform=plat, now=now_utc, force=force)


async def _refresh_roster(
    account_id: str,
    client,
    *,
    platform: str | None = None,
    now: datetime,
    force: bool = False,
) -> dict[str, Any]:
    aid = str(account_id)
    plat = normalize_platform(platform) if platform is not None else account_platform(aid)
    if not is_supported_platform(plat):
        return {"roster": "unsupported_platform", "platform": plat}

    last = await last_crawl_at(aid)
    if not force and last is not None and (now - last).total_seconds() < CRAWL_TTL_S:
        return {"roster": "fresh"}

    rows, truncated, confirmed_empty = await asyncio.to_thread(_crawl_blocking, client)
    listed: dict[int, dict] = {}
    parsed_sub: dict[int, tuple[datetime | None, datetime | None, bool | None, bool]] = {}
    max_sub_ts = now + _FUTURE_ONLINE_SKEW
    for u in rows:
        fid = valid_fan_id(u.get("id"))
        if fid is None or fid in listed:
            truncated = True
            break
        sub, exp, renew_on, renewed, sub_valid = _parse_sub_data(u, platform=plat)
        if not sub_valid or (sub is not None and sub > max_sub_ts):
            truncated = True
            break
        listed[fid] = u
        parsed_sub[fid] = (sub, exp, renew_on, renewed)

    # A short, malformed, or unconfirmed-empty crawl must never advance
    # SubscriberCrawl or mark previously active fans expired.
    empty_allowed = confirms_empty_active_roster(plat) and confirmed_empty
    if truncated or (not listed and (rows or not empty_allowed)):
        log.warning(
            "roster crawl unusable account=%s platform=%s rows=%s truncated=%s confirmed_empty=%s",
            aid, plat, len(listed), truncated, confirmed_empty,
        )
        return {"roster": "truncated" if truncated else "empty"}

    async with get_session() as s:
        if await s.get(Account, aid) is None:
            return {"roster": "account_missing"}

        last_in_tx = await last_crawl_at(aid, session=s)
        # Keep crawl timestamps strictly monotonic so absent fans never keep
        # seen_at == crawled_at if two forced crawls land in the same microsecond.
        crawl_ts = (
            last_in_tx + timedelta(microseconds=1)
            if last_in_tx is not None and now <= last_in_tx
            else now
        )

        existing = {
            int(fid): (sub_at, exp_at, renew_on, seen_at, resub_at)
            for fid, sub_at, exp_at, renew_on, seen_at, resub_at in (await s.execute(
                select(
                    SubscriberSnapshot.fan_id,
                    SubscriberSnapshot.subscribe_at,
                    SubscriberSnapshot.expired_at,
                    SubscriberSnapshot.renew_on,
                    SubscriberSnapshot.seen_at,
                    SubscriberSnapshot.resubscribed_at,
                ).where(SubscriberSnapshot.account_id == aid)
            )).all()
        }
        new_ids = [f for f in listed if f not in existing]
        known_at: dict[int, datetime | None] = {}
        for i in range(0, len(new_ids), 500):
            for f, c in (await s.execute(
                select(Fan.fan_id, Fan.created_at).where(
                    Fan.account_id == aid,
                    Fan.fan_id.in_(new_ids[i:i + 500]),
                )
            )).all():
                known_at[int(f)] = naive_utc(c)

        returned = 0
        upsert_rows: list[dict[str, Any]] = []
        online_obs: dict[int, datetime] = {}
        max_return_ts = now + _FUTURE_ONLINE_SKEW

        for fid, u in listed.items():
            sub, exp, renew_on, renewed = parsed_sub[fid]
            prev = existing.get(fid)
            if prev is None:
                known = known_at.get(fid)
                back = (
                    sub is not None
                    and known is not None
                    and not renewed
                    and now - timedelta(hours=_STALE_H) <= sub <= max_return_ts
                    and known < sub - _KNOWN_BEFORE
                )
                resub_at = min(sub, now) if back and sub is not None else None
                returned += int(back)
                eff_sub, eff_exp, eff_renew = sub, exp, renew_on
            else:
                prev_sub, prev_exp, prev_renew, prev_seen, prev_resub = prev
                if (
                    last_in_tx is not None
                    and prev_seen < last_in_tx
                    and sub is not None
                    and last_in_tx < sub <= max_return_ts
                    and (prev_sub is None or sub > prev_sub)
                ):
                    resub_at = min(sub, now)
                    returned += 1
                else:
                    resub_at = prev_resub
                # Preserve previously known subscription facts when omitted on a refresh.
                eff_sub = sub if sub is not None else prev_sub
                eff_exp = exp if exp is not None else prev_exp
                eff_renew = renew_on if renew_on is not None else prev_renew

            upsert_rows.append(dict(
                account_id=aid,
                fan_id=fid,
                subscribe_at=eff_sub,
                expired_at=eff_exp,
                renew_on=eff_renew,
                seen_at=crawl_ts,
                resubscribed_at=resub_at,
            ))

            obs_ts = verified_online_timestamp(aid, u, platform=plat, now=now)
            if obs_ts is not None:
                online_obs[fid] = obs_ts

        for i in range(0, len(upsert_rows), 100):
            stmt = upsert_insert(s, SubscriberSnapshot).values(upsert_rows[i:i + 100])
            await s.execute(
                stmt.on_conflict_do_update(
                    index_elements=["account_id", "fan_id"],
                    set_={
                        "subscribe_at": stmt.excluded.subscribe_at,
                        "expired_at": stmt.excluded.expired_at,
                        "renew_on": stmt.excluded.renew_on,
                        "seen_at": stmt.excluded.seen_at,
                        "resubscribed_at": stmt.excluded.resubscribed_at,
                    },
                )
            )

        crawl_stmt = upsert_insert(s, SubscriberCrawl).values(
            account_id=aid, crawled_at=crawl_ts,
        )
        await s.execute(
            crawl_stmt.on_conflict_do_update(
                index_elements=["account_id"],
                set_={"crawled_at": crawl_ts},
            )
        )

    await record_fan_online_observations(aid, online_obs, now=now)
    return {"roster": "crawled", "listed": len(listed), "returned": returned}
