"""service/smart_lists_api.py — Smart Lists: saved dynamic fan segments.

Thin HTTP adapter over `smart_list_rules` (26-field validated DSL) and
`smart_list_service` (transport-independent resolver, scoped ledger, agency
cohort authorization).

Routes (all under `/admin/*`, principal- & ownership-gated via `auth`):

  GET    /admin/smart-lists?account_id=            list saved live segments
  POST   /admin/smart-lists                        create
  PATCH  /admin/smart-lists/{list_id}              update name/rules
  DELETE /admin/smart-lists/{list_id}              delete
  POST   /admin/smart-lists/preview                {account_id, rules} -> {count, total_fans, sample}
  GET    /admin/smart-lists/{list_id}/resolve      -> {list_id, uid, account_id, fan_ids, count}
"""
from __future__ import annotations

import asyncio
import json
import logging
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any

from fastapi import APIRouter, Body, HTTPException, Query
from pydantic import BaseModel
from sqlalchemy import delete, func, or_, select, update
from sqlalchemy.exc import IntegrityError

from auth import assert_account_owned, assert_principal
from automation_registry import kind_family
from db.engine import get_session
from db.models import Account, AutomationRule, ScheduledJob, SmartList
import lane_config
import of_list_ownership as _ownership
from smart_list_rules import SmartListRuleError, parse_stored_rules
import smart_list_service as svc
from smart_list_service import (
    DELETING,
    SmartListAccessError,
    SmartListConcurrentError,
    SmartListCorruptError,
    SmartListNotFoundError,
    SmartListPlatformError,
    SmartListStaleRosterError,
    park_idle_sync_rule,
)
import subscriber_roster

log = logging.getLogger("of-relay.smart_lists_api")

router = APIRouter()

_PREVIEW_SAMPLE = 25
_JS_MAX_SAFE_INT = (1 << 53) - 1  # 9_007_199_254_740_991
SYNC_KIND = "smart_list_sync"
_MAX_ACTIVE_DEFAULT = 10
_MAX_ACTIVE_HARD_CAP = 50
_LIVE = or_(SmartList.sync_state.is_(None), SmartList.sync_state != DELETING)
_NOT_SYNCING = or_(
    SmartList.sync_state.is_(None),
    SmartList.sync_state.notin_(("syncing", DELETING)),
)
_LOCKED = "this smart list is syncing with OnlyFans — try again in a minute"

# Register live-read quota knob with a hard upper bound (1..50) so the
# unauthenticated Concurrency panel can tune it without opening unbounded OF sync.
lane_config.resolve_live(
    "SMART_LIST_MAX_ACTIVE",
    _MAX_ACTIVE_DEFAULT,
    min_value=1,
    max_value=_MAX_ACTIVE_HARD_CAP,
)

_account_lifecycle_lock = _ownership.account_lifecycle_lock


def _max_active() -> int:
    return lane_config.resolve_live(
        "SMART_LIST_MAX_ACTIVE",
        _MAX_ACTIVE_DEFAULT,
        min_value=1,
        max_value=_MAX_ACTIVE_HARD_CAP,
    )


def _assert_sync_supported(account_id: str) -> None:
    from automations.smart_list_sync import sync_refusal

    reason = sync_refusal(str(account_id))
    if reason is not None:
        _raise_http(SmartListPlatformError("sync_unsupported", reason))


def _clean_expected_uid(raw: Any) -> str | None:
    if not isinstance(raw, str):
        return None
    s = raw.strip()
    if not s:
        raise HTTPException(422, "expected_uid cannot be blank")
    return s


def _clean_expected_updated_at(raw: Any) -> str | None:
    if not isinstance(raw, str):
        return None
    s = raw.strip()
    if not s:
        raise HTTPException(422, "expected_updated_at cannot be blank")
    return s


_account_last_ts: dict[str, datetime] = {}


def _next_updated_at(prev: datetime | None) -> datetime:
    """Return a naive UTC timestamp strictly greater than ``prev`` (even under
    frozen/skewed clocks or legacy offset-aware SQLite timestamps) so optimistic
    CAS versions can never roll back."""
    now = datetime.utcnow()
    if prev is None or not hasattr(prev, "tzinfo"):
        return now
    prev_utc = (
        prev.astimezone(timezone.utc).replace(tzinfo=None)
        if prev.tzinfo is not None
        else prev
    )
    if now <= prev_utc:
        return prev_utc + timedelta(microseconds=1)
    return now


def _next_account_ts(account_id: str, prev: datetime | None = None) -> datetime:
    """Strictly monotonic naive UTC timestamp per account (and above ``prev``).
    Called under ``_account_lifecycle_lock`` so GET ``server_time`` and CREATE
    ``created_at`` establish exact commit-visibility ordering even under frozen
    or skewed clocks."""
    aid = str(account_id)
    floor = _account_last_ts.get(aid)
    if prev is not None and hasattr(prev, "tzinfo"):
        prev_utc = (
            prev.astimezone(timezone.utc).replace(tzinfo=None)
            if prev.tzinfo is not None
            else prev
        )
        if floor is None or prev_utc > floor:
            floor = prev_utc
    ts = _next_updated_at(floor)
    _account_last_ts[aid] = ts
    return ts


def _is_postgres_session(s) -> bool:
    bind = getattr(s, "bind", None)
    if bind is None and hasattr(s, "get_bind"):
        try:
            bind = s.get_bind()
        except Exception:
            bind = None
    return bind is not None and bind.dialect.name == "postgresql"


def _is_sqlite_session(s) -> bool:
    bind = getattr(s, "bind", None)
    if bind is None and hasattr(s, "get_bind"):
        try:
            bind = s.get_bind()
        except Exception:
            bind = None
    return bind is not None and bind.dialect.name == "sqlite"


def _is_coalescable_sync_payload(raw: Any) -> bool:
    """True only when a pending `smart_list_sync` job payload is a valid
    non-instant JSON object that ordinary execution can run cleanly."""
    from automations._instant_hours import INSTANT_LIKE, is_instant_run

    if not isinstance(raw, str) or not raw.strip():
        return False
    if INSTANT_LIKE.strip("%") in raw:
        return False
    try:
        decoded = json.loads(raw)
    except Exception:
        return False
    if not isinstance(decoded, dict):
        return False
    return not is_instant_run(decoded)


async def _queue_sync(s, account_id: str, *, rule_id: int | None = None) -> None:
    """Coalesce a due non-instant valid `smart_list_sync` job inside the caller's
    open transaction (`session=s`), refreshing its cadence anchor (`created_at`)
    and `rule_id` without decoding legacy SQLite `created_at` or invalid UTF-8
    `payload_json` cells.

    On PostgreSQL, locks candidate pending jobs with `FOR UPDATE SKIP LOCKED`
    through commit so an executor claiming a job concurrently is skipped
    (causing a fresh due job to be inserted for this activation/edit) and an
    unclaimed job stays locked until our `SmartList` mutation commits."""
    from automation_executor import (
        _decode_sqlite_payload_cell,
        _not_instant_like_cond,
        enqueue_job,
    )

    now = datetime.utcnow()
    is_pg = _is_postgres_session(s)
    is_sq = _is_sqlite_session(s)
    if is_sq:
        q = (
            select(
                ScheduledJob.id,
                func.hex(ScheduledJob.payload_json),
                func.typeof(ScheduledJob.payload_json),
                ScheduledJob.rule_id,
            )
            .where(
                ScheduledJob.account_id == str(account_id),
                ScheduledJob.kind.in_(kind_family(SYNC_KIND)),
                ScheduledJob.status == "pending",
                ScheduledJob.run_at <= now,
                ScheduledJob.payload_json.is_not(None),
                _not_instant_like_cond(ScheduledJob.payload_json, is_sqlite=True),
            )
            .order_by(ScheduledJob.run_at, ScheduledJob.id)
        )
        raw_candidates = (await s.execute(q)).all()
        candidates: list[tuple[int, str, Any]] = []
        for jid, pj_hex, pj_type, j_rule_id in raw_candidates:
            pj_str, pj_ok = _decode_sqlite_payload_cell(pj_hex, pj_type)
            if pj_ok and pj_str is not None:
                candidates.append((jid, pj_str, j_rule_id))
    else:
        q = (
            select(ScheduledJob.id, ScheduledJob.payload_json, ScheduledJob.rule_id)
            .where(
                ScheduledJob.account_id == str(account_id),
                ScheduledJob.kind.in_(kind_family(SYNC_KIND)),
                ScheduledJob.status == "pending",
                ScheduledJob.run_at <= now,
                ScheduledJob.payload_json.is_not(None),
                _not_instant_like_cond(ScheduledJob.payload_json, is_sqlite=False),
            )
            .order_by(ScheduledJob.run_at, ScheduledJob.id)
        )
        if is_pg:
            q = q.with_for_update(skip_locked=True)
        candidates = (await s.execute(q)).all()
    for jid, pj, _j_rule_id in candidates:
        if not _is_coalescable_sync_payload(pj):
            continue
        vals: dict[str, Any] = {"created_at": now}
        if rule_id is not None:
            vals["rule_id"] = rule_id
        upd = await s.execute(
            update(ScheduledJob)
            .where(
                ScheduledJob.id == jid,
                ScheduledJob.account_id == str(account_id),
                ScheduledJob.kind.in_(kind_family(SYNC_KIND)),
                ScheduledJob.status == "pending",
                ScheduledJob.run_at <= now,
                ScheduledJob.payload_json == pj,
            )
            .values(**vals)
            .execution_options(synchronize_session=False)
        )
        if (upd.rowcount or 0) == 1:
            return
    await enqueue_job(
        str(account_id),
        SYNC_KIND,
        payload={},
        run_at=now,
        rule_id=rule_id,
        session=s,
    )


async def _enable_and_queue_sync(s, account_id: str) -> None:
    from automation_rules_api import ensure_kind_rule

    selected_rules: list[AutomationRule] = []
    await ensure_kind_rule(
        s, str(account_id), SYNC_KIND, enable=True, selected_out=selected_rules,
    )
    await s.flush()
    sync_rule_id = selected_rules[0].id if selected_rules else None
    await _queue_sync(s, str(account_id), rule_id=sync_rule_id)


def _wake() -> None:
    from automation_executor import wake_supervisor

    try:
        wake_supervisor()
    except Exception:
        log.warning("smart_list_wake_supervisor_failed", exc_info=True)


def _wire_fan_id(fid: int, *, platform: str = "onlyfans") -> int | str:
    """Serialize fan IDs without JS float64 precision loss.

    OnlyFans IDs fit in IEEE-754 safe integers and stay JSON ints for v1
    compatibility; Fansly 19-digit snowflakes (and any ID > 2^53 - 1) serialize
    as exact base-10 strings so JSON.parse never rounds adjacent IDs together.
    """
    if platform == "fansly" or fid > _JS_MAX_SAFE_INT:
        return str(fid)
    return fid


def _raise_http(err: Exception) -> None:
    if isinstance(err, SmartListNotFoundError):
        raise HTTPException(status_code=404, detail=str(err)) from err
    if isinstance(err, SmartListAccessError):
        raise HTTPException(status_code=403, detail=str(err)) from err
    if isinstance(err, SmartListPlatformError):
        raise HTTPException(
            status_code=422,
            detail={"reason": err.reason, "message": str(err)},
        ) from err
    if isinstance(err, (SmartListCorruptError, SmartListRuleError)):
        raise HTTPException(status_code=422, detail=str(err)) from err
    if isinstance(err, SmartListStaleRosterError):
        raise HTTPException(status_code=409, detail=str(err)) from err
    if isinstance(err, SmartListConcurrentError):
        raise HTTPException(status_code=503, detail=str(err)) from err
    raise err


def _rules_of_strict(row: SmartList) -> dict:
    try:
        return parse_stored_rules(row.rules_json)
    except SmartListRuleError as e:
        raise SmartListCorruptError(str(e)) from e


def _serialize(row: SmartList) -> dict[str, Any]:
    rules: dict[str, Any] | None
    corrupt = False
    try:
        rules = parse_stored_rules(row.rules_json)
    except SmartListRuleError:
        rules = None
        corrupt = True
    out: dict[str, Any] = {
        "id": row.id,
        "uid": row.uid,
        "account_id": row.account_id,
        "name": row.name,
        "rules": rules,
        "created_at": row.created_at.isoformat() if row.created_at else None,
        "updated_at": row.updated_at.isoformat() if row.updated_at else None,
        "is_active": bool(row.is_active),
        "of_list_id": row.of_list_id,
        "sync_state": row.sync_state,
        "sync_error": row.sync_error,
        "synced_at": row.synced_at.isoformat() if row.synced_at else None,
        "member_count": row.member_count,
    }
    if corrupt:
        out["rules_corrupt"] = True
    return out


async def _assert_name_free(
    s, account_id: str, name: str, *, exclude_id: int | None = None,
) -> None:
    reserved = _ownership.reserved_smart_list_name_reason(name)
    if reserved is not None:
        raise HTTPException(422, reserved)
    managed = await _ownership.account_managed_list_name_conflict(s, account_id, name)
    if managed is not None:
        raise HTTPException(409, managed)
    dup = await _ownership.smart_list_name_conflict(
        s, account_id, name, exclude_smart_list_id=exclude_id,
    )
    if dup is not None:
        raise HTTPException(409, dup)


async def _live_owned_row(s, list_id: int) -> SmartList:
    if isinstance(list_id, bool) or list_id <= 0 or list_id > svc.MAX_INT64:
        raise HTTPException(404, "smart list not found")
    row = await s.get(SmartList, int(list_id))
    if row is None or row.sync_state == DELETING:
        raise HTTPException(404, "smart list not found")
    assert_account_owned(row.account_id)
    return row


@router.get("/admin/smart-lists")
async def list_smart_lists(account_id: str = Query(...)) -> dict[str, Any]:
    allowed_ids = assert_principal()
    if not account_id or not account_id.strip():
        raise HTTPException(422, "account_id is required")
    assert_account_owned(account_id)
    # Linearize list reads with per-account lifecycle commits so GET server_time
    # strictly reflects commit visibility (a poll cannot slip between CREATE
    # flush and commit and stamp a newer server_time while omitting the row).
    async with _account_lifecycle_lock(account_id):
        async with get_session() as s:
            await _ownership.lock_account_of_lists(s, account_id)
            server_time = _next_account_ts(account_id).isoformat()
            rows = (await s.execute(
                select(SmartList)
                .where(SmartList.account_id == account_id, _LIVE)
                .order_by(SmartList.name)
            )).scalars().all()
            org_ok: bool | None = None
            visible: list[dict[str, Any]] = []
            active_count = 0
            for r in rows:
                if r.is_active:
                    active_count += 1
                item = _serialize(r)
                needs_org_auth = (
                    (item["rules"] is None and allowed_ids is not None)
                    or (item["rules"] is not None and svc.rules_use_org_scope(item["rules"]))
                )
                if needs_org_auth:
                    if org_ok is None:
                        org_ok = await svc.can_access_org_scope(
                            account_id, allowed_account_ids=allowed_ids, session=s,
                        )
                    if not org_ok:
                        continue
                visible.append(item)
    plat = subscriber_roster.account_platform(account_id)
    return {
        "lists": visible,
        "platform": plat,
        "max_active": _max_active(),
        "active_count": active_count,
        "sync_supported": plat == "onlyfans",
        "server_time": server_time,
    }


class _CreateBody(BaseModel):
    account_id: str
    name: str
    rules: dict | None = None


@router.post("/admin/smart-lists")
async def create_smart_list(body: _CreateBody = Body(...)) -> dict[str, Any]:
    allowed_ids = assert_principal()
    if not body.account_id or not body.account_id.strip():
        raise HTTPException(422, "account_id is required")
    assert_account_owned(body.account_id)
    raw_name = body.name or ""
    if (reserved := _ownership.reserved_smart_list_name_reason(raw_name)) is not None:
        raise HTTPException(422, reserved)
    name = raw_name.strip()
    if not name:
        raise HTTPException(422, "name is required")
    async with _account_lifecycle_lock(body.account_id):
        async with get_session() as s:
            await _ownership.lock_account_of_lists(s, body.account_id)
            try:
                rules = await svc.validate_rules_for_account(
                    body.account_id, body.rules, allowed_account_ids=allowed_ids, session=s,
                )
            except Exception as e:
                _raise_http(e)
            await _assert_name_free(s, body.account_id, name)
            now = _next_account_ts(body.account_id)
            row = SmartList(
                account_id=body.account_id,
                name=name,
                rules_json=json.dumps(rules),
                created_at=now,
                updated_at=now,
            )
            s.add(row)
            try:
                await s.flush()
            except IntegrityError as e:
                raise HTTPException(409, f"could not save smart list: {repr(e)[:160]}") from e
            # Re-check after flush (when SQLite holds the write lock) so concurrent
            # case-variant creates cannot both commit under a case-sensitive index.
            await _assert_name_free(s, body.account_id, name, exclude_id=row.id)
            out = _serialize(row)
    log.info("smart_list_created id=%s account=%s name=%s", out["id"], body.account_id, name)
    return out


class _UpdateBody(BaseModel):
    name: str | None = None
    rules: dict | None = None


async def _authorize_existing_row(
    s,
    row: SmartList,
    *,
    allowed_ids: set[str] | None,
    allow_corrupt: bool,
) -> dict | None:
    try:
        existing_rules = _rules_of_strict(row)
        if svc.rules_use_org_scope(existing_rules):
            await svc.org_account_ids(
                s, row.account_id, allowed_account_ids=allowed_ids,
            )
        return existing_rules
    except SmartListCorruptError as e:
        if allowed_ids is not None:
            try:
                await svc.org_account_ids(
                    s, row.account_id, allowed_account_ids=allowed_ids,
                )
            except Exception as auth_err:
                _raise_http(auth_err)
        if not allow_corrupt:
            _raise_http(e)
        return None
    except Exception as e:
        _raise_http(e)
    return None


async def _handle_cas_miss(
    s,
    list_id: int,
    *,
    orig_account_id: str,
    orig_uid: str | None,
    allowed_ids: set[str] | None,
    allow_corrupt: bool,
) -> None:
    s.expire_all()
    cur = await s.get(SmartList, int(list_id))
    if (
        cur is None
        or cur.sync_state == DELETING
        or str(cur.account_id) != str(orig_account_id)
        or cur.uid != orig_uid
    ):
        raise HTTPException(404, "smart list not found")
    await _authorize_existing_row(
        s, cur, allowed_ids=allowed_ids, allow_corrupt=allow_corrupt,
    )
    if cur.sync_state == "syncing":
        raise HTTPException(409, _LOCKED)
    raise HTTPException(409, "smart list changed concurrently; retry")


@router.patch("/admin/smart-lists/{list_id}")
async def update_smart_list(
    list_id: int,
    body: _UpdateBody = Body(...),
    expected_uid: str | None = Query(None),
    expected_updated_at: str | None = Query(None),
) -> dict[str, Any]:
    allowed_ids = assert_principal()
    uid_clean = _clean_expected_uid(expected_uid)
    updated_at_clean = _clean_expected_updated_at(expected_updated_at)
    async with get_session() as s_pre:
        pre = await _live_owned_row(s_pre, list_id)
        if uid_clean is not None and pre.uid != uid_clean:
            raise HTTPException(404, "smart list not found")
        acct_for_lock = pre.account_id
        pre_uid = pre.uid
    should_wake = False
    async with _account_lifecycle_lock(acct_for_lock):
        async with get_session() as s:
            await _ownership.lock_account_of_lists(s, acct_for_lock)
            row = await _live_owned_row(s, list_id)
            if str(row.account_id) != str(acct_for_lock) or row.uid != pre_uid:
                raise HTTPException(404, "smart list not found")
            orig_account_id = row.account_id
            orig_uid = row.uid
            orig_rules_json = row.rules_json
            orig_name = row.name
            orig_is_active = bool(row.is_active)

            existing_rules = await _authorize_existing_row(
                s, row, allowed_ids=allowed_ids, allow_corrupt=body.rules is not None,
            )

            if updated_at_clean is not None:
                cur_updated_iso = row.updated_at.isoformat() if row.updated_at else None
                if cur_updated_iso != updated_at_clean:
                    raise HTTPException(
                        409,
                        "this smart list was updated elsewhere — reload to see the latest rules before saving",
                    )

            values: dict[str, Any] = {
                "updated_at": _next_account_ts(orig_account_id, row.updated_at),
            }
            renamed_to: str | None = None
            name_changed = False
            rules_changed = False
            if body.name is not None:
                if (reserved := _ownership.reserved_smart_list_name_reason(body.name)) is not None:
                    raise HTTPException(422, reserved)
                nm = body.name.strip()
                if not nm:
                    raise HTTPException(422, "name cannot be blank")
                await _assert_name_free(s, orig_account_id, nm, exclude_id=row.id)
                values["name"] = nm
                renamed_to = nm
                name_changed = nm != orig_name

            if body.rules is not None:
                try:
                    clean = await svc.validate_rules_for_account(
                        orig_account_id, body.rules, allowed_account_ids=allowed_ids, session=s,
                    )
                except Exception as e:
                    _raise_http(e)
                new_rules_json = json.dumps(clean)
                values["rules_json"] = new_rules_json
                if existing_rules is None or new_rules_json != orig_rules_json:
                    rules_changed = True
                    # Invalidate scope-dependent cached membership and sync metadata
                    # whenever stored rules change (including corrupt repair or org→creator).
                    values["member_count"] = None
                    values["synced_at"] = None
                    values["sync_error"] = None
                    values["sync_state"] = "queued" if orig_is_active else None

            needs_sync = orig_is_active and (name_changed or rules_changed)
            if needs_sync:
                _assert_sync_supported(orig_account_id)
                values["sync_state"] = "queued"
                values["sync_error"] = None

            rules_match = (
                SmartList.rules_json.is_(None)
                if orig_rules_json is None
                else SmartList.rules_json == orig_rules_json
            )
            uid_match = (
                SmartList.uid.is_(None) if orig_uid is None else SmartList.uid == orig_uid
            )
            try:
                res = await s.execute(
                    update(SmartList)
                    .where(
                        SmartList.id == row.id,
                        SmartList.account_id == orig_account_id,
                        uid_match,
                        rules_match,
                        SmartList.name == orig_name,
                        SmartList.is_active == orig_is_active,
                        _NOT_SYNCING,
                    )
                    .values(**values)
                )
            except IntegrityError as e:
                raise HTTPException(409, f"could not update smart list: {repr(e)[:160]}") from e

            if res.rowcount != 1:
                await _handle_cas_miss(
                    s,
                    list_id,
                    orig_account_id=orig_account_id,
                    orig_uid=orig_uid,
                    allowed_ids=allowed_ids,
                    allow_corrupt=body.rules is not None,
                )

            if renamed_to is not None:
                await _assert_name_free(s, orig_account_id, renamed_to, exclude_id=row.id)

            if needs_sync:
                await _enable_and_queue_sync(s, orig_account_id)
                should_wake = True

            await s.refresh(row)
            out = _serialize(row)
    if should_wake:
        _wake()
    log.info("smart_list_updated id=%s", list_id)
    return out


@router.post("/admin/smart-lists/{list_id}/activate")
async def activate_smart_list(
    list_id: int,
    expected_uid: str | None = Query(None),
) -> dict[str, Any]:
    """Enable background OnlyFans sync for this Smart List, enforcing the live
    per-account active cap atomically under a per-account lock."""
    allowed_ids = assert_principal()
    uid_clean = _clean_expected_uid(expected_uid)
    async with get_session() as s_pre:
        pre = await _live_owned_row(s_pre, list_id)
        if uid_clean is not None and pre.uid != uid_clean:
            raise HTTPException(404, "smart list not found")
        acct_for_lock = pre.account_id
        pre_uid = pre.uid
    async with _account_lifecycle_lock(acct_for_lock):
        async with get_session() as s:
            await _ownership.lock_account_of_lists(s, acct_for_lock)
            row = await _live_owned_row(s, list_id)
            if str(row.account_id) != str(acct_for_lock) or row.uid != pre_uid:
                raise HTTPException(404, "smart list not found")
            orig_account_id = row.account_id
            orig_uid = row.uid
            orig_rules_json = row.rules_json
            orig_name = row.name
            orig_is_active = bool(row.is_active)

            existing_rules = await _authorize_existing_row(
                s, row, allowed_ids=allowed_ids, allow_corrupt=False,
            )
            _assert_sync_supported(orig_account_id)
            try:
                await svc.validate_rules_for_account(
                    orig_account_id, existing_rules, allowed_account_ids=allowed_ids, session=s,
                )
            except Exception as e:
                _raise_http(e)
            await _assert_name_free(s, orig_account_id, orig_name, exclude_id=row.id)

            now = _next_account_ts(orig_account_id, row.updated_at)
            cap = _max_active()
            rules_match = (
                SmartList.rules_json.is_(None)
                if orig_rules_json is None
                else SmartList.rules_json == orig_rules_json
            )
            uid_match = (
                SmartList.uid.is_(None) if orig_uid is None else SmartList.uid == orig_uid
            )
            if not orig_is_active:
                active_subq = (
                    select(func.count())
                    .select_from(SmartList)
                    .where(
                        SmartList.account_id == orig_account_id,
                        SmartList.is_active.is_(True),
                        _LIVE,
                    )
                    .scalar_subquery()
                )
                res = await s.execute(
                    update(SmartList)
                    .where(
                        SmartList.id == row.id,
                        SmartList.account_id == orig_account_id,
                        uid_match,
                        rules_match,
                        SmartList.name == orig_name,
                        SmartList.is_active.is_(False),
                        _NOT_SYNCING,
                        active_subq < cap,
                    )
                    .values(
                        is_active=True,
                        sync_state="queued",
                        sync_error=None,
                        updated_at=now,
                    )
                )
                if res.rowcount != 1:
                    s.expire_all()
                    cur = await s.get(SmartList, int(list_id))
                    if (
                        cur is None
                        or cur.sync_state == DELETING
                        or str(cur.account_id) != str(orig_account_id)
                        or cur.uid != orig_uid
                    ):
                        raise HTTPException(404, "smart list not found")
                    await _authorize_existing_row(
                        s, cur, allowed_ids=allowed_ids, allow_corrupt=False,
                    )
                    if cur.sync_state == "syncing":
                        raise HTTPException(409, _LOCKED)
                    active_now = int((await s.execute(
                        select(func.count())
                        .select_from(SmartList)
                        .where(
                            SmartList.account_id == orig_account_id,
                            SmartList.is_active.is_(True),
                            _LIVE,
                        )
                    )).scalar_one() or 0)
                    if not cur.is_active and active_now >= cap:
                        raise HTTPException(409, f"a maximum of {cap} smart lists can be active")
                    raise HTTPException(409, "smart list changed concurrently; retry")
            else:
                res = await s.execute(
                    update(SmartList)
                    .where(
                        SmartList.id == row.id,
                        SmartList.account_id == orig_account_id,
                        uid_match,
                        rules_match,
                        SmartList.name == orig_name,
                        SmartList.is_active.is_(True),
                        _NOT_SYNCING,
                    )
                    .values(
                        sync_state="queued",
                        sync_error=None,
                        updated_at=now,
                    )
                )
                if res.rowcount != 1:
                    await _handle_cas_miss(
                        s,
                        list_id,
                        orig_account_id=orig_account_id,
                        orig_uid=orig_uid,
                        allowed_ids=allowed_ids,
                        allow_corrupt=False,
                    )

            await _enable_and_queue_sync(s, orig_account_id)
            await s.flush()
            await s.refresh(row)
            out = _serialize(row)
    _wake()
    log.info("smart_list_activated id=%s account=%s", list_id, out["account_id"])
    return out


@router.post("/admin/smart-lists/{list_id}/deactivate")
async def deactivate_smart_list(
    list_id: int,
    expected_uid: str | None = Query(None),
) -> dict[str, Any]:
    """Stop syncing this Smart List (leaves the OnlyFans list intact) and parks
    the background sync rule once no active lists or tombstones remain."""
    allowed_ids = assert_principal()
    uid_clean = _clean_expected_uid(expected_uid)
    async with get_session() as s_pre:
        pre = await _live_owned_row(s_pre, list_id)
        if uid_clean is not None and pre.uid != uid_clean:
            raise HTTPException(404, "smart list not found")
        acct_for_lock = pre.account_id
        pre_uid = pre.uid
    async with _account_lifecycle_lock(acct_for_lock):
        async with get_session() as s:
            await _ownership.lock_account_of_lists(s, acct_for_lock)
            row = await _live_owned_row(s, list_id)
            if str(row.account_id) != str(acct_for_lock) or row.uid != pre_uid:
                raise HTTPException(404, "smart list not found")
            orig_account_id = row.account_id
            orig_uid = row.uid
            orig_rules_json = row.rules_json

            await _authorize_existing_row(
                s, row, allowed_ids=allowed_ids, allow_corrupt=True,
            )

            rules_match = (
                SmartList.rules_json.is_(None)
                if orig_rules_json is None
                else SmartList.rules_json == orig_rules_json
            )
            uid_match = (
                SmartList.uid.is_(None) if orig_uid is None else SmartList.uid == orig_uid
            )
            res = await s.execute(
                update(SmartList)
                .where(
                    SmartList.id == row.id,
                    SmartList.account_id == orig_account_id,
                    uid_match,
                    rules_match,
                    _NOT_SYNCING,
                )
                .values(
                    is_active=False,
                    sync_state=None,
                    sync_error=None,
                    updated_at=_next_account_ts(orig_account_id, row.updated_at),
                )
            )
            if res.rowcount != 1:
                await _handle_cas_miss(
                    s,
                    list_id,
                    orig_account_id=orig_account_id,
                    orig_uid=orig_uid,
                    allowed_ids=allowed_ids,
                    allow_corrupt=True,
                )
            await park_idle_sync_rule(s, orig_account_id)
            await s.refresh(row)
            out = _serialize(row)
    log.info("smart_list_deactivated id=%s account=%s", list_id, out["account_id"])
    return out


@router.delete("/admin/smart-lists/{list_id}")
async def delete_smart_list(
    list_id: int,
    delete_of_list: bool = Query(False),
    expected_uid: str | None = Query(None),
) -> dict[str, Any]:
    allowed_ids = assert_principal()
    uid_clean = _clean_expected_uid(expected_uid)
    del_of = bool(delete_of_list) if isinstance(delete_of_list, bool) else False
    async with get_session() as s_pre:
        pre = await _live_owned_row(s_pre, list_id)
        if uid_clean is not None and pre.uid != uid_clean:
            raise HTTPException(404, "smart list not found")
        acct_for_lock = pre.account_id
        pre_uid = pre.uid
    queued = False
    async with _account_lifecycle_lock(acct_for_lock):
        async with get_session() as s:
            await _ownership.lock_account_of_lists(s, acct_for_lock)
            row = await _live_owned_row(s, list_id)
            if str(row.account_id) != str(acct_for_lock) or row.uid != pre_uid:
                raise HTTPException(404, "smart list not found")
            orig_account_id = row.account_id
            orig_uid = row.uid
            orig_rules_json = row.rules_json
            orig_name = row.name
            orig_of_list_id = row.of_list_id
            orig_of_list_name = row.of_list_name

            await _authorize_existing_row(
                s, row, allowed_ids=allowed_ids, allow_corrupt=True,
            )

            rules_match = (
                SmartList.rules_json.is_(None)
                if orig_rules_json is None
                else SmartList.rules_json == orig_rules_json
            )
            uid_match = (
                SmartList.uid.is_(None) if orig_uid is None else SmartList.uid == orig_uid
            )
            queued = bool(del_of and orig_of_list_id is not None)
            if queued:
                _assert_sync_supported(orig_account_id)
                if (
                    isinstance(orig_of_list_id, bool)
                    or not isinstance(orig_of_list_id, int)
                    or orig_of_list_id <= 0
                    or orig_of_list_id > svc.MAX_INT64
                ):
                    raise HTTPException(422, "invalid of_list_id on smart list")
                conflict = await _ownership.of_list_ownership_conflict(
                    s,
                    orig_account_id,
                    orig_of_list_id,
                    caller_kind="smart_list",
                    exclude_smart_list_id=row.id,
                )
                if conflict is not None:
                    raise HTTPException(409, conflict)
                tomb_name = f"{orig_name} (deleting #{row.id})"
                for _ in range(5):
                    tomb_clash = (await s.execute(
                        select(SmartList.id).where(
                            SmartList.account_id == orig_account_id,
                            SmartList.name == tomb_name,
                            SmartList.id != row.id,
                        ).limit(1)
                    )).first()
                    if tomb_clash is None:
                        break
                    tomb_name = f"{orig_name} (deleting #{row.id}-{uuid.uuid4().hex[:8]})"
                stmt = (
                    update(SmartList)
                    .where(
                        SmartList.id == row.id,
                        SmartList.account_id == orig_account_id,
                        uid_match,
                        rules_match,
                        SmartList.name == orig_name,
                        SmartList.of_list_id == orig_of_list_id,
                        _NOT_SYNCING,
                    )
                    .values(
                        sync_state=DELETING,
                        is_active=False,
                        sync_error=None,
                        name=tomb_name,
                        of_list_name=orig_of_list_name or orig_name,
                        updated_at=_next_account_ts(orig_account_id, row.updated_at),
                    )
                )
            else:
                del_conds = [
                    SmartList.id == row.id,
                    SmartList.account_id == orig_account_id,
                    uid_match,
                    rules_match,
                    _NOT_SYNCING,
                ]
                if del_of:
                    del_conds.append(SmartList.of_list_id.is_(None))
                stmt = delete(SmartList).where(*del_conds)

            res = await s.execute(stmt)
            if res.rowcount != 1:
                await _handle_cas_miss(
                    s,
                    list_id,
                    orig_account_id=orig_account_id,
                    orig_uid=orig_uid,
                    allowed_ids=allowed_ids,
                    allow_corrupt=True,
                )
            if queued:
                await _enable_and_queue_sync(s, orig_account_id)
            else:
                await park_idle_sync_rule(s, orig_account_id)
    if queued:
        _wake()
    log.info(
        "smart_list_deleted id=%s of_list_delete_queued=%s",
        list_id, queued,
    )
    return {"deleted": list_id, "of_list_delete_queued": queued}


class _PreviewBody(BaseModel):
    account_id: str
    rules: dict | None = None


@router.post("/admin/smart-lists/preview")
async def preview_smart_list(body: _PreviewBody = Body(...)) -> dict[str, Any]:
    allowed_ids = assert_principal()
    if not body.account_id or not body.account_id.strip():
        raise HTTPException(422, "account_id is required")
    assert_account_owned(body.account_id)
    try:
        res = await svc.resolve_rules(
            body.account_id,
            body.rules,
            preview_limit=_PREVIEW_SAMPLE,
            include_ids=False,
            allowed_account_ids=allowed_ids,
        )
    except Exception as e:
        _raise_http(e)
    plat = subscriber_roster.account_platform(body.account_id)
    return {
        "count": res.count,
        "total_fans": res.total_fans,
        "platform": plat,
        "roster_fresh": res.roster_fresh,
        "roster_crawled_at": (
            res.roster_crawled_at.isoformat() if res.roster_crawled_at is not None else None
        ),
        "sample": [
            {
                "fan_id": _wire_fan_id(item.fan_id, platform=plat),
                "name": item.name,
                "lifetime_spend_cents": item.lifetime_spend_cents,
                "last_active_days": item.last_active_days,
                "status": item.status,
            }
            for item in res.sample
        ],
    }


@router.get("/admin/smart-lists/{list_id}/resolve")
async def resolve_smart_list(
    list_id: int,
    expected_uid: str | None = Query(None),
) -> dict[str, Any]:
    allowed_ids = assert_principal()
    uid_clean: str | None = None
    if expected_uid is not None:
        uid_clean = expected_uid.strip()
        if not uid_clean:
            raise HTTPException(422, "expected_uid cannot be blank")
    async with get_session() as s:
        row = await _live_owned_row(s, list_id)
        if uid_clean is not None and row.uid != uid_clean:
            raise HTTPException(404, "smart list not found")
        account_id = row.account_id
        row_uid = uid_clean if uid_clean is not None else row.uid
    try:
        res = await svc.resolve_saved(
            account_id,
            list_id,
            allowed_account_ids=allowed_ids,
            expected_uid=row_uid,
            refuse_match_all=True,
        )
    except Exception as e:
        _raise_http(e)
    plat = subscriber_roster.account_platform(res.account_id)
    return {
        "list_id": list_id,
        "uid": res.list_uid,
        "account_id": res.account_id,
        "platform": plat,
        "fan_ids": [_wire_fan_id(f, platform=plat) for f in res.fan_ids],
        "count": res.count,
        "roster_fresh": res.roster_fresh,
        "roster_crawled_at": (
            res.roster_crawled_at.isoformat() if res.roster_crawled_at is not None else None
        ),
    }
