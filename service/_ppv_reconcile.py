"""Shared WS <-> ledger PPV and tip reconciliation helpers (single tolerance, window & tie-break)."""
from __future__ import annotations

from datetime import datetime, timedelta

from sqlalchemy import select, text

from db.engine import _is_sqlite
from db.models import Message, Transaction

PPV_MERGE_WINDOW_S = 600
TIP_MERGE_WINDOW_S = 300

PPV_REVENUE_STATUSES = ("cleared", "pending", "refund_pending")
PPV_NON_REVENUE_STATUSES = ("chargedback", "refunded", "failed")
PPV_MATCH_STATUSES = PPV_REVENUE_STATUSES + PPV_NON_REVENUE_STATUSES


async def begin_immediate(s) -> None:
    """Acquire SQLite's write lock up front so concurrent WS & ledger ingest serialize."""
    if _is_sqlite and not s.in_transaction():
        await s.execute(text("BEGIN IMMEDIATE"))


def ppv_amount_tol(amount_cents: int) -> int:
    return max(10, int(amount_cents) // 100)


def _closest_row(rows: list[Transaction], occurred_at: datetime) -> Transaction:
    return min(
        rows,
        key=lambda r: (abs((r.occurred_at - occurred_at).total_seconds()), int(r.id)),
    )


async def find_ws_ppv_for_ledger(
    s, account_id: str, fan_id: int | None, amount_cents: int, occurred_at: datetime
) -> Transaction | None:
    """Match an unpromoted WS `ppv` row for an incoming ledger `ppv_message`.

    Uses the full 600s drift window (mirroring OF WS-vs-ledger clock skew) and
    excludes any WS message created after the ledger payment timestamp.
    """
    if not fan_id:
        return None
    tol = ppv_amount_tol(amount_cents)
    fid = int(fan_id)
    t_lo = occurred_at - timedelta(seconds=PPV_MERGE_WINDOW_S)
    t_hi = occurred_at + timedelta(seconds=PPV_MERGE_WINDOW_S)
    rows = (await s.execute(
        select(Transaction).where(
            Transaction.account_id == account_id,
            Transaction.fan_id == fid,
            Transaction.kind == "ppv",
            Transaction.source == "ws",
            Transaction.provider_transaction_id.is_(None),
            Transaction.message_id.is_not(None),
            Transaction.amount_cents >= amount_cents - tol,
            Transaction.amount_cents <= amount_cents + tol,
            Transaction.occurred_at >= t_lo,
            Transaction.occurred_at <= t_hi,
        )
    )).scalars().all()
    if not rows:
        return None
    valid: list[Transaction] = []
    for r in rows:
        m = await s.get(Message, (account_id, fid, int(r.message_id)))
        if m is not None and m.created_at is not None and m.created_at > occurred_at + timedelta(seconds=60):
            continue
        valid.append(r)
    if not valid:
        return None
    return valid[0] if len(valid) == 1 else _closest_row(valid, occurred_at)


async def find_unlinked_ledger_for_ws(
    s,
    account_id: str,
    fan_id: int,
    amount_cents: int,
    occurred_at: datetime,
    *,
    message_id: int | None = None,
    kind: str = "ppv_message",
    window_s: int = PPV_MERGE_WINDOW_S,
) -> Transaction | None:
    """Match an unlinked ledger row (including reversals) for an incoming WS `ppv` or `tip`.

    Matches across ALL statuses (`cleared`, `pending`, `refund_pending`, `chargedback`,
    `refunded`, `failed`) within the drift window so ledger-first reversals
    or pending returns link cleanly instead of letting WS insert a duplicate `cleared`
    transaction. Callers MUST check `row.status in PPV_REVENUE_STATUSES` before
    marking paid or stamping ownership.
    """
    tol = ppv_amount_tol(amount_cents)
    fid = int(fan_id)
    t_lo = occurred_at - timedelta(seconds=window_s)
    t_hi = occurred_at + timedelta(seconds=window_s)
    rows = (await s.execute(
        select(Transaction).where(
            Transaction.account_id == account_id,
            Transaction.fan_id == fid,
            Transaction.kind == kind,
            Transaction.source == "ledger",
            Transaction.message_id.is_(None),
            Transaction.status.in_(PPV_MATCH_STATUSES),
            Transaction.amount_cents >= amount_cents - tol,
            Transaction.amount_cents <= amount_cents + tol,
            Transaction.occurred_at >= t_lo,
            Transaction.occurred_at <= t_hi,
        )
    )).scalars().all()
    if not rows:
        return None
    if message_id is not None:
        m = await s.get(Message, (account_id, fid, int(message_id)))
        if m is not None and m.created_at is not None:
            rows = [r for r in rows if r.occurred_at + timedelta(seconds=60) >= m.created_at]
    if not rows:
        return None
    return rows[0] if len(rows) == 1 else _closest_row(list(rows), occurred_at)


async def has_unpromoted_ws_ppv(
    s, account_id: str, fan_id: int, amount_cents: int, occurred_at: datetime
) -> bool:
    """True when an unpromoted WS `ppv` exists in-window (prevents sole-survivor mislink)."""
    tol = ppv_amount_tol(amount_cents)
    t_lo = occurred_at - timedelta(seconds=PPV_MERGE_WINDOW_S)
    t_hi = occurred_at + timedelta(seconds=PPV_MERGE_WINDOW_S)
    hit = (await s.execute(
        select(Transaction.id).where(
            Transaction.account_id == account_id,
            Transaction.fan_id == int(fan_id),
            Transaction.kind == "ppv",
            Transaction.source == "ws",
            Transaction.provider_transaction_id.is_(None),
            Transaction.amount_cents >= amount_cents - tol,
            Transaction.amount_cents <= amount_cents + tol,
            Transaction.occurred_at >= t_lo,
            Transaction.occurred_at <= t_hi,
        ).limit(1)
    )).first()
    return hit is not None
