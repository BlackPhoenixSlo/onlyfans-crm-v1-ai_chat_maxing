"""The test fan's own daily AI budget, and its copy on the account's real ledger.

`install` runs in the worker: every model call of every provider is admitted against one
total. `mirror` runs in the relay and is the only code which writes to the real database
for the test fan: it adds the calls under `sandbox:` labels, without any chat text.

Amounts are millicents (cents x 100), as in the ledger tables. Days are real UTC days:
skipping time in the sandbox opens no new budget.

Zero service imports at module load, like the other modules the worker starts with.
"""
from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import sqlite3
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from . import clock, meta

log = logging.getLogger("of-relay.fan_sandbox.spend")

DAILY_CAP_CENTS = 50
LABEL = "sandbox:"
_NO_PROVIDER_CAP = 2**62

_ADMIT_SQL = """
    INSERT INTO fan_sandbox_spend (at, day, provider, call_id, cost_mc, calls)
    SELECT :at, :day, :provider, :call_id, :cost, :calls
    WHERE :before + :cost + (
        SELECT COALESCE(SUM(cost_mc), 0) FROM fan_sandbox_spend WHERE day = :day AND mirrored = 0
    ) <= :cap
    RETURNING id
"""
_REFUSED_SQL = """
    INSERT INTO fan_sandbox_spend (at, day, provider, cost_mc, calls, refused)
    VALUES (:at, :day, :provider, 0, 0, 1)
"""
_UNMIRRORED_SQL = """
    SELECT s.id, s.call_id, s.at, s.day, s.provider, s.cost_mc, s.calls, s.refused,
           g.provider AS call_provider, g.purpose, g.model, g.endpoint, g.temperature, g.latency_ms, g.tokens_in,
           g.tokens_out, g.cache_hit_tokens, g.status
    FROM fan_sandbox_spend s LEFT JOIN grok_calls g ON g.id = s.call_id
    WHERE s.mirrored = 0 ORDER BY s.id
"""
_ADD_CALL_SQL = """
    INSERT INTO grok_calls (
        purpose, account_id, fan_id, model, endpoint, temperature, prompt_json, latency_ms,
        tokens_in, tokens_out, cache_hit_tokens, cost_cents, provider, status, was_dry_run, called_at
    ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
"""
_ADD_TO_DAY_SQL = """
    INSERT INTO grok_daily_cost (
        day, account_id, provider, cost_cents, call_count, is_capped, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (day, account_id, provider) DO UPDATE SET
        cost_cents = cost_cents + excluded.cost_cents,
        call_count = call_count + excluded.call_count,
        is_capped = is_capped OR excluded.is_capped,
        updated_at = excluded.updated_at
"""


def _stamp() -> str:
    return clock.real_utcnow().isoformat(sep=" ", timespec="microseconds")


def real_day() -> str:
    return _stamp()[:10]


def budget(day: str, used_mc: int) -> dict[str, Any]:
    """What the relay hands the worker: the total already on the real ledger for `day`."""
    return {"day": day, "used_mc": used_mc, "cap_mc": DAILY_CAP_CENTS * 100}


@dataclass
class _OpenCall:
    now: Any
    spend_id: int
    call_id: int | None = None


def install(handed: Mapping[str, Any] | None) -> None:
    """Without a budget from the relay, the whole daily cap is open."""
    from sqlalchemy import text

    import llm_client
    from db.engine import get_session

    given = handed or budget(real_day(), 0)
    given_day, used_mc, cap_mc = str(given["day"]), int(given["used_mc"]), int(given["cap_mc"])
    real_reserve = llm_client._reserve
    real_adjust = llm_client._adjust_daily
    real_insert = llm_client._insert_pending_call
    # A caller passes the same `now` object through all steps of one call. Keeping it here
    # also keeps its id from being used again.
    open_calls: dict[int, _OpenCall] = {}

    async def _book(spend_id: int, cost_delta: int, calls_delta: int) -> None:
        async with get_session() as s:
            await s.execute(
                text("UPDATE fan_sandbox_spend SET cost_mc = cost_mc + :cost, calls = calls + :calls "
                     "WHERE id = :id"),
                {"cost": cost_delta, "calls": calls_delta, "id": spend_id})

    async def _reserve(day: str, account_id: str | None, reserve_cents: int, cap_cents: int,
                       now: Any, provider: str, count: int = 1) -> int:
        call = open_calls.get(id(now))
        at = _stamp()
        row = {
            "at": at, "day": at[:10], "provider": provider, "cost": int(reserve_cents), "calls": count,
            "call_id": call.call_id if call else None,
            "before": used_mc if at[:10] == given_day else 0, "cap": cap_mc,
        }
        async with get_session() as s:
            admitted = (await s.execute(text(_ADMIT_SQL), row)).first()
            if admitted is None:
                await s.execute(
                    text(_REFUSED_SQL), {k: row[k] for k in ("at", "day", "provider")})
        if admitted is None:
            raise llm_client.LLMCapExceeded(account_id, cap_mc, cap_mc + int(reserve_cents))
        spend_id = int(admitted[0])
        if call is None:
            open_calls[id(now)] = _OpenCall(now, spend_id)
        try:
            return await real_reserve(
                day, account_id, reserve_cents, _NO_PROVIDER_CAP, now, provider, count)
        except BaseException:
            await asyncio.shield(_book(spend_id, -int(reserve_cents), -count))
            raise

    async def _adjust_daily(rowid: int, day: str, account_id: str | None, cost_delta: int,
                            count_delta: int, now: Any, provider: str) -> None:
        await real_adjust(rowid, day, account_id, cost_delta, count_delta, now, provider)
        call = open_calls.get(id(now))
        if call is not None and (cost_delta or count_delta):
            await _book(call.spend_id, int(cost_delta), count_delta)

    async def _insert_pending_call(*, now: Any, **fields: Any) -> int | None:
        call_id = await real_insert(now=now, **fields)
        call = open_calls.get(id(now))
        if call is not None and call_id is not None:
            call.call_id = call_id
            async with get_session() as s:
                await s.execute(
                    text("UPDATE fan_sandbox_spend SET call_id = :call_id WHERE id = :id"),
                    {"call_id": call_id, "id": call.spend_id})
        return call_id

    llm_client._reserve = _reserve
    llm_client._adjust_daily = _adjust_daily
    llm_client._insert_pending_call = _insert_pending_call


def _read_unmirrored(sandbox_db: Path, account_id: str) -> tuple[str, list[sqlite3.Row]]:
    try:
        with contextlib.closing(
            sqlite3.connect(meta.sqlite_ro_uri(sandbox_db), uri=True, timeout=10.0)
        ) as conn:
            conn.row_factory = sqlite3.Row
            if meta.get_meta(conn, "account_id") != account_id:
                return "", []
            return meta.get_meta(conn, "seed_id") or "", conn.execute(_UNMIRRORED_SQL).fetchall()
    except sqlite3.DatabaseError as exc:
        if isinstance(exc, sqlite3.OperationalError) and not str(exc).startswith("no such "):
            raise  # it may work later: start over must not delete rows it could not read
        log.warning("test fan: spend of account=%s is not readable", account_id, exc_info=True)
        return "", []


def mirror(sandbox_db: Path, real_db: Path, account_id: str) -> None:
    """Copy the sandbox's new calls to the real ledger, each one once.

    The caller holds the account lock and no worker runs. A call of a killed worker is
    copied at its reserved price, because it may have been paid for. A broken sandbox has
    nothing to copy; one which cannot be read now and a failure of the real database are
    raised and leave the rows new.
    """
    if not sandbox_db.exists():
        return
    seed_id, rows = _read_unmirrored(sandbox_db, account_id)
    if not rows:
        return

    calls: dict[str, dict[str, Any]] = {}
    refused: set[tuple[str, str]] = set()
    for row in rows:
        if row["refused"]:
            refused.add((row["day"], row["provider"]))
            continue
        # A row without a call id comes from a worker killed before it wrote the call down.
        name = f"{seed_id}:{row['call_id'] or 'r%d' % row['id']}"
        first = calls.setdefault(name, {**dict(row), "cost_mc": 0, "calls": 0})
        first["cost_mc"] += row["cost_mc"]
        first["calls"] += row["calls"]

    now = _stamp()
    with contextlib.closing(sqlite3.connect(
        meta.sqlite_rw_uri(real_db), uri=True, timeout=30.0, isolation_level=None)
    ) as conn:
        conn.execute("PRAGMA foreign_keys=ON")
        conn.execute("BEGIN IMMEDIATE")
        try:
            known = {r[0] for r in conn.execute(
                "SELECT prompt_json FROM grok_calls "
                "WHERE account_id = ? AND called_at >= ? AND purpose LIKE ?",
                (account_id, min(row["at"] for row in rows), f"{LABEL}%"))}
            for name, call in calls.items():
                key = json.dumps({"sandbox_call": name})
                if key in known:
                    continue
                lane = LABEL + call["provider"]
                conn.execute(_ADD_CALL_SQL, (
                    LABEL + (call["purpose"] or "unfinished"), account_id, call["model"] or "unknown",
                    call["endpoint"] or "", call["temperature"], key, call["latency_ms"],
                    call["tokens_in"], call["tokens_out"], call["cache_hit_tokens"], call["cost_mc"],
                    LABEL + (call["call_provider"] or call["provider"]), call["status"] or "pending", call["at"]))
                conn.execute(_ADD_TO_DAY_SQL, (
                    call["day"], account_id, lane, call["cost_mc"], call["calls"], 0, now))
            for day, provider in sorted(refused):
                conn.execute(_ADD_TO_DAY_SQL, (day, account_id, LABEL + provider, 0, 0, 1, now))
            conn.execute("COMMIT")
        except BaseException:
            conn.execute("ROLLBACK")
            raise

    try:
        with contextlib.closing(
            sqlite3.connect(meta.sqlite_rw_uri(sandbox_db), uri=True, timeout=10.0)
        ) as conn, conn:
            conn.execute("UPDATE fan_sandbox_spend SET mirrored = 1 WHERE id <= ?", (rows[-1]["id"],))
    except sqlite3.Error:
        log.warning("test fan: could not mark the copied spend of account=%s", account_id, exc_info=True)
