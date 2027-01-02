"""
stats.py — read-only admin reporting endpoints.

Four read paths, all driven by the already-persisted SQLite tables:

  GET /admin/stats/revenue          → transactions, grouped by day or kind
  GET /admin/stats/grok-cost        → grok_daily_cost rollup rows
  GET /admin/stats/automation-runs  → recent automation_runs (most recent first)
  GET /admin/stats/per-employee     → messages.sent_by_employee_id JOIN
                                       transactions on (account_id, message_id)
                                       for messages-sent / PPV / revenue per op

All four are derived from rows the ingest path already wrote (event_transcoder
for messages+transactions, the Grok runners for the cost tables, the automation
scheduler for runs). We never hit OF here and never recompute counters that
already live denormalized on `fans` / `chats`.
"""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timedelta, timezone
from typing import Any

from fastapi import APIRouter, HTTPException, Query, Request
from sqlalchemy import and_, case, exists, func, literal, literal_column, select, union_all

from auth import assert_principal, clamp_account_filter
import smart_list_service as _sls
from db.engine import get_session
from db.models import (
    Account,
    AutomationRun,
    Employee,
    Fan,
    GrokCall,
    GrokDailyCost,
    Message,
    Transaction,
)


log = logging.getLogger("of-relay.stats")
router = APIRouter()


# Statuses we count toward revenue. `pending` ("loading" in OF's vocab)
# clears in ~7d so excluding it lags reality by a week — the dashboard
# would underreport an account that's actively earning. Including it
# matches OF's own /statistics page (which counts pending subs the moment
# they fire). If a pending row later flips to `chargedback`/`refunded`
# the next ingest tick updates the row in place and the metric self-
# corrects. `refund_pending` (was cleared, now being returned) is
# excluded — that money is leaving.
_TRACKED_STATUSES: tuple[str, ...] = ("cleared", "pending")
_PPV_KINDS: tuple[str, ...] = ("ppv", "ppv_message", "ppv_post", "ppv_stream")
_TIP_KINDS: tuple[str, ...] = ("tip", "tip_post", "tip_stream")
_ATTR_REVENUE_KINDS: tuple[str, ...] = (*_PPV_KINDS, *_TIP_KINDS, "custom")


def _tracked_status(account_ids: list[str] | None):
    """`status IN _TRACKED_STATUSES`. Unary `+` keeps SQLite from seeking on status
    for 1-2 accounts: it would read every tenant's rows via
    ix_tx_account_occurred_stats instead of just theirs via ix_tx_account_time.
    From 3 accounts on, the covering index wins."""
    if account_ids is not None and len(account_ids) <= 2:
        return literal_column("+transactions.status").in_(_TRACKED_STATUSES)
    return Transaction.status.in_(_TRACKED_STATUSES)


def _attributed_revenue_cte(
    account_ids: list[str] | None,
    start: datetime | None,
    end: datetime | None,
    *,
    include_orphans: bool = True,
):
    """Parameterized equivalent of `per_employee_revenue_with_attribution` (rev 0042).

    Pushes account_id and occurred_at filters directly into each UNION ALL branch
    before the standalone_tips_ranked ROW_NUMBER() window function, which SQLite
    cannot push down through a SQL VIEW.

    Same-created_at outbound messages tie-break on messages.rowid ASC (earliest
    stored wins): the view's created_at-only ORDER BY followed index order, and
    that order moved when covering indexes were added.
    """
    tx_filters: list[Any] = [Transaction.status.in_(_TRACKED_STATUSES)]
    if account_ids is not None:
        tx_filters.append(Transaction.account_id.in_(account_ids))
    if start is not None:
        tx_filters.append(Transaction.occurred_at >= start)
    if end is not None:
        tx_filters.append(Transaction.occurred_at <= end)

    b1 = (
        select(
            func.coalesce(
                Transaction.attributed_employee_id, Message.sent_by_employee_id
            ).label("sent_by_employee_id"),
            Message.automation_kind.label("automation_kind"),
            Message.account_id.label("account_id"),
            Transaction.kind.label("kind"),
            Transaction.amount_cents.label("amount_cents"),
            Transaction.occurred_at.label("occurred_at"),
        )
        .select_from(Transaction)
        .join(
            Message,
            and_(
                Message.account_id == Transaction.account_id,
                Message.fan_id == Transaction.fan_id,
                Message.message_id == Transaction.message_id,
            ),
        )
        .where(
            Transaction.message_id.is_not(None),
            Transaction.kind.in_(_ATTR_REVENUE_KINDS),
            *tx_filters,
        )
    )

    ranked = (
        select(
            func.coalesce(
                Transaction.attributed_employee_id, Message.sent_by_employee_id
            ).label("sent_by_employee_id"),
            Message.automation_kind.label("automation_kind"),
            Transaction.account_id.label("account_id"),
            Transaction.kind.label("kind"),
            Transaction.amount_cents.label("amount_cents"),
            Transaction.occurred_at.label("occurred_at"),
            func.row_number()
            .over(
                partition_by=Transaction.id,
                order_by=[Message.created_at.desc(), literal_column("messages.rowid").asc()],
            )
            .label("rn"),
        )
        .select_from(Transaction)
        .outerjoin(
            Message,
            and_(
                Message.account_id == Transaction.account_id,
                Message.fan_id == Transaction.fan_id,
                Message.direction == "out",
                Message.sent_by_employee_id.is_not(None),
                Message.created_at <= Transaction.occurred_at,
                Message.created_at > func.datetime(Transaction.occurred_at, "-7 days"),
            ),
        )
        .where(
            Transaction.kind.in_(_TIP_KINDS),
            Transaction.message_id.is_(None),
            *tx_filters,
        )
    ).cte("standalone_tips_ranked")

    b2 = select(
        ranked.c.sent_by_employee_id,
        ranked.c.automation_kind,
        ranked.c.account_id,
        ranked.c.kind,
        ranked.c.amount_cents,
        ranked.c.occurred_at,
    ).where(ranked.c.rn == 1)

    if not include_orphans:
        return union_all(b1, b2).cte("attributed_revenue")

    b3 = (
        select(
            Transaction.attributed_employee_id.label("sent_by_employee_id"),
            literal(None).label("automation_kind"),
            Transaction.account_id.label("account_id"),
            Transaction.kind.label("kind"),
            Transaction.amount_cents.label("amount_cents"),
            Transaction.occurred_at.label("occurred_at"),
        )
        .select_from(Transaction)
        .where(
            Transaction.kind.in_(_ATTR_REVENUE_KINDS),
            *tx_filters,
            ~and_(Transaction.kind.in_(_TIP_KINDS), Transaction.message_id.is_(None)),
            ~exists(
                select(1).where(
                    Message.account_id == Transaction.account_id,
                    Message.fan_id == Transaction.fan_id,
                    Message.message_id == Transaction.message_id,
                )
            ),
        )
    )
    return union_all(b1, b2, b3).cte("attributed_revenue")


def _parse_date(
    s: str | None,
    *,
    field: str,
    request: Request | None = None,
) -> datetime | None:
    """Accept ISO-8601 ("2026-05-22" or "2026-05-22T12:00:00Z" or
    "2026-05-22T23:59:59.999-07:00"). Returns naive UTC datetime to match
    the column convention. 400 on garbage so the caller doesn't silently
    get an empty result.

    Tz handling (Work Unit X):
    - Full ISO with tzinfo (`...-07:00`, `...Z`) is converted to UTC, then
      the tzinfo is stripped — the DB stores naive UTC.
    - Bare-date inputs (YYYY-MM-DD, no time) are inclusive on the `to`
      side — the UI's <input type="date"> can only emit bare dates and
      a user picking "to=05/22" means "through end-of-day May 22", not
      "midnight May 22". `from` keeps start-of-day.
    - For bare-date inputs, when an `X-Timezone-Offset-Minutes` header is
      present (JS `Date.getTimezoneOffset()` convention: +480 for UTC-8),
      the day boundary is interpreted in that local zone and shifted to
      UTC. A user on Pacific (offset=+420 during DST) querying through
      2026-05-22 actually wants up to 2026-05-23T06:59:59.999 UTC.
    """
    if not s:
        return None
    try:
        dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError as e:
        raise HTTPException(status_code=400, detail=f"invalid {field}: {e}") from e

    bare = "T" not in s and " " not in s
    if bare and field == "to":
        dt = dt.replace(hour=23, minute=59, second=59, microsecond=999_999)

    if dt.tzinfo is not None:
        # Full ISO with offset — convert to UTC then strip.
        dt = dt.astimezone(timezone.utc).replace(tzinfo=None)
        return dt

    if bare and request is not None:
        # JS getTimezoneOffset returns minutes WEST of UTC (+480 for PST).
        raw = request.headers.get("x-timezone-offset-minutes")
        if raw is not None:
            try:
                offset_min = int(raw)
            except ValueError:
                offset_min = 0
            # Sanity-clamp to ±14h to defend against malformed clients.
            if -14 * 60 <= offset_min <= 14 * 60:
                # Local-wall-clock → UTC: add the westward offset.
                dt = dt + timedelta(minutes=offset_min)

    return dt


# ── 1. Revenue ──────────────────────────────────────────────────────

@router.get("/admin/stats/revenue")
async def revenue(
    account_id: str | None = Query(None),
    from_: str | None = Query(None, alias="from"),
    to: str | None = Query(None),
    group_by: str = Query("day", pattern="^(day|kind)$"),
    include_net: bool = Query(False),
    by_kind: bool = Query(False),
) -> dict[str, Any]:
    """Sum + count of `transactions.amount_cents` bucketed by `day` (UTC) or
    by `kind` (ppv / tip / subscription / rebill / custom). When grouping by
    day, `kind` is null in the response; when grouping by kind, `day` is null.
    Both filters (account_id, from/to) are optional and AND-ed together.

    Rows are restricted to `_TRACKED_STATUSES` ("cleared", "pending"), matching
    /admin/stats/per-model. Before 2026-08-29 this endpoint applied NO status
    predicate while per-model did, so the two surfaces summed different row sets
    and the dashboard's KPI card could never reconcile with its own creators
    table. `chargedback` / `refund_pending` is money leaving and is not revenue;
    `pending` IS counted, because the ledger writes rows pending and clears them
    ~7 days later — a cleared-only filter renders the current week $0.00.

    Two opt-in flags extend the response. Both default False and, when False,
    create no keys at all — the day/kind responses are byte-identical to what
    every existing caller already parses (locked by
    service/tests/test_stats_revenue.py):

    * `include_net=true` adds `net_cents` (OF's own post-fee figure, summed from
      `transactions.net_cents`) and `net_missing_count` to every row. Null nets
      — a WS-pumped row the ledger has not backfilled yet — are counted, never
      imputed: COALESCE-ing them to `amount_cents` would silently label gross as
      net. Note `net = gross - fee`; VAT is tracked separately and NOT deducted.
    * `by_kind=true` (valid only with `group_by=day`) nests a `by_kind[]` array
      of per-kind rows under each day. Nested rather than flat on purpose: the
      day-series callers consume with plain assignment (`byDay[r.day] = …`), not
      accumulation, so a flat day-x-kind list would make them silently keep only
      the last kind per day. Mirrors /admin/stats/per-employee's `per_account[]`.
    """
    if by_kind and group_by != "day":
        raise HTTPException(
            status_code=400,
            detail="by_kind requires group_by=day (it nests kinds inside each day)",
        )

    account_ids = clamp_account_filter(account_id)
    start = _parse_date(from_, field="from")
    end = _parse_date(to, field="to")

    def _scope(q):
        """The filter set shared by every query in this endpoint. Kept in one
        place so the nested by_kind pass can never drift from the parent rows —
        if it did, the child buckets would stop summing to their own day."""
        if account_ids is not None:
            q = q.where(Transaction.account_id.in_(account_ids))
        if start:
            q = q.where(Transaction.occurred_at >= start)
        if end:
            q = q.where(Transaction.occurred_at <= end)
        return q.where(_tracked_status(account_ids))

    net_cols = [
        func.coalesce(func.sum(Transaction.net_cents), 0).label("net_cents"),
        func.coalesce(
            func.sum(case((Transaction.net_cents.is_(None), 1), else_=0)), 0
        ).label("net_missing"),
    ]

    async with get_session() as s:
        # SQLite-native day bucket. Postgres would use date_trunc — the
        # SQLAlchemy `func.strftime` call still emits the SQLite function
        # name on Postgres backends, so this file is SQLite-targeted (the
        # rest of the relay is too: db/engine.py defaults to SQLite).
        day_expr = func.strftime("%Y-%m-%d", Transaction.occurred_at).label("day")

        if by_kind:
            # Single pass grouped by (day, kind); parent day totals roll up in
            # Python so we scan transactions once instead of twice.
            kcols = [day_expr, Transaction.kind.label("kind"),
                     func.sum(Transaction.amount_cents).label("total_cents"),
                     func.count(Transaction.id).label("count")]
            if include_net:
                kcols = [*kcols, *net_cols]
            kq = (
                _scope(select(*kcols))
                .group_by(day_expr, Transaction.kind)
                .order_by(day_expr, func.sum(Transaction.amount_cents).desc())
            )
            return {"rows": _nest_by_kind((await s.execute(kq)).all(), include_net)}

        if group_by == "day":
            cols = [day_expr, func.sum(Transaction.amount_cents).label("total_cents"),
                    func.count(Transaction.id).label("count")]
            grp = [day_expr]
            order = [day_expr]
        else:
            cols = [Transaction.kind.label("kind"),
                    func.sum(Transaction.amount_cents).label("total_cents"),
                    func.count(Transaction.id).label("count")]
            grp = [Transaction.kind]
            order = [func.sum(Transaction.amount_cents).desc()]

        if include_net:
            cols = [*cols, *net_cols]

        q = _scope(select(*cols)).group_by(*grp).order_by(*order)
        rows = (await s.execute(q)).all()

    return {"rows": [
        _revenue_row(
            r.day if group_by == "day" else None,
            r.kind if group_by == "kind" else None,
            int(r.total_cents or 0), int(r.count or 0), include_net,
            int(r.net_cents or 0) if include_net else 0,
            int(r.net_missing or 0) if include_net else 0,
        )
        for r in rows
    ]}


def _revenue_row(
    day: str | None, kind: str | None, total_cents: int, count: int,
    include_net: bool, net_cents: int = 0, net_missing_count: int = 0,
) -> dict[str, Any]:
    """One /admin/stats/revenue row; key order is part of the response contract."""
    d: dict[str, Any] = {"day": day, "kind": kind, "total_cents": total_cents, "count": count}
    if include_net:
        d["net_cents"] = net_cents
        d["net_missing_count"] = net_missing_count
    return d


def _nest_by_kind(kind_rows: list[Any], include_net: bool) -> list[dict[str, Any]]:
    """Roll (day, kind) rows up into day rows carrying a nested `by_kind[]`."""
    by_day: dict[str, dict[str, Any]] = {}
    for r in kind_rows:
        day_row = by_day.get(r.day)
        if day_row is None:
            day_row = _revenue_row(r.day, None, 0, 0, include_net)
            day_row["by_kind"] = []
            by_day[r.day] = day_row
        tot = int(r.total_cents or 0)
        cnt = int(r.count or 0)
        child: dict[str, Any] = {"kind": r.kind, "total_cents": tot, "count": cnt}
        day_row["total_cents"] += tot
        day_row["count"] += cnt
        if include_net:
            nc = int(r.net_cents or 0)
            nm = int(r.net_missing or 0)
            child["net_cents"] = nc
            child["net_missing_count"] = nm
            day_row["net_cents"] += nc
            day_row["net_missing_count"] += nm
        day_row["by_kind"].append(child)
    return list(by_day.values())


# ── 2. Grok daily cost ──────────────────────────────────────────────

@router.get("/admin/stats/grok-cost")
async def grok_cost(
    account_id: str | None = Query(None),
    from_: str | None = Query(None, alias="from"),
    to: str | None = Query(None),
) -> dict[str, Any]:
    """Daily Grok spend rollup. Reads grok_daily_cost directly (no aggregation
    over grok_calls). When `account_id` is omitted, returns ALL rows in the
    range — including the global rollup row (account_id=NULL) and every
    per-account row; the caller can filter client-side."""
    account_ids = clamp_account_filter(account_id)
    start = _parse_date(from_, field="from")
    end = _parse_date(to, field="to")

    async with get_session() as s:
        q = select(
            GrokDailyCost.day,
            GrokDailyCost.account_id,
            GrokDailyCost.provider,
            GrokDailyCost.cost_cents,
            GrokDailyCost.call_count,
            GrokDailyCost.is_capped,
            GrokDailyCost.updated_at,
        )
        if account_ids is not None:
            q = q.where(GrokDailyCost.account_id.in_(account_ids))
        # `day` is a TEXT 'YYYY-MM-DD' so lexical compare equals chronological.
        if start:
            q = q.where(GrokDailyCost.day >= start.strftime("%Y-%m-%d"))
        if end:
            q = q.where(GrokDailyCost.day <= end.strftime("%Y-%m-%d"))
        q = q.order_by(GrokDailyCost.day.desc(), GrokDailyCost.account_id)
        rows = (await s.execute(q)).all()

    return {
        "rows": [
            {
                "day": r.day,
                "account_id": r.account_id,
                "provider": r.provider,
                "cost_cents": int(r.cost_cents or 0),
                "call_count": int(r.call_count or 0),
                "is_capped": bool(r.is_capped),
                "updated_at": r.updated_at.isoformat() if r.updated_at else None,
            }
            for r in rows
        ]
    }


# ── 2b. Grok per-call breakdown (the cost ruler) ────────────────────

@router.get("/admin/stats/grok-calls")
async def grok_calls(
    account_id: str | None = Query(None),
    from_: str | None = Query(None, alias="from"),
    to: str | None = Query(None),
    status: str = Query("done", pattern="^(done|error|pending|all)$"),
    by: str = Query("purpose_model", pattern="^(purpose_model|purpose|model|day)$"),
) -> dict[str, Any]:
    """Aggregate `grok_calls` so you can SEE which automation costs what — the
    detail the daily rollup (`/admin/stats/grok-cost`) can't give you.

    Unlike grok_cost (which reads the pre-summed grok_daily_cost), this groups
    the raw call rows by purpose × model (default) and sums tokens, cost, and
    DeepSeek cache-hit tokens — so you can compare a window's cost before/after
    a prompt change and watch the cache-hit ratio climb.

    `cost_millicents` is the internal unit (cents×100 — sub-cent DeepSeek calls
    don't floor to 0); `cost_cents` is the human dollars figure. `cache_hit_ratio`
    is cached-input ÷ total-input over the bucket (0 when the provider — e.g.
    Grok — doesn't report cache hits). `status` defaults to 'done' so partial /
    failed calls (which carry no real cost) don't skew the numbers; pass
    status=all to include them. The time filter is on `called_at`."""
    account_ids = clamp_account_filter(account_id)
    start = _parse_date(from_, field="from")
    end = _parse_date(to, field="to")

    day_expr = func.strftime("%Y-%m-%d", GrokCall.called_at).label("day")
    # Group key columns vary by `by`; everything else is summed the same way.
    keys: dict[str, Any] = {
        "purpose_model": [GrokCall.purpose.label("purpose"),
                          GrokCall.model.label("model"),
                          GrokCall.provider.label("provider")],
        "purpose": [GrokCall.purpose.label("purpose")],
        "model": [GrokCall.model.label("model"),
                  GrokCall.provider.label("provider")],
        "day": [day_expr, GrokCall.purpose.label("purpose")],
    }[by]

    metrics = [
        func.count(GrokCall.id).label("calls"),
        func.coalesce(func.sum(GrokCall.tokens_in), 0).label("tokens_in"),
        func.coalesce(func.sum(GrokCall.tokens_out), 0).label("tokens_out"),
        func.coalesce(func.sum(GrokCall.cache_hit_tokens), 0).label("cache_hit_tokens"),
        func.coalesce(func.sum(GrokCall.cost_cents), 0).label("cost_millicents"),
        func.coalesce(func.avg(GrokCall.latency_ms), 0).label("avg_latency_ms"),
    ]

    async with get_session() as s:
        q = select(*keys, *metrics)
        if account_ids is not None:
            q = q.where(GrokCall.account_id.in_(account_ids))
        if status != "all":
            q = q.where(GrokCall.status == status)
        if start:
            q = q.where(GrokCall.called_at >= start)
        if end:
            q = q.where(GrokCall.called_at <= end)
        q = q.group_by(*keys).order_by(func.sum(GrokCall.cost_cents).desc())
        rows = (await s.execute(q)).all()

    out = []
    for r in rows:
        m = r._mapping
        t_in = int(m["tokens_in"] or 0)
        cache = int(m["cache_hit_tokens"] or 0)
        millicents = int(m["cost_millicents"] or 0)
        out.append({
            "day": m.get("day"),
            "purpose": m.get("purpose"),
            "model": m.get("model"),
            "provider": m.get("provider"),
            "calls": int(m["calls"] or 0),
            "tokens_in": t_in,
            "tokens_out": int(m["tokens_out"] or 0),
            "cache_hit_tokens": cache,
            "cache_hit_ratio": round(cache / t_in, 3) if t_in else 0.0,
            "cost_millicents": millicents,
            "cost_cents": round(millicents / 100, 4),
            "avg_latency_ms": int(m["avg_latency_ms"] or 0),
        })
    total_mc = sum(r["cost_millicents"] for r in out)
    total_calls = sum(r["calls"] for r in out)
    # Audit rows whose prompt redaction failed and fell back to a stub. The
    # audit write is deliberately swallowed so it can never take down a live LLM
    # call — which means a degraded audit is otherwise INVISIBLE. Non-zero here
    # is the only signal that grok_calls has stopped recording what we sent.
    from llm_client import audit_degraded_count
    return {
        "rows": out,
        "totals": {
            "calls": total_calls,
            "cost_millicents": total_mc,
            "cost_cents": round(total_mc / 100, 4),
        },
        "audit_degraded": audit_degraded_count(),
    }


@router.get("/admin/stats/per-automation")
async def per_automation(
    from_: str | None = Query(None, alias="from"),
    to: str | None = Query(None),
    account_id: str | None = Query(None),
) -> dict[str, Any]:
    """Per-automation rollup — the "which automations earn and which cost"
    panel. Answers all four at once, per automation:

      • messages_sent  — outbound rows stamped with this automation (per-chat
                         AND mass), from `messages.automation_kind`
      • revenue_cents  — earnings attributed to this automation's messages,
                         from the parameterized attribution CTE
      • llm_calls / tokens_in / tokens_out / cost — LLM spend, from
                         `grok_calls.purpose`

    The three scans key on the SAME automation token (e.g. `welcome_chatter_for_info`,
    `welcome`, `send_mass_message`) — `messages.automation_kind` and
    `grok_calls.purpose` share a vocabulary by design (see the senders). So a
    mass broadcaster shows sends + revenue with $0 LLM spend, while `gen_info`
    (an LLM-only profiler that sends nothing) shows spend with 0 sends. NULL
    (human / relay sends) is excluded — that revenue lives in /per-employee.

    LLM spend counts status='done' calls only (pending/error carry no real
    cost). `cost_millicents` is the internal unit (cents×100); `cost_cents` is
    the human dollars figure. Time filter is `created_at` / `occurred_at` /
    `called_at` respectively."""
    account_ids = clamp_account_filter(account_id)
    start = _parse_date(from_, field="from")
    end = _parse_date(to, field="to")

    agg: dict[str, dict[str, Any]] = {}

    def _bucket(kind: str) -> dict[str, Any]:
        if kind not in agg:
            agg[kind] = {
                "automation": kind,
                "messages_sent": 0,
                "revenue_cents": 0,
                "llm_calls": 0,
                "tokens_in": 0,
                "tokens_out": 0,
                "cost_millicents": 0,
            }
        return agg[kind]

    async with get_session() as s:
        # ── messages_sent by automation_kind ───────────────────────────
        mq = (
            select(
                Message.automation_kind.label("kind"),
                func.count().label("n"),
            )
            .where(Message.automation_kind.is_not(None))
            .where(Message.direction == "out")
        )
        if account_ids is not None:
            mq = mq.where(Message.account_id.in_(account_ids))
        if start:
            mq = mq.where(Message.created_at >= start)
        if end:
            mq = mq.where(Message.created_at <= end)
        mq = mq.group_by(Message.automation_kind)
        for r in (await s.execute(mq)).all():
            _bucket(r.kind)["messages_sent"] = int(r.n or 0)

        # ── revenue by automation_kind (parameterized attribution CTE;
        # orphan_rows always has automation_kind=NULL so skip branch 3) ──
        attr_cte = _attributed_revenue_cte(account_ids, start, end, include_orphans=False)
        ak_col = attr_cte.c.automation_kind
        amt_col = attr_cte.c.amount_cents
        rq = (
            select(ak_col.label("kind"), func.coalesce(func.sum(amt_col), 0).label("rev"))
            .where(ak_col.is_not(None))
            .group_by(ak_col)
        )
        for r in (await s.execute(rq)).all():
            _bucket(r.kind)["revenue_cents"] = int(r.rev or 0)

        # ── LLM spend by purpose ───────────────────────────────────────
        gq = (
            select(
                GrokCall.purpose.label("kind"),
                func.count(GrokCall.id).label("calls"),
                func.coalesce(func.sum(GrokCall.tokens_in), 0).label("tin"),
                func.coalesce(func.sum(GrokCall.tokens_out), 0).label("tout"),
                func.coalesce(func.sum(GrokCall.cost_cents), 0).label("mc"),
            )
            .where(GrokCall.status == "done")
        )
        if account_ids is not None:
            gq = gq.where(GrokCall.account_id.in_(account_ids))
        if start:
            gq = gq.where(GrokCall.called_at >= start)
        if end:
            gq = gq.where(GrokCall.called_at <= end)
        gq = gq.group_by(GrokCall.purpose)
        for r in (await s.execute(gq)).all():
            b = _bucket(r.kind)
            b["llm_calls"] = int(r.calls or 0)
            b["tokens_in"] = int(r.tin or 0)
            b["tokens_out"] = int(r.tout or 0)
            b["cost_millicents"] = int(r.mc or 0)

    rows = [
        {**b, "cost_cents": round(b["cost_millicents"] / 100, 4)}
        for b in agg.values()
    ]
    # Highest earner first; ties broken by send volume.
    rows.sort(key=lambda r: (r["revenue_cents"], r["messages_sent"]), reverse=True)
    total_mc = sum(r["cost_millicents"] for r in rows)
    return {
        "rows": rows,
        "totals": {
            "messages_sent": sum(r["messages_sent"] for r in rows),
            "revenue_cents": sum(r["revenue_cents"] for r in rows),
            "llm_calls": sum(r["llm_calls"] for r in rows),
            "cost_millicents": total_mc,
            "cost_cents": round(total_mc / 100, 4),
        },
    }


# ── 3. Automation runs ──────────────────────────────────────────────

@router.get("/admin/stats/per-fan-data")
async def per_fan_data(
    account_id: str | None = Query(None),
    limit: int = Query(2000, ge=1, le=5000),
) -> dict[str, Any]:
    """Per-fan profile data — exactly what push_to_sheets exports to the Google
    Sheet, read from our DB so the team can check it in-app. One account at a time
    (the UI picks one); with no account_id, every account the principal owns.
    Owner-gated via clamp_account_filter."""
    from automations.push_to_sheets import _HEADER, build_fan_data

    account_ids = clamp_account_filter(account_id)
    rows: list[dict] = []
    for aid in (account_ids or []):
        rows.extend(await build_fan_data(aid, limit))
    # Spend-desc so the highest-value fans surface first.
    rows.sort(key=lambda r: r.get("total_spend") or 0, reverse=True)
    return {"rows": rows, "count": len(rows), "columns": list(_HEADER)}


@router.get("/admin/stats/automation-runs")
async def automation_runs(
    kind: str | None = Query(None),
    account_id: str | None = Query(None),
    limit: int = Query(50, ge=1, le=500),
) -> dict[str, Any]:
    """Most-recent automation runs first. `stats_json` is returned verbatim
    (TEXT, already JSON-serialized by the runner)."""
    allowed_ids = assert_principal()
    account_ids = clamp_account_filter(account_id)
    async with get_session() as s:
        q = select(AutomationRun)
        if kind:
            # Deliberately raw: the param filters rows displayed VERBATIM, so a
            # caller matching a legacy token sees exactly the rows carrying it.
            q = q.where(AutomationRun.kind == kind)
        if account_ids is not None:
            q = q.where(AutomationRun.account_id.in_(account_ids))
        denied_accts: set[str] = set()
        if allowed_ids is not None and account_ids is not None:
            for aid in account_ids:
                if not await _sls.can_access_org_scope(
                    aid, allowed_account_ids=allowed_ids, session=s,
                ):
                    denied_accts.add(str(aid))
            if denied_accts:
                q = q.where(
                    ~and_(
                        AutomationRun.account_id.in_(sorted(denied_accts)),
                        _sls.org_scoped_run_cond(),
                    )
                )
        q = q.order_by(AutomationRun.started_at.desc()).limit(limit)
        rows = (await s.execute(q)).scalars().all()

    import subscriber_roster as _sr
    return {
        "runs": [
            {
                "id": r.id,
                "account_id": r.account_id,
                "kind": r.kind,
                "started_at": r.started_at.isoformat() if r.started_at else None,
                "completed_at": r.completed_at.isoformat() if r.completed_at else None,
                "status": r.status,
                "stats_json": _sls.wire_safe_json_text(
                    r.stats_json, platform=_sr.account_platform(r.account_id),
                ),
                "error_text": r.error_text,
            }
            for r in rows
        ]
    }


# ── 4. Per-employee revenue ─────────────────────────────────────────

_UNATTRIBUTED_BUCKET = "Unattributed"


def _empty_employee_row(eid: int | None, display_name: str | None) -> dict[str, Any]:
    return {
        "employee_id": eid,
        "display_name": display_name,
        "messages_sent": 0,
        "ppv_conversions": 0,
        "revenue_cents": 0,
        "revenue_by_kind": {"ppv": 0, "tip": 0},
    }


@router.get("/admin/stats/per-employee")
async def per_employee(
    from_: str | None = Query(None, alias="from"),
    to: str | None = Query(None),
    by_account: bool = Query(False),
) -> dict[str, Any]:
    """Per-employee revenue rollup. Reads `_attributed_revenue_cte` (the
    parameterized `per_employee_revenue_with_attribution` definition, shared with
    /per-automation) so PPV-message, tip-message, and standalone-tip (7-day
    lookback) attribution share one definition.

    Numbers per employee:
      • messages_sent     — count of outbound messages this op wrote in window
      • ppv_conversions   — count of attributed-revenue PPV rows (message-linked
                            and, since view rev 0042, orphan PPVs)
      • revenue_cents     — SUM(amount_cents) across all view rows (ppv + tip)

    Special bucket: when the view emits `sent_by_employee_id IS NULL` (a
    standalone tip whose 7-day lookback found no outbound message, or — since
    view rev 0042 — an orphan PPV/custom sale with no message link and no
    manual assignment), those rows land in an "Unattributed" synthetic bucket
    so the revenue stays visible in the per-employee total.

    ``by_account=true`` adds a `per_account[]` breakdown per employee."""
    start = _parse_date(from_, field="from")
    end = _parse_date(to, field="to")
    # Clamp to the signed-in friend's accounts so per-employee rollups
    # don't mix in other friends' chatter activity.
    account_ids = clamp_account_filter(None)

    # ── Q1: messages_sent per employee (outbound only, matching per_model). ──
    mq = (
        select(
            Message.sent_by_employee_id.label("employee_id"),
            Message.account_id.label("account_id"),
            func.count().label("messages_sent"),
        )
        .where(Message.direction == "out", Message.sent_by_employee_id.is_not(None))
    )
    if account_ids is not None:
        mq = mq.where(Message.account_id.in_(account_ids))
    if start:
        mq = mq.where(Message.created_at >= start)
    if end:
        mq = mq.where(Message.created_at <= end)
    if by_account:
        mq = mq.group_by(Message.sent_by_employee_id, Message.account_id)
    else:
        mq = mq.group_by(Message.sent_by_employee_id)

    # ── Q2: combined revenue + ppv_conversions + revenue_by_kind in ONE pass ──
    attr_cte = _attributed_revenue_cte(account_ids, start, end)
    emp_col = attr_cte.c.sent_by_employee_id
    acct_col = attr_cte.c.account_id
    amt_col = attr_cte.c.amount_cents
    kind_col = attr_cte.c.kind

    rev_q = select(
        emp_col.label("employee_id"),
        acct_col.label("account_id"),
        func.coalesce(func.sum(amt_col), 0).label("revenue_cents"),
        func.coalesce(
            func.sum(case((kind_col.in_(_PPV_KINDS), 1), else_=0)), 0
        ).label("ppv_conversions"),
        func.coalesce(
            func.sum(case((kind_col.in_(_PPV_KINDS), amt_col), else_=0)), 0
        ).label("ppv_cents"),
        func.coalesce(
            func.sum(case((kind_col.in_(_TIP_KINDS), amt_col), else_=0)), 0
        ).label("tip_cents"),
    )
    rev_q = rev_q.group_by(emp_col, acct_col)

    # Each task opens its own AsyncSession: one AsyncSession is not safe for
    # concurrent execute() under gather (IllegalStateChangeError).
    async def _run(stmt: Any) -> list[Any]:
        async with get_session() as ss:
            return (await ss.execute(stmt)).all()

    # Deliberately unscoped label lookup: data isolation already happened via
    # clamp_account_filter on the account-scoped queries; scoping by user_id
    # turned co-owner/legacy employees into bare "Employee #N" labels.
    emp_lookup_q = select(Employee.id, Employee.display_name)
    if by_account:
        acct_lookup_q = select(Account.id, Account.nickname)
        if account_ids is not None:
            acct_lookup_q = acct_lookup_q.where(Account.id.in_(account_ids))
        msg_rows, rev_rows, emp_rows, acct_rows = await asyncio.gather(
            _run(mq), _run(rev_q), _run(emp_lookup_q), _run(acct_lookup_q),
        )
        account_labels: dict[str, str | None] = {aid: nick for aid, nick in acct_rows}
    else:
        msg_rows, rev_rows, emp_rows = await asyncio.gather(
            _run(mq), _run(rev_q), _run(emp_lookup_q),
        )
        account_labels = {}

    names: dict[int, str | None] = {eid: dname for eid, dname in emp_rows}

    # ── Merge ───────────────────────────────────────────────────────────
    # We key by (employee_id, account_id?) so by_account=True produces a
    # per_account[] list per employee. `None` employee_id is the
    # synthetic "Unattributed" bucket holding standalone-tip orphans.
    by_emp: dict[int | None, dict[str, Any]] = {}

    def _bucket(eid: int | None) -> dict[str, Any]:
        if eid in by_emp:
            return by_emp[eid]
        if eid is None:
            row = _empty_employee_row(None, _UNATTRIBUTED_BUCKET)
        else:
            row = _empty_employee_row(eid, names.get(eid))
        if by_account:
            row["per_account"] = {}
        by_emp[eid] = row
        return row

    def _acct_sub(emp_row: dict[str, Any], aid: str | None) -> dict[str, Any]:
        sub_map: dict[str | None, dict[str, Any]] = emp_row["per_account"]
        if aid in sub_map:
            return sub_map[aid]
        sub_map[aid] = {
            "account_id": aid,
            "account_nickname": account_labels.get(aid) if aid else None,
            "messages_sent": 0,
            "ppv_conversions": 0,
            "revenue_cents": 0,
            "revenue_by_kind": {"ppv": 0, "tip": 0},
        }
        return sub_map[aid]

    # Apply message counts. Messages with sent_by_employee_id IS NULL
    # don't appear here (mq filters them out) — those land in
    # /admin/stats/attribution-coverage, not the per-employee revenue
    # rollup. The Unattributed bucket exists only for orphan tip revenue.
    for r in msg_rows:
        eid = int(r.employee_id)
        emp_row = _bucket(eid)
        emp_row["messages_sent"] += int(r.messages_sent or 0)
        if by_account:
            aid = r.account_id
            sub = _acct_sub(emp_row, aid)
            sub["messages_sent"] += int(r.messages_sent or 0)

    for r in rev_rows:
        eid = int(r.employee_id) if r.employee_id is not None else None
        emp_row = _bucket(eid)
        ppv_conv = int(r.ppv_conversions or 0)
        rev_c = int(r.revenue_cents or 0)
        ppv_c = int(r.ppv_cents or 0)
        tip_c = int(r.tip_cents or 0)
        emp_row["ppv_conversions"] += ppv_conv
        emp_row["revenue_cents"] += rev_c
        emp_row["revenue_by_kind"]["ppv"] += ppv_c
        emp_row["revenue_by_kind"]["tip"] += tip_c
        if by_account:
            sub = _acct_sub(emp_row, r.account_id)
            sub["ppv_conversions"] += ppv_conv
            sub["revenue_cents"] += rev_c
            sub["revenue_by_kind"]["ppv"] += ppv_c
            sub["revenue_by_kind"]["tip"] += tip_c

    # Flatten per_account map → sorted list (highest revenue first).
    if by_account:
        for emp_row in by_emp.values():
            sub_map: dict[str | None, dict[str, Any]] = emp_row["per_account"]
            emp_row["per_account"] = sorted(
                sub_map.values(),
                key=lambda x: x["revenue_cents"],
                reverse=True,
            )

    out = sorted(by_emp.values(), key=lambda x: x["revenue_cents"], reverse=True)
    return {"employees": out}


# ── 5. Attribution coverage ─────────────────────────────────────────

def _coverage_pct(attributed: int, total: int) -> float:
    """Percentage with 1-decimal rounding. 0/0 returns 0.0 — the caller
    decides whether 'no traffic' should be surfaced differently."""
    if total <= 0:
        return 0.0
    return round((attributed / total) * 100.0, 1)


@router.get("/admin/stats/attribution-coverage")
async def attribution_coverage(
    from_: str | None = Query(None, alias="from"),
    to: str | None = Query(None),
    account_id: str | None = Query(None),
) -> dict[str, Any]:
    """% of outbound messages with `sent_by_employee_id` filled, per account.
    Window defaults to the last 7 days (UTC). Buckets, per §1.3 of the
    attribution plan:

      attributed_to_human       — employees.is_active = 1
      attributed_to_automation  — employees.display_name = 'Automation'
      unattributed_count        — messages.sent_by_employee_id IS NULL

    If migration 0011 (system Automation employee) hasn't run yet the
    automation bucket is forced to 0 and `automation_employee_present`
    is `false` — never crashes."""
    account_ids = clamp_account_filter(account_id)
    if from_:
        start = _parse_date(from_, field="from")
    else:
        start = datetime.utcnow() - timedelta(days=7)
    if to:
        end = _parse_date(to, field="to")
    else:
        end = datetime.utcnow()

    async with get_session() as s:
        # Tolerant fallback probe — done before the aggregate so we can
        # zero the automation bucket if the seed row is missing.
        auto_present_row = (await s.execute(
            select(Employee.id).where(Employee.display_name == "Automation").limit(1)
        )).first()
        automation_employee_present = auto_present_row is not None

        # LEFT JOIN messages → employees so we can bucket on employee
        # attributes (is_active, display_name) while still counting rows
        # whose sent_by_employee_id is NULL or points at a deleted employee.
        attributed_expr = case((Message.sent_by_employee_id.is_not(None), 1), else_=0)
        human_expr = case(
            (and_(Message.sent_by_employee_id.is_not(None), Employee.is_active == True), 1),  # noqa: E712
            else_=0,
        )
        automation_expr = case((Employee.display_name == "Automation", 1), else_=0)
        unattributed_expr = case((Message.sent_by_employee_id.is_(None), 1), else_=0)

        q = (
            select(
                Message.account_id.label("account_id"),
                func.count().label("outbound_total"),
                func.coalesce(func.sum(attributed_expr), 0).label("attributed_count"),
                func.coalesce(func.sum(human_expr), 0).label("attributed_to_human"),
                func.coalesce(func.sum(automation_expr), 0).label("attributed_to_automation"),
                func.coalesce(func.sum(unattributed_expr), 0).label("unattributed_count"),
            )
            .select_from(Message)
            .outerjoin(Employee, Message.sent_by_employee_id == Employee.id)
            .where(Message.direction == "out")
        )
        if start:
            q = q.where(Message.created_at >= start)
        if end:
            q = q.where(Message.created_at <= end)
        if account_ids is not None:
            q = q.where(Message.account_id.in_(account_ids))
        q = q.group_by(Message.account_id).order_by(Message.account_id)

        rows = (await s.execute(q)).all()

        # Resolve nicknames for the accounts that showed up. Separate
        # lookup keeps the aggregate query unchanged and lets accounts
        # without a row in `accounts` still render (display_name=None).
        acct_ids = [r.account_id for r in rows if r.account_id]
        nickname_by_id: dict[str, str | None] = {}
        if acct_ids:
            nick_rows = (await s.execute(
                select(Account.id, Account.nickname).where(Account.id.in_(acct_ids))
            )).all()
            nickname_by_id = {aid: nick for aid, nick in nick_rows}

    per_account = []
    totals_outbound = 0
    totals_attributed = 0
    for r in rows:
        outbound_total = int(r.outbound_total or 0)
        attributed_count = int(r.attributed_count or 0)
        attributed_to_human = int(r.attributed_to_human or 0)
        attributed_to_automation = (
            int(r.attributed_to_automation or 0) if automation_employee_present else 0
        )
        unattributed_count = int(r.unattributed_count or 0)
        per_account.append({
            "account_id": r.account_id,
            "display_name": nickname_by_id.get(r.account_id),
            "outbound_total": outbound_total,
            "attributed_count": attributed_count,
            "attributed_to_human": attributed_to_human,
            "attributed_to_automation": attributed_to_automation,
            "unattributed_count": unattributed_count,
            "coverage_pct": _coverage_pct(attributed_count, outbound_total),
        })
        totals_outbound += outbound_total
        totals_attributed += attributed_count

    return {
        "from": start.strftime("%Y-%m-%d") if start else None,
        "to": end.strftime("%Y-%m-%d") if end else None,
        "automation_employee_present": automation_employee_present,
        "per_account": per_account,
        "totals": {
            "outbound_total": totals_outbound,
            "coverage_pct": _coverage_pct(totals_attributed, totals_outbound),
        },
    }


@router.get("/admin/stats/attribution-coverage/recent")
async def attribution_coverage_recent(
    limit: int = Query(20, ge=1, le=200),
) -> dict[str, Any]:
    """Debugging hook for the coverage endpoint: most-recent outbound
    messages whose `sent_by_employee_id` is NULL. Used to identify which
    code paths are still leaking attribution when coverage_pct drops."""
    account_ids = clamp_account_filter(None)
    async with get_session() as s:
        q = (
            select(
                Message.account_id,
                Message.fan_id,
                Message.message_id,
                Message.created_at,
                Message.body,
                Message.media_count,
            )
            .where(Message.direction == "out", Message.sent_by_employee_id.is_(None))
            .order_by(Message.created_at.desc())
            .limit(limit)
        )
        if account_ids is not None:
            q = q.where(Message.account_id.in_(account_ids))
        rows = (await s.execute(q)).all()

    return {
        "messages": [
            {
                "account_id": r.account_id,
                "fan_id": int(r.fan_id) if r.fan_id is not None else None,
                "message_id": int(r.message_id) if r.message_id is not None else None,
                "created_at": r.created_at.isoformat() if r.created_at else None,
                "body": (r.body or "")[:80],
                "media_count": int(r.media_count or 0),
            }
            for r in rows
        ]
    }


# ── 6. Per-model KPIs ───────────────────────────────────────────────


def _kind_bucket(kind: str | None) -> str:
    """Collapse Phase F's rich kind vocabulary to the chip buckets the
    per-model card knows about. Without this, `ppv_message`/`ppv_post`/
    `tip_post`/etc. silently fall into `custom` because the response dict
    has no key for them — they go to `custom` in the chips and the PPV
    chip shows $0 even when there is real PPV revenue.

    Feed-post sales (`ppv_post`, `tip_post`) get their own `post` bucket so
    the card can show post revenue separately — these MUST be checked before
    the generic `ppv`/`tip` prefix rules below or they'd fold into those."""
    if not kind:
        return "custom"
    if kind in ("ppv_post", "tip_post"):
        return "post"
    if kind.startswith("ppv"):
        return "ppv"
    if kind.startswith("tip"):
        return "tip"
    if kind == "subscription":
        return "subscription"
    if kind == "rebill":
        return "rebill"
    return "custom"


def _safe_div(num: int, den: int) -> int | None:
    """Integer division returning None when the denominator is 0 — the UI
    distinguishes "no data" from a real zero (a model with no new subs has
    no LTV, not LTV=0)."""
    if den <= 0:
        return None
    return int(num // den)


@router.get("/admin/stats/per-model")
async def per_model(
    from_: str | None = Query(None, alias="from"),
    to: str | None = Query(None),
    account_id: str | None = Query(None),
) -> dict[str, Any]:
    """Per-OF-model KPIs for the stats dashboard. Returns one row per
    account in the window (defaults: last 30 days UTC), sorted by total
    revenue descending.

    Per-model fields:
      • account_id / display_name
      • revenue_by_kind   — {ppv, tip, subscription, rebill, custom}
      • total_revenue_cents
      • messages_sent / ppv_conversions
      • new_subs_count    — DISTINCT fan_id with kind='subscription' in window
      • active_subs_count — point-in-time snapshot via subscription_expires_at
                             (see top-level `active_subs_source`)
      • ltv_cents         — total / new_subs OR null
      • arpu_cents        — total / active OR null

    The sub-queries run one after another on a single read session (cheaper
    than opening a SQLite connection for each).

    Caveat: `fans.subscription_status` is currently never populated, so we
    fall back to `subscription_expires_at > CURRENT_TIMESTAMP`. If THAT
    column is also empty, `active_subs_count` and `arpu_cents` are null for
    every model and the top-level `active_subs_source` is "unavailable"."""
    account_ids = clamp_account_filter(account_id)
    if from_:
        start = _parse_date(from_, field="from")
    else:
        start = datetime.utcnow() - timedelta(days=30)
    if to:
        end = _parse_date(to, field="to")
    else:
        end = datetime.utcnow()

    # ── Build the five queries ─────────────────────────────────────────
    # Q1: revenue by (account, kind) from raw transactions in window.
    # This intentionally does NOT go through the view — the view drops
    # subscription/rebill/custom kinds, and we need those for the
    # per-model rollup.
    # Counts both cleared and pending — see _TRACKED_STATUSES. Pending
    # is still surfaced separately as pending_by_kind (subset, not
    # additional) so the UI can flag what's not yet bank-cleared.
    # `net_cents` rides along with gross so the creators table can reconcile
    # against a Net-basis KPI card. Purely ADDITIVE: it adds top-level keys and
    # moves no money between the existing `revenue_by_kind` buckets — that dict
    # is a closed 6-key TypeScript interface (app/hooks/useStats.ts) consumed by
    # PerModelKpiGrid / PerEmployeeTable / CompetitorReports, and adding a key to
    # IT would silently reroute revenue into a bucket those surfaces never render.
    revenue_q = select(
        Transaction.account_id.label("account_id"),
        Transaction.kind.label("kind"),
        func.coalesce(func.sum(Transaction.amount_cents), 0).label("amount_cents"),
        func.coalesce(func.sum(Transaction.net_cents), 0).label("net_cents"),
        func.coalesce(
            func.sum(case((Transaction.net_cents.is_(None), 1), else_=0)), 0
        ).label("net_missing"),
        # row_count of PPV kinds = ppv_conversions: equals the old view count
        # because view rev 0042 emits every tracked PPV tx exactly once.
        func.count().label("row_count"),
        # CASE keeps the DISTINCT set to subscription rows; read only for that kind.
        func.count(
            func.distinct(case((Transaction.kind == "subscription", Transaction.fan_id)))
        ).label("new_subs"),
    ).where(
        Transaction.occurred_at >= start,
        Transaction.occurred_at <= end,
        Transaction.status.in_(_TRACKED_STATUSES),
    )
    if account_ids is not None:
        revenue_q = revenue_q.where(Transaction.account_id.in_(account_ids))
    revenue_q = revenue_q.group_by(Transaction.account_id, Transaction.kind)

    # Q6: pending revenue — subset of tracked revenue still awaiting payout
    # clearance (status='pending' only; chargebacks/refunds/failed are money
    # leaving, never pending earnings). Also enables equality seek on
    # ix_tx_status_occurred.
    pending_q = select(
        Transaction.account_id.label("account_id"),
        Transaction.kind.label("kind"),
        func.coalesce(func.sum(Transaction.amount_cents), 0).label("pending_cents"),
        Transaction.occurred_at.label("occurred_at"),
        Transaction.payout_pending_days.label("payout_pending_days"),
    ).where(
        Transaction.occurred_at >= start,
        Transaction.occurred_at <= end,
        Transaction.status == "pending",
    )
    if account_ids is not None:
        pending_q = pending_q.where(Transaction.account_id.in_(account_ids))
    pending_q = pending_q.group_by(
        Transaction.account_id,
        Transaction.kind,
        Transaction.occurred_at,
        Transaction.payout_pending_days,
    )

    # Q3: active subs snapshot — best available signal.
    # Per DA: `subscription_status` is never written. Use the fallback
    # path on `subscription_expires_at` unconditionally; the response
    # surfaces which source produced the count (or marks it
    # unavailable if expires_at is also empty).
    active_subs_q = select(
        Fan.account_id.label("account_id"),
        func.count().label("active_subs"),
    ).where(
        Fan.subscription_expires_at.is_not(None),
        Fan.subscription_expires_at > func.current_timestamp(),
    )
    if account_ids is not None:
        active_subs_q = active_subs_q.where(Fan.account_id.in_(account_ids))
    active_subs_q = active_subs_q.group_by(Fan.account_id)

    # Q3b: transactions-based active-subs fallback. When
    # fans.subscription_expires_at is empty for every fan (most installs
    # today), derive "active" as DISTINCT fan_id with a cleared
    # subscription / rebill within 31 days of `end` — the period a
    # standard monthly OF sub covers. Multi-month subscribers leak out
    # of this window, so the count slightly under-reports yearly
    # subscribers. Acceptable until the WS pump populates expires_at
    # directly.
    tx_active_subs_q = select(
        Transaction.account_id.label("account_id"),
        func.count(func.distinct(Transaction.fan_id)).label("active_subs"),
    ).where(
        Transaction.kind.in_(("subscription", "rebill")),
        Transaction.status.in_(_TRACKED_STATUSES),
        Transaction.fan_id.is_not(None),
        Transaction.occurred_at >= end - timedelta(days=31),
        Transaction.occurred_at <= end,
    )
    if account_ids is not None:
        tx_active_subs_q = tx_active_subs_q.where(Transaction.account_id.in_(account_ids))
    tx_active_subs_q = tx_active_subs_q.group_by(Transaction.account_id)

    # Q4: messages_sent + ppv_conversions per account.
    messages_q = select(
        Message.account_id.label("account_id"),
        func.count().label("messages_sent"),
    ).where(
        Message.direction == "out",
        Message.sent_by_employee_id.is_not(None),
        Message.created_at >= start,
        Message.created_at <= end,
    )
    if account_ids is not None:
        messages_q = messages_q.where(Message.account_id.in_(account_ids))
    messages_q = messages_q.group_by(Message.account_id)

    # Reuse one read session across the indexed sub-queries: opening 6
    # NullPool SQLite connections via asyncio.gather costs more in thread
    # spawn + PRAGMA handshakes than executing these sub-millisecond reads
    # sequentially on a single connection.
    acct_q = select(Account.id, Account.nickname)
    if account_ids is not None:
        acct_q = acct_q.where(Account.id.in_(account_ids))

    async with get_session() as s:
        r_rev = (await s.execute(revenue_q)).all()
        r_act = (await s.execute(active_subs_q)).all()
        r_msg = (await s.execute(messages_q)).all()
        try:
            r_pending = (await s.execute(pending_q)).all()
        except Exception:
            log.warning("per-model pending_q failed; reporting 0 pending", exc_info=True)
            r_pending = []
        expires_at_signal = any(int(r.active_subs or 0) > 0 for r in r_act)
        r_act_tx = [] if expires_at_signal else (await s.execute(tx_active_subs_q)).all()
        acct_rows = (await s.execute(acct_q)).all()

    # Pick the best active-subs source. Preferred path is
    # Fan.subscription_expires_at (a real expiry); fallback is the
    # 31-day transactions heuristic (Q3b); if neither has any signal we
    # mark the column unavailable so the UI renders "—" instead of a
    # misleading 0.
    tx_signal = any(int(r.active_subs or 0) > 0 for r in r_act_tx)
    if expires_at_signal:
        active_subs_source: str = "subscription_expires_at"
    elif tx_signal:
        active_subs_source = "transactions_31d"
        r_act = r_act_tx
    else:
        active_subs_source = "unavailable"

    # ── Pivot rows by account_id ───────────────────────────────────────
    by_acct: dict[str, dict[str, Any]] = {}

    def _ensure(aid: str) -> dict[str, Any]:
        if aid in by_acct:
            return by_acct[aid]
        row: dict[str, Any] = {
            "account_id": aid,
            "display_name": None,
            "revenue_by_kind": {
                "ppv": 0,
                "post": 0,
                "tip": 0,
                "subscription": 0,
                "rebill": 0,
                "custom": 0,
            },
            "pending_by_kind": {
                "ppv": 0,
                "post": 0,
                "tip": 0,
                "subscription": 0,
                "rebill": 0,
                "custom": 0,
            },
            "total_revenue_cents": 0,
            # OF's own post-fee figure, summed from transactions.net_cents.
            # `net_missing_count` > 0 means some rows have no net yet (a
            # WS-pumped sale the ledger has not backfilled) — the UI must
            # disclose that rather than treat the sum as complete.
            "total_net_revenue_cents": 0,
            "net_missing_count": 0,
            "messages_sent": 0,
            "ppv_conversions": 0,
            "new_subs_count": 0,
            "active_subs_count": None if active_subs_source == "unavailable" else 0,
            "ltv_cents": None,
            "arpu_cents": None,
            "pending_revenue_cents": 0,
            "pending_clears_by": None,
        }
        by_acct[aid] = row
        return row

    # Seed with every known account so models with zero traffic still show.
    nickname_by_id: dict[str, str | None] = {aid: nick for aid, nick in acct_rows}
    for aid in nickname_by_id:
        row = _ensure(aid)
        row["display_name"] = nickname_by_id[aid]

    for r in r_rev:
        row = _ensure(r.account_id)
        bucket = _kind_bucket(r.kind)
        amount = int(r.amount_cents or 0)
        row["revenue_by_kind"][bucket] += amount
        row["total_revenue_cents"] += amount
        row["total_net_revenue_cents"] += int(r.net_cents or 0)
        row["net_missing_count"] += int(r.net_missing or 0)
        if r.kind in _PPV_KINDS:
            row["ppv_conversions"] += int(r.row_count or 0)
        if r.kind == "subscription":
            row["new_subs_count"] = int(r.new_subs or 0)

    if active_subs_source != "unavailable":
        for r in r_act:
            row = _ensure(r.account_id)
            row["active_subs_count"] = int(r.active_subs or 0)

    for r in r_msg:
        row = _ensure(r.account_id)
        row["messages_sent"] = int(r.messages_sent or 0)

    # Merge pending revenue + project max clearance date per account.
    # SQLite datetime() needs a literal modifier so we compute the
    # projected clearance in Python: occurred_at + payout_pending_days
    # (default to 0 days if the column is NULL).
    pending_clears: dict[str, datetime] = {}
    for r in r_pending:
        row = _ensure(r.account_id)
        cents = int(r.pending_cents or 0)
        row["pending_revenue_cents"] += cents
        row["pending_by_kind"][_kind_bucket(r.kind)] += cents
        if r.occurred_at is not None:
            days = int(r.payout_pending_days or 0)
            projected = r.occurred_at + timedelta(days=days)
            cur = pending_clears.get(r.account_id)
            if cur is None or projected > cur:
                pending_clears[r.account_id] = projected
    for aid, dt in pending_clears.items():
        by_acct[aid]["pending_clears_by"] = dt.date().isoformat()

    for row in by_acct.values():
        row["ltv_cents"] = _safe_div(row["total_revenue_cents"], row["new_subs_count"])
        active = row["active_subs_count"]
        row["arpu_cents"] = (
            _safe_div(row["total_revenue_cents"], active)
            if isinstance(active, int) else None
        )

    per_model_rows = sorted(
        by_acct.values(),
        key=lambda x: x["total_revenue_cents"],
        reverse=True,
    )

    return {
        "from": start.strftime("%Y-%m-%d"),
        "to": end.strftime("%Y-%m-%d"),
        "active_subs_source": active_subs_source,
        "per_model": per_model_rows,
    }


# ── 7. Attribution orphans (debug) ──────────────────────────────────


@router.get("/admin/stats/attribution-orphans")
async def attribution_orphans(
    limit: int = Query(50, ge=1, le=500),
    account_id: str | None = Query(None),
) -> dict[str, Any]:
    """Most recent tip transactions whose attribution came back NULL —
    i.e., the view's standalone-tip branch couldn't find an outbound
    message within the 7-day lookback (or no message_id at all and no
    recent outbound). Surfaces data-quality issues; if this list grows,
    we likely want to extend the window or look at why outbound writes
    aren't getting a `sent_by_employee_id`."""
    account_ids = clamp_account_filter(account_id)
    async with get_session() as s:
        q = (
            select(
                Transaction.id,
                Transaction.account_id,
                Transaction.fan_id,
                Transaction.amount_cents,
                Transaction.occurred_at,
                Transaction.message_id,
            )
            .where(Transaction.kind.in_(("tip", "tip_post", "tip_stream")))
        )
        # The view emits NULL for two cases:
        #   (a) tip with message_id = NULL, no outbound in 7 days
        #   (b) tip with message_id pointing at a row whose
        #       sent_by_employee_id IS NULL
        # Case (a) is the typical orphan; we surface it directly. Case (b)
        # would already show up in /attribution-coverage. We keep things
        # focused on (a) so the dashboard's "data quality" drawer points
        # at the actionable failure (a tip with no chatter signal at all).
        q = q.where(Transaction.message_id.is_(None))
        if account_ids is not None:
            q = q.where(Transaction.account_id.in_(account_ids))
        q = q.order_by(Transaction.occurred_at.desc()).limit(limit)
        tx_rows = (await s.execute(q)).all()

    return {
        "tips": [
            {
                "transaction_id": int(r.id),
                "account_id": r.account_id,
                "fan_id": int(r.fan_id) if r.fan_id is not None else None,
                "amount_cents": int(r.amount_cents or 0),
                "occurred_at": r.occurred_at.isoformat() if r.occurred_at else None,
                "message_id": int(r.message_id) if r.message_id is not None else None,
            }
            for r in tx_rows
        ]
    }
