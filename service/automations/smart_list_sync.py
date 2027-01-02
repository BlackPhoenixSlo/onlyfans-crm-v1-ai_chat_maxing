"""service/automations/smart_list_sync.py — Bounded OnlyFans Smart List sync.

Reconciles active `SmartList` segments and `deleting` tombstones for one
OnlyFans account into their mirrored OnlyFans custom lists.

Invariants:
  - B3: Every claim, intermediate save, final save, and tombstone delete is
    scoped by `(id, account_id, uid, expected_state)` (and `of_list_id` on
    tombstones) so concurrent delete/recreate/ID-reuse never crosses accounts
    or resurrects deleted rows.
  - H1: Rejects reserved system names and checks `of_list_ownership` before
    adopting, mutating, clearing, or deleting any OF list (including active
    broadcast interlocks on `clear_list` and `delete_list`).
  - H2: Uses `OFClient.add_users_to_list(list_id, chunk)` (singular, batch 500)
    with exact confirmed-set intersection, parses refused 400 fan IDs via
    `audiences._refused_ids`, retries survivors once, stops the entire account
    run on exhausted rate limit or dead session (including remaining tombstones),
    marks dead sessions in `account_health`, and reports truthful run status
    (`ok` / `partial` / `error` / `skipped`).
  - H3: Uses strict checked list crawling (`audiences.list_member_ids_blocking`),
    refreshes & requires usable `subscriber_roster` for subscription rules,
    caps synced membership at 19,000, and holds removals when local `fans` is empty.
  - H7: Requires a verified account-bound proxied OF client before any upstream
    call, enforces a 40-write per-run budget across all lists + tombstones, and
    passes `tries=1` to `of_write_paced` (OFClient list methods handle bounded
    client-level throttle retries).
"""
from __future__ import annotations

import asyncio
import logging
import re
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from sqlalchemy import and_, case, delete, or_, select, update

import account_health
import audiences
import of_list_ownership as ownership
import smart_list_service as svc
import subscriber_roster
from automation_registry import register
from db.engine import get_session
from db.models import SmartList
from of_client import LIST_ADD_BATCH, OFAPIError, OFClient
from smart_list_rules import (
    SmartListRuleError,
    parse_stored_rules,
    rules_refusal,
    uses_subscription_facts,
)

log = logging.getLogger("of-relay.automation.smart_list_sync")

_KIND = "smart_list_sync"
_SEND_PURPOSE = "not_fan_dm"
_MAX_WRITES_PER_RUN = 40
_CLEAR_MIN_REMOVES = 50
_CLEAR_MAX_MEMBERS = 5_000
_MAX_MEMBERS = 19_000  # below the 20k crawl backstop
_ROSTER_USABLE = frozenset({"crawled", "fresh"})
_DELETING = svc.DELETING
_LIVE = or_(SmartList.sync_state.is_(None), SmartList.sync_state != _DELETING)
_account_sync_locks: dict[str, asyncio.Lock] = {}
_pending_sync_cleanups: set[asyncio.Task] = set()

_REQUIRED_CLIENT_METHODS: tuple[str, ...] = (
    "list_users_in",
    "add_users_to_list",
    "remove_user_from_list",
    "get_lists",
    "create_list",
    "rename_list",
    "delete_list",
    "clear_list",
    "subscribers",
)


def sync_refusal(account_id: str) -> str | None:
    """Return a plain-English refusal if `account_id` cannot sync to OnlyFans."""
    plat = subscriber_roster.account_platform(str(account_id))
    if plat != "onlyfans":
        return f"OnlyFans list sync is not supported on {plat}"
    return None


def _validate_client(account_id: str, client: Any) -> str | None:
    """Verify the client is an account-bound, proxied OnlyFans client with all
    required list methods before issuing any upstream read or write."""
    if client is None:
        return "of_client_unavailable"
    missing = [
        name for name in _REQUIRED_CLIENT_METHODS
        if not callable(getattr(client, name, None))
    ]
    if missing:
        return f"of_client_missing_methods:{','.join(missing)}"
    client_aid = getattr(client, "account_id", None)
    if (
        isinstance(client_aid, bool)
        or client_aid is None
        or str(client_aid).strip() != str(account_id)
    ):
        return (
            f"client_account_mismatch:expected={account_id} "
            f"got={client_aid!r}"
        )
    proxy_url = getattr(client, "proxy_url", None)
    if not isinstance(proxy_url, str) or not proxy_url.strip():
        return "proxy_required"
    return None


def _short(e: BaseException) -> str:
    return (str(e).splitlines() or [type(e).__name__])[0][:160]


def _status_code(e: BaseException) -> int | None:
    resp = getattr(e, "response", None)
    code = getattr(resp, "status_code", None)
    return int(code) if isinstance(code, int) else None


def _was_redirected(e: BaseException) -> bool:
    resp = getattr(e, "response", None)
    if resp is None:
        return False
    if getattr(resp, "history", None):
        return True
    rc = getattr(resp, "redirect_count", 0)
    return isinstance(rc, int) and not isinstance(rc, bool) and rc > 0


def _not_found(e: BaseException) -> bool:
    if getattr(e, "_of_pre_dispatch", False) or _was_redirected(e):
        return False
    return _status_code(e) == 404


def _is_rate_limit_error(e: BaseException) -> bool:
    code = _status_code(e)
    if code == 429:
        return True
    if code is not None and code >= 500:
        return False
    msg = str(e).lower()
    return (
        "allow 10 seconds" in msg
        or "too many requests" in msg
        or "rate limit" in msg
    )


_BARE_401 = "http_401"


def _is_fatal_auth_error(e: BaseException) -> str | None:
    """Why the whole run must stop, or None. A 401 without "Wrong user." stops it
    but does not prove a dead session (`account_health` is strict on purpose)."""
    if getattr(e, "_of_pre_dispatch", False):
        return None
    dead = account_health.is_session_dead_error(e)
    if dead is not None:
        return dead
    if isinstance(e, OFAPIError) and _status_code(e) == 401:
        return _BARE_401
    return None


async def _mark_session_dead(account_id: str, dead: str) -> None:
    if dead != _BARE_401:
        await account_health.mark_session_dead(account_id, dead)


def _fatal_reason(dead: str) -> str:
    return dead if dead == _BARE_401 else f"session_dead:{dead}"


def _fatal_label(dead: str) -> str:
    return dead if dead == _BARE_401 else f"session dead ({dead})"


class _FatalSyncStop(Exception):
    def __init__(self, reason: str, message: str):
        super().__init__(message)
        self.reason = reason
        self.message = message


class _ListNotFoundError(Exception):
    pass


class _WriteAborted(Exception):
    pass


class _ClearHeldByBroadcast(Exception):
    pass


class _TombstoneAborted(Exception):
    def __init__(self, outcome: str, reason: str | None = None):
        super().__init__(reason or outcome)
        self.outcome = outcome
        self.reason = reason


def _has_envelope_failure(resp: dict[str, Any]) -> bool:
    if "success" in resp and resp["success"] is not True:
        return True
    if "error" in resp and resp["error"] is not None:
        return True
    if "errors" in resp and resp["errors"] is not None:
        return True
    if "skipped" in resp and resp["skipped"] is not False and resp["skipped"] is not None:
        return True
    return False


def _check_mutation_ok(
    resp: Any,
    *,
    expected_ids: tuple[int, ...] | None = None,
    expected_name: str | None = None,
) -> bool:
    """Validate an upstream write response (delete/clear/remove/rename).

    HTTP 204 No Content yields `None` in `OFClient.request_json`; dicts must
    not carry explicit failure/error/skipped fields, any echoed `id` must be a
    valid positive integer matching `expected_ids`, and any echoed `name` must
    match `expected_name`.
    """
    if resp is None or resp is True:
        return True
    if not isinstance(resp, dict):
        return False
    if _has_envelope_failure(resp):
        return False
    if "id" in resp:
        got_id = audiences._valid_pos_int(resp.get("id"))
        if got_id is None:
            return False
        if expected_ids is not None and got_id not in expected_ids:
            return False
    if expected_name is not None and "name" in resp:
        got_name = resp.get("name")
        if not isinstance(got_name, str) or got_name.strip() != expected_name.strip():
            return False
    return True


def _validate_create_response(
    created: Any, expected_name: str, known_ids: set[int],
) -> tuple[int | None, str | None]:
    """A new id is our list even when OF echoes another name; an id that was
    already in /lists before the create (`known_ids`) is somebody's list."""
    if not isinstance(created, dict) or _has_envelope_failure(created):
        return None, f"Upstream rejected create_list ({created!r})"[:160]
    new_id = audiences._valid_pos_int(created.get("id"))
    if new_id is None:
        return None, "Upstream did not return a valid list id"
    if new_id in known_ids:
        return None, f"Upstream answered create_list with existing list {new_id}"
    if str(created.get("name", expected_name)).strip() != expected_name.strip():
        log.warning("smart_list_sync OF named new list %s %r (asked for %r)",
                    new_id, created.get("name"), expected_name)
    return new_id, None


def _tombstone_names(cur: SmartList) -> list[str]:
    names: list[str] = []
    if cur.of_list_name:
        names.append(cur.of_list_name)
    raw = str(cur.name or "")
    base = re.sub(
        rf" \(deleting #{re.escape(str(cur.id))}(?:-[0-9a-fA-F]+)?\)$",
        "",
        raw,
    )
    if base and base not in names:
        names.append(base)
    return names


def _uid_match(uid: str | None):
    return SmartList.uid.is_(None) if uid is None else SmartList.uid == uid


def _of_id_match(of_list_id: int | None):
    return (
        SmartList.of_list_id.is_(None)
        if of_list_id is None
        else SmartList.of_list_id == int(of_list_id)
    )


def _parse_confirmed_ids(
    resp: Any, of_list_id: int, chunk: list[int],
) -> tuple[set[int], bool]:
    """Return `(confirmed_ids, response_valid)` from `add_users_to_list`.

    Distinguishes a valid upstream confirmation set (where omitted IDs are
    permanently unconfirmed fans) from a malformed/error envelope (where the
    chunk must be treated as a failed write and retried next sync).
    """
    chunk_set = set(chunk)
    if isinstance(resp, (set, frozenset, list, tuple)):
        raw_items = resp
    elif isinstance(resp, dict):
        if _has_envelope_failure(resp):
            return set(), False
        if str(of_list_id) in resp:
            echoed = resp[str(of_list_id)]
        elif of_list_id in resp:
            echoed = resp[of_list_id]
        else:
            return set(), False
        if not isinstance(echoed, (list, tuple, set, frozenset)):
            return set(), False
        raw_items = echoed
    else:
        return set(), False
    out: set[int] = set()
    for item in raw_items:
        val = item.get("id") if isinstance(item, dict) else item
        iv = audiences._valid_pos_int(val)
        if iv is None:
            return set(), False
        if iv in chunk_set:
            out.add(iv)
    return out, True


async def _write(
    account_id: str,
    fn,
    *,
    before_write=None,
    lock=None,
    on_dispatch=None,
    on_cancel_complete=None,
    cancel_handoff: list[asyncio.Task] | None = None,
):
    import automation_executor as ax
    import of_client as _ofc
    # Disable internal OFClient 429 retries so throttled Smart List writes
    # defer cleanly to the next sync instead of sleeping/retrying off-thread
    # outside shared per-account pacing.
    tok = _ofc._disable_write_throttle_retry.set(True)
    try:
        return await ax.of_write_paced(
            account_id,
            fn,
            tries=1,
            send_purpose=_SEND_PURPOSE,
            before_write=before_write,
            lock=lock,
            on_dispatch=on_dispatch,
            on_cancel_complete=on_cancel_complete,
            cancel_handoff=cancel_handoff,
        )
    finally:
        _ofc._disable_write_throttle_retry.reset(tok)


async def _recover_interrupted(account_id: str) -> int:
    """Reset stale `syncing` rows left by a crashed run on `account_id` only.
    Uses a read check first so idle runs take zero write locks."""
    async with get_session() as s:
        stale = (await s.execute(
            select(SmartList.id).where(
                SmartList.account_id == str(account_id),
                SmartList.sync_state == "syncing",
            ).limit(1)
        )).first()
        if stale is None:
            return 0
        res = await s.execute(
            update(SmartList)
            .where(
                SmartList.account_id == str(account_id),
                SmartList.sync_state == "syncing",
            )
            .values(
                sync_state="error",
                sync_error="previous sync was interrupted",
            )
        )
        return int(res.rowcount or 0)


async def _claim(account_id: str, list_id: int, uid: str | None) -> SmartList | None:
    """Atomically claim one active Smart List scoped by `(id, account_id, uid)`."""
    async with get_session() as s:
        res = await s.execute(
            update(SmartList)
            .where(
                SmartList.id == int(list_id),
                SmartList.account_id == str(account_id),
                _uid_match(uid),
                SmartList.is_active.is_(True),
                or_(
                    SmartList.sync_state.is_(None),
                    SmartList.sync_state.notin_(("syncing", _DELETING)),
                ),
            )
            .values(sync_state="syncing")
        )
        if res.rowcount != 1:
            return None
        row = await s.get(SmartList, int(list_id))
        if (
            row is None
            or str(row.account_id) != str(account_id)
            or row.uid != uid
            or row.sync_state != "syncing"
        ):
            return None
        s.expunge(row)
        return row


async def _save_claimed(
    account_id: str, list_id: int, uid: str | None, **values: Any,
) -> bool:
    """Update a claimed Smart List row strictly while it still belongs to this
    run (`id`, `account_id`, `uid`, `sync_state == 'syncing'`)."""
    async with get_session() as s:
        res = await s.execute(
            update(SmartList)
            .where(
                SmartList.id == int(list_id),
                SmartList.account_id == str(account_id),
                _uid_match(uid),
                SmartList.sync_state == "syncing",
            )
            .values(**values)
        )
        return res.rowcount == 1


async def _verify_claimed_of_list(
    account_id: str,
    list_id: int,
    uid: str | None,
    of_list_id: int,
    *,
    operation: str,
    expected_name: str | None = None,
) -> str | None:
    """Re-verify right before an OF write that this Smart List is still claimed
    with `of_list_id` and passes name, ownership, and broadcast checks."""
    async with get_session() as s:
        row = await s.get(SmartList, int(list_id))
        if (
            row is None
            or str(row.account_id) != str(account_id)
            or row.uid != uid
            or row.sync_state != "syncing"
            or not row.is_active
        ):
            return f"smart list #{list_id} is no longer actively claimed"
        if row.of_list_id is None or int(row.of_list_id) != int(of_list_id):
            return (
                f"smart list #{list_id} of_list_id changed from {of_list_id} "
                f"to {row.of_list_id!r}"
            )
        if expected_name is not None and row.name != expected_name:
            return f"smart list #{list_id} name changed concurrently"
        if (name_err := ownership.reserved_smart_list_name_reason(row.name)) is not None:
            return name_err
        if (
            managed_err := await ownership.account_managed_list_name_conflict(
                s, str(account_id), row.name,
            )
        ) is not None:
            return managed_err
        if (
            row.of_list_name
            and row.of_list_name != row.name
        ):
            if (
                res_of_err := ownership.reserved_smart_list_name_reason(row.of_list_name)
            ) is not None:
                return res_of_err
            if (
                managed_of_err := await ownership.account_managed_list_name_conflict(
                    s, str(account_id), row.of_list_name,
                )
            ) is not None:
                return managed_of_err
        return await ownership.smart_list_of_list_refusal(
            s,
            str(account_id),
            int(of_list_id),
            operation=operation,
            exclude_smart_list_id=int(list_id),
        )


async def _verify_claimed_for_create(
    account_id: str, list_id: int, uid: str | None, expected_name: str,
) -> str | None:
    async with get_session() as s:
        row = await s.get(SmartList, int(list_id))
        if (
            row is None
            or str(row.account_id) != str(account_id)
            or row.uid != uid
            or row.sync_state != "syncing"
            or not row.is_active
            or row.of_list_id is not None
            or row.name != expected_name
        ):
            return f"smart list #{list_id} changed concurrently before create"
        if (name_err := ownership.reserved_smart_list_name_reason(row.name)) is not None:
            return name_err
        return await ownership.account_managed_list_name_conflict(
            s, str(account_id), row.name,
        )


async def _handoff_if_cancelled(
    coro,
    cancel_handoff: list[asyncio.Task] | None,
    *,
    on_cancel=None,
):
    """Run a commit-critical coroutine (e.g. binding a newly created OF list ID
    or deleting a finished tombstone) as a shielded task so task cancellation
    mid-DB-commit cannot drop the binding or release `_account_sync_locks`
    before persistence finishes."""
    task = asyncio.create_task(coro)
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        async def _finish():
            try:
                res = await task
            except BaseException:
                return
            if on_cancel is not None:
                try:
                    await on_cancel(res)
                except Exception:
                    log.warning("smart_list_sync post-cancel handoff failed", exc_info=True)

        bg = asyncio.create_task(_finish())
        _pending_sync_cleanups.add(bg)
        bg.add_done_callback(_pending_sync_cleanups.discard)
        if cancel_handoff is not None:
            cancel_handoff.append(bg)
        raise


async def _bind_new_of_list(
    account_id: str,
    list_id: int,
    uid: str | None,
    of_list_id: int,
    name: str,
    *,
    set_pending_if_syncing: bool = False,
) -> tuple[bool, bool, str | None, str | None]:
    """Claim DB ownership of a newly created OF list id atomically under the
    per-account advisory lock and post-flush ownership + managed-name recheck.

    Returns `(bound, still_syncing, persisted_sync_state, error)`. Even if a
    concurrent edit flipped `sync_state` (e.g. `syncing` -> `queued`) while
    `create_list` was in flight, the new `of_list_id` is still bound to the
    same live `(id, account_id, uid)` row so the next sync reuses it instead of
    creating a duplicate OF list, and any state update is conditional in SQL.
    """
    async with get_session() as s:
        await ownership.lock_account_of_lists(s, str(account_id))
        cur = await s.get(SmartList, int(list_id))
        if (
            cur is None
            or str(cur.account_id) != str(account_id)
            or cur.uid != uid
            or cur.sync_state == _DELETING
            or cur.of_list_id is not None
        ):
            return False, False, None, (
                f"smart list #{list_id} changed concurrently before binding list {of_list_id}"
            )
        if (res_err := ownership.reserved_smart_list_name_reason(name)) is not None:
            return False, bool(cur.sync_state == "syncing" and cur.is_active), cur.sync_state, res_err
        if (
            managed_err := await ownership.account_managed_list_name_conflict(
                s, str(account_id), name,
            )
        ) is not None:
            return False, bool(cur.sync_state == "syncing" and cur.is_active), cur.sync_state, managed_err
        if cur.name != name:
            if (cur_res_err := ownership.reserved_smart_list_name_reason(cur.name)) is not None:
                return False, bool(cur.sync_state == "syncing" and cur.is_active), cur.sync_state, cur_res_err
            if (
                cur_managed_err := await ownership.account_managed_list_name_conflict(
                    s, str(account_id), cur.name,
                )
            ) is not None:
                return False, bool(cur.sync_state == "syncing" and cur.is_active), cur.sync_state, cur_managed_err
        conflict = await ownership.smart_list_of_list_refusal(
            s,
            str(account_id),
            int(of_list_id),
            operation="adopt",
            exclude_smart_list_id=int(list_id),
        )
        if conflict is not None:
            return False, bool(cur.sync_state == "syncing" and cur.is_active), cur.sync_state, conflict
        vals: dict[str, Any] = {
            "of_list_id": int(of_list_id),
            "of_list_name": name,
        }
        is_still_syncing = and_(
            SmartList.sync_state == "syncing",
            SmartList.is_active.is_(True),
        )
        if set_pending_if_syncing:
            vals["sync_state"] = case(
                (is_still_syncing, "pending"),
                else_=SmartList.sync_state,
            )
            vals["sync_error"] = case(
                (
                    is_still_syncing,
                    "sync cancelled after list creation — continuing next sync",
                ),
                else_=SmartList.sync_error,
            )
        else:
            # If the list was renamed while `create_list` was in flight and is
            # still claimed (`syncing`), park it as `pending` atomically so this
            # run stops cleanly without leaving a stuck `syncing` row.
            renamed_while_syncing = and_(is_still_syncing, SmartList.name != name)
            vals["sync_state"] = case(
                (renamed_while_syncing, "pending"),
                else_=SmartList.sync_state,
            )
        res = await s.execute(
            update(SmartList)
            .where(
                SmartList.id == int(list_id),
                SmartList.account_id == str(account_id),
                _uid_match(uid),
                _LIVE,
                SmartList.of_list_id.is_(None),
            )
            .values(**vals)
        )
        if res.rowcount != 1:
            return False, False, None, (
                f"smart list #{list_id} changed concurrently before binding list {of_list_id}"
            )
        await s.flush()
        s.expire(cur)
        refreshed = await s.get(SmartList, int(list_id))
        if (
            refreshed is None
            or str(refreshed.account_id) != str(account_id)
            or refreshed.uid != uid
            or refreshed.sync_state == _DELETING
        ):
            raise RuntimeError(f"smart list #{list_id} vanished after bind")
        post_conflict = await ownership.smart_list_of_list_refusal(
            s,
            str(account_id),
            int(of_list_id),
            operation="adopt",
            exclude_smart_list_id=int(list_id),
        )
        if post_conflict is not None:
            raise RuntimeError(f"ownership conflict after bind: {post_conflict}")
        names_to_recheck = [name]
        if refreshed.name and refreshed.name != name:
            names_to_recheck.append(refreshed.name)
        for nm in names_to_recheck:
            if (post_res := ownership.reserved_smart_list_name_reason(nm)) is not None:
                raise RuntimeError(f"reserved name conflict after bind: {post_res}")
            if (
                post_managed := await ownership.account_managed_list_name_conflict(
                    s, str(account_id), nm,
                )
            ) is not None:
                raise RuntimeError(f"managed name conflict after bind: {post_managed}")
        still_syncing = bool(
            refreshed.sync_state == "syncing"
            and refreshed.is_active
            and refreshed.name == name
        )
        persisted_state = refreshed.sync_state
    return True, still_syncing, persisted_state, None


async def _delete_tombstone(
    account_id: str, list_id: int, uid: str | None, of_list_id: int | None,
) -> bool:
    async with get_session() as s:
        res = await s.execute(
            delete(SmartList).where(
                SmartList.id == int(list_id),
                SmartList.account_id == str(account_id),
                _uid_match(uid),
                SmartList.sync_state == _DELETING,
                _of_id_match(of_list_id),
            )
        )
        return res.rowcount == 1


class _Run:
    def __init__(
        self,
        account_id: str,
        client: Any,
        *,
        cancel_handoff: list[asyncio.Task] | None = None,
    ):
        self.account_id = str(account_id)
        self.client = client
        self.budget = _MAX_WRITES_PER_RUN
        self.roster: str | None = None
        self.rate_limited = False
        self.fatal_reason: str | None = None
        self.fatal_error: str | None = None
        self.fatal_dead_code: str | None = None
        self.fatal_member_count: int | None = None
        self.health_persist_failed = False
        self.cancel_handoff = cancel_handoff
        self.cancel_saved = False

    async def write(self, fn, *, before_write=None, lock=None, on_cancel_complete=None):
        if self.budget <= 0:
            raise RuntimeError("write budget exhausted")

        def _charge_budget():
            if self.budget <= 0:
                raise RuntimeError("write budget exhausted")
            self.budget -= 1

        return await _write(
            self.account_id,
            fn,
            before_write=before_write,
            lock=lock,
            on_dispatch=_charge_budget,
            on_cancel_complete=on_cancel_complete,
            cancel_handoff=self.cancel_handoff,
        )

    async def handle_fatal(self, exc: BaseException) -> None:
        dead = _is_fatal_auth_error(exc)
        if dead is not None:
            self.fatal_dead_code = dead
            self.fatal_reason = _fatal_reason(dead)
            self.fatal_error = _short(exc)
            try:
                await _handoff_if_cancelled(
                    _mark_session_dead(self.account_id, dead),
                    self.cancel_handoff,
                )
            except asyncio.CancelledError:
                raise
            except Exception:
                self.health_persist_failed = True
                log.warning(
                    "smart_list_sync mark_session_dead failed account=%s reason=%s",
                    self.account_id, dead, exc_info=True,
                )
            raise _FatalSyncStop(self.fatal_reason, self.fatal_error) from exc


@dataclass
class _Tally:
    left: int
    added: int = 0
    unconfirmed: int = 0
    removed: int = 0
    failed: int = 0


async def _save_cancel_state(
    account_id: str,
    list_id: int,
    uid: str | None,
    cancel_handoff: list[asyncio.Task] | None,
    *,
    sync_state: str = "pending",
    sync_error: str = "sync cancelled — continuing next sync",
    member_count: int | None = None,
) -> None:
    """Persist terminal/pending sync state (and any known updated `member_count`)
    when a sync task is cancelled outside an active worker-thread write."""
    vals: dict[str, Any] = {
        "sync_state": sync_state,
        "sync_error": sync_error[:160],
    }
    if member_count is not None:
        vals["member_count"] = member_count

    async def _persist() -> None:
        try:
            await _save_claimed(account_id, list_id, uid, **vals)
        except Exception:
            log.warning(
                "smart_list_sync cancel state save failed list=%s state=%s",
                list_id, sync_state, exc_info=True,
            )

    task = asyncio.create_task(_persist())
    try:
        await asyncio.shield(task)
    except asyncio.CancelledError:
        if not task.done():
            _pending_sync_cleanups.add(task)
            task.add_done_callback(_pending_sync_cleanups.discard)
            if cancel_handoff is not None:
                cancel_handoff.append(task)
        raise


async def _save_cancel_pending(
    account_id: str,
    list_id: int,
    uid: str | None,
    cancel_handoff: list[asyncio.Task] | None,
    *,
    member_count: int | None = None,
) -> None:
    await _save_cancel_state(
        account_id, list_id, uid, cancel_handoff,
        sync_state="pending",
        sync_error="sync cancelled — continuing next sync",
        member_count=member_count,
    )


async def _verify_list_exists_after_remove_404(
    run: _Run, of_list_id: int,
) -> tuple[str, int | None]:
    """Distinguish a vanished OF list (clear binding) from an already-absent
    member (treat as removed) when `remove_user_from_list` returns HTTP 404.

    Returns `(status, reported_users_count)` where `reported_users_count` is
    populated when `get_list` reports a valid non-negative `usersCount`."""
    try:
        if callable(getattr(run.client, "get_list", None)):
            meta = await asyncio.to_thread(run.client.get_list, of_list_id)
            if (
                isinstance(meta, dict)
                and not _has_envelope_failure(meta)
                and audiences._valid_pos_int(meta.get("id")) == int(of_list_id)
            ):
                cnt = audiences._valid_nonneg_int(meta.get("usersCount"))
                return "exists", cnt
            return "unknown", None
        page = await asyncio.to_thread(
            run.client.list_users_in, of_list_id, limit=1, offset=0,
        )
        items, _ = audiences._page_items_strict(page)
        return ("exists", None) if items is not None else ("unknown", None)
    except Exception as e:  # noqa: BLE001 — classified below
        await run.handle_fatal(e)
        if _not_found(e):
            raise _ListNotFoundError() from e
        if _is_rate_limit_error(e):
            run.rate_limited = True
            return "rate_limited", None
        return "unknown", None


async def _after_cancel_list_write(
    account_id: str,
    list_id: int,
    uid: str | None,
    op_label: str,
    exc: BaseException | None,
    *,
    extra_on_ok: dict[str, Any] | None = None,
    member_count_on_error: int | None = None,
    clear_list_on_404: bool = False,
) -> None:
    if exc is None:
        fields: dict[str, Any] = {
            "sync_state": "pending",
            "sync_error": f"sync cancelled during {op_label} — continuing next sync"[:160],
        }
        if extra_on_ok:
            fields.update(extra_on_ok)
        await _save_claimed(account_id, list_id, uid, **fields)
        return
    err_extra: dict[str, Any] = {}
    if member_count_on_error is not None:
        err_extra["member_count"] = member_count_on_error
    dead = _is_fatal_auth_error(exc)
    if dead is not None:
        try:
            await _mark_session_dead(account_id, dead)
        except Exception:
            log.warning(
                "smart_list_sync mark_session_dead failed account=%s",
                account_id, exc_info=True,
            )
        await _save_claimed(
            account_id, list_id, uid,
            sync_state="error",
            sync_error=f"{_fatal_label(dead)}: {_short(exc)}"[:160],
            **err_extra,
        )
        return
    if clear_list_on_404 and _not_found(exc):
        await _save_claimed(
            account_id, list_id, uid,
            sync_state="error",
            of_list_id=None,
            of_list_name=None,
            member_count=None,
            sync_error="the upstream list was deleted — a new one is created on the next sync",
        )
        return
    if _is_rate_limit_error(exc):
        await _save_claimed(
            account_id, list_id, uid,
            sync_state="pending",
            sync_error=f"{op_label} rate-limited — retried next sync"[:160],
            **err_extra,
        )
        return
    await _save_claimed(
        account_id, list_id, uid,
        sync_state="error",
        sync_error=f"sync cancelled during {op_label} ({_short(exc)})"[:160],
        **err_extra,
    )


async def _add_chunk(
    run: _Run,
    row: SmartList,
    of_list_id: int,
    chunk: list[int],
    t: _Tally,
    *,
    current_count: int | None = None,
) -> tuple[bool, int]:
    """Return `(continue_loop, upper_bound_added)` where `upper_bound_added`
    conservatively bounds remote list growth even on ambiguous 5xx/malformed
    responses so intermediate membership can never exceed `_MAX_MEMBERS`."""
    if run.budget <= 0:
        return False, 0

    async def _check():
        why = await _verify_claimed_of_list(
            run.account_id, row.id, row.uid, of_list_id,
            operation="sync", expected_name=row.name,
        )
        if why is not None:
            raise _WriteAborted(why)

    def _make_after_cancel_add(active_chunk: list[int]):
        async def _cb(res, exc):
            extra_ok: dict[str, Any] | None = None
            if current_count is not None:
                if exc is None:
                    ok_ids, valid = _parse_confirmed_ids(res, of_list_id, active_chunk)
                    extra_ok = {
                        "member_count": current_count + (len(ok_ids) if valid else 0),
                    }
                else:
                    extra_ok = {"member_count": current_count}
            await _after_cancel_list_write(
                run.account_id, row.id, row.uid, "add", exc,
                extra_on_ok=extra_ok,
                member_count_on_error=current_count,
                clear_list_on_404=True,
            )
        return _cb

    while True:   # ends: every retry is shorter than the chunk OF refused
        await _check()
        t.left -= len(chunk)
        try:
            resp = await run.write(
                lambda ids=chunk: run.client.add_users_to_list(of_list_id, ids),
                before_write=_check,
                lock=audiences.broadcast_lock(run.account_id),
                on_cancel_complete=_make_after_cancel_add(chunk),
            )
            break
        except _WriteAborted:
            t.left += len(chunk)
            raise
        except Exception as e:  # noqa: BLE001 — classified below
            await run.handle_fatal(e)
            if _not_found(e):
                raise _ListNotFoundError() from e
            if _is_rate_limit_error(e):
                t.left += len(chunk)
                t.failed += len(chunk)
                run.rate_limited = True
                log.warning("smart_list_sync add rate-limited list=%s (%s)", row.id, _short(e))
                return False, 0
            bad = set(audiences._refused_ids(e, of_list_id)) & set(chunk)
            if not bad:
                t.failed += len(chunk)
                log.warning("smart_list_sync add failed list=%s (%s)", row.id, _short(e))
                return True, len(chunk)
            t.unconfirmed += len(bad)
            chunk = [uid for uid in chunk if uid not in bad]
            if not chunk:
                return True, 0
            t.left += len(chunk)
            if run.budget <= 0:
                return False, 0
    ok, valid = _parse_confirmed_ids(resp, of_list_id, chunk)
    if not valid:
        t.failed += len(chunk)
        log.warning("smart_list_sync add malformed response list=%s (%r)", row.id, resp)
        return True, len(chunk)
    t.added += len(ok)
    t.unconfirmed += len(chunk) - len(ok)
    return True, len(ok)


async def _remove_one(
    run: _Run,
    row: SmartList,
    of_list_id: int,
    fid: int,
    t: _Tally,
    *,
    cur_size_upper: int,
    has_pending_adds: bool,
    current_count: int | None = None,
) -> tuple[bool, int]:
    """Return `(continue_loop, confirmed_capacity_freed)`.

    An HTTP 404 removal never frees capacity headroom (`confirmed_capacity_freed=0`),
    and whenever pending additions remain and upstream capacity cannot be
    verified strictly below `cur_size_upper` (missing `usersCount`, malformed
    metadata, mismatched list ID, 5xx, or count >= `cur_size_upper`),
    reconciliation stops immediately so subsequent additions can never push
    remote membership past `_MAX_MEMBERS`.
    """
    if run.budget <= 0:
        return False, 0

    async def _check():
        why = await _verify_claimed_of_list(
            run.account_id, row.id, row.uid, of_list_id,
            operation="sync", expected_name=row.name,
        )
        if why is not None:
            raise _WriteAborted(why)

    async def _after_cancel_remove(res, exc):
        extra_ok: dict[str, Any] | None = None
        if current_count is not None:
            if exc is None and _check_mutation_ok(res, expected_ids=(of_list_id, fid)):
                extra_ok = {"member_count": max(0, current_count - 1)}
            else:
                extra_ok = {"member_count": current_count}
        await _after_cancel_list_write(
            run.account_id, row.id, row.uid, "remove", exc,
            extra_on_ok=extra_ok,
            member_count_on_error=current_count,
        )

    await _check()
    t.left -= 1
    try:
        resp = await run.write(
            lambda: run.client.remove_user_from_list(of_list_id, fid),
            before_write=_check,
            lock=audiences.broadcast_lock(run.account_id),
            on_cancel_complete=_after_cancel_remove,
        )
    except _WriteAborted:
        t.left += 1
        raise
    except Exception as e:  # noqa: BLE001 — classified below
        await run.handle_fatal(e)
        if _not_found(e):
            probe, reported_count = await _verify_list_exists_after_remove_404(
                run, of_list_id,
            )
            if probe == "exists":
                if reported_count is not None and reported_count >= cur_size_upper:
                    if has_pending_adds:
                        t.left += 1
                    t.failed += 1
                    return not has_pending_adds, 0
                if has_pending_adds and reported_count is None:
                    t.left += 1
                    t.failed += 1
                    return False, 0
                t.removed += 1
                return True, 0
            if probe == "rate_limited":
                t.left += 1
                t.failed += 1
                return False, 0
            if has_pending_adds:
                t.left += 1
                t.failed += 1
                return False, 0
            t.failed += 1
            return True, 0
        if _is_rate_limit_error(e):
            t.left += 1
            t.failed += 1
            run.rate_limited = True
            log.warning("smart_list_sync remove rate-limited list=%s fan=%s (%s)", row.id, fid, _short(e))
            return False, 0
        t.failed += 1
        log.warning("smart_list_sync remove failed list=%s fan=%s (%s)", row.id, fid, _short(e))
        return True, 0
    if not _check_mutation_ok(resp, expected_ids=(of_list_id, fid)):
        t.failed += 1
        log.warning("smart_list_sync remove rejected list=%s fan=%s (%r)", row.id, fid, resp)
        return True, 0
    t.removed += 1
    return True, 1


async def _precreate_check(run: _Run, name: str) -> tuple[set[int | None], dict[str, Any] | None]:
    """Before a create: (ids OF already has, the state to save if we must not create).

    A lost create reply, or a process killed before the bind, leaves a list
    we cannot prove is ours: never adopt it by name, never make another."""
    try:
        of_lists, incomplete = await asyncio.to_thread(audiences.read_all_of_lists, run.client)
    except Exception as e:
        await run.handle_fatal(e)
        if _is_rate_limit_error(e):
            run.rate_limited = True
            return set(), {
                "sync_state": "pending",
                "sync_error": "list read rate-limited — retried next sync",
            }
        raise
    if incomplete:
        return set(), {
            "sync_state": "error",
            "sync_error": "OnlyFans lists could not be read in full — no list created",
        }
    want = ownership.normalize_list_name(name)
    if any(ownership.normalize_list_name(x.get("name")) == want for x in of_lists):
        return set(), {
            "sync_state": "error",
            "sync_error": (
                f"A list named {name} already exists on OnlyFans. "
                "Rename this Smart List, or delete that list there."
            ),
        }
    return {audiences._valid_pos_int(x.get("id")) for x in of_lists}, None


async def _sync_one(run: _Run, row: SmartList) -> tuple[dict[str, Any] | None, int]:
    if (name_err := ownership.reserved_smart_list_name_reason(row.name)) is not None:
        return {"sync_state": "error", "sync_error": name_err}, 0
    if row.of_list_name and row.of_list_name != row.name:
        if (of_name_err := ownership.reserved_smart_list_name_reason(row.of_list_name)) is not None:
            return {"sync_state": "error", "sync_error": of_name_err}, 0

    async with get_session() as s:
        managed_clash = await ownership.account_managed_list_name_conflict(
            s, run.account_id, row.name,
        )
        if managed_clash is None and row.of_list_name and row.of_list_name != row.name:
            managed_clash = await ownership.account_managed_list_name_conflict(
                s, run.account_id, row.of_list_name,
            )
    if managed_clash is not None:
        return {"sync_state": "error", "sync_error": managed_clash}, 0

    try:
        rules = parse_stored_rules(row.rules_json)
    except SmartListRuleError as e:
        return {"sync_state": "error", "sync_error": f"corrupt rules: {e}"}, 0

    if (why_rules := rules_refusal("onlyfans", rules)) is not None:
        return {"sync_state": "error", "sync_error": why_rules}, 0

    if uses_subscription_facts(rules):
        if run.roster is None:
            try:
                res = await subscriber_roster.refresh_roster(
                    run.account_id, run.client, now=datetime.utcnow(),
                )
            except Exception as e:
                await run.handle_fatal(e)
                if _is_rate_limit_error(e):
                    run.rate_limited = True
                    return {
                        "sync_state": "pending",
                        "sync_error": "subscriber roster rate-limited — retried next sync",
                    }, 0
                run.roster = "error"
                return {
                    "sync_state": "error",
                    "sync_error": f"subscriber roster refresh failed ({_short(e)}) — nothing synced",
                }, 0
            run.roster = str(res.get("roster") or "error")
        if run.roster not in _ROSTER_USABLE:
            return {
                "sync_state": "error",
                "sync_error": f"subscriber roster unavailable ({run.roster}) — nothing synced",
            }, 0

    resolution = await svc.resolve_rules(
        run.account_id,
        rules,
        roster_fresh=(run.roster in _ROSTER_USABLE),
        cap=_MAX_MEMBERS,
        include_ids=True,
        preview_limit=0,
    )
    if resolution.over_cap or resolution.count > _MAX_MEMBERS:
        return {
            "sync_state": "error",
            "sync_error": f"more than {_MAX_MEMBERS} fans match — lists that large are not synced",
        }, 0
    target = set(resolution.fan_ids)
    has_any_fans = resolution.has_any_fans

    of_list_id: int | None = None
    if row.of_list_id is None:
        if run.budget <= 0:
            return {"sync_state": "pending", "sync_error": None}, 0

        async def _check_create():
            why_c = await _verify_claimed_for_create(
                run.account_id, row.id, row.uid, row.name,
            )
            if why_c is not None:
                raise _WriteAborted(why_c)

        async def _after_cancel_create(created_res, exc):
            if exc is not None:
                dead = _is_fatal_auth_error(exc)
                if dead is not None:
                    try:
                        await _mark_session_dead(run.account_id, dead)
                    except Exception:
                        log.warning(
                            "smart_list_sync mark_session_dead failed account=%s",
                            run.account_id, exc_info=True,
                        )
                    await _save_claimed(
                        run.account_id, row.id, row.uid,
                        sync_state="error",
                        sync_error=f"{_fatal_label(dead)}: {_short(exc)}"[:160],
                    )
                    return
                if _is_rate_limit_error(exc):
                    await _save_claimed(
                        run.account_id, row.id, row.uid,
                        sync_state="pending",
                        sync_error="list create rate-limited — retried next sync",
                    )
                else:
                    await _save_claimed(
                        run.account_id, row.id, row.uid,
                        sync_state="error",
                        sync_error=f"sync cancelled during list create ({_short(exc)})"[:160],
                    )
                return
            cid, cerr = _validate_create_response(created_res, row.name, known_ids)
            if cid is None:
                await _save_claimed(
                    run.account_id, row.id, row.uid,
                    sync_state="error",
                    sync_error=cerr or "Upstream rejected create_list",
                )
                return
            try:
                bound_c, _still, _pstate, berr = await _bind_new_of_list(
                    run.account_id, row.id, row.uid, cid, row.name,
                    set_pending_if_syncing=True,
                )
                if not bound_c:
                    await _save_claimed(
                        run.account_id, row.id, row.uid,
                        sync_state="error",
                        sync_error=berr or "could not bind list id",
                    )
            except Exception as be:
                await _save_claimed(
                    run.account_id, row.id, row.uid,
                    sync_state="error",
                    sync_error=_short(be),
                )

        known_ids, blocked = await _precreate_check(run, row.name)
        if blocked is not None:
            return blocked, 0

        try:
            await _check_create()
            created = await run.write(
                lambda: run.client.create_list(row.name),
                before_write=_check_create,
                on_cancel_complete=_after_cancel_create,
            )
        except _WriteAborted as ab:
            return {"sync_state": "error", "sync_error": str(ab)}, 0
        except Exception as e:
            await run.handle_fatal(e)
            if _is_rate_limit_error(e):
                run.rate_limited = True
                return {
                    "sync_state": "pending",
                    "sync_error": "list create rate-limited — retried next sync",
                }, 0
            raise
        new_id, create_err = _validate_create_response(created, row.name, known_ids)
        if new_id is None:
            return {
                "sync_state": "error",
                "sync_error": create_err or "Upstream rejected create_list",
            }, 0
        async def _mark_pending_after_bind_cancel(bind_res):
            bound_b, still_b, _pstate_b, berr_b = bind_res
            if bound_b and still_b:
                await _save_claimed(
                    run.account_id, row.id, row.uid,
                    sync_state="pending",
                    sync_error="sync cancelled after list creation — continuing next sync",
                )
            elif not bound_b:
                await _save_claimed(
                    run.account_id, row.id, row.uid,
                    sync_state="error",
                    sync_error=berr_b or "could not bind list id",
                )

        try:
            bound, still_syncing, persisted_state, bind_err = await _handoff_if_cancelled(
                _bind_new_of_list(
                    run.account_id, row.id, row.uid, new_id, row.name,
                ),
                run.cancel_handoff,
                on_cancel=_mark_pending_after_bind_cancel,
            )
        except Exception as e:
            return {"sync_state": "error", "sync_error": _short(e)}, 0
        if not bound:
            return {"sync_state": "error", "sync_error": bind_err or "could not bind list id"}, 0
        if not still_syncing:
            # The new OF list id is safely bound, while a concurrent rename,
            # edit, or deactivation moved this row out of `syncing`. Stop here
            # without clobbering the newer state, while reporting parked rows in
            # run stats so overall status stays truthful (`partial`, not `ok`).
            if persisted_state in ("pending", "queued"):
                return {"_parked_state": "pending"}, 0
            return None, 0
        of_list_id = new_id
        row.of_list_id = new_id
        row.of_list_name = row.name
    else:
        of_list_id = audiences._valid_pos_int(row.of_list_id)
        if of_list_id is None:
            return {
                "sync_state": "error",
                "sync_error": f"stored of_list_id {row.of_list_id!r} is invalid",
            }, 0
        why_own = await _verify_claimed_of_list(
            run.account_id, row.id, row.uid, of_list_id,
            operation="sync", expected_name=row.name,
        )
        if why_own is not None:
            return {"sync_state": "error", "sync_error": why_own}, 0

    try:
        members, incomplete = await asyncio.to_thread(
            audiences.list_member_ids_blocking, run.client, of_list_id,
        )
    except Exception as e:
        await run.handle_fatal(e)
        if _not_found(e):
            return {
                "sync_state": "error",
                "of_list_id": None,
                "of_list_name": None,
                "member_count": None,
                "sync_error": "the upstream list was deleted — a new one is created on the next sync",
            }, 0
        if _is_rate_limit_error(e):
            run.rate_limited = True
            return {
                "sync_state": "pending",
                "sync_error": "list crawl rate-limited — retried next sync",
            }, 0
        raise
    if incomplete:
        return {
            "sync_state": "error",
            "sync_error": f"List crawl incomplete ({_MAX_MEMBERS}-member cap) — nothing synced",
        }, 0

    # Rename on OF only after crawl confirms list exists and ownership still holds.
    if row.of_list_name != row.name and run.budget > 0:
        async def _check_rename():
            why_ren = await _verify_claimed_of_list(
                run.account_id, row.id, row.uid, of_list_id,
                operation="rename", expected_name=row.name,
            )
            if why_ren is not None:
                raise _WriteAborted(why_ren)

        async def _after_cancel_rename(res, exc):
            extra = (
                {"of_list_name": row.name}
                if exc is None and _check_mutation_ok(
                    res, expected_ids=(of_list_id,), expected_name=row.name,
                )
                else None
            )
            await _after_cancel_list_write(
                run.account_id, row.id, row.uid, "rename", exc,
                extra_on_ok=extra, clear_list_on_404=True,
            )

        try:
            await _check_rename()
            ren_resp = await run.write(
                lambda: run.client.rename_list(of_list_id, row.name),
                before_write=_check_rename,
                on_cancel_complete=_after_cancel_rename,
            )
        except _WriteAborted as ab:
            return {"sync_state": "error", "sync_error": str(ab)}, 0
        except Exception as e:
            await run.handle_fatal(e)
            if _not_found(e):
                return {
                    "sync_state": "error",
                    "of_list_id": None,
                    "of_list_name": None,
                    "member_count": None,
                    "sync_error": "the upstream list was deleted — a new one is created on the next sync",
                }, 0
            if _is_rate_limit_error(e):
                run.rate_limited = True
                return {
                    "sync_state": "pending",
                    "sync_error": "list rename rate-limited — retried next sync",
                }, 0
            raise
        if not _check_mutation_ok(
            ren_resp, expected_ids=(of_list_id,), expected_name=row.name,
        ):
            return {
                "sync_state": "error",
                "sync_error": f"Upstream rejected rename_list ({ren_resp!r})"[:160],
            }, 0
        if not await _save_claimed(run.account_id, row.id, row.uid, of_list_name=row.name):
            return {"sync_state": "error", "sync_error": "smart list changed concurrently during rename"}, 0
        row.of_list_name = row.name

    rename_pending = row.of_list_name != row.name

    adds = sorted(target - members)
    removes = sorted(members - target)
    if removes and not has_any_fans:
        return {
            "sync_state": "error",
            "sync_error": "no fans stored for this creator — removals held",
        }, 0

    chunk_size = LIST_ADD_BATCH
    can_clear = (
        not target
        and len(removes) >= _CLEAR_MIN_REMOVES
        and len(members) <= _CLEAR_MAX_MEMBERS
        and run.budget >= 1
    )
    if can_clear:
        why_own_clear = await _verify_claimed_of_list(
            run.account_id, row.id, row.uid, of_list_id,
            operation="sync", expected_name=row.name,
        )
        if why_own_clear is not None:
            return {"sync_state": "error", "sync_error": why_own_clear}, 0
        async with get_session() as s:
            why_bcast = await ownership.of_list_active_broadcast_reason(
                s, run.account_id, of_list_id,
            )
        if why_bcast is not None:
            log.info(
                "smart_list_sync holding clear_list for list=%s of_list=%s (%s) — using incremental diff",
                row.id, of_list_id, why_bcast,
            )
            can_clear = False

    cleared = False
    if can_clear:
        async def _check_clear():
            why_own = await _verify_claimed_of_list(
                run.account_id, row.id, row.uid, of_list_id,
                operation="sync", expected_name=row.name,
            )
            if why_own is not None:
                raise _WriteAborted(why_own)
            async with get_session() as s:
                why_bcast = await ownership.of_list_active_broadcast_reason(
                    s, run.account_id, of_list_id,
                )
            if why_bcast is not None:
                raise _ClearHeldByBroadcast(why_bcast)

        async def _after_cancel_clear(res, exc):
            extra_ok = (
                {"member_count": 0}
                if exc is None and _check_mutation_ok(res, expected_ids=(of_list_id,))
                else None
            )
            await _after_cancel_list_write(
                run.account_id, row.id, row.uid, "clear", exc,
                extra_on_ok=extra_ok,
                clear_list_on_404=True,
            )

        try:
            clear_resp = await run.write(
                lambda: run.client.clear_list(of_list_id),
                before_write=_check_clear,
                lock=audiences.broadcast_lock(run.account_id),
                on_cancel_complete=_after_cancel_clear,
            )
        except _ClearHeldByBroadcast as held_err:
            log.info(
                "smart_list_sync holding clear_list for list=%s of_list=%s (%s) — using incremental diff",
                row.id, of_list_id, held_err,
            )
            can_clear = False
        except _WriteAborted as ab:
            return {"sync_state": "error", "sync_error": str(ab)}, 0
        except Exception as e:
            await run.handle_fatal(e)
            if _not_found(e):
                return {
                    "sync_state": "error",
                    "of_list_id": None,
                    "of_list_name": None,
                    "member_count": None,
                    "sync_error": "the upstream list was deleted — a new one is created on the next sync",
                }, 0
            if _is_rate_limit_error(e):
                run.rate_limited = True
                return {
                    "sync_state": "pending",
                    "sync_error": "list clear rate-limited — retried next sync",
                }, 0
            raise
        else:
            if not _check_mutation_ok(clear_resp, expected_ids=(of_list_id,)):
                return {
                    "sync_state": "error",
                    "sync_error": f"Upstream rejected clear_list ({clear_resp!r})"[:160],
                }, 0
            cleared = True

    if cleared:
        # `can_clear` only triggers when `target` is empty, so clear_list
        # reaches the final state in one write with no transient empty gap.
        t = _Tally(left=0, removed=len(members))
    else:
        # Keep remote membership <= _MAX_MEMBERS at every step so a large
        # disjoint diff can never push the OF list past the 20k crawl backstop.
        handoff_start = len(run.cancel_handoff) if run.cancel_handoff is not None else 0
        cur_size_upper = len(members)
        add_idx = 0
        rem_idx = 0
        t = _Tally(left=len(adds) + len(removes))
        try:
            while (
                (add_idx < len(adds) or rem_idx < len(removes))
                and run.budget > 0
                and not run.rate_limited
            ):
                adds_left = len(adds) - add_idx
                rems_left = len(removes) - rem_idx
                headroom = _MAX_MEMBERS - cur_size_upper
                if adds_left > 0 and (
                    (headroom >= min(adds_left, chunk_size))
                    or (rems_left == 0 and headroom > 0)
                ):
                    take = min(adds_left, chunk_size, headroom)
                    chunk = adds[add_idx:add_idx + take]
                    add_idx += take
                    cont, growth = await _add_chunk(
                        run, row, of_list_id, chunk, t,
                        current_count=max(0, len(members) + t.added - t.removed),
                    )
                    cur_size_upper += growth
                    if not cont:
                        break
                elif rems_left > 0:
                    fid = removes[rem_idx]
                    rem_idx += 1
                    cont, freed = await _remove_one(
                        run, row, of_list_id, fid, t,
                        cur_size_upper=cur_size_upper,
                        has_pending_adds=(adds_left > 0),
                        current_count=max(0, len(members) + t.added - t.removed),
                    )
                    if freed:
                        cur_size_upper = max(0, cur_size_upper - freed)
                    if not cont:
                        break
                else:
                    break
        except asyncio.CancelledError:
            cur_cnt = max(0, len(members) + t.added - t.removed)
            if run.fatal_reason is not None:
                run.fatal_member_count = cur_cnt
                run.cancel_saved = True
                await _save_cancel_state(
                    run.account_id, row.id, row.uid, run.cancel_handoff,
                    sync_state="error",
                    sync_error=run.fatal_error or "session dead",
                    member_count=cur_cnt,
                )
            elif run.cancel_handoff is None or len(run.cancel_handoff) == handoff_start:
                run.cancel_saved = True
                await _save_cancel_pending(
                    run.account_id, row.id, row.uid, run.cancel_handoff,
                    member_count=cur_cnt,
                )
            raise
        except _ListNotFoundError:
            return {
                "sync_state": "error",
                "of_list_id": None,
                "of_list_name": None,
                "member_count": None,
                "sync_error": "the upstream list was deleted — a new one is created on the next sync",
            }, t.unconfirmed
        except _FatalSyncStop:
            run.fatal_member_count = max(0, len(members) + t.added - t.removed)
            try:
                await _handoff_if_cancelled(
                    _save_claimed(
                        run.account_id, row.id, row.uid,
                        sync_state="error",
                        sync_error=run.fatal_error or "session dead",
                        member_count=run.fatal_member_count,
                    ),
                    run.cancel_handoff,
                )
                run.cancel_saved = True
            except asyncio.CancelledError:
                run.cancel_saved = True
                raise
            except Exception:
                log.warning(
                    "smart_list_sync diff fatal _save_claimed failed list=%s",
                    row.id, exc_info=True,
                )
            raise
        except Exception as e:
            return {
                "sync_state": "error",
                "sync_error": _short(e),
                "member_count": max(0, len(members) + t.added - t.removed),
            }, t.unconfirmed

    notes: list[str] = []
    if t.unconfirmed:
        notes.append(f"{t.unconfirmed} fan(s) could not be added")
    if run.rate_limited:
        notes.append("rate-limited — remaining changes retried next sync")
    elif t.failed:
        notes.append(f"{t.failed} list write(s) failed — retried next sync")
    elif t.left:
        notes.append(f"{t.left} change(s) remaining — continuing next sync")
    elif rename_pending:
        notes.append("rename deferred — continuing next sync")

    final_count = t.added if cleared else max(0, len(members) + t.added - t.removed)
    log.info(
        "smart_list_sync list=%s of_list=%s target=%d members=%d +%d -%d unconfirmed=%d failed=%d left=%d",
        row.id, of_list_id, len(target), len(members),
        t.added, t.removed, t.unconfirmed, t.failed, t.left,
    )
    return {
        "sync_state": "pending" if (t.left > 0 or t.failed > 0 or run.rate_limited or rename_pending) else "ok",
        "sync_error": "; ".join(notes) or None,
        "synced_at": datetime.utcnow(),
        "member_count": final_count,
    }, t.unconfirmed


async def _finish_tombstone(
    run: _Run,
    list_id: int,
    uid: str | None,
    of_list_id: int | None,
    held: dict[int, str],
) -> str:
    if of_list_id is not None:
        valid_lid = audiences._valid_pos_int(of_list_id)
        if valid_lid is None:
            held[list_id] = f"invalid of_list_id {of_list_id!r}"
            return "held"

        async def _check_delete():
            async with get_session() as s:
                cur = await s.get(SmartList, int(list_id))
                if (
                    cur is None
                    or str(cur.account_id) != run.account_id
                    or cur.uid != uid
                    or cur.sync_state != _DELETING
                    or cur.of_list_id != valid_lid
                ):
                    raise _TombstoneAborted("gone")
                for nm in _tombstone_names(cur):
                    if (why_res := ownership.reserved_smart_list_name_reason(nm)) is not None:
                        raise _TombstoneAborted("held", why_res)
                    if (
                        why_managed := await ownership.account_managed_list_name_conflict(
                            s, run.account_id, nm,
                        )
                    ) is not None:
                        raise _TombstoneAborted("held", why_managed)
                why = await ownership.smart_list_of_list_refusal(
                    s,
                    run.account_id,
                    valid_lid,
                    operation="delete",
                    exclude_smart_list_id=int(list_id),
                )
            if why is not None:
                raise _TombstoneAborted("held", why)

        async def _after_cancel_delete(del_res, exc):
            if exc is not None:
                dead = _is_fatal_auth_error(exc)
                if dead is not None:
                    try:
                        await _mark_session_dead(run.account_id, dead)
                    except Exception:
                        log.warning(
                            "smart_list_sync mark_session_dead failed account=%s",
                            run.account_id, exc_info=True,
                        )
                    return
                if _not_found(exc):
                    await _delete_tombstone(run.account_id, list_id, uid, of_list_id)
                return
            if _check_mutation_ok(del_res, expected_ids=(valid_lid,)):
                await _delete_tombstone(run.account_id, list_id, uid, of_list_id)

        try:
            await _check_delete()
        except _TombstoneAborted as ab:
            if ab.outcome == "held" and ab.reason:
                held[list_id] = ab.reason
            return ab.outcome
        if run.budget <= 0:
            return "budget"
        try:
            del_resp = await run.write(
                lambda: run.client.delete_list(valid_lid),
                before_write=_check_delete,
                lock=audiences.broadcast_lock(run.account_id),
                on_cancel_complete=_after_cancel_delete,
            )
        except _TombstoneAborted as ab:
            if ab.outcome == "held" and ab.reason:
                held[list_id] = ab.reason
            return ab.outcome
        except Exception as e:  # noqa: BLE001 — classified below
            await run.handle_fatal(e)
            if _is_rate_limit_error(e):
                run.rate_limited = True
                log.warning("smart_list_sync delete rate-limited of_list=%s (%s)", valid_lid, _short(e))
                return "rate_limited"
            if not _not_found(e):
                log.warning("smart_list_sync delete of list %s failed (%s)", valid_lid, _short(e))
                return "failed"
        else:
            if not _check_mutation_ok(del_resp, expected_ids=(valid_lid,)):
                log.warning("smart_list_sync delete rejected of_list=%s (%r)", valid_lid, del_resp)
                return "failed"
    deleted = await _handoff_if_cancelled(
        _delete_tombstone(run.account_id, list_id, uid, of_list_id),
        run.cancel_handoff,
    )
    if deleted:
        log.info(
            "smart_list_sync account=%s deleted OF list %s (smart list %s)",
            run.account_id, of_list_id, list_id,
        )
        return "deleted"
    return "gone"


async def _park_if_idle(aid: str) -> bool:
    """Park the account's `smart_list_sync` rule once zero active Smart Lists
    and zero `deleting` tombstones remain. Serialized with activation/deletion
    via `lock_account_of_lists` (PostgreSQL) and a single atomic `NOT EXISTS`
    UPDATE (SQLite + PostgreSQL), so a concurrent activation can never be
    overwritten."""
    async with ownership.account_lifecycle_lock(str(aid)):
        async with get_session() as s:
            await ownership.lock_account_of_lists(
                s, str(aid), sqlite_write_lock=True,
            )
            return await svc.park_idle_sync_rule(s, aid)


async def _release_sync_lock_after(
    lock: asyncio.Lock, tasks: list[asyncio.Task],
) -> None:
    try:
        await asyncio.gather(*tasks, return_exceptions=True)
    finally:
        lock.release()


@register(_KIND)
async def run(account_id: str, payload: dict, *, run_id: int) -> dict[str, Any]:
    aid = str(account_id)
    if (reason := sync_refusal(aid)) is not None:
        return {"status": "skipped", "reason": reason}

    lock = _account_sync_locks.setdefault(aid, asyncio.Lock())
    if lock.locked():
        return {"status": "skipped", "reason": "in_flight"}
    await lock.acquire()
    handoff: list[asyncio.Task] = []
    handed_off = False
    try:
        return await _run_locked(
            aid, payload, run_id=run_id, cancel_handoff=handoff,
        )
    except asyncio.CancelledError:
        if handoff:
            handed_off = True
            bg = asyncio.create_task(_release_sync_lock_after(lock, list(handoff)))
            _pending_sync_cleanups.add(bg)
            bg.add_done_callback(_pending_sync_cleanups.discard)
        raise
    finally:
        if not handed_off:
            lock.release()


async def _run_locked(
    aid: str,
    payload: dict,
    *,
    run_id: int,
    cancel_handoff: list[asyncio.Task] | None = None,
) -> dict[str, Any]:
    recovered = await _recover_interrupted(aid)

    async with get_session() as s:
        tombstones = (await s.execute(
            select(SmartList.id, SmartList.uid, SmartList.of_list_id)
            .where(SmartList.account_id == aid, SmartList.sync_state == _DELETING)
            .order_by(SmartList.id)
        )).all()
        rows = (await s.execute(
            select(SmartList.id, SmartList.uid, SmartList.rules_json, SmartList.name)
            .where(SmartList.account_id == aid, SmartList.is_active.is_(True), _LIVE)
            .order_by(SmartList.synced_at.asc().nullsfirst(), SmartList.id.asc())
        )).all()

    refused: dict[int, str] = {}
    work_items: list[tuple[int, str | None]] = []
    for r in rows:
        lid = int(r.id)
        if (name_err := ownership.reserved_smart_list_name_reason(r.name)) is not None:
            refused[lid] = name_err
            continue
        try:
            parsed = parse_stored_rules(r.rules_json)
        except SmartListRuleError as e:
            refused[lid] = f"corrupt rules: {e}"
            continue
        if (why := rules_refusal("onlyfans", parsed)) is not None:
            refused[lid] = why
            continue
        work_items.append((lid, r.uid))

    if refused:
        async with get_session() as s:
            for r in rows:
                lid = int(r.id)
                if lid in refused:
                    await s.execute(
                        update(SmartList)
                        .where(
                            SmartList.id == lid,
                            SmartList.account_id == aid,
                            _uid_match(r.uid),
                            SmartList.is_active.is_(True),
                            SmartList.name == r.name,
                            SmartList.rules_json == r.rules_json,
                            or_(
                                SmartList.sync_state.is_(None),
                                SmartList.sync_state.notin_(("syncing", _DELETING)),
                            ),
                        )
                        .values(sync_state="error", sync_error=refused[lid][:160])
                    )

    if not work_items and not tombstones:
        if not refused:
            try:
                await _handoff_if_cancelled(_park_if_idle(aid), cancel_handoff)
            except asyncio.CancelledError:
                raise
            except Exception:
                log.warning("smart_list_sync idle park failed account=%s", aid, exc_info=True)
        out: dict[str, Any] = {
            "status": "error" if refused else "skipped",
            "reason": next(iter(refused.values()), "no_active_lists"),
        }
        if refused:
            out["lists"] = len(rows)
            out["error"] = len(refused)
            out["refused_rows"] = sorted(refused)
        if recovered:
            out["recovered"] = recovered
        return out

    import automation_executor as ax
    try:
        client = await asyncio.to_thread(ax._make_client, aid)
    except Exception as e:
        dead = _is_fatal_auth_error(e)
        if dead is not None:
            try:
                await _handoff_if_cancelled(
                    _mark_session_dead(aid, dead),
                    cancel_handoff,
                )
            except asyncio.CancelledError:
                raise
            except Exception:
                log.warning(
                    "smart_list_sync mark_session_dead failed account=%s reason=%s",
                    aid, dead, exc_info=True,
                )
            return {"status": "error", "reason": _fatal_reason(dead), "error": _short(e)}
        return {"status": "error", "reason": "client_init_failed", "error": _short(e)}

    if (client_err := _validate_client(aid, client)) is not None:
        return {"status": "error", "reason": client_err}

    state = _Run(aid, client, cancel_handoff=cancel_handoff)
    stats: dict[str, Any] = {
        "lists": len(rows),
        "ok": 0,
        "pending": 0,
        "error": len(refused),
        "deleted": 0,
        "tombstone_failed": 0,
    }
    if recovered:
        stats["recovered"] = recovered
    held: dict[int, str] = {}
    total_unconfirmed = 0
    budget_exhausted = False
    first_error: str | None = None

    try:
        for t_id, t_uid, t_of_id in tombstones:
            if state.fatal_reason is not None:
                raise _FatalSyncStop(state.fatal_reason, state.fatal_error or "session dead")
            if state.rate_limited:
                break
            if t_of_id is not None and state.budget <= 0:
                budget_exhausted = True
                break
            outcome = await _finish_tombstone(state, int(t_id), t_uid, t_of_id, held)
            if outcome == "deleted":
                stats["deleted"] += 1
            elif outcome == "budget":
                budget_exhausted = True
                break
            elif outcome == "failed":
                stats["tombstone_failed"] += 1

        for list_id, uid in work_items:
            if state.fatal_reason is not None:
                raise _FatalSyncStop(state.fatal_reason, state.fatal_error or "session dead")
            if state.rate_limited:
                break
            if state.budget <= 0:
                budget_exhausted = True
                break
            state.fatal_member_count = None
            state.cancel_saved = False
            handoff_before = len(state.cancel_handoff) if state.cancel_handoff is not None else 0
            try:
                row = await _claim(aid, list_id, uid)
                if row is None:
                    continue
                result, unconfirmed = await _sync_one(state, row)
                total_unconfirmed += unconfirmed
            except asyncio.CancelledError:
                if not state.cancel_saved:
                    if state.fatal_reason is not None:
                        await _save_cancel_state(
                            aid, list_id, uid, state.cancel_handoff,
                            sync_state="error",
                            sync_error=state.fatal_error or "session dead",
                            member_count=state.fatal_member_count,
                        )
                    elif (
                        state.cancel_handoff is None
                        or len(state.cancel_handoff) == handoff_before
                    ):
                        await _save_cancel_pending(aid, list_id, uid, state.cancel_handoff)
                raise
            except _FatalSyncStop:
                # If _sync_one failed before its inner tally-save handler (or
                # its inner tally-save hit a transient DB lock), record error
                # AND any computed member_count on the row.
                fatal_fields: dict[str, Any] = {
                    "sync_state": "error",
                    "sync_error": state.fatal_error or "session dead",
                }
                if state.fatal_member_count is not None:
                    fatal_fields["member_count"] = state.fatal_member_count
                try:
                    await _handoff_if_cancelled(
                        _save_claimed(aid, list_id, uid, **fatal_fields),
                        state.cancel_handoff,
                    )
                except asyncio.CancelledError:
                    raise
                except Exception:
                    log.warning(
                        "smart_list_sync fatal _save_claimed failed list=%s",
                        list_id, exc_info=True,
                    )
                stats["error"] += 1
                raise
            except Exception as e:  # noqa: BLE001 — one list failure never stops the rest
                if state.fatal_reason is not None:
                    stats["error"] += 1
                    raise _FatalSyncStop(state.fatal_reason, state.fatal_error or _short(e)) from e
                log.warning("smart_list_sync list=%s failed: %s", list_id, _short(e))
                result = {"sync_state": "error", "sync_error": _short(e)}
            if result is None:
                continue
            parked_state = result.get("_parked_state")
            if parked_state is not None:
                stats[parked_state] += 1
                continue
            saved = await _handoff_if_cancelled(
                _save_claimed(aid, list_id, uid, **result),
                state.cancel_handoff,
            )
            if saved:
                stats[result["sync_state"]] += 1
                if (
                    result["sync_state"] == "error"
                    and first_error is None
                    and isinstance(result.get("sync_error"), str)
                    and result["sync_error"].strip()
                ):
                    first_error = result["sync_error"].strip()
    except _FatalSyncStop as fatal:
        if state.health_persist_failed and state.fatal_dead_code:
            try:
                await _handoff_if_cancelled(
                    _mark_session_dead(aid, state.fatal_dead_code),
                    state.cancel_handoff,
                )
            except asyncio.CancelledError:
                raise
            except Exception:
                log.warning(
                    "smart_list_sync retry mark_session_dead failed account=%s",
                    aid, exc_info=True,
                )
        stats["writes"] = _MAX_WRITES_PER_RUN - state.budget
        stats["status"] = "error"
        stats["reason"] = fatal.reason
        stats["error_detail"] = fatal.message
        if refused:
            stats["refused_rows"] = sorted(refused)
        if held:
            stats["held_tombstones"] = sorted(held)
        return stats

    if not work_items and not refused:
        try:
            await _handoff_if_cancelled(_park_if_idle(aid), state.cancel_handoff)
        except asyncio.CancelledError:
            raise
        except Exception:
            log.warning("smart_list_sync post-tombstone idle park failed account=%s", aid, exc_info=True)

    stats["writes"] = _MAX_WRITES_PER_RUN - state.budget
    stats["unconfirmed"] = total_unconfirmed
    if budget_exhausted:
        stats["budget_exhausted"] = True
    if state.rate_limited:
        stats["rate_limited"] = True
    if refused:
        stats["refused_rows"] = sorted(refused)
    if held:
        stats["held_tombstones"] = sorted(held)

    any_done = bool(stats["ok"] or stats["deleted"])
    any_problem = bool(
        stats["error"]
        or stats["pending"]
        or stats["tombstone_failed"]
        or total_unconfirmed
        or held
        or state.rate_limited
        or budget_exhausted
    )
    if state.rate_limited:
        stats["status"] = "partial" if (any_done or stats["pending"]) else "error"
        stats["reason"] = "rate_limited"
    elif not any_done and not stats["pending"]:
        if stats["error"] or stats["tombstone_failed"]:
            stats["status"] = "error"
            if first_error:
                stats["error_detail"] = first_error
            elif refused:
                stats["reason"] = next(iter(refused.values()))
            elif stats["tombstone_failed"]:
                stats["reason"] = "tombstone_delete_failed"
        else:
            stats["status"] = "skipped"
            if held:
                stats["reason"] = next(iter(held.values()))
    elif any_problem:
        stats["status"] = "partial"
        if held:
            stats["reason"] = f"partial:{next(iter(held.values()))}"
        elif refused:
            stats["reason"] = f"partial:{next(iter(refused.values()))}"
    else:
        stats["status"] = "ok"
    return stats
