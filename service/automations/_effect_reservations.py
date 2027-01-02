from __future__ import annotations

import json
import logging
from datetime import datetime, timedelta
from typing import Any, Iterable

from sqlalchemy import and_, or_, select, text, update
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

from db.engine import _is_sqlite, get_session
from db.models import FanLease, ScriptDecisionJournal, ScriptEffectReservation

log = logging.getLogger("of-relay.automation.effect_reservations")

DEFAULT_RECLAIM_AFTER_S = 900.0


def is_uncertain_send_error(exc: BaseException) -> bool:
    """True unless `exc` proves the provider rejected the send BEFORE accepting it.

    Covers stdlib TimeoutError/ConnectionError/OSError, `curl_cffi` transport
    errors (whose `ConnectionError` does NOT inherit Python's builtin), 5xx
    server errors, and truncated/unparseable 2xx responses. Any bare `ProxyError`
    (SOCKS5/DNS after a redial) proves nothing, exactly as
    `tip_reward._is_retryable_undelivered_error` reads it. What does prove it is
    `ax.is_refused_send`, the one rule for every sender.
    """
    import automation_executor as ax

    return not ax.is_refused_send(exc)


async def downgrade_sent_effect(
    account_id: str,
    fan_id: int,
    source_event: str,
    action: str,
    *,
    part: int = 0,
    status: str = "failed",
    meta: dict[str, Any] | None = None,
) -> None:
    """Explicitly downgrade a `sent` reservation when delivery provably did not occur."""
    vals: dict[str, Any] = {"status": str(status), "updated_at": datetime.utcnow()}
    if meta is not None:
        vals["meta_json"] = json.dumps(meta, default=str)
    async with get_session() as s:
        await s.execute(
            update(ScriptEffectReservation)
            .where(
                ScriptEffectReservation.account_id == str(account_id),
                ScriptEffectReservation.fan_id == int(fan_id),
                ScriptEffectReservation.source_event == str(source_event),
                ScriptEffectReservation.action == str(action),
                ScriptEffectReservation.part == int(part),
                ScriptEffectReservation.status == "sent",
            )
            .values(**vals)
        )


async def _begin_immediate(s) -> None:
    """Acquire SQLite's write lock up front so read-then-write never hits SQLITE_BUSY_SNAPSHOT."""
    if _is_sqlite:
        await s.execute(text("BEGIN IMMEDIATE"))


async def reserve_effect(
    account_id: str,
    fan_id: int,
    source_event: str,
    action: str,
    *,
    part: int = 0,
    engine: str,
    reply_epoch: int = 0,
    state_revision: int = 0,
    item_id: int | None = None,
    media_ids: list[int] | None = None,
    price_cents: int = 0,
    meta: dict[str, Any] | None = None,
    reclaim_after_s: float = DEFAULT_RECLAIM_AFTER_S,
) -> tuple[bool, int | None]:
    """Atomically reserve (account, fan, source_event, action, part).

    Reclaims rows in `failed`/`cancelled` or stale `reserved` older than
    `reclaim_after_s` so crashes or pre-send errors never wedge a key forever.
    Never reclaims `sent` or `confirmed`. Returns (won, reservation_id).
    """
    now = datetime.utcnow()
    stale_before = now - timedelta(seconds=max(1.0, float(reclaim_after_s)))
    aid, fid = str(account_id), int(fan_id)
    media_json = json.dumps([int(m) for m in media_ids]) if media_ids is not None else None
    meta_json = json.dumps(meta, default=str) if meta is not None else None

    stmt = (
        sqlite_insert(ScriptEffectReservation)
        .values(
            account_id=aid,
            fan_id=fid,
            source_event=str(source_event),
            action=str(action),
            part=int(part),
            engine=str(engine),
            reply_epoch=int(reply_epoch),
            state_revision=int(state_revision),
            item_id=int(item_id) if item_id is not None else None,
            media_ids_json=media_json,
            price_cents=int(price_cents or 0),
            status="reserved",
            meta_json=meta_json,
            created_at=now,
            updated_at=now,
        )
        .on_conflict_do_update(
            index_elements=["account_id", "fan_id", "source_event", "action", "part"],
            set_={
                "engine": str(engine),
                "reply_epoch": int(reply_epoch),
                "state_revision": int(state_revision),
                "item_id": int(item_id) if item_id is not None else None,
                "media_ids_json": media_json,
                "price_cents": int(price_cents or 0),
                "status": "reserved",
                "meta_json": meta_json,
                "updated_at": now,
            },
            where=or_(
                ScriptEffectReservation.status.in_(("failed", "cancelled")),
                and_(
                    ScriptEffectReservation.status == "reserved",
                    ScriptEffectReservation.updated_at <= stale_before,
                ),
            ),
        )
    )
    async with get_session() as s:
        res = await s.execute(stmt)
        won = (res.rowcount or 0) > 0
        row_id = (await s.execute(
            select(ScriptEffectReservation.id).where(
                ScriptEffectReservation.account_id == aid,
                ScriptEffectReservation.fan_id == fid,
                ScriptEffectReservation.source_event == str(source_event),
                ScriptEffectReservation.action == str(action),
                ScriptEffectReservation.part == int(part),
            )
        )).scalar_one_or_none()
    return won, (int(row_id) if row_id is not None else None)


async def complete_effect(
    reservation_id: int | None,
    *,
    status: str,
    provider_message_id: int | None = None,
    meta: dict[str, Any] | None = None,
    only_from: tuple[str, ...] | None = None,
) -> None:
    if reservation_id is None:
        return
    vals: dict[str, Any] = {"status": str(status), "updated_at": datetime.utcnow()}
    if provider_message_id is not None:
        vals["provider_message_id"] = int(provider_message_id)
    if meta is not None:
        vals["meta_json"] = json.dumps(meta, default=str)
    stmt = update(ScriptEffectReservation).where(ScriptEffectReservation.id == int(reservation_id))
    if only_from is not None:
        stmt = stmt.where(ScriptEffectReservation.status.in_(only_from))
    async with get_session() as s:
        await s.execute(stmt.values(**vals))


async def start_wire(
    reservation_id: int,
    *,
    account_id: str,
    fan_id: int,
    lease_token: str,
    admitted_epoch: int | None,
    check_owner: bool = True,
) -> str | None:
    """Flip `reserved` to `sent` in the same write transaction that re-checks the
    fan lease and the reply owner, so an owner switch lands either before it
    (nothing is sent) or after the send started. Returns why not, or None."""
    from . import _reply_owner

    aid, fid, now = str(account_id), int(fan_id), datetime.utcnow()
    async with get_session() as s:
        await _begin_immediate(s)
        leased = (await s.execute(
            select(FanLease.account_id).where(
                FanLease.account_id == aid,
                FanLease.fan_id == fid,
                FanLease.holder_token == str(lease_token),
                FanLease.leased_until >= now,
            )
        )).first()
        if leased is None:
            return "lease_lost_at_wire"
        if check_owner:
            allowed, epoch, _why = await _reply_owner.account_allows_kind_in_session(
                s, aid, "script_chatter"
            )
            if not allowed or (admitted_epoch is not None and epoch != int(admitted_epoch)):
                return "owner_revoked_at_wire"
        res = await s.execute(
            update(ScriptEffectReservation)
            .where(
                ScriptEffectReservation.id == int(reservation_id),
                ScriptEffectReservation.status == "reserved",
            )
            .values(status="sent", updated_at=now)
        )
        return None if (res.rowcount or 0) == 1 else "reservation_lost_at_wire"


async def get_effect_status(
    account_id: str,
    fan_id: int,
    source_event: str,
    action: str,
    *,
    part: int = 0,
) -> str | None:
    """Return the current status of a reservation key, or None if absent."""
    async with get_session() as s:
        row = (await s.execute(
            select(ScriptEffectReservation.status).where(
                ScriptEffectReservation.account_id == str(account_id),
                ScriptEffectReservation.fan_id == int(fan_id),
                ScriptEffectReservation.source_event == str(source_event),
                ScriptEffectReservation.action == str(action),
                ScriptEffectReservation.part == int(part),
            ).limit(1)
        )).scalar_one_or_none()
    return str(row) if row is not None else None


async def complete_effect_by_key(
    account_id: str,
    fan_id: int,
    source_event: str,
    action: str,
    *,
    part: int = 0,
    status: str,
    provider_message_id: int | None = None,
    meta: dict[str, Any] | None = None,
) -> None:
    vals: dict[str, Any] = {"status": str(status), "updated_at": datetime.utcnow()}
    if provider_message_id is not None:
        vals["provider_message_id"] = int(provider_message_id)
    if meta is not None:
        vals["meta_json"] = json.dumps(meta, default=str)
    stmt = (
        update(ScriptEffectReservation)
        .where(
            ScriptEffectReservation.account_id == str(account_id),
            ScriptEffectReservation.fan_id == int(fan_id),
            ScriptEffectReservation.source_event == str(source_event),
            ScriptEffectReservation.action == str(action),
            ScriptEffectReservation.part == int(part),
        )
    )
    # Never downgrade an already-sent/confirmed effect back to failed/cancelled/suppressed.
    if str(status) in ("failed", "cancelled", "suppressed"):
        stmt = stmt.where(ScriptEffectReservation.status.notin_(("sent", "confirmed")))
    async with get_session() as s:
        await s.execute(stmt.values(**vals))


async def touch_effect_by_key(
    account_id: str,
    fan_id: int,
    source_event: str,
    action: str,
    *,
    part: int = 0,
) -> None:
    """Extend a live `reserved` row's timestamp across bounded retries."""
    async with get_session() as s:
        await s.execute(
            update(ScriptEffectReservation)
            .where(
                ScriptEffectReservation.account_id == str(account_id),
                ScriptEffectReservation.fan_id == int(fan_id),
                ScriptEffectReservation.source_event == str(source_event),
                ScriptEffectReservation.action == str(action),
                ScriptEffectReservation.part == int(part),
                ScriptEffectReservation.status == "reserved",
            )
            .values(updated_at=datetime.utcnow())
        )


async def has_active_reservation(
    account_id: str,
    fan_id: int,
    *,
    actions: Iterable[str] | None = None,
    within_s: float = 300.0,
) -> bool:
    cutoff = datetime.utcnow() - timedelta(seconds=float(within_s))
    q = select(ScriptEffectReservation.id).where(
        ScriptEffectReservation.account_id == str(account_id),
        ScriptEffectReservation.fan_id == int(fan_id),
        ScriptEffectReservation.status == "reserved",
        ScriptEffectReservation.updated_at >= cutoff,
    )
    if actions is not None:
        q = q.where(ScriptEffectReservation.action.in_(list(actions)))
    async with get_session() as s:
        return (await s.execute(q.limit(1))).first() is not None


async def update_effect_metadata(
    reservation_id: int | None,
    *,
    item_id: int | None = None,
    media_ids: list[int] | None = None,
    price_cents: int | None = None,
    meta: dict[str, Any] | None = None,
) -> None:
    if reservation_id is None:
        return
    vals: dict[str, Any] = {"updated_at": datetime.utcnow()}
    if item_id is not None:
        vals["item_id"] = int(item_id)
    if media_ids is not None:
        vals["media_ids_json"] = json.dumps([int(m) for m in media_ids])
    if price_cents is not None:
        vals["price_cents"] = int(price_cents)
    if meta is not None:
        vals["meta_json"] = json.dumps(meta, default=str)
    async with get_session() as s:
        await s.execute(
            update(ScriptEffectReservation)
            .where(ScriptEffectReservation.id == int(reservation_id))
            .values(**vals)
        )


async def get_effect_meta(
    account_id: str,
    fan_id: int,
    source_event: str,
    action: str,
    *,
    part: int = 0,
) -> tuple[str | None, dict[str, Any]]:
    async with get_session() as s:
        row = (await s.execute(
            select(ScriptEffectReservation.status, ScriptEffectReservation.meta_json).where(
                ScriptEffectReservation.account_id == str(account_id),
                ScriptEffectReservation.fan_id == int(fan_id),
                ScriptEffectReservation.source_event == str(source_event),
                ScriptEffectReservation.action == str(action),
                ScriptEffectReservation.part == int(part),
            ).limit(1)
        )).first()
    if row is None:
        return None, {}
    try:
        meta = json.loads(row[1] or "{}")
    except (TypeError, ValueError):
        meta = {}
    return str(row[0]), (meta if isinstance(meta, dict) else {})


async def unresolved_media_for_fan(
    account_id: str,
    fan_id: int,
    *,
    engine: str = "script_chatter",
    media_within_s: float = 86400.0,
    priced_pause_within_s: float = 21600.0,
) -> tuple[frozenset[int], frozenset[int], bool, bool]:
    """Return `(priced_media_ids, free_media_ids, has_recent_priced_unresolved, parse_error)`
    for uncertain/unconfirmed (`status='sent'`) sends for `(account_id, fan_id)`.

    - Exact media protection lasts `media_within_s` (24h) while awaiting thread
      reconciliation so an ID-less timeout never locks a fan out permanently.
    - Free teaser media is returned separately (`free_media_ids`) so callers can
      dedup it via `seen_media` without triggering `_TEMPORARY_BLOCK_REASONS`
      that would block Act 1 -> Act 2 pivots.
    - Global priced-send hold (`has_recent_priced_unresolved`) is bounded to
      `priced_pause_within_s` (6h)."""
    now = datetime.utcnow()
    media_cutoff = now - timedelta(seconds=float(media_within_s))
    pause_cutoff = now - timedelta(seconds=float(priced_pause_within_s))
    async with get_session() as s:
        rows = (await s.execute(
            select(
                ScriptEffectReservation.media_ids_json,
                ScriptEffectReservation.price_cents,
                ScriptEffectReservation.updated_at,
            ).where(
                ScriptEffectReservation.account_id == str(account_id),
                ScriptEffectReservation.fan_id == int(fan_id),
                ScriptEffectReservation.engine == str(engine),
                ScriptEffectReservation.status == "sent",
                ScriptEffectReservation.updated_at >= media_cutoff,
            )
        )).all()
    priced_out: set[int] = set()
    free_out: set[int] = set()
    has_recent_priced = False
    parse_err = False
    for raw, pc, upd in rows:
        is_priced = int(pc or 0) > 0
        if is_priced and (upd is None or upd >= pause_cutoff):
            has_recent_priced = True
        try:
            mids = {int(x) for x in json.loads(raw or "[]") if x}
        except (TypeError, ValueError):
            parse_err = True
            continue
        if is_priced:
            priced_out |= mids
        else:
            free_out |= mids
    return frozenset(priced_out), frozenset(free_out), has_recent_priced, parse_err


async def list_idless_sent_reservations(
    account_id: str,
    *,
    engine: str = "script_chatter",
    max_age_s: float = 86400.0,
    limit: int = 50,
) -> list[ScriptEffectReservation]:
    """Return recent media/priced `status='sent'` reservations with
    `provider_message_id IS NULL` so reconciliation can match them against
    outbound messages synced into DB without stale text-only rows filling the window."""
    q = select(ScriptEffectReservation).where(
        ScriptEffectReservation.account_id == str(account_id),
        ScriptEffectReservation.engine == str(engine),
        ScriptEffectReservation.status == "sent",
        ScriptEffectReservation.provider_message_id.is_(None),
        or_(
            ScriptEffectReservation.price_cents > 0,
            and_(
                ScriptEffectReservation.media_ids_json.is_not(None),
                ScriptEffectReservation.media_ids_json != "",
                ScriptEffectReservation.media_ids_json != "[]",
            ),
        ),
    )
    if max_age_s > 0:
        cutoff = datetime.utcnow() - timedelta(seconds=float(max_age_s))
        q = q.where(ScriptEffectReservation.updated_at >= cutoff)
    async with get_session() as s:
        rows = (await s.execute(
            q.order_by(ScriptEffectReservation.updated_at.desc()).limit(int(limit))
        )).scalars().all()
        s.expunge_all()
    return list(rows)


async def list_orphaned_sent_reservations(
    account_id: str,
    *,
    engine: str = "script_chatter",
    min_age_s: float = 120.0,
    limit: int = 50,
) -> list[ScriptEffectReservation]:
    """Return `status='sent'` reservations older than `min_age_s` that already
    have a `provider_message_id` so post-wire crashes can reconstruct missing
    ContentOffer / VaultSend rows without racing an in-flight live commit."""
    cutoff = datetime.utcnow() - timedelta(seconds=max(0.0, float(min_age_s)))
    async with get_session() as s:
        rows = (await s.execute(
            select(ScriptEffectReservation).where(
                ScriptEffectReservation.account_id == str(account_id),
                ScriptEffectReservation.engine == str(engine),
                ScriptEffectReservation.status == "sent",
                ScriptEffectReservation.provider_message_id.is_not(None),
                ScriptEffectReservation.updated_at <= cutoff,
            ).order_by(ScriptEffectReservation.updated_at.asc()).limit(int(limit))
        )).scalars().all()
        s.expunge_all()
    return list(rows)


async def reserve_repair_aliases(
    account_id: str,
    fan_id: int,
    *,
    paid_message_ids: Iterable[int] = (),
    inbound_message_id: int | None = None,
    incident_key: str | None = None,
    engine: str = "make_right",
    reclaim_after_s: float = DEFAULT_RECLAIM_AFTER_S,
) -> tuple[bool, list[int]]:
    """Atomically reserve one shared repair across scanner + payload aliases
    (paid message IDs + inbound message ID + incident key) under BEGIN IMMEDIATE.

    Rolls back the transaction on any conflict (never deletes pre-existing rows).
    Reclaims `failed`/`cancelled` or stale `reserved` rows; never reclaims `sent`/`confirmed`.
    """
    aliases: list[str] = []
    seen_k: set[str] = set()
    for mid in sorted({int(m) for m in paid_message_ids if m}):
        k = f"repair_paid:{mid}"
        if k not in seen_k:
            aliases.append(k)
            seen_k.add(k)
    if inbound_message_id is not None:
        k = f"repair_in:{int(inbound_message_id)}"
        if k not in seen_k:
            aliases.append(k)
            seen_k.add(k)
    if incident_key:
        k = f"repair_key:{incident_key}"
        if k not in seen_k:
            aliases.append(k)
            seen_k.add(k)
    if not aliases:
        return True, []

    aid, fid = str(account_id), int(fan_id)
    now = datetime.utcnow()
    stale_before = now - timedelta(seconds=max(1.0, float(reclaim_after_s)))

    async with get_session() as s:
        await _begin_immediate(s)
        existing_rows = (await s.execute(
            select(ScriptEffectReservation).where(
                ScriptEffectReservation.account_id == aid,
                ScriptEffectReservation.fan_id == fid,
                ScriptEffectReservation.action == "repair",
                ScriptEffectReservation.part == 0,
                ScriptEffectReservation.source_event.in_(aliases),
            )
        )).scalars().all()
        by_alias = {r.source_event: r for r in existing_rows}

        for r in existing_rows:
            if r.status in ("sent", "confirmed"):
                await s.rollback()
                return False, []
            if r.status == "reserved" and r.updated_at > stale_before:
                await s.rollback()
                return False, []

        res_ids: list[int] = []
        for alias in aliases:
            prev = by_alias.get(alias)
            if prev is not None:
                prev.status = "reserved"
                prev.engine = str(engine)
                prev.updated_at = now
                res_ids.append(int(prev.id))
            else:
                row = ScriptEffectReservation(
                    account_id=aid,
                    fan_id=fid,
                    source_event=alias,
                    action="repair",
                    part=0,
                    engine=str(engine),
                    status="reserved",
                    created_at=now,
                    updated_at=now,
                )
                s.add(row)
                await s.flush()
                res_ids.append(int(row.id))
        return True, res_ids


async def finish_repair_aliases(reservation_ids: Iterable[int], *, status: str) -> None:
    ids = [int(i) for i in reservation_ids]
    if not ids:
        return
    async with get_session() as s:
        await s.execute(
            update(ScriptEffectReservation)
            .where(ScriptEffectReservation.id.in_(ids))
            .values(status=str(status), updated_at=datetime.utcnow())
        )


async def record_decision(
    account_id: str,
    fan_id: int,
    *,
    engine: str,
    event_type: str,
    action: str,
    run_id: int | None = None,
    engine_version: str | None = None,
    reply_owner: str | None = None,
    reply_epoch: int = 0,
    source_event_id: str | None = None,
    phase_before: str | None = None,
    phase_after: str | None = None,
    reason: str | None = None,
    gate_blocked: str | None = None,
    script_id: int | None = None,
    item_id: int | None = None,
    offer_id: int | None = None,
    sent_message_id: int | None = None,
    matched_tx_id: int | None = None,
    price_cents: int | None = None,
    details: dict[str, Any] | None = None,
) -> int:
    async with get_session() as s:
        row = ScriptDecisionJournal(
            account_id=str(account_id),
            fan_id=int(fan_id),
            run_id=int(run_id) if run_id is not None else None,
            engine=str(engine),
            engine_version=engine_version,
            reply_owner=reply_owner,
            reply_epoch=int(reply_epoch or 0),
            event_type=str(event_type),
            source_event_id=str(source_event_id) if source_event_id is not None else None,
            phase_before=phase_before,
            phase_after=phase_after,
            action=str(action),
            reason=reason,
            gate_blocked=gate_blocked,
            script_id=int(script_id) if script_id is not None else None,
            item_id=int(item_id) if item_id is not None else None,
            offer_id=int(offer_id) if offer_id is not None else None,
            sent_message_id=int(sent_message_id) if sent_message_id is not None else None,
            matched_tx_id=int(matched_tx_id) if matched_tx_id is not None else None,
            price_cents=int(price_cents) if price_cents is not None else None,
            details_json=json.dumps(details, default=str) if details is not None else None,
            created_at=datetime.utcnow(),
        )
        s.add(row)
        await s.flush()
        return int(row.id)
