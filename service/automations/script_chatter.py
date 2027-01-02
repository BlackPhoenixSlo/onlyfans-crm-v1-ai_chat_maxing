"""Sibling script-driven chatter + seller (`@register("script_chatter")`).

Wave 1 core engine (P1–P5 & P7–P9) on top of Wave 0 isolation, WS+ledger
reconciliation (`_script_reconcile.py`), token-owned FanLease, turn-level effect
reservations, and decision journal. Leaves `ai_chatter.py` untouched.
"""
from __future__ import annotations

import asyncio
import html as _html
import json
import logging
import math
import time
from collections.abc import Mapping
from dataclasses import dataclass, replace
from datetime import datetime, timedelta
from functools import partial
from typing import Any

from sqlalchemy import and_, func as sa_func, or_, select, update

import _ppv_reconcile
import audience_include
import automation_executor as ax
import llm_client
import ownership
from attribution import write_outbound_attribution
from automation_registry import register
from db.engine import get_session
from db.models import (
    AccountAiConfig,
    Blacklist,
    CatalogItem,
    CatalogScript,
    ContentOffer,
    Fan,
    FunnelState,
    GrokCall,
    MassRun,
    Message,
    MessageMedia,
    ScheduledJob,
    ScriptDecisionJournal,
    ScriptEffectReservation,
    ScriptFanState,
    SkipList,
    VaultItem,
    VaultSend,
)
from tip_ledger import TIP_LEDGER_PREFIX
from . import (
    _effect_reservations as _er,
    _language,
    _quotes,
    _reply_owner,
    _script_autobuild as _autobuild,
    _script_catalog as _cat,
    _script_fsm as _fsm,
    _script_jev as _sjev,
    _script_monitor as _mon,
    _script_reconcile as _rec,
    _script_tips as _tips,
    _script_wave2 as _w2,
    _script_writer as _writer,
    _wordfilter,
    unsend_messages,
)
from ._common import (
    OPERATOR_STOP_REASONS,
    TURN_NEUTRAL_KINDS,
    _REACTION_TAG,
    bool_knob,
    coerce_ids,
    hold_with_typing,
    is_media_rejected_error,
    is_unreachable_fan_error,
    load_hard_skip_ids,
    load_in_resolution_fan_ids,
    load_typing_indicator,
    load_typing_wpm,
    load_voice_blocks,
    norm_text,
    should_skip_muted_creator,
    skip_unreachable_fan,
    typing_delay_seconds,
)
from ._funnel_routing import strip_html
from ._script_autobuild import load_plan_media_facts as _load_plan_media_facts
from .names import resolve_fan_name
from .tip_reward_config import image_describe_flags

log = logging.getLogger("of-relay.automation.script_chatter")

ENGINE_KIND = _rec.ENGINE_KIND
ENGINE_VERSION = _rec.ENGINE_VERSION
BONUS_AUTOMATION_KIND = "script_chatter_bonus"
_REPLY_COOLDOWN_S = 10
_FAN_CONCURRENCY = 4
_RESERVATION_HOLD_MAX_RETRIES = 20
_RESERVATION_HOLD_RETRY_S = 20
_P1_BUSY_MAX_RETRIES = 15
_P1_BUSY_RETRY_S = 20
_P15_BONUS_BUSY_MAX_RETRIES = 20
_P15_BONUS_BUSY_RETRY_S = 20
_P15_BONUS_MAX_ATTEMPTS = _rec.P15_BONUS_MAX_ATTEMPTS
_P15_INVITE_BUSY_MAX_RETRIES = 10
_P15_INVITE_BUSY_RETRY_S = 30
_HYPE_BUSY_RETRY_S = 20
_MAX_PREWIRE_ATTEMPTS = 2
_MAX_CANCELLED_ATTEMPTS = 4
_CLOSED_FALLBACK_MAX_CANDIDATES = 5
# Synthetic ledger tip IDs live strictly in [6e15, 7e15) with is_tip=True
# (Fansly IDs are ~9.5e17 and must NOT be confused with synthetic tips).
_TIP_MSG_ID_LO = 6_000_000_000_000_000
_TIP_MSG_ID_HI = 7_000_000_000_000_000
_WELCOME_KINDS = frozenset({"welcome", "send_welcome"})
_SIBLING_HOLD_ACTIONS = ("tip_reward", "repair", "image_pipeline")


# ── Single shared turn-state & thread normalization helpers ──────────────────


@dataclass(frozen=True)
class NormMsg:
    message_id: int
    direction: str
    body: str
    raw_body: str
    created_at: datetime | None
    automation_kind: str | None
    mass_run_id: int | None
    sent_by_employee_id: int | None
    is_tip: bool
    media_count: int
    image_desc: str
    raw_json: str | None
    is_synthetic_tip: bool
    is_app_blast: bool = False


def _clean_body(body: str | None) -> str:
    if not body:
        return ""
    return norm_text(_html.unescape(strip_html(str(body)))).strip()


def _is_synthetic_tip_row(m: Message) -> bool:
    mid = int(m.message_id)
    if _TIP_MSG_ID_LO <= mid < _TIP_MSG_ID_HI and bool(m.is_tip):
        return True
    raw = (m.body or "").strip()
    if raw.lower().startswith(TIP_LEDGER_PREFIX.lower()):
        return True
    if bool(m.is_tip) and not _clean_body(raw):
        return True
    return False


def _is_human_outbound(m: Message | NormMsg) -> bool:
    """Any 1:1 outbound with no automation_kind and no mass_run_id (covers BOTH
    named chatters and direct OF web/app replies where sent_by_employee_id is NULL)."""
    return (
        m.direction == "out"
        and m.automation_kind is None
        and m.mass_run_id is None
        and not getattr(m, "is_app_blast", False)
    )


def _row_answers_him(m: Message | NormMsg, *, allow_welcome: bool = False) -> bool:
    """True when an outbound row closes the fan's turn (excludes TURN_NEUTRAL_KINDS,
    mass broadcasts, and welcome bubbles on turn-handoff)."""
    if m.direction != "out":
        return False
    if m.mass_run_id is not None or getattr(m, "is_app_blast", False):
        return False
    ak = m.automation_kind
    if ak in TURN_NEUTRAL_KINDS:
        return False
    if allow_welcome and ak in _WELCOME_KINDS:
        return False
    return True


_APP_BLAST_NEAR = timedelta(hours=24)


async def _app_blast_ids(account_id: str, rows: list[Message]) -> frozenset[int]:
    """Message ids in `rows` that are copies of a blast sent from the OF app: no tag,
    no sender, and around that time the same text reached `_BROADCAST_MIN_FANS` fans."""
    from .ai_chatter import _BROADCAST_MIN_FANS, _broadcast_key

    memo: dict[str, str] = {}
    cand = [
        m for m in rows
        if _is_human_outbound(m) and m.sent_by_employee_id is None
        and m.created_at is not None and _broadcast_key(m.body, memo)
    ]
    if not cand:
        return frozenset()
    spans: list[list[datetime]] = []
    for at in sorted(m.created_at for m in cand):
        if spans and at - _APP_BLAST_NEAR <= spans[-1][1]:
            spans[-1][1] = at + _APP_BLAST_NEAR
        else:
            spans.append([at - _APP_BLAST_NEAR, at + _APP_BLAST_NEAR])
    async with get_session() as s:
        sent = (await s.execute(
            select(Message.fan_id, Message.created_at, Message.body).where(
                Message.account_id == str(account_id),
                Message.direction == "out",
                Message.mass_run_id.is_(None),
                Message.automation_kind.is_(None),
                Message.sent_by_employee_id.is_(None),
                or_(*(Message.created_at.between(lo, hi) for lo, hi in spans)),
            )
        )).all()
    by_key: dict[str, list[tuple[int, datetime]]] = {}
    for fan_id, at, body in sent:
        by_key.setdefault(_broadcast_key(body, memo), []).append((int(fan_id), at))
    return frozenset(
        int(m.message_id) for m in cand
        if len({
            f for f, at in by_key.get(_broadcast_key(m.body, memo), ())
            if abs(at - m.created_at) <= _APP_BLAST_NEAR
        }) >= _BROADCAST_MIN_FANS
    )


async def _thread_blast_ids(
    account_id: str, rows: list[Message], *, human_since: datetime, burst_since: datetime,
) -> set[int]:
    """`_app_blast_ids`, asked only about rows a reply decision reads. `rows` newest first.
    Every row from `human_since` on counts (did a human step in?). From `burst_since` on
    only the walk back from his message, which ends at the first row that answers him."""
    asked = [m for m in rows if m.created_at is not None and m.created_at >= human_since]
    ids = set(await _app_blast_ids(account_id, asked))
    for m in rows:
        if m.created_at is None or m.created_at < burst_since:
            break
        if m.created_at < human_since:
            ids |= await _app_blast_ids(account_id, [m])
        if _row_answers_him(m, allow_welcome=True) and int(m.message_id) not in ids:
            break
    return ids


def _is_after_cursor(
    m_at: datetime | None,
    m_id: int,
    cursor_at: datetime | None,
    cursor_id: int | None,
) -> bool:
    """Strict chronological `(created_at, message_id)` comparison. Equal-second
    timestamps break ties strictly by `m_id > cursor_id` (NEVER `!=`)."""
    if cursor_id is not None and int(m_id) == int(cursor_id):
        return False
    if cursor_at is not None and m_at is not None:
        if m_at > cursor_at:
            return True
        if m_at < cursor_at:
            return False
        return cursor_id is None or int(m_id) > int(cursor_id)
    if cursor_id is None:
        return True
    return int(m_id) > int(cursor_id)


async def _hard_excluded_fans(
    account_id: str, fan_ids: set[int], now: datetime
) -> set[int]:
    """True hard stops ONLY (Blacklist, hard SkipList incl. ladder_stop + unreachable,
    muted creator, bot flag, active make_right repair, active mass funnel).
    Deliberately excludes `automation_paused_until` (self-cooldown)."""
    if not fan_ids:
        return set()
    aid = str(account_id)
    fids = [int(f) for f in fan_ids]
    excl: set[int] = set(await load_hard_skip_ids(aid))
    excl |= await load_in_resolution_fan_ids(aid)
    async with get_session() as s:
        excl |= {
            int(x) for x in (await s.execute(
                select(SkipList.fan_id).where(
                    SkipList.account_id == aid,
                    SkipList.fan_id.in_(fids),
                    SkipList.reason == "unreachable",
                )
            )).scalars().all()
        }
        excl |= {
            int(x) for x in (await s.execute(
                select(Blacklist.fan_id).where(Blacklist.fan_id.in_(fids))
            )).scalars().all()
        }
        fans = (await s.execute(
            select(Fan).where(Fan.account_id == aid, Fan.fan_id.in_(fids))
        )).scalars().all()
        for f in fans:
            if should_skip_muted_creator(f) or bool(getattr(f, "is_bot", False)):
                excl.add(int(f.fan_id))
        excl |= {
            int(x) for x in (await s.execute(
                select(FunnelState.fan_id)
                .join(MassRun, MassRun.id == FunnelState.mass_run_id)
                .where(
                    MassRun.account_id == aid,
                    FunnelState.fan_id.in_(fids),
                    FunnelState.status.in_(("pending", "active")),
                )
            )).scalars().all()
        }
    return excl & fan_ids


async def _p15_bonus_blocked(account_id: str, fan_id: int) -> bool:
    """True ONLY when a paid Mystery Box bonus must not go out by itself: the fan is
    undeliverable (`SkipList(reason='unreachable')`, `Blacklist`, `is_bot`) or a human
    or OF stopped him (`OPERATOR_STOP_REASONS`). The debt stays visible for a human.
    Deliberately excludes temporary states (active `make_right` repair, active
    mass funnel, `ladder_stop`) so paid obligations are NEVER permanently
    cancelled by a transient lock."""
    aid, fid = str(account_id), int(fan_id)
    async with get_session() as s:
        if (await s.execute(
            select(SkipList.fan_id).where(
                SkipList.account_id == aid,
                SkipList.fan_id == fid,
                SkipList.reason.in_(("unreachable", *OPERATOR_STOP_REASONS)),
            ).limit(1)
        )).scalar_one_or_none() is not None:
            return True
        if (await s.execute(
            select(Blacklist.fan_id).where(Blacklist.fan_id == fid).limit(1)
        )).scalar_one_or_none() is not None:
            return True
        f_row = await s.get(Fan, (aid, fid))
        if f_row is not None and bool(getattr(f_row, "is_bot", False)):
            return True
    return False


async def _gather_inbound_candidates_page(
    account_id: str,
    *,
    only_fan_ids: set[int] | None,
    turn_handoff_ids: set[int],
    limit: int = 100,
    exclude_fan_ids: set[int] | None = None,
) -> tuple[list[int], list[int]]:
    """Apply the turn gate, cursor consumption, pause check, and settled-turn
    exclusion in SQL BEFORE `LIMIT` so paused, held, suppressed, or control-arm
    fans NEVER starve older waiting fans.

    Returns `(eligible_fids, raw_sql_scanned_fids)` so pagination excludes every
    SQL-scanned fan even when Python filters out a bare HTML tip row."""
    from sqlalchemy import String, cast
    from db.models import ScriptEffectReservation as _SER
    from .ai_chatter import _BROADCAST_MIN_FANS

    aid = str(account_id)
    now_dt = datetime.utcnow()
    neutral_list = sorted(TURN_NEUTRAL_KINDS)
    welcome_list = sorted(_WELCOME_KINDS)

    async with get_session() as s:
        if only_fan_ids is not None:
            if not only_fan_ids:
                return [], []
            target_fids = sorted(int(x) for x in only_fan_ids)
        else:
            cutoff = now_dt - timedelta(hours=48)
            is_real_in = and_(
                Message.direction == "in",
                ~and_(
                    Message.message_id >= _TIP_MSG_ID_LO,
                    Message.message_id < _TIP_MSG_ID_HI,
                    Message.is_tip.is_(True),
                ),
                or_(Message.body.is_(None), Message.body.notlike(f"{TIP_LEDGER_PREFIX}%")),
                or_(Message.is_tip.is_(False), Message.is_tip.is_(None), Message.body != ""),
            )
            # Only a prefilter on the raw text; `_app_blast_ids` decides below.
            app_blast_bodies = (
                select(Message.body)
                .where(
                    Message.account_id == aid,
                    Message.direction == "out",
                    Message.mass_run_id.is_(None),
                    Message.automation_kind.is_(None),
                    Message.sent_by_employee_id.is_(None),
                    Message.created_at >= cutoff,
                    Message.body != "",
                )
                .group_by(Message.body)
                .having(sa_func.count(Message.fan_id.distinct()) >= _BROADCAST_MIN_FANS)
            )
            is_answering_out = and_(
                Message.direction == "out",
                Message.mass_run_id.is_(None),
                or_(
                    and_(
                        Message.automation_kind.is_(None),
                        or_(
                            Message.sent_by_employee_id.is_not(None),
                            Message.body.not_in(app_blast_bodies),
                        ),
                    ),
                    Message.automation_kind.not_in(neutral_list),
                ),
            )
            rn = sa_func.row_number().over(
                partition_by=Message.fan_id,
                order_by=[Message.created_at.desc(), Message.message_id.desc()],
            ).label("rn")
            ranked = (
                select(
                    Message.fan_id.label("fan_id"),
                    Message.message_id.label("message_id"),
                    Message.direction.label("direction"),
                    Message.automation_kind.label("automation_kind"),
                    Message.created_at.label("created_at"),
                    rn,
                )
                .where(
                    Message.account_id == aid,
                    or_(Message.is_unsent.is_(False), Message.is_unsent.is_(None)),
                    Message.created_at >= cutoff,
                    or_(is_real_in, is_answering_out),
                )
                .subquery()
            )
            waiting_cond = ranked.c.direction == "in"
            if turn_handoff_ids:
                waiting_cond = or_(
                    waiting_cond,
                    and_(
                        ranked.c.fan_id.in_(sorted(turn_handoff_ids)),
                        ranked.c.automation_kind.in_(welcome_list),
                    ),
                )
            settled_turn_ex = (
                select(_SER.id)
                .where(
                    _SER.account_id == aid,
                    _SER.fan_id == ranked.c.fan_id,
                    _SER.engine == ENGINE_KIND,
                    _SER.action == "inbound_turn",
                    _SER.source_event == ("in:" + cast(ranked.c.message_id, String)),
                    _SER.status.in_(("sent", "confirmed", "suppressed")),
                )
                .exists()
            )
            q_cand = (
                select(ranked.c.fan_id)
                .outerjoin(
                    ScriptFanState,
                    and_(
                        ScriptFanState.account_id == aid,
                        ScriptFanState.fan_id == ranked.c.fan_id,
                    ),
                )
                .outerjoin(
                    Fan,
                    and_(
                        Fan.account_id == aid,
                        Fan.fan_id == ranked.c.fan_id,
                    ),
                )
                .where(
                    ranked.c.rn == 1,
                    waiting_cond,
                    or_(
                        Fan.automation_paused_until.is_(None),
                        Fan.automation_paused_until <= now_dt,
                    ),
                    or_(
                        ScriptFanState.last_in_id.is_(None),
                        ranked.c.message_id > ScriptFanState.last_in_id,
                        ranked.c.direction == "out",
                    ),
                    ~and_(ranked.c.direction == "in", settled_turn_ex),
                )
            )
            if exclude_fan_ids:
                q_cand = q_cand.where(ranked.c.fan_id.not_in(sorted(exclude_fan_ids)))
            rows = (await s.execute(
                q_cand.order_by(ranked.c.created_at.desc()).limit(limit)
            )).scalars().all()
            target_fids = [int(x) for x in rows]

        if not target_fids:
            return [], []

        # Confirm exact turn state on the newest 12 rows of the filtered fans
        rn2 = sa_func.row_number().over(
            partition_by=Message.fan_id,
            order_by=[Message.created_at.desc(), Message.message_id.desc()],
        ).label("rn")
        sub2 = (
            select(Message, rn2)
            .where(
                Message.account_id == aid,
                Message.fan_id.in_(target_fids),
                or_(Message.is_unsent.is_(False), Message.is_unsent.is_(None)),
            )
            .subquery()
        )
        recent_rows = (await s.execute(
            select(Message)
            .join(
                sub2,
                and_(
                    Message.account_id == sub2.c.account_id,
                    Message.fan_id == sub2.c.fan_id,
                    Message.message_id == sub2.c.message_id,
                ),
            )
            .where(sub2.c.rn <= 12)
            .order_by(Message.fan_id.asc(), Message.created_at.desc(), Message.message_id.desc())
        )).scalars().all()
        s.expunge_all()

    by_fan: dict[int, list[Message]] = {}
    for m in recent_rows:
        by_fan.setdefault(int(m.fan_id), []).append(m)

    # Only rows newer than his last real message can answer him.
    on_top: list[Message] = []
    for msgs in by_fan.values():
        for m in msgs:
            if m.direction == "in" and not _is_synthetic_tip_row(m):
                break
            on_top.append(m)
    blast_ids = await _app_blast_ids(aid, on_top)

    eligible: list[int] = []
    for fid in target_fids:
        msgs = by_fan.get(fid)
        if not msgs:
            continue
        allow_welcome = fid in turn_handoff_ids
        for m in msgs:
            if m.direction == "in":
                if _is_synthetic_tip_row(m):
                    continue
                eligible.append(fid)
                break
            if int(m.message_id) in blast_ids:
                continue
            if _row_answers_him(m, allow_welcome=allow_welcome):
                break
    return eligible, target_fids


async def _gather_inbound_candidates(
    account_id: str,
    *,
    only_fan_ids: set[int] | None,
    turn_handoff_ids: set[int],
    limit: int = 100,
    exclude_fan_ids: set[int] | None = None,
) -> list[int]:
    """Compatibility wrapper returning waiting fan IDs for a single page."""
    eligible, _scanned = await _gather_inbound_candidates_page(
        account_id,
        only_fan_ids=only_fan_ids,
        turn_handoff_ids=turn_handoff_ids,
        limit=limit,
        exclude_fan_ids=exclude_fan_ids,
    )
    return eligible


async def _load_normalized_thread(
    account_id: str, fan_id: int, *, limit: int = 20,
    human_since: datetime = datetime.max, burst_since: datetime = datetime.max,
) -> list[NormMsg]:
    """Load newest-last non-unsent messages with HTML stripped once. `is_app_blast` is
    only filled in for the rows `_thread_blast_ids` asks about."""
    async with get_session() as s:
        rows = (await s.execute(
            select(Message).where(
                Message.account_id == str(account_id),
                Message.fan_id == int(fan_id),
                or_(Message.is_unsent.is_(False), Message.is_unsent.is_(None)),
            ).order_by(Message.created_at.desc(), Message.message_id.desc()).limit(limit)
        )).scalars().all()
        s.expunge_all()
    blast_ids = await _thread_blast_ids(account_id, rows, human_since=human_since, burst_since=burst_since)

    out: list[NormMsg] = []
    for m in reversed(rows):
        clean = _clean_body(m.body)
        if m.direction == "out" and m.automation_kind in TURN_NEUTRAL_KINDS:
            tag = _REACTION_TAG[m.automation_kind]
            clean = f"{clean} {tag}" if clean else tag
        out.append(NormMsg(
            message_id=int(m.message_id),
            direction=str(m.direction),
            body=clean,
            raw_body=str(m.body or ""),
            created_at=m.created_at,
            automation_kind=m.automation_kind,
            mass_run_id=m.mass_run_id,
            sent_by_employee_id=m.sent_by_employee_id,
            is_tip=bool(m.is_tip),
            media_count=int(m.media_count or 0),
            image_desc=(getattr(m, "image_desc", None) or "").strip(),
            raw_json=m.raw_json,
            is_synthetic_tip=(m.direction == "in" and _is_synthetic_tip_row(m)),
            is_app_blast=int(m.message_id) in blast_ids,
        ))
    return out


async def _thread_moved_since(
    account_id: str,
    fan_id: int,
    *,
    since_at: datetime | None,
    last_in_id: int | None,
    last_out_id: int | None,
    seen_msg_ids: frozenset[int] = frozenset(),
    allow_welcome: bool = False,
) -> str | None:
    """Unified post-typing thread check for BOTH inbound turns and P1 timer.
    Ignores every message ID already loaded in `seen_msg_ids` so equal-second
    sibling messages from the same turn can NEVER false-trigger a loop."""
    async with get_session() as s:
        rows = (await s.execute(
            select(Message).where(
                Message.account_id == str(account_id),
                Message.fan_id == int(fan_id),
                or_(Message.is_unsent.is_(False), Message.is_unsent.is_(None)),
            ).order_by(Message.created_at.desc(), Message.message_id.desc()).limit(10)
        )).scalars().all()
        s.expunge_all()
    rows = [m for m in rows if int(m.message_id) not in seen_msg_ids]
    blast_ids = await _app_blast_ids(account_id, [
        m for m in rows if since_at is None or m.created_at is None or m.created_at >= since_at
    ])

    for m in rows:
        mid = int(m.message_id)
        if m.direction == "in":
            if _is_synthetic_tip_row(m):
                continue
            if since_at is not None or last_in_id is not None:
                if _is_after_cursor(m.created_at, mid, since_at, last_in_id):
                    return "newer_inbound"
            continue
        # Outbound not already in our pre-typing snapshot
        if mid in blast_ids or (last_out_id is not None and mid == int(last_out_id)):
            continue
        if since_at is not None and m.created_at is not None and m.created_at < since_at:
            continue
        if _is_human_outbound(m):
            return "human_takeover"
        if _row_answers_him(m, allow_welcome=allow_welcome):
            return "already_answered"
    return None


def _extract_unanswered_burst(
    thread: list[NormMsg],
    *,
    snap: _fsm.FanSnapshot,
    allow_welcome: bool,
) -> list[NormMsg]:
    burst: list[NormMsg] = []
    for m in reversed(thread):
        if m.direction == "out":
            if _row_answers_him(m, allow_welcome=allow_welcome):
                break
            continue
        if m.is_synthetic_tip:
            continue
        if not _is_after_cursor(m.created_at, m.message_id, snap.last_in_at, snap.last_in_id):
            break
        burst.append(m)
    burst.reverse()
    return burst


def _human_replied_since_hold(
    thread: list[NormMsg],
    *,
    snap: _fsm.FanSnapshot,
    burst: list[NormMsg],
    automation_emp_id: int | None,
) -> bool:
    """True when `snap` is in `PHASE_HOLD_HUMAN`, a real human outbound landed
    AFTER `snap.hold_at` (never overwritten by unlocks!), AND `burst` landed
    AFTER that human reply. After a dispute only a named chatter counts."""
    from .ai_chatter import _is_named_chatter_send

    if snap.phase != _fsm.PHASE_HOLD_HUMAN or not burst:
        return False
    hold_at = snap.hold_at or snap.last_event_at
    first_burst_at = burst[0].created_at
    first_burst_id = burst[0].message_id
    for m in thread:
        if not _is_human_outbound(m):
            continue
        if snap.hold_reason == "hard_stop_hold_human" and not _is_named_chatter_send(
            m.automation_kind, m.mass_run_id, m.sent_by_employee_id,
            automation_emp_id=automation_emp_id,
        ):
            continue
        if hold_at is not None and m.created_at is not None and m.created_at < hold_at:
            continue
        # Human reply must precede the new fan burst
        if first_burst_at is not None and m.created_at is not None:
            if m.created_at < first_burst_at or (
                m.created_at == first_burst_at and m.message_id < first_burst_id
            ):
                return True
        elif m.message_id < first_burst_id:
            return True
    return False


def _extract_unanswered_pic(
    thread: list[NormMsg],
    *,
    allow_welcome: bool,
    now: datetime,
) -> tuple[int | None, str | None]:
    cutoff = now - timedelta(hours=12)
    for m in reversed(thread):
        if m.direction == "out":
            if _row_answers_him(m, allow_welcome=allow_welcome):
                break
            continue
        if m.is_synthetic_tip:
            continue
        if m.created_at is not None and m.created_at < cutoff:
            break
        if m.image_desc or m.media_count > 0:
            return m.message_id, (m.image_desc or None)
    return None, None


async def _load_fan_name(account_id: str, fan_id: int) -> str:
    async with get_session() as s:
        fan = await s.get(Fan, (str(account_id), int(fan_id)))
    return (resolve_fan_name(fan) or "") if fan is not None else ""


async def _account_vision_and_voice(account_id: str) -> tuple[bool, str]:
    async with get_session() as s:
        row = await s.get(AccountAiConfig, str(account_id))
    vision = True
    voice = "her"
    if row is not None:
        if row.tip_reward_config_json:
            try:
                cfg = json.loads(row.tip_reward_config_json)
                vision = bool(cfg.get("image_describe_enabled", True))
            except (TypeError, ValueError):
                pass
        if row.persona_facts_json:
            try:
                pf = json.loads(row.persona_facts_json)
                if isinstance(pf, dict) and str(pf.get("voice") or "").lower() in ("him", "male"):
                    voice = "him"
            except (TypeError, ValueError):
                pass
    return vision, voice


_DARE_CALLBACK_TAIL = 8    # the dare says he questioned her just now: same window as the old bot
_VISION_ERROR_TTL = timedelta(hours=6)


async def _dare_armed(
    account_id: str, fan_id: int, *, snap: _fsm.FanSnapshot, thread: list[NormMsg], now: datetime,
) -> bool:
    """He questioned her just now, was not dared lately, and a photo from him would be read."""
    if snap.bot_accused_in_id not in {m.message_id for m in thread[-_DARE_CALLBACK_TAIL:]}:
        return False
    from webhook_dispatch import _should_describe

    from .ai_chatter import _bot_dare_recent

    aid, fid = str(account_id), int(fan_id)
    async with get_session() as s:
        fan = await s.get(Fan, (aid, fid))
        last_read = (await s.execute(
            select(GrokCall.status).where(
                GrokCall.account_id == aid, GrokCall.purpose == "describe_inbound_image",
                GrokCall.status != "pending", GrokCall.called_at >= now - _VISION_ERROR_TTL,
            ).order_by(GrokCall.called_at.desc(), GrokCall.id.desc()).limit(1)
        )).scalar_one_or_none()
    if last_read == "error" or _bot_dare_recent(fan, now):
        return False
    describe_on, _prompt, scope = await image_describe_flags(aid)
    return describe_on and await _should_describe(aid, fid, scope=scope, is_video=False)


# ── P3 cross-lane media dedup & pre-FSM media grounding ──────────────────────


async def _free_seen_media(account_id: str, fan_id: int) -> frozenset[int]:
    """Media the fan has actually SEEN FOR FREE (non-unsent `price_cents == 0`
    sends across VaultSend, MessageMedia, and Message.media_ids). Excludes
    unbought locked PPVs (`price_cents > 0`) so reprices work cleanly."""
    aid, fid = str(account_id), int(fan_id)
    out: set[int] = set()
    async with get_session() as s:
        unsent_mids = select(Message.message_id).where(
            Message.account_id == aid,
            Message.fan_id == fid,
            Message.is_unsent.is_(True),
        )
        vs_free = (await s.execute(
            select(VaultSend.media_id).where(
                VaultSend.account_id == aid,
                VaultSend.fan_id == fid,
                VaultSend.price_cents == 0,
                or_(VaultSend.message_id.is_(None), VaultSend.message_id.not_in(unsent_mids)),
            )
        )).scalars().all()
        out |= {int(m) for m in vs_free if m}

        mm_free = (await s.execute(
            select(MessageMedia.media_id)
            .join(
                Message,
                and_(
                    Message.account_id == MessageMedia.account_id,
                    Message.fan_id == MessageMedia.fan_id,
                    Message.message_id == MessageMedia.message_id,
                ),
            )
            .where(
                Message.account_id == aid,
                Message.fan_id == fid,
                Message.direction == "out",
                Message.price_cents == 0,
                or_(Message.is_unsent.is_(False), Message.is_unsent.is_(None)),
            )
        )).scalars().all()
        out |= {int(m) for m in mm_free if m}

        msg_free = (await s.execute(
            select(Message.media_ids).where(
                Message.account_id == aid,
                Message.fan_id == fid,
                Message.direction == "out",
                Message.price_cents == 0,
                Message.media_ids.is_not(None),
                Message.media_ids != "[]",
                or_(Message.is_unsent.is_(False), Message.is_unsent.is_(None)),
            )
        )).scalars().all()
        for raw_m in msg_free:
            try:
                out |= {int(m) for m in json.loads(raw_m or "[]") if m}
            except (TypeError, ValueError):
                continue
    return frozenset(out)


async def _open_other_lane_media(
    account_id: str,
    fan_id: int,
    *,
    exclude_offer_id: int | None = None,
    exclude_msg_id: int | None = None,
) -> tuple[frozenset[int], frozenset[int], bool]:
    """Collect media IDs currently offered in live non-unsent offers OR recent 24h
    unpaid non-unsent outbound PPVs.

    Returns `(other_lane_open_media, superseded_media, parse_error)` so script-owned
    `superseded` offers still prevent double-selling WITHOUT acting as a 72h
    temporary blocker against Act 1 -> Act 2 pivots!"""
    aid, fid = str(account_id), int(fan_id)
    other_out: set[int] = set()
    superseded_out: set[int] = set()
    parse_error = False
    cutoff = datetime.utcnow() - timedelta(hours=24)

    async with get_session() as s:
        q = select(ContentOffer).where(
            ContentOffer.account_id == aid,
            ContentOffer.fan_id == fid,
            ContentOffer.status.in_(_reply_owner.LIVE_OFFER_STATUSES),
        )
        if exclude_offer_id is not None:
            q = q.where(ContentOffer.id != int(exclude_offer_id))
        offers = (await s.execute(q)).scalars().all()

        # Exclude any offer whose underlying message is already unsent!
        offer_mids = [int(o.offer_message_id) for o in offers if o.offer_message_id]
        unsent_offer_mids: set[int] = set()
        if offer_mids:
            unsent_offer_mids = {
                int(x) for x in (await s.execute(
                    select(Message.message_id).where(
                        Message.account_id == aid,
                        Message.fan_id == fid,
                        Message.message_id.in_(offer_mids),
                        Message.is_unsent.is_(True),
                    )
                )).scalars().all()
            }
        live_offers = [
            o for o in offers
            if not (o.offer_message_id and int(o.offer_message_id) in unsent_offer_mids)
        ]

        item_ids = list({int(o.item_id) for o in live_offers if o.item_id})
        items_by_id: dict[int, CatalogItem] = {}
        if item_ids:
            items = (await s.execute(
                select(CatalogItem).where(CatalogItem.id.in_(item_ids))
            )).scalars().all()
            items_by_id = {int(it.id): it for it in items}

        superseded_msg_ids: set[int] = set()
        for o in live_offers:
            # Any non-excluded script_chatter offer (superseded OR detached >4h open)
            # belongs in `superseded_out` (blocks re-selling the same media WITHOUT
            # acting as a 72h temporary blocker against Act 2 pivot / vault fallback!).
            is_script_own_other = (
                o.issuer_kind == ENGINE_KIND
                and o.status in _reply_owner.LIVE_OFFER_STATUSES
            )
            if is_script_own_other and o.offer_message_id:
                superseded_msg_ids.add(int(o.offer_message_id))
            it = items_by_id.get(int(o.item_id)) if o.item_id else None
            if it is None:
                continue
            try:
                mset = {int(m) for m in json.loads(it.media_ids or "[]") if m}
            except (TypeError, ValueError):
                log.warning("other_lane_bad_item_media account=%s item=%s", aid, it.id)
                parse_error = True
                continue
            if is_script_own_other:
                superseded_out |= mset
            else:
                other_out |= mset

        msg_filter = [
            Message.account_id == aid,
            Message.fan_id == fid,
            Message.direction == "out",
            Message.price_cents > 0,
            or_(Message.is_paid.is_(False), Message.is_paid.is_(None)),
            or_(Message.is_unsent.is_(False), Message.is_unsent.is_(None)),
            Message.created_at >= cutoff,
        ]
        if exclude_msg_id is not None:
            msg_filter.append(Message.message_id != int(exclude_msg_id))
        if superseded_msg_ids:
            msg_filter.append(Message.message_id.not_in(sorted(superseded_msg_ids)))

        unpaid_rows = (await s.execute(
            select(Message.message_id, Message.media_ids).where(*msg_filter)
        )).all()
        unpaid_mids: list[int] = []
        for mid, raw_m in unpaid_rows:
            unpaid_mids.append(int(mid))
            try:
                other_out |= {int(m) for m in json.loads(raw_m or "[]") if m}
            except (TypeError, ValueError):
                log.warning("other_lane_bad_msg_media account=%s fan=%s msg=%s", aid, fid, mid)
                parse_error = True

        if unpaid_mids:
            vs_ids = (await s.execute(
                select(VaultSend.media_id).where(
                    VaultSend.account_id == aid,
                    VaultSend.fan_id == fid,
                    VaultSend.message_id.in_(unpaid_mids),
                )
            )).scalars().all()
            other_out |= {int(m) for m in vs_ids if m}

            mm_ids = (await s.execute(
                select(MessageMedia.media_id).where(
                    MessageMedia.account_id == aid,
                    MessageMedia.fan_id == fid,
                    MessageMedia.message_id.in_(unpaid_mids),
                )
            )).scalars().all()
            other_out |= {int(m) for m in mm_ids if m}

    return frozenset(other_out), frozenset(superseded_out), parse_error


# ── Unified Pre-Wire Fence + Send + Shielded Post-Wire Commit ────────────────


async def _journaled_as_hype(account_id: str, fan_id: int, offer_id: int) -> bool:
    async with get_session() as s:
        details = (await s.execute(
            select(ScriptDecisionJournal.details_json).where(
                ScriptDecisionJournal.account_id == str(account_id),
                ScriptDecisionJournal.fan_id == int(fan_id),
                ScriptDecisionJournal.offer_id == int(offer_id),
                ScriptDecisionJournal.engine == ENGINE_KIND,
            )
        )).scalars().all()
    return any(json.loads(d or "{}").get("hype_arm") == "hype" for d in details)


async def _offer_problem(
    account_id: str, fan_id: int, offer_id: int, *, closed_by: tuple[str, ...] = ("paid",)
) -> tuple[str | None, datetime | None]:
    """`(why he can no longer buy this PPV, when it went out)`. `closed_by` = payment states that close it."""
    aid, fid = str(account_id), int(fan_id)
    async with get_session() as s:
        offer = await s.get(ContentOffer, int(offer_id))
        if (
            offer is None or offer.account_id != aid or int(offer.fan_id) != fid
            or offer.issuer_kind != ENGINE_KIND or not offer.offer_message_id
        ):
            return "missing", None
        if offer.status != "open":
            return str(offer.status), None
        if (await _rec.classify_offer_payment_in_session(s, aid, fid, offer))[0] in closed_by:
            return "paid", None
        msg = await s.get(Message, (aid, fid, int(offer.offer_message_id)))
        if msg is None or msg.is_unsent is True:
            return "unsent", None
        return None, offer.offered_at


async def _hype_offer_problem(account_id: str, fan_id: int, offer_id: int) -> str | None:
    if await ax.fan_on_cooldown(account_id, fan_id):
        return "hype_fan_paused"
    why, offered_at = await _offer_problem(
        account_id, fan_id, offer_id, closed_by=("paid", "reversed", "pending_return"))
    if why is None and _fsm.hype_too_old(offered_at, datetime.utcnow()):
        why = "too_old"
    return f"hype_offer_{why}" if why else None


async def _fresh_prewire_guard(
    account_id: str,
    fan_id: int,
    *,
    lease_tok: str,
    expected_revision: int,
    admitted_epoch: int | None,
    since_at: datetime | None,
    last_in_id: int | None,
    last_out_id: int | None,
    seen_msg_ids: frozenset[int],
    allow_welcome: bool,
    now: datetime,
    is_p1: bool = False,
    is_p15_bonus: bool = False,
    trigger_msg_id: int | None = None,
    trigger_body: str | None = None,
    hype_offer_id: int | None = None,
    stalled_offer_id: int | None = None,
    bonus_entry_msg_id: int | None = None,
) -> str | None:
    """Single canonical pre-wire guard fence run AFTER typing delay and BEFORE
    any destructive OF operation (unsend OR send) on inbound, P1, and P15 paths.

    Owed P15 free bonus deliveries (`is_p15_bonus=True`) bypass ownership, audience,
    and thread-moved checks because the fan already paid for the Mystery Box and
    must receive his promised free bonus even during drain/rollback or after replying.
    A stopped fan, or a box that is no longer paid, still blocks it.
    """
    aid, fid = str(account_id), int(fan_id)
    if not await ax.lease_token_matches(aid, fid, lease_tok):
        return "lease_lost_pre_wire"
    if not is_p15_bonus:
        cfg_live = await _cat.load_script_config(aid)
        if not cfg_live.get("enabled", False):
            return "script_chatter_disabled_pre_wire"
        if not await _reply_owner.still_owns_fan(
            aid, ENGINE_KIND, fid, admitted_epoch=admitted_epoch
        ):
            return "owner_revoked_pre_wire"
        allowed_aud, _aud_why = await audience_include.audience_allows_fan(
            aid, fid, kind=ENGINE_KIND
        )
        if not allowed_aud:
            return "audience_excluded_pre_wire"
        if fid in await _hard_excluded_fans(aid, {fid}, now):
            return "hard_excluded_pre_wire"
        if is_p1:
            async with get_session() as s:
                f_row = await s.get(Fan, (aid, fid))
            if (
                f_row is not None
                and f_row.automation_paused_until is not None
                and f_row.automation_paused_until > now + timedelta(seconds=max(_REPLY_COOLDOWN_S + 60, 300))
            ):
                return "p1_fan_paused_pre_wire"
        if trigger_msg_id is not None:
            async with get_session() as s:
                trig = await s.get(Message, (aid, fid, int(trigger_msg_id)))
            if trig is None or trig.is_unsent is True:
                return "trigger_inbound_withdrawn_pre_wire"
            if trigger_body is not None and _clean_body(trig.body) != trigger_body:
                return "trigger_inbound_modified_pre_wire"
        moved = await _thread_moved_since(
            aid, fid,
            since_at=since_at,
            last_in_id=last_in_id,
            last_out_id=last_out_id,
            seen_msg_ids=seen_msg_ids,
            allow_welcome=allow_welcome,
        )
        if moved:
            return f"thread_moved:{moved}"
    else:
        if await _p15_bonus_blocked(aid, fid):
            return "bonus_stopped_pre_wire"
        async with get_session() as s:
            entry = (await s.execute(
                select(ContentOffer).where(
                    ContentOffer.account_id == aid,
                    ContentOffer.fan_id == fid,
                    ContentOffer.issuer_kind == ENGINE_KIND,
                    ContentOffer.offer_message_id == int(bonus_entry_msg_id or 0),
                ).order_by(ContentOffer.id.desc()).limit(1)
            )).scalar_one_or_none()
            pay_st = "unverified" if entry is None else (
                await _rec.classify_offer_payment_in_session(s, aid, fid, entry, now=now)
            )[0]
        if pay_st != "paid":
            return f"bonus_not_paid_pre_wire:{pay_st}"
    async with get_session() as s:
        row = await s.get(ScriptFanState, (aid, fid))
        cur_rev = int(row.revision or 0) if row is not None else 0
        offer = (
            await s.get(ContentOffer, int(row.open_offer_id))
            if (trigger_msg_id is not None and row is not None and row.open_offer_id) else None
        )
        # He paid while she typed: the next tick settles it and answers the purchase.
        if offer is not None and offer.status in _reply_owner.SETTLABLE_OFFER_STATUSES and (
            await _rec.classify_offer_payment_in_session(s, aid, fid, offer, now=now)
        )[0] == "paid":
            return "open_offer_paid_pre_wire"
    if cur_rev != int(expected_revision):
        return "state_revision_changed_pre_wire"
    if await _er.has_active_reservation(aid, fid, actions=_SIBLING_HOLD_ACTIONS):
        return "sibling_reservation_pre_wire"
    if hype_offer_id is not None:
        return await _hype_offer_problem(aid, fid, hype_offer_id)
    if stalled_offer_id is not None:
        why = (await _offer_problem(aid, fid, stalled_offer_id))[0]
        if why == "paid":
            return "open_offer_paid_pre_wire"
        return f"stalled_offer_{why}" if why else None
    return None


async def _commit_reprice_unsend_durable(
    account_id: str,
    fan_id: int,
    *,
    old_offer_id: int | None,
    step_key: str | None,
    script_id: int | None,
    item_id: int | None = None,
    target_price_cents: int,
    expected_revision: int,
    now: datetime,
) -> int:
    """Immediately record confirmed unsend BEFORE sending replacement PPV so a
    subsequent 4xx/cancel NEVER leaves the deleted PPV `open`, and persists a
    single-turn `pending_reprice_*` (including `item_id` for detour reprices!)
    so retries resume the exact replacement step and keep `reprice_used=True`.
    When someone else changed the row during the unsend, their change is kept and the
    stale `expected_revision` is returned, so the next guard stops the replacement.
    After a dispute no `pending_reprice_*` is written: nothing may offer him that price again."""
    aid, fid = str(account_id), int(fan_id)
    async with get_session() as s:
        await _ppv_reconcile.begin_immediate(s)
        old_item_id: int | None = int(item_id) if (item_id is not None and int(item_id) > 0) else None
        if old_offer_id is not None:
            old_o = await s.get(ContentOffer, int(old_offer_id))
            if old_o is not None:
                if old_item_id is None and old_o.item_id:
                    old_item_id = int(old_o.item_id)
                if old_o.status == "open":
                    old_o.status = "cancelled"
                    old_o.resolved_at = now
                    old_o.resolved_by = "repriced_unsent"
        if old_item_id is not None:
            it_row = await s.get(CatalogItem, old_item_id)
            if it_row is not None and it_row.script_id is not None:
                script_id = int(it_row.script_id)
        row = await s.get(ScriptFanState, (aid, fid))
        if row is not None:
            cur = _cat.row_to_snapshot(row)
            changed_meanwhile = cur.revision != int(expected_revision)
            if changed_meanwhile and cur.open_offer_id != old_offer_id:
                return expected_revision
            eff_key = step_key or cur.open_offer_step_key
            is_detour_rp = bool(
                cur.phase == _fsm.PHASE_DETOUR
                or _fsm.is_detour_key(eff_key)
                or (cur.detour_offer_id is not None and cur.detour_offer_id == cur.open_offer_id)
            )
            disputed = (
                changed_meanwhile
                and cur.phase == _fsm.PHASE_HOLD_HUMAN
                and cur.hold_reason == "hard_stop_hold_human"
            )
            pending: dict[str, Any] = {} if disputed else {
                "pending_reprice_step_key": eff_key,
                "pending_reprice_cents": int(target_price_cents),
                "pending_reprice_script_id": (None if is_detour_rp else (script_id or cur.active_script_id)),
                "pending_reprice_bonus_media_id": cur.p15_bonus_media_id,
                "pending_reprice_item_id": old_item_id,
                "last_out_was_pitch": True,
            }
            ns = replace(
                cur,
                open_offer_id=None,
                open_offer_msg_id=None,
                open_offer_step_key=None,
                open_offer_price_cents=0,
                open_offer_reprice_used=True,
                **pending,
                phase=(
                    _fsm.PHASE_QUALIFY
                    if cur.phase in (_fsm.PHASE_OFFER_OPEN, _fsm.PHASE_RECOVERY, _fsm.PHASE_DETOUR)
                    else cur.phase
                ),
            )
            ok, new_rev = await _cat.cas_save_fan_snapshot_in_session(
                s, ns, expected_revision=cur.revision, now=now
            )
            if ok and not changed_meanwhile:
                return new_rev
    return expected_revision


def _recovery_meta(tr: _fsm.TransitionResult) -> dict[str, Any]:
    """Where the fan stands after this send, for `recover_orphaned_sent_offers`."""
    out: dict[str, Any] = {
        "step_position": int(tr.next_state.step_position),
        "last_out_was_pitch": bool(tr.next_state.last_out_was_pitch),
    }
    if tr.resume_progress_script_id is not None and tr.resume_progress_to is not None:
        out["bailout_from_script_id"] = int(tr.resume_progress_script_id)
        out["bailout_resume_position"] = int(tr.resume_progress_to)
    if tr.action == _fsm.ACT_DELIVER_TIPPED_OFFER:
        out["covered_offer_id"] = int(tr.details["covered_offer_id"])
        out["completed_step_keys"] = list(tr.next_state.completed_step_keys)
    return out


async def _shielded_post_wire_commit(
    account_id: str,
    fan_id: int,
    *,
    prov_mid: int,
    text: str,
    price_cents: int,
    media_ids: list[int],
    tr: _fsm.TransitionResult,
    snap_before: _fsm.FanSnapshot,
    res_id: int | None,
    expected_revision: int,
    reply_epoch: int,
    run_id: int,
    now: datetime,
    is_p1: bool,
    is_p15_bonus: bool = False,
    is_p15_invite: bool = False,
    auto_unsend_minutes: int = 0,
    aggressive_sales_active: bool = False,
    p15_invite_delay_s: int = 180,
    use_llm: bool = True,
    use_jev: bool = True,
    use_p14_resolver: bool = True,
    model_override: str | None = None,
    turn_ms: int | None = None,
    extra_details: dict[str, Any] | None = None,
    tuning_details: dict[str, Any] | None = None,
    skip_attribution: bool = False,
    trigger_msg_id: int | None = None,
    is_hype: bool = False,
) -> int | None:
    """Shielded post-wire persistence: records provider_message_id on reservation
    first, writes attribution + exact Message.media_ids/media_count, idempotent
    ContentOffer + VaultSend, monotonic CatalogProgress, guarded targeted unsend
    & P15 invite schedules, and CAS-merged FanSnapshot."""
    aid, fid = str(account_id), int(fan_id)
    is_priced = tr.action in _fsm.PRICED_ACTIONS and price_cents > 0 and tr.step is not None
    is_detour_offer = bool(
        is_priced and (
            tr.action == _fsm.ACT_SEND_DETOUR_OFFER
            or tr.next_state.phase == _fsm.PHASE_DETOUR
            or (tr.step is not None and _fsm.is_detour_key(tr.step.step_key))
        )
    )
    eff_unsend_min = int(auto_unsend_minutes) if (is_priced and aggressive_sales_active and auto_unsend_minutes > 0) else 0
    sent_meta: dict[str, Any] = {
        "action": tr.action,
        "step_key": tr.step.step_key if tr.step else None,
        "script_id": tr.next_state.active_script_id,
        "inbound_msg_id": tr.next_state.last_in_id,
        "body": text,
        "price_cents": price_cents,
        "media_ids": media_ids,
        "auto_unsend_minutes": eff_unsend_min,
        "reprice_used": bool(tr.next_state.open_offer_reprice_used),
        **_recovery_meta(tr),
    }
    if tr.p15_bonus_media_id is not None:
        sent_meta["p15_bonus_media_id"] = int(tr.p15_bonus_media_id)
    if is_p15_bonus and tr.details and tr.details.get("entry_msg_id"):
        sent_meta["entry_msg_id"] = int(tr.details["entry_msg_id"])
        sent_meta["p15_invite_delay_s"] = int(p15_invite_delay_s or 180)
        sent_meta["use_llm"] = bool(use_llm)
        sent_meta["use_jev"] = bool(use_jev)
        sent_meta["use_p14_resolver"] = bool(use_p14_resolver)
        if model_override:
            sent_meta["model"] = str(model_override)
    if is_detour_offer:
        sent_meta["detour_offer"] = True
        if tr.next_state.home_script_id is not None:
            sent_meta["home_script_id"] = int(tr.next_state.home_script_id)
        if tr.next_state.home_step_position is not None:
            sent_meta["home_step_position"] = int(tr.next_state.home_step_position)

    await _er.complete_effect(
        res_id,
        status="sent",
        provider_message_id=prov_mid,
        meta=sent_meta,
    )

    if not skip_attribution:
        await write_outbound_attribution(
            account_id=aid,
            fan_id=fid,
            message_id=prov_mid,
            sent_by_employee_id=None,
            body=text,
            price_cents=price_cents,
            created_at=now,
            automation_kind=(BONUS_AUTOMATION_KIND if is_p15_bonus else ENGINE_KIND),
            emit_live=True,
        )

    fan_still_owned_for_invite = (
        await _reply_owner.kind_allowed_for_fan(aid, ENGINE_KIND, fid, fresh=True)
        if is_p15_bonus else False
    )

    hype_eligible = bool(
        is_priced
        and trigger_msg_id is not None
        and tr.action not in (_fsm.ACT_REPRICE_SAME_SET, _fsm.ACT_SEND_P15_ENTRY)
        and tr.p15_bonus_media_id is None
        and not (tr.details or {}).get("resumed_reprice")
    )
    hype_pct = int((await _cat.load_script_config(aid)).get("post_ppv_hype_pct") or 0) if hype_eligible else 0
    hype_arm: str | None = None
    covered_offer_id = (
        int(tr.details["covered_offer_id"]) if tr.action == _fsm.ACT_DELIVER_TIPPED_OFFER else None
    )

    new_offer_id: int | None = None
    async with get_session() as s:
        await _ppv_reconcile.begin_immediate(s)

        if is_priced and tr.step is not None:
            # Supersede ALL prior open `script_chatter` offers for this fan in DB
            # via the shared helper (also used by crash recovery).
            await _rec.supersede_open_script_offers_in_session(s, aid, fid)

            new_offer_id = await _rec.ensure_offer_and_vault_in_session(
                s,
                account_id=aid,
                fan_id=fid,
                item_id=int(tr.step.item_id),
                msg_id=prov_mid,
                price_cents=price_cents,
                media_ids=media_ids,
                offered_at=now,
            )
            if eff_unsend_min > 0:
                s.add(ScheduledJob(
                    account_id=aid,
                    kind="unsend_messages",
                    payload_json=json.dumps({
                        "targets": [{
                            "fan_id": fid,
                            "message_id": int(prov_mid),
                            "require_unpaid": True,
                        }],
                        "require_unpaid": True,
                        "source": "script_chatter_auto_unsend",
                    }),
                    run_at=now + timedelta(minutes=eff_unsend_min),
                    status="pending",
                ))
        elif media_ids:
            # Free teaser or P15 free bonus video: record VaultSend + exact Message.media_ids
            for mid_v in media_ids:
                s.add(VaultSend(
                    account_id=aid,
                    fan_id=fid,
                    media_id=int(mid_v),
                    message_id=prov_mid,
                    price_cents=0,
                    was_purchased=False,
                    sent_at=now,
                ))
            if covered_offer_id is not None:
                await _rec.finish_tipped_offer_in_session(s, aid, fid, covered_offer_id, now=now)
                cfg_p1 = await s.get(AccountAiConfig, aid)
                p1_owner = _reply_owner.norm_reply_owner(cfg_p1.reply_owner) if cfg_p1 is not None else None
                if p1_owner in ("script", "split") and tr.schedule_p1_delay_s is not None:
                    s.add(_rec.p1_timer_job(
                        aid, fid, covered_offer_id,
                        unlocked_at=now, run_at=now + timedelta(seconds=int(tr.schedule_p1_delay_s)),
                        use_llm=use_llm, use_jev=use_jev, use_p14_resolver=use_p14_resolver,
                        model_override=model_override,
                        reply_epoch=int(cfg_p1.reply_epoch or 0), reply_owner=p1_owner,
                    ))
                else:
                    tr = replace(tr, next_state=replace(
                        tr.next_state, pending_post_buy_offer_id=None, pending_post_buy_step_label=None))
            msg_obj = await s.get(Message, (aid, fid, prov_mid))
            if msg_obj is not None:
                msg_obj.media_ids = json.dumps([int(m) for m in media_ids])
                msg_obj.media_count = len(media_ids)

        if tr.mark_progress_complete_script_id is not None:
            await _cat.upsert_progress_in_session(
                s, aid, fid, int(tr.mark_progress_complete_script_id),
                position=max(1, snap_before.step_position),
                status="complete",
                now=now,
            )
        for prog_sid, prog_pos in (
            (tr.advance_progress_script_id, tr.advance_progress_to),
            (tr.resume_progress_script_id, tr.resume_progress_to),
        ):
            if prog_sid is not None and prog_pos is not None:
                await _cat.upsert_progress_in_session(
                    s, aid, fid, int(prog_sid),
                    position=int(prog_pos),
                    status="active",
                    now=now,
                )

        if is_priced and tr.step is not None:
            final_snap = _rec.apply_wire_offer_to_snapshot(
                tr.next_state,
                offer_id=new_offer_id,
                msg_id=prov_mid,
                step_key=tr.step.step_key,
                price_cents=price_cents,
                phase=tr.next_state.phase,
                reprice_used=tr.next_state.open_offer_reprice_used,
            )
            if is_detour_offer and new_offer_id is not None:
                final_snap = replace(final_snap, detour_offer_id=int(new_offer_id))
            if (
                tr.p15_bonus_media_id is not None
                and tr.step.is_game_entry
                and new_offer_id is not None
            ):
                final_snap = replace(
                    final_snap,
                    p15_bonus_media_id=int(tr.p15_bonus_media_id),
                    p15_bonus_offer_id=int(new_offer_id),
                )
        else:
            final_snap = replace(tr.next_state, last_out_id=prov_mid)

        # Schedule +180s free next-round invite ONLY when account still owns this fan
        # (a drained/rolled-back account delivers the paid bonus and stops cleanly!).
        cfg_row_inv = await s.get(AccountAiConfig, aid) if is_p15_bonus else None
        cur_owner_inv = (
            _reply_owner.norm_reply_owner(cfg_row_inv.reply_owner)
            if cfg_row_inv is not None else None
        )
        cur_ep_inv = int(cfg_row_inv.reply_epoch or 0) if cfg_row_inv is not None else reply_epoch
        can_schedule_invite = bool(
            is_p15_bonus
            and fan_still_owned_for_invite
            and cur_owner_inv in ("script", "split")
            and final_snap.p15_invite_pending_entry_msg_id is not None
        )
        if is_p15_bonus and not can_schedule_invite and final_snap.p15_invite_pending_entry_msg_id is not None:
            final_snap = replace(final_snap, p15_invite_pending_entry_msg_id=None)

        ok_cas, _rev = await _cat.cas_save_fan_snapshot_in_session(
            s, final_snap, expected_revision=expected_revision, now=now
        )
        if not ok_cas:
            latest_row = await s.get(ScriptFanState, (aid, fid))
            if latest_row is not None:
                latest, turn_start = _cat.row_to_snapshot(latest_row), snap_before
                if is_priced:    # its newer clock hides the gap from the next reset
                    clock = final_snap.last_event_at or now
                    left_plan = (
                        await _cat.load_revision_by_id(aid, snap_before.active_script_id)
                        if snap_before.active_script_id is not None else None
                    )
                    latest, new_session = _fsm.normalize_turn_snapshot(latest, left_plan, clock)
                    if new_session:
                        turn_start, _ = _fsm.normalize_turn_snapshot(snap_before, left_plan, clock)
                budget_changed = final_snap.budget_cents != snap_before.budget_cents
                script_pivoted = (
                    final_snap.active_script_id is not None
                    and final_snap.active_script_id != snap_before.active_script_id
                )
                merged_completed = tuple(
                    sorted(set(latest.completed_step_keys) | set(final_snap.completed_step_keys))
                )
                next_phase = latest.phase
                if latest.phase != _fsm.PHASE_HOLD_HUMAN:
                    if final_snap.phase == _fsm.PHASE_CLOSED or (
                        snap_before.phase == _fsm.PHASE_HOLD_HUMAN
                        and final_snap.phase != _fsm.PHASE_HOLD_HUMAN
                    ):
                        next_phase = final_snap.phase
                is_game_send = bool(
                    is_priced and tr.step is not None and tr.step.is_game_entry and tr.p15_bonus_media_id is not None
                )
                clear_non_game_bonus = bool(
                    is_priced and not is_game_send and latest.p15_owed_entry_msg_id is None
                )
                bonus_entry_pop = (
                    int(tr.details["entry_msg_id"])
                    if (is_p15_bonus and tr.details and tr.details.get("entry_msg_id"))
                    else None
                )
                merged_owed_q = (
                    tuple(m for m in latest.all_p15_owed_ids if bonus_entry_pop is None or int(m) != bonus_entry_pop)
                    if is_p15_bonus else latest.all_p15_owed_ids
                )
                merged_owed_head = merged_owed_q[0] if merged_owed_q else None
                merge_kw: dict[str, Any] = {
                    "phase": next_phase,
                    "active_script_id": (
                        final_snap.active_script_id if script_pivoted else latest.active_script_id
                    ),
                    "active_series_key": (
                        final_snap.active_series_key if script_pivoted else latest.active_series_key
                    ),
                    "active_script_version": (
                        final_snap.active_script_version if script_pivoted else latest.active_script_version
                    ),
                    "step_position": (
                        final_snap.step_position
                        if script_pivoted
                        else max(latest.step_position, final_snap.step_position)
                    ),
                    "completed_step_keys": (
                        final_snap.completed_step_keys if script_pivoted else merged_completed
                    ),
                    "last_out_id": prov_mid,
                    "last_in_id": final_snap.last_in_id or latest.last_in_id,
                    "last_in_at": final_snap.last_in_at or latest.last_in_at,
                    "last_out_was_pitch": final_snap.last_out_was_pitch,
                    "exit_sent": final_snap.exit_sent,
                    "bot_strikes": max(latest.bot_strikes, final_snap.bot_strikes),
                    "hold_at": (None if (snap_before.phase == _fsm.PHASE_HOLD_HUMAN and next_phase != _fsm.PHASE_HOLD_HUMAN) else latest.hold_at),
                    "hold_reason": (None if (snap_before.phase == _fsm.PHASE_HOLD_HUMAN and next_phase != _fsm.PHASE_HOLD_HUMAN) else latest.hold_reason),
                    "budget_cents": (final_snap.budget_cents if budget_changed else latest.budget_cents),
                    "budget_until": (final_snap.budget_until if budget_changed else latest.budget_until),
                    "budget_spent_since_cents": (
                        final_snap.budget_spent_since_cents if budget_changed else latest.budget_spent_since_cents
                    ),
                    "pending_reprice_step_key": final_snap.pending_reprice_step_key,
                    "pending_reprice_cents": final_snap.pending_reprice_cents,
                    "pending_reprice_script_id": final_snap.pending_reprice_script_id,
                    "pending_reprice_bonus_media_id": final_snap.pending_reprice_bonus_media_id,
                    "pending_reprice_item_id": final_snap.pending_reprice_item_id,
                    "pending_post_buy_offer_id": (
                        None if (is_p1 or tr.fold_post_buy) else latest.pending_post_buy_offer_id
                    ),
                    "pending_post_buy_step_label": (
                        None if (is_p1 or tr.fold_post_buy) else latest.pending_post_buy_step_label
                    ),
                    "home_script_id": (
                        final_snap.home_script_id
                        if is_detour_offer
                        else (None if (is_priced and tr.next_state.phase != _fsm.PHASE_DETOUR) else latest.home_script_id)
                    ),
                    "home_step_position": (
                        final_snap.home_step_position
                        if is_detour_offer
                        else (None if (is_priced and tr.next_state.phase != _fsm.PHASE_DETOUR) else latest.home_step_position)
                    ),
                    "detour_offer_id": (
                        int(new_offer_id)
                        if (is_detour_offer and new_offer_id is not None)
                        else (None if (is_priced and tr.next_state.phase != _fsm.PHASE_DETOUR) else latest.detour_offer_id)
                    ),
                    "last_clarified_subject": final_snap.last_clarified_subject,
                    "p15_bonus_media_id": (
                        None if (is_p15_bonus or clear_non_game_bonus) else (
                            int(tr.p15_bonus_media_id)
                            if is_game_send
                            else latest.p15_bonus_media_id
                        )
                    ),
                    "p15_bonus_offer_id": (
                        None if (is_p15_bonus or clear_non_game_bonus) else (
                            int(new_offer_id)
                            if (is_game_send and new_offer_id is not None)
                            else latest.p15_bonus_offer_id
                        )
                    ),
                    "p15_owed_entry_msg_id": merged_owed_head,
                    "p15_owed_queue": merged_owed_q,
                    "p15_invite_pending_entry_msg_id": (
                        final_snap.p15_invite_pending_entry_msg_id
                        if (is_p15_bonus or is_p15_invite)
                        else (None if not is_p1 else latest.p15_invite_pending_entry_msg_id)
                    ),
                    "p15_invite_open": (
                        True if tr.action == _fsm.ACT_P15_NEXT_ROUND_INVITE else (
                            False if tr.action == _fsm.ACT_SEND_P15_ENTRY else latest.p15_invite_open
                        )
                    ),
                    "p15_last_delivered_at": (
                        now if is_p15_bonus else latest.p15_last_delivered_at
                    ),
                    **_fsm.turn_changes(turn_start, final_snap),
                }
                if is_priced:    # else the next turn reads the old session gap and drops this PPV as stale
                    merge_kw["last_event_at"] = max(latest.last_event_at or clock, clock)
                # Honor explicit FSM `clear_fields` on post-wire CAS conflict too (Struct N7)
                for cf in (tr.clear_fields or ()):
                    if cf == "p15_owed_entry_msg_id" and merged_owed_head is not None:
                        continue
                    if hasattr(latest, cf):
                        merge_kw[cf] = None
                merged = replace(latest, **merge_kw)
                if is_hype:
                    merged = replace(
                        latest, last_out_id=max(int(latest.last_out_id or 0), prov_mid),
                        **_fsm.turn_changes(turn_start, final_snap))
                if covered_offer_id is not None:
                    if merged.open_offer_id == covered_offer_id:
                        merged = _cat.without_open_offer(merged)
                    merged = replace(
                        merged,
                        phase=merged.phase if merged.phase == _fsm.PHASE_HOLD_HUMAN else final_snap.phase,
                        pending_post_buy_offer_id=final_snap.pending_post_buy_offer_id,
                        pending_post_buy_step_label=final_snap.pending_post_buy_step_label,
                    )
                if is_priced and tr.step is not None:
                    merged = _rec.apply_wire_offer_to_snapshot(
                        merged,
                        offer_id=new_offer_id,
                        msg_id=prov_mid,
                        step_key=tr.step.step_key,
                        price_cents=price_cents,
                        phase=(_fsm.PHASE_HOLD_HUMAN if latest.phase == _fsm.PHASE_HOLD_HUMAN else final_snap.phase),
                        reprice_used=final_snap.open_offer_reprice_used,
                    )
                ok_m, _ = await _cat.cas_save_fan_snapshot_in_session(
                    s, merged, expected_revision=latest.revision, now=now
                )
                if not ok_m:
                    raise RuntimeError(f"post_wire_cas_merge_failed account={aid} fan={fid}")

        if can_schedule_invite and final_snap.p15_invite_pending_entry_msg_id is not None:
            inv_pl: dict[str, Any] = {
                "timer": "p15_invite",
                "fan_id": fid,
                "entry_msg_id": int(final_snap.p15_invite_pending_entry_msg_id),
                "delivered_at": now.isoformat(),
                "only_fan_ids": [fid],
                "use_llm": bool(use_llm),
                "use_jev": bool(use_jev),
                "use_p14_resolver": bool(use_p14_resolver),
                "_reply_epoch": cur_ep_inv,
                "_reply_owner": cur_owner_inv,
            }
            if model_override:
                inv_pl["model"] = str(model_override)
            s.add(ScheduledJob(
                account_id=aid,
                kind=ENGINE_KIND,
                payload_json=json.dumps(inv_pl),
                run_at=now + timedelta(seconds=max(30, int(p15_invite_delay_s or 180))),
                status="pending",
            ))

        if hype_eligible and new_offer_id is not None:
            hype_cfg = await s.get(AccountAiConfig, aid)
            hype_owner = _reply_owner.norm_reply_owner(hype_cfg.reply_owner) if hype_cfg is not None else None
            if hype_owner in ("script", "split") and int(hype_cfg.reply_epoch or 0) == int(reply_epoch):
                hype_arm = _fsm.hype_arm(aid, new_offer_id, hype_pct)

    await _er.complete_effect(res_id, status="confirmed", provider_message_id=prov_mid)
    ev_kind = (
        _fsm.EV_P15_BONUS_TIMER if is_p15_bonus
        else (_fsm.EV_P15_INVITE_TIMER if is_p15_invite
              else (_fsm.EV_P1_TIMER if is_p1
                    else (_fsm.EV_POST_PPV_HYPE_TIMER if is_hype else _fsm.EV_INBOUND_BURST)))
    )
    det_out = dict(tr.details or {})
    if turn_ms is not None:
        det_out["turn_ms"] = int(turn_ms)
    if eff_unsend_min > 0:
        det_out["auto_unsend_minutes"] = eff_unsend_min
    if hype_arm is not None:
        det_out["hype_arm"] = hype_arm
    if extra_details:
        det_out.update(extra_details)
    if tuning_details:
        det_out.update(tuning_details)
    if not is_p1 and not is_p15_bonus and not is_p15_invite and not is_hype:
        try:
            await ax.start_fan_cooldown(aid, fid, cooldown_s=_REPLY_COOLDOWN_S)
        except Exception:    # as below: the message is out, and its journal row is still owed
            log.warning("script_chatter cooldown write failed account=%s fan=%s", aid, fid, exc_info=True)
    try:
        await _er.record_decision(
            aid, fid,
            run_id=run_id,
            engine=ENGINE_KIND,
            engine_version=ENGINE_VERSION,
            reply_epoch=reply_epoch,
            event_type=ev_kind,
            action=tr.action,
            phase_before=snap_before.phase,
            phase_after=tr.next_state.phase,
            reason=tr.reason,
            script_id=tr.next_state.active_script_id,
            item_id=int(tr.step.item_id) if tr.step else None,
            offer_id=new_offer_id,
            sent_message_id=prov_mid,
            price_cents=price_cents,
            details=det_out or None,
        )
    except Exception:    # the message is out: a locked DB must not count this turn as failed
        log.warning("script_chatter journal write failed account=%s fan=%s", aid, fid, exc_info=True)
        hype_arm = None
    # Only after the arm is journaled: the timer refuses an offer without one.
    if hype_arm == "hype":
        hype_pl: dict[str, Any] = {
            "timer": "post_ppv_hype",
            "fan_id": fid,
            "offer_id": int(new_offer_id),
            "only_fan_ids": [fid],
            "use_llm": bool(use_llm),
            "use_jev": bool(use_jev),
            "use_p14_resolver": bool(use_p14_resolver),
            "_reply_epoch": int(reply_epoch),
            "_reply_owner": hype_owner,
        }
        if model_override:
            hype_pl["model"] = str(model_override)
        async with get_session() as s:
            s.add(ScheduledJob(
                account_id=aid,
                kind=ENGINE_KIND,
                payload_json=json.dumps(hype_pl),
                run_at=now + timedelta(seconds=_fsm.deterministic_hype_delay(new_offer_id)),
                status="pending",
            ))
    return new_offer_id


_LOCKED_BLOCKS = {"opened": "open_offer_paid_pre_wire", "unknown": "open_offer_unverified_pre_wire"}


async def _locked_message_state(account_id: str, fan_id: int, msg_id: int, client_holder: list[Any]) -> str:
    """'unopened' | 'opened' | 'unknown': has he opened the locked message he tipped for?"""
    async with get_session() as s:
        msg = await s.get(Message, (str(account_id), int(fan_id), int(msg_id)))
    if msg is not None and msg.is_unsent:    # we took it back: there is nothing he can have opened
        return "unopened"
    if client_holder[0] is None:
        client_holder[0] = ax._make_client(account_id)
    return await unsend_messages._live_message_unopened(client_holder[0], int(fan_id), int(msg_id))


async def _execute_send_pipeline(
    account_id: str,
    fan_id: int,
    *,
    tr: _fsm.TransitionResult,
    snap_before: _fsm.FanSnapshot,
    text: str,
    source_event: str,
    res_action: str,
    res_id: int | None,
    res_attempts: int,
    cancelled_attempts: int,
    lease_tok: str,
    client_holder: list[Any],
    admitted_epoch: int | None,
    reply_epoch: int,
    since_at: datetime | None,
    last_in_id: int | None,
    last_out_id: int | None,
    seen_msg_ids: frozenset[int],
    allow_welcome: bool,
    reply_to_msg_id: int | None,
    dry_run: bool,
    is_p1: bool,
    run_id: int,
    trigger_msg_id: int | None = None,
    trigger_body: str | None = None,
    is_p15_bonus: bool = False,
    is_p15_invite: bool = False,
    auto_unsend_minutes: int = 0,
    aggressive_sales_active: bool = False,
    p15_invite_delay_s: int = 180,
    use_llm: bool = True,
    use_jev: bool = True,
    use_p14_resolver: bool = True,
    model_override: str | None = None,
    turn_ms: int | None = None,
    bubbles: tuple[str, ...] = (),
    hype_offer_id: int | None = None,
    tuning_details: dict[str, Any] | None = None,
) -> tuple[bool, str, int | None]:
    """Unified send pipeline for inbound turns, P1 reactions, and P15 bonus/invite timers."""
    aid, fid = str(account_id), int(fan_id)
    step = tr.step
    is_priced = tr.action in _fsm.PRICED_ACTIONS and tr.price_cents > 0 and step is not None
    media_ids: list[int] = []
    preview_ids: list[int] = []
    price_cents = 0
    if tr.action == _fsm.ACT_P15_DELIVER_BONUS and tr.p15_bonus_media_id is not None:
        media_ids = [int(tr.p15_bonus_media_id)]
        preview_ids = []
        price_cents = 0
    elif step is not None and (
        is_priced or tr.action in (_fsm.ACT_SEND_FREE_TEASER, _fsm.ACT_DELIVER_TIPPED_OFFER)
    ):
        media_ids = [int(m) for m in step.media_ids]
        preview_ids = [int(p) for p in step.preview_ids]
        price_cents = int(tr.price_cents) if is_priced else 0

    if dry_run:
        return True, "dry_run", None

    # Belt-and-suspenders invariant: NEVER hit the wire without an effect reservation!
    if res_id is None:
        log.error("script_send_refused_missing_reservation account=%s fan=%s ev=%s", aid, fid, source_event)
        return False, "missing_reservation", None

    working_rev = snap_before.revision
    marking_sent = False
    stalled_offer_id = (
        (snap_before.open_offer_id or snap_before.jump_offer_id) if tr.resume_progress_script_id is not None else None
    )

    # Pre-wire block: the message itself only leaves AFTER this `try`, so any
    # exception/cancellation in it MUST cleanly settle the reservation (incrementing `attempts` so client/setup failures
    # hit `_MAX_PREWIRE_ATTEMPTS` instead of stranding `reserved` and re-billing every 15m).
    try:
        wpm = await load_typing_wpm(aid)
        use_typing = await load_typing_indicator(aid)
        delay_s = typing_delay_seconds(text, wpm=wpm)
        if delay_s > 0:
            await hold_with_typing(aid, fid, delay_s, typing_indicator=use_typing)

        locked_why = None
        if tr.action == _fsm.ACT_DELIVER_TIPPED_OFFER:
            locked_why = _LOCKED_BLOCKS.get(
                await _locked_message_state(aid, fid, int(tr.details["covered_offer_msg_id"]), client_holder))

        now_wire = datetime.utcnow()
        blocked_why = locked_why or await _fresh_prewire_guard(
            aid, fid,
            lease_tok=lease_tok,
            expected_revision=working_rev,
            admitted_epoch=admitted_epoch,
            since_at=since_at,
            last_in_id=last_in_id,
            last_out_id=last_out_id,
            seen_msg_ids=seen_msg_ids,
            allow_welcome=allow_welcome,
            now=now_wire,
            is_p1=is_p1,
            is_p15_bonus=is_p15_bonus,
            trigger_msg_id=trigger_msg_id,
            trigger_body=trigger_body,
            hype_offer_id=hype_offer_id,
            stalled_offer_id=stalled_offer_id,
            bonus_entry_msg_id=(tr.details or {}).get("entry_msg_id"),
        )
        if blocked_why is not None:
            next_c = cancelled_attempts + 1
            c_status = "suppressed" if next_c >= _MAX_CANCELLED_ATTEMPTS else "cancelled"
            await _er.complete_effect_by_key(
                aid, fid, source_event, res_action, status=c_status,
                meta={"why": blocked_why, "attempts": res_attempts, "cancelled_attempts": next_c},
            )
            return False, blocked_why, None

        if client_holder[0] is None:
            client_holder[0] = ax._make_client(aid)
        client = client_holder[0]

        # P9 unsend-first reprice (runs ONLY after every pre-wire guard succeeded!)
        if tr.action == _fsm.ACT_REPRICE_SAME_SET:
            target_mid = tr.reprice_target_msg_id or snap_before.open_offer_msg_id
            if not target_mid:
                await _er.complete_effect_by_key(
                    aid, fid, source_event, res_action, status="suppressed",
                    meta={"why": "reprice_missing_target_msg_id"},
                )
                return False, "reprice_missing_target_msg_id", None
            outcome, _flipped = await unsend_messages._unsend_chat_target(
                aid, client,
                {"fan_id": fid, "message_id": int(target_mid)},
                require_unpaid=True,
                held_lease_token=lease_tok,
            )
            if outcome != "unsent":
                await _er.complete_effect_by_key(
                    aid, fid, source_event, res_action, status="suppressed",
                    meta={"why": f"reprice_unsend_{outcome}"},
                )
                return False, f"reprice_unsend_{outcome}", None
            working_rev = await _commit_reprice_unsend_durable(
                aid, fid,
                old_offer_id=snap_before.open_offer_id,
                step_key=step.step_key if step else snap_before.open_offer_step_key,
                script_id=tr.next_state.active_script_id,
                item_id=(int(step.item_id) if (step and step.item_id) else None),
                target_price_cents=price_cents,
                expected_revision=working_rev,
                now=now_wire,
            )
            # Re-run FULL pre-wire guard immediately AFTER unsend against `working_rev`
            # so an opt-out/thread move arriving during unsend aborts replacement cleanly!
            post_unsend_block = await _fresh_prewire_guard(
                aid, fid,
                lease_tok=lease_tok,
                expected_revision=working_rev,
                admitted_epoch=admitted_epoch,
                since_at=since_at,
                last_in_id=last_in_id,
                last_out_id=last_out_id,
                seen_msg_ids=seen_msg_ids,
                allow_welcome=allow_welcome,
                now=datetime.utcnow(),
                is_p1=is_p1,
                trigger_msg_id=trigger_msg_id,
                trigger_body=trigger_body,
            )
            if post_unsend_block is not None:
                next_c = cancelled_attempts + 1
                c_status = "suppressed" if next_c >= _MAX_CANCELLED_ATTEMPTS else "cancelled"
                await _er.complete_effect_by_key(
                    aid, fid, source_event, res_action, status=c_status,
                    meta={"why": f"post_unsend:{post_unsend_block}", "attempts": res_attempts, "cancelled_attempts": next_c},
                )
                return False, post_unsend_block, None

        # Lazily create detour CatalogItem ONLY right before live wire send (never on dry_run!)
        if (
            tr.action == _fsm.ACT_SEND_DETOUR_OFFER
            and step is not None
            and int(step.item_id or 0) <= 0
            and media_ids
        ):
            _dsid, new_item_id = await _mon.ensure_detour_catalog_item(
                aid,
                int(media_ids[0]),
                label=step.label,
                description=step.description_for_ai,
                duration_sec=int(step.duration_sec or 0),
                price_cents=int(price_cents),
                kind=step.kind or "video",
            )
            step = replace(step, item_id=int(new_item_id))
            tr = replace(tr, step=step)

        is_detour_wire = bool(
            is_priced and (
                tr.action == _fsm.ACT_SEND_DETOUR_OFFER
                or tr.next_state.phase == _fsm.PHASE_DETOUR
                or (step is not None and _fsm.is_detour_key(step.step_key))
            )
        )
        eff_unsend_min = int(auto_unsend_minutes) if (is_priced and aggressive_sales_active and auto_unsend_minutes > 0) else 0
        pre_meta: dict[str, Any] = {
            "action": tr.action,
            "step_key": step.step_key if step else None,
            "script_id": tr.next_state.active_script_id,
            "inbound_msg_id": tr.next_state.last_in_id,
            "body": text,
            "attempts": res_attempts + 1,
            "cancelled_attempts": cancelled_attempts,
            "auto_unsend_minutes": eff_unsend_min,
            "reprice_used": bool(tr.next_state.open_offer_reprice_used),
            **_recovery_meta(tr),
        }
        if tr.p15_bonus_media_id is not None:
            pre_meta["p15_bonus_media_id"] = int(tr.p15_bonus_media_id)
        if is_p15_bonus and tr.details and tr.details.get("entry_msg_id"):
            pre_meta["entry_msg_id"] = int(tr.details["entry_msg_id"])
            pre_meta["p15_invite_delay_s"] = int(p15_invite_delay_s or 180)
            pre_meta["use_llm"] = bool(use_llm)
            pre_meta["use_jev"] = bool(use_jev)
            pre_meta["use_p14_resolver"] = bool(use_p14_resolver)
            if model_override:
                pre_meta["model"] = str(model_override)
        if is_detour_wire:
            pre_meta["detour_offer"] = True
            if tr.next_state.home_script_id is not None:
                pre_meta["home_script_id"] = int(tr.next_state.home_script_id)
            if tr.next_state.home_step_position is not None:
                pre_meta["home_step_position"] = int(tr.next_state.home_step_position)
        await _er.update_effect_metadata(
            res_id,
            item_id=int(step.item_id) if step else None,
            media_ids=media_ids,
            price_cents=price_cents,
            meta=pre_meta,
        )
        # On a timer turn he wrote nothing: the flag is about her own draft.
        if tr.action == _fsm.ACT_MINOR_DEFLECT and res_action == "inbound_turn":
            await _tips.cancel_owed(aid, fid)
        marking_sent = True
        blocked_why = await _er.start_wire(
            res_id, account_id=aid, fan_id=fid, lease_token=lease_tok,
            admitted_epoch=admitted_epoch, check_owner=not is_p15_bonus,
        )
        if blocked_why is not None:
            next_c = cancelled_attempts + 1
            c_status = "suppressed" if next_c >= _MAX_CANCELLED_ATTEMPTS else "cancelled"
            await _er.complete_effect_by_key(
                aid, fid, source_event, res_action, status=c_status,
                meta={"why": blocked_why, "attempts": res_attempts, "cancelled_attempts": next_c},
            )
            return False, blocked_why, None

        if hype_offer_id is not None or stalled_offer_id is not None:
            late_why = await _fresh_prewire_guard(
                aid, fid,
                lease_tok=lease_tok,
                expected_revision=working_rev,
                admitted_epoch=admitted_epoch,
                since_at=since_at,
                last_in_id=last_in_id,
                last_out_id=last_out_id,
                seen_msg_ids=seen_msg_ids,
                allow_welcome=allow_welcome,
                now=datetime.utcnow(),
                trigger_msg_id=trigger_msg_id,
                trigger_body=trigger_body,
                hype_offer_id=hype_offer_id,
                stalled_offer_id=stalled_offer_id,
            )
            if late_why is not None:
                next_c = cancelled_attempts + 1
                await _er.complete_effect(
                    res_id, status="suppressed" if next_c >= _MAX_CANCELLED_ATTEMPTS else "cancelled",
                    meta={"why": late_why, "attempts": res_attempts, "cancelled_attempts": next_c},
                )
                return False, late_why, None
    except BaseException as pre_exc:
        next_att = res_attempts + 1
        if isinstance(pre_exc, asyncio.CancelledError):
            p_status = "cancelled"
            p_att = res_attempts
        elif is_p15_bonus:
            # Paid P15 bonuses are NEVER silently suppressed at attempt 2 inside
            # `_execute_send_pipeline`; `_run_p15_bonus_timer` enforces `_P15_BONUS_MAX_ATTEMPTS`
            # and escalates to `HOLD_HUMAN` when exhausted.
            p_status = "failed"
            p_att = next_att
        else:
            p_status = "suppressed" if next_att >= _MAX_PREWIRE_ATTEMPTS else "failed"
            p_att = next_att
        # Before `start_wire` a `sent` row can only be another run's real send.
        await asyncio.shield(_er.complete_effect(
            res_id, status=p_status, only_from=("reserved", "sent") if marking_sent else ("reserved",),
            meta={
                "why": f"prewire_exc:{type(pre_exc).__name__}",
                "attempts": p_att,
                "cancelled_attempts": cancelled_attempts,
            },
        ))
        raise

    send_kwargs: dict[str, Any] = {}
    if media_ids:
        send_kwargs["media_files"] = media_ids
    if preview_ids:
        send_kwargs["previews"] = preview_ids
    if price_cents > 0:
        send_kwargs["price"] = round(price_cents / 100.0, 2)
    if reply_to_msg_id is not None:
        send_kwargs["reply_to_message_id"] = int(reply_to_msg_id)

    # Multi-bubble delivery for free text-only replies (`split_for_bubbles`), keeping
    # media/priced sends atomic in a single bubble so attachments never split.
    # Each bubble is sent individually with a live pre-send guard between bubbles and
    # immediate attribution; once ANY bubble is accepted by OF, the reservation is
    # NEVER downgraded to `failed` (settled as partial/confirmed with each bubble's
    # OWN text so a 429/timeout on bubble 2 NEVER re-sends bubble 1!).
    send_bubbles = (
        [b for b in bubbles if b and b.strip()]
        if (bubbles and not media_ids and price_cents == 0 and len(bubbles) > 1)
        else [text]
    )
    if not send_bubbles:
        send_bubbles = [text]

    cancelled_during_send = False
    accepted_bubbles: list[tuple[int, str]] = []
    attributed_mids: set[int] = set()
    send_exc: Exception | None = None
    partial_stop_reason: str | None = None
    dynamic_seen = set(seen_msg_ids)
    cur_last_out = last_out_id

    for b_idx, btxt in enumerate(send_bubbles):
        if b_idx >= 1:
            if cancelled_during_send:
                partial_stop_reason = "cancelled_between_bubbles"
                break
            try:
                between_block = await _fresh_prewire_guard(
                    aid, fid,
                    lease_tok=lease_tok,
                    expected_revision=working_rev,
                    admitted_epoch=admitted_epoch,
                    since_at=since_at,
                    last_in_id=last_in_id,
                    last_out_id=cur_last_out,
                    seen_msg_ids=frozenset(dynamic_seen),
                    allow_welcome=allow_welcome,
                    now=datetime.utcnow(),
                    is_p1=is_p1,
                    is_p15_bonus=is_p15_bonus,
                    trigger_msg_id=trigger_msg_id,
                    trigger_body=trigger_body,
                    hype_offer_id=hype_offer_id,
                    bonus_entry_msg_id=(tr.details or {}).get("entry_msg_id"),
                )
            except asyncio.CancelledError:
                cancelled_during_send = True
                partial_stop_reason = "cancelled_between_bubbles"
                break
            if between_block is not None:
                partial_stop_reason = f"between_bubbles:{between_block}"
                break

        kw = dict(send_kwargs) if b_idx == 0 else {}
        send_task = asyncio.create_task(asyncio.to_thread(client.send_message, fid, btxt, **kw))
        raw_resp: Any = None
        bubble_exc: Exception | None = None
        while not send_task.done():
            try:
                raw_resp = await asyncio.shield(send_task)
            except asyncio.CancelledError:
                cancelled_during_send = True
            except Exception as exc:
                bubble_exc = exc
                break
        if bubble_exc is None and send_task.done():
            try:
                raw_resp = send_task.result()
            except Exception as exc:
                bubble_exc = exc

        if bubble_exc is not None:
            send_exc = bubble_exc
            if accepted_bubbles:
                partial_stop_reason = f"bubble_{b_idx + 1}_error:{type(bubble_exc).__name__}"
            break

        b_mid = int((raw_resp or {}).get("id") or 0) if isinstance(raw_resp, dict) else 0
        # If media was requested and OF explicitly returned empty `media: []`,
        # record the accepted provider ID + attribution so the echoed message never
        # looks like a human reply, mark the reservation suppressed, and fail closed
        # rather than falsely confirming media delivery (`Codex #3`, `SF6-m1`).
        if (
            b_idx == 0
            and media_ids
            and isinstance(raw_resp, dict)
            and "media" in raw_resp
            and isinstance(raw_resp.get("media"), list)
            and len(raw_resp["media"]) == 0
        ):
            if b_mid > 0:
                await asyncio.shield(write_outbound_attribution(
                    account_id=aid,
                    fan_id=fid,
                    message_id=b_mid,
                    sent_by_employee_id=None,
                    body=btxt,
                    price_cents=0,
                    created_at=datetime.utcnow(),
                    automation_kind=(BONUS_AUTOMATION_KIND if is_p15_bonus else ENGINE_KIND),
                    emit_live=True,
                ))
            if res_id is not None:
                await asyncio.shield(_er.complete_effect(
                    res_id, status="suppressed", provider_message_id=(b_mid if b_mid > 0 else None),
                    meta={"why": "missing_media_attachment", **_recovery_meta(tr)},
                ))
            return False, "missing_media_attachment", None
        if b_mid <= 0:
            if accepted_bubbles:
                partial_stop_reason = f"bubble_{b_idx + 1}_missing_id"
            break
        accepted_bubbles.append((b_mid, btxt))
        dynamic_seen.add(b_mid)
        cur_last_out = b_mid
        # Immediately write attribution for every non-final bubble (and before any
        # subsequent bubble can fail!) so an accepted bubble can NEVER appear as human.
        if b_idx < len(send_bubbles) - 1:
            attr_task = asyncio.create_task(write_outbound_attribution(
                account_id=aid,
                fan_id=fid,
                message_id=b_mid,
                sent_by_employee_id=None,
                body=btxt,
                price_cents=0,
                created_at=datetime.utcnow(),
                automation_kind=(BONUS_AUTOMATION_KIND if is_p15_bonus else ENGINE_KIND),
                emit_live=True,
            ))
            while not attr_task.done():
                try:
                    await asyncio.shield(attr_task)
                except asyncio.CancelledError:
                    cancelled_during_send = True
            if attr_task.done():
                attr_task.result()
            attributed_mids.add(b_mid)

    if not accepted_bubbles:
        if send_exc is not None:
            if _er.is_uncertain_send_error(send_exc):
                log.warning("script_send_uncertain account=%s fan=%s err=%s", aid, fid, send_exc)
                if cancelled_during_send:
                    raise asyncio.CancelledError()
                return False, "uncertain_send_error", None
            media_rej = bool(media_ids and is_media_rejected_error(send_exc))
            if not media_rej:
                await asyncio.shield(skip_unreachable_fan(aid, fid, send_exc, log=log))
            next_status = (
                "failed" if is_p15_bonus
                else ("suppressed" if (res_attempts + 1) >= _MAX_PREWIRE_ATTEMPTS else "failed")
            )
            if marking_sent:
                # Only refused media ends what he is owed, so any other refusal drops `covered_offer_id`.
                still_owed = tr.action == _fsm.ACT_DELIVER_TIPPED_OFFER and not media_rej
                await asyncio.shield(
                    _er.downgrade_sent_effect(
                        aid, fid, source_event, res_action, part=0, status=next_status,
                        meta={
                            "why": f"prewire_send_error:{type(send_exc).__name__}",
                            "attempts": res_attempts + 1,
                            "cancelled_attempts": cancelled_attempts,
                        } if still_owed else None,
                    )
                )
                if still_owed:
                    await asyncio.shield(_tips.note_refused(
                        aid, fid, source_event, tr.details["covered_offer_id"], reply_epoch=reply_epoch))
            if cancelled_during_send:
                raise asyncio.CancelledError()
            if media_rej:
                return False, f"media_rejected:{type(send_exc).__name__}", None
            if is_unreachable_fan_error(send_exc):
                return False, f"unreachable_fan:{type(send_exc).__name__}", None
            return False, f"prewire_send_error:{type(send_exc).__name__}", None
        if cancelled_during_send:
            raise asyncio.CancelledError()
        return False, "missing_provider_message_id", None

    # At least 1 bubble was accepted by OF -> settle durably with the LAST accepted
    # bubble's OWN text & ID (NEVER re-sending bubble 1 and NEVER storing joined text!).
    prov_mid, final_bubble_text = accepted_bubbles[-1]
    extra_det: dict[str, Any] | None = None
    if len(accepted_bubbles) < len(send_bubbles):
        extra_det = {
            "partial_bubbles_sent": len(accepted_bubbles),
            "planned_bubbles": len(send_bubbles),
            "partial_stop_reason": partial_stop_reason or "partial",
        }
        if send_exc is not None and not _er.is_uncertain_send_error(send_exc):
            await asyncio.shield(skip_unreachable_fan(aid, fid, send_exc, log=log))

    # Keep the outer coroutine (and fan lease!) alive until the post-wire commit
    # task actually completes, even if repeated CancelledErrors arrive!
    commit_task = asyncio.create_task(
        _shielded_post_wire_commit(
            aid, fid,
            prov_mid=prov_mid,
            text=final_bubble_text,
            price_cents=price_cents,
            media_ids=media_ids,
            tr=tr,
            snap_before=snap_before,
            res_id=res_id,
            expected_revision=working_rev,
            reply_epoch=reply_epoch,
            run_id=run_id,
            now=datetime.utcnow(),
            is_p1=is_p1,
            is_p15_bonus=is_p15_bonus,
            is_p15_invite=is_p15_invite,
            auto_unsend_minutes=auto_unsend_minutes,
            aggressive_sales_active=aggressive_sales_active,
            p15_invite_delay_s=p15_invite_delay_s,
            use_llm=use_llm,
            use_jev=use_jev,
            use_p14_resolver=use_p14_resolver,
            model_override=model_override,
            turn_ms=turn_ms,
            extra_details=extra_det,
            tuning_details=tuning_details,
            skip_attribution=(prov_mid in attributed_mids),
            trigger_msg_id=trigger_msg_id,
            is_hype=hype_offer_id is not None,
        )
    )
    new_offer_id: int | None = None
    while not commit_task.done():
        try:
            new_offer_id = await asyncio.shield(commit_task)
        except asyncio.CancelledError:
            cancelled_during_send = True
    if commit_task.done():
        new_offer_id = commit_task.result()

    if cancelled_during_send:
        raise asyncio.CancelledError()
    return True, ("sent_partial" if extra_det else "sent"), new_offer_id


# ── Persist non-sending terminal state (`HOLD_HUMAN` / `ACT_NOOP`) with CAS ──


async def _persist_cursor_or_hold(
    account_id: str,
    fan_id: int,
    *,
    tr: _fsm.TransitionResult,
    expected_revision: int,
    snap_before: _fsm.FanSnapshot,
    now: datetime,
    run_id: int,
    reply_epoch: int,
    pop_p15_owed_entry: int | None = None,
    details: dict[str, Any] | None = None,
) -> bool:
    aid, fid = str(account_id), int(fan_id)
    for _attempt in range(3):
        saved_phase: str | None = None
        async with get_session() as s:
            await _ppv_reconcile.begin_immediate(s)
            row = await s.get(ScriptFanState, (aid, fid))
            cur_rev = int(row.revision or 0) if row is not None else 0
            if _attempt == 0:
                target_snap = tr.next_state
                exp_rev = expected_revision
            else:
                if row is None:
                    target_snap = tr.next_state
                    exp_rev = 0
                else:
                    latest = _cat.row_to_snapshot(row)
                    if pop_p15_owed_entry is not None:
                        latest, _rem_q, _next_h = _fsm.pop_p15_owed(
                            latest, pop_p15_owed_entry, clear_bonus_when_empty=True
                        )
                    incoming_hard_stop = (
                        tr.action == _fsm.ACT_HOLD_HUMAN
                        and tr.next_state.hold_reason == "hard_stop_hold_human"
                    )
                    if incoming_hard_stop:
                        eff_hold_at = tr.next_state.hold_at or now
                        eff_hold_reason = "hard_stop_hold_human"
                    elif tr.action == _fsm.ACT_HOLD_HUMAN:
                        eff_hold_at = latest.hold_at or tr.next_state.hold_at or now
                        eff_hold_reason = (
                            latest.hold_reason
                            if (latest.phase == _fsm.PHASE_HOLD_HUMAN and latest.hold_reason)
                            else (tr.next_state.hold_reason or tr.reason)
                        )
                    else:
                        eff_hold_at = latest.hold_at
                        eff_hold_reason = latest.hold_reason
                    merge_kw: dict[str, Any] = {
                        "phase": (
                            _fsm.PHASE_HOLD_HUMAN
                            if tr.action == _fsm.ACT_HOLD_HUMAN
                            else latest.phase
                        ),
                        "hold_at": eff_hold_at,
                        "hold_reason": eff_hold_reason,
                        "last_in_id": tr.next_state.last_in_id or latest.last_in_id,
                        "last_in_at": tr.next_state.last_in_at or latest.last_in_at,
                        "last_event_at": now,
                        **_fsm.turn_changes(snap_before, tr.next_state),
                    }
                    # Honor explicit `clear_fields` from the FSM instead of brittle reason checks!
                    for cf in (tr.clear_fields or ()):
                        if cf in ("p15_owed_entry_msg_id", "p15_bonus_media_id", "p15_bonus_offer_id") and latest.all_p15_owed_ids:
                            continue
                        if hasattr(latest, cf):
                            merge_kw[cf] = None
                    target_snap = replace(latest, **merge_kw)
                    exp_rev = cur_rev
            ok, _ = await _cat.cas_save_fan_snapshot_in_session(
                s, target_snap, expected_revision=exp_rev, now=now
            )
            if ok:
                saved_phase = target_snap.phase
            else:
                await s.rollback()
        if saved_phase is not None:
            await _er.record_decision(
                aid, fid,
                run_id=run_id,
                engine=ENGINE_KIND,
                engine_version=ENGINE_VERSION,
                reply_epoch=reply_epoch,
                event_type=_fsm.EV_INBOUND_BURST,
                action=tr.action,
                phase_before=tr.next_state.phase,
                phase_after=saved_phase,
                reason=tr.reason,
                details=details,
            )
            return True
    return False


async def _save_stop_mark(
    account_id: str, fan_id: int, mark: str | None, *, snap: _fsm.FanSnapshot, res_id: int | None, now: datetime,
) -> int:
    """Set or lift `STOP_QUIET` before she writes, so neither a failed reply nor a lost revision race
    loses it. Returns the revision to go on with: when somebody else saved this fan since `snap`,
    that stays the old one and the pre-wire guard still sees their change."""
    aid, fid = str(account_id), int(fan_id)
    async with get_session() as s:
        await _ppv_reconcile.begin_immediate(s)
        row = await s.get(ScriptFanState, (aid, fid))
        cur = _cat.row_to_snapshot(row) if row is not None else replace(snap, revision=0)
        if cur.phase == _fsm.PHASE_HOLD_HUMAN:
            return snap.revision
        ok, rev = await _cat.cas_save_fan_snapshot_in_session(
            s, replace(cur, hold_reason=mark), expected_revision=cur.revision, now=now)
        if not ok or cur.revision != snap.revision:
            return snap.revision
        if res_id is not None:    # orphan recovery compares the two
            await s.execute(update(ScriptEffectReservation).where(
                ScriptEffectReservation.id == res_id).values(state_revision=rev))
    return rev


async def _restart_asks(account_id: str, fan_id: int, tr: _fsm.TransitionResult) -> None:
    """Her offer did not go out. Without this every later message of his meets the same failing offer."""
    if tr.action not in _fsm.PRICED_ACTIONS:
        return
    async with get_session() as s:
        await _ppv_reconcile.begin_immediate(s)
        row = await s.get(ScriptFanState, (str(account_id), int(fan_id)))
        cur = _cat.row_to_snapshot(row) if row is not None else None
        if cur is not None and cur.qualify_asks:
            await _cat.cas_save_fan_snapshot_in_session(
                s, replace(cur, qualify_asks=0, qualify_step=None), expected_revision=cur.revision)


# ── P1 Post-Buy Timer Runner ─────────────────────────────────────────────────


def _demote_deflection(
    tr: _fsm.TransitionResult,
    *,
    wres: _writer.WriterResult,
    base_snap: _fsm.FanSnapshot,
    now: datetime,
    inbound_msg_id: int | None = None,
    inbound_at: datetime | None = None,
    clear_p15_invite_pending: bool = False,
    clear_p1_pending: bool = False,
) -> tuple[_fsm.TransitionResult, bool]:
    """Journal and save what was said, not what was planned.

    An under-18 deflection becomes `minor_deflect`; a deflected invite becomes `chat_warm`. Other
    deflected turns keep their action and only stop counting as a pitch, except a free teaser: its
    media went out, so it still asks. Returns the transition and whether it was replaced."""
    action, reason = _fsm.ACT_MINOR_DEFLECT, "outbound_minor_scenario_deflect"
    if wres.deflected:
        if tr.action == _fsm.ACT_SEND_FREE_TEASER:
            return tr, False
        if tr.action != _fsm.ACT_P15_NEXT_ROUND_INVITE:
            return replace(tr, next_state=replace(tr.next_state, last_out_was_pitch=False)), False
        action, reason = _fsm.ACT_CHAT_WARM, "outbound_deflection"
    elif wres.fallback_reason != _writer.OUTBOUND_MINOR_SCENARIO_REASON or tr.action == _fsm.ACT_MINOR_DEFLECT:
        return tr, False
    upd: dict[str, Any] = {
        "last_event_at": now,
        "last_out_was_pitch": False,
        "exit_sent": False,
    }
    clear_f: list[str] = []
    if inbound_msg_id is not None:
        upd["last_in_id"] = inbound_msg_id
        upd["last_in_at"] = inbound_at
    if clear_p15_invite_pending:
        upd["p15_invite_pending_entry_msg_id"] = None
        upd["p15_invite_open"] = False
        clear_f.append("p15_invite_pending_entry_msg_id")
    if clear_p1_pending:
        upd["pending_post_buy_offer_id"] = None
        upd["pending_post_buy_step_label"] = None
        clear_f.extend(("pending_post_buy_offer_id", "pending_post_buy_step_label"))
    return (
        _fsm.TransitionResult(
            action=action,
            next_state=replace(base_snap, **upd),
            reason=reason,
            fold_post_buy=False,
            clear_fields=tuple(clear_f),
            intent=tr.intent,
        ),
        True,
    )


async def _write_and_send_timer_turn(
    aid: str,
    fid: int,
    *,
    label: str,
    source_event: str,
    res_action: str,
    tr: _fsm.TransitionResult,
    snap: _fsm.FanSnapshot,
    thread: list[NormMsg],
    since_at: datetime | None,
    lease_tok: str,
    client_holder: list[Any],
    admitted_epoch: int | None,
    reply_epoch: int,
    run_id: int,
    dry_run: bool,
    use_llm: bool,
    use_jev: bool,
    model_override: str | None,
    unlocked_label: str | None = None,
    tipped: bool = False,
    media_facts: _writer.GroundedMediaFacts | None = None,
    is_p1: bool = False,
    hype_offer_id: int | None = None,
) -> dict[str, Any]:
    """Reserve, write and send one free timer line (P1, post-PPV hype)."""
    prev_st, prev_meta = await _er.get_effect_meta(aid, fid, source_event, res_action)
    if prev_st in ("sent", "confirmed", "suppressed"):
        return {"status": "ok", "reason": f"{label}_already_{prev_st}", "replies_sent": 0}

    res_id = None
    if not dry_run:
        won, res_id = await _er.reserve_effect(
            aid, fid, source_event, res_action,
            engine=ENGINE_KIND, reply_epoch=reply_epoch, state_revision=snap.revision,
            meta=prev_meta,
        )
        if not won:
            return {"status": "ok", "reason": f"{label}_reservation_lost", "replies_sent": 0}

    fan_name = await _load_fan_name(aid, fid)
    her_lines = [m.body for m in thread if m.direction == "out" and m.body][-8:]
    recent_lines = [f"{'her' if m.direction == 'out' else 'fan'}: {m.body}" for m in thread if m.body][-8:]
    try:
        wres = await _writer.write_script_reply(
            aid, fid,
            action=tr.action,
            fan_name=fan_name,
            fan_burst_text="",
            recent_thread_lines=recent_lines,
            her_recent_lines=her_lines,
            media_facts=media_facts,
            unlocked_label=unlocked_label,
            tipped=tipped,
            **_fsm.writer_offer_facts(snap, tr),
            use_llm=use_llm,
            use_jev_validator=use_jev,
            model_override=model_override,
        )
    except BaseException as exc:
        if res_id is not None:
            prev_att = int(prev_meta.get("attempts") or 0)
            prev_canc = int(prev_meta.get("cancelled_attempts") or 0)
            if isinstance(exc, (asyncio.CancelledError, llm_client.LLMCapExceeded)):
                next_st = "cancelled"
                next_att = prev_att
            else:
                next_att = prev_att + 1
                next_st = "suppressed" if next_att >= _MAX_PREWIRE_ATTEMPTS else "failed"
            await asyncio.shield(
                _er.complete_effect_by_key(
                    aid, fid, source_event, res_action, status=next_st,
                    meta={
                        "why": f"{label}_pre_send_exception:{type(exc).__name__}",
                        "attempts": next_att,
                        "cancelled_attempts": prev_canc,
                    },
                )
            )
        raise
    fb_reasons = {wres.fallback_reason or "unknown": 1} if wres.is_fallback else {}
    owner_rej = _count_reason_codes(wres.owner_reject_reasons)
    jev_miss = _count_reason_codes(wres.jev_missing_reasons)
    jev_log = _count_reason_codes(wres.jev_logged_reasons)
    jev_unavail = int(wres.jev_unavailable_count)
    timer_tuning = _build_jev_tuning_details(None, wres)
    if wres.failed_closed or not wres.text:
        if res_id is not None:
            await _er.complete_effect_by_key(aid, fid, source_event, res_action, status="suppressed")
        if not dry_run:
            fc_det = dict(timer_tuning) if timer_tuning else {}
            intended_p = int(tr.price_cents) if (tr.action in _fsm.PRICED_ACTIONS and tr.price_cents > 0) else 0
            if intended_p > 0:
                fc_det["intended_price_cents"] = intended_p
            fc_det["intended_reason"] = tr.reason
            gate = fc_det.get("draft_block_rule") or wres.reason
            await _er.record_decision(
                aid, fid,
                run_id=run_id,
                engine=ENGINE_KIND,
                engine_version=ENGINE_VERSION,
                reply_epoch=reply_epoch,
                event_type=(_fsm.EV_P1_TIMER if is_p1 else _fsm.EV_POST_PPV_HYPE_TIMER),
                action=tr.action,
                phase_before=snap.phase,
                phase_after=snap.phase,
                reason=f"blocked:{gate}",
                gate_blocked=gate,
                price_cents=0,
                details=fc_det,
            )
        return {
            "status": "ok",
            "reason": wres.reason,
            "replies_sent": 0,
            "fallbacks": 1 if wres.is_fallback else 0,
            "fallback_reasons": fb_reasons,
            "owner_caption_rejects": owner_rej,
            "jev_outbound_missing": jev_miss,
            "jev_outbound_logged": jev_log,
            "jev_outbound_unavailable": jev_unavail,
            "errors": 1,
        }

    tr, _demoted = _demote_deflection(
        tr,
        wres=wres,
        base_snap=snap,
        now=tr.next_state.last_event_at or datetime.utcnow(),
        clear_p1_pending=is_p1,
    )

    ok, why, _oid = await _execute_send_pipeline(
        aid, fid,
        tr=tr, snap_before=snap, text=wres.text,
        source_event=source_event, res_action=res_action,
        res_id=res_id,
        res_attempts=int(prev_meta.get("attempts") or 0),
        cancelled_attempts=int(prev_meta.get("cancelled_attempts") or 0),
        lease_tok=lease_tok, client_holder=client_holder,
        admitted_epoch=admitted_epoch, reply_epoch=reply_epoch,
        since_at=since_at,
        last_in_id=snap.last_in_id,
        last_out_id=snap.last_out_id,
        seen_msg_ids=frozenset(m.message_id for m in thread),
        allow_welcome=False,
        reply_to_msg_id=None,
        dry_run=dry_run,
        is_p1=is_p1,
        bubbles=wres.bubbles,
        run_id=run_id,
        hype_offer_id=hype_offer_id,
        tuning_details=timer_tuning,
    )
    return {
        "status": "ok",
        "reason": why,
        "replies_sent": 1 if (ok and not dry_run) else 0,
        "would_send": 1 if (ok and dry_run) else 0,
        "fallbacks": 1 if wres.is_fallback else 0,
        "fallback_reasons": fb_reasons,
        "owner_caption_rejects": owner_rej,
        "jev_outbound_missing": jev_miss,
        "jev_outbound_logged": jev_log,
        "jev_outbound_unavailable": jev_unavail,
        "errors": 0 if ok else 1,
    }


async def _run_p1_timer(
    account_id: str,
    payload: dict[str, Any],
    *,
    dry_run: bool,
    use_llm: bool,
    use_jev: bool = True,
    use_p14_resolver: bool = True,
    model_override: str | None,
    admitted_epoch: int | None,
    reply_epoch: int,
    run_id: int,
) -> dict[str, Any]:
    aid = str(account_id)
    fid = int(payload.get("fan_id") or 0)
    offer_id = int(payload.get("offer_id") or 0)
    p1_retry = int(payload.get("_p1_retry") or 0)
    if not fid or not offer_id:
        return {"status": "skipped", "reason": "p1_missing_ids", "replies_sent": 0}

    now = datetime.utcnow()
    cfg_p1 = await _cat.load_script_config(aid)
    if not cfg_p1.get("enabled", False):
        return {"status": "skipped", "reason": "script_chatter_disabled", "replies_sent": 0}
    if fid in await _hard_excluded_fans(aid, {fid}, now):
        return {"status": "ok", "reason": "p1_hard_excluded", "replies_sent": 0}
    allowed_p1_aud, _ = await audience_include.audience_allows_fan(aid, fid, kind=ENGINE_KIND)
    if not allowed_p1_aud:
        return {"status": "ok", "reason": "p1_audience_excluded", "replies_sent": 0}

    # Exempt ONLY short bot cooldowns (<= 5 min); respect multi-hour/7-day human pauses!
    async with get_session() as s:
        f_p1_row = await s.get(Fan, (aid, fid))
        p1_offer_row = await s.get(ContentOffer, int(offer_id))
        still_paid = False
        if p1_offer_row is not None and p1_offer_row.account_id == aid and int(p1_offer_row.fan_id) == fid:
            still_paid, _ptok, _pat = await _rec.verify_paid_in_session(s, aid, fid, p1_offer_row, now=now)
            still_paid = still_paid or p1_offer_row.resolved_by == _rec.TIP_DELIVERED
    if (
        f_p1_row is not None
        and f_p1_row.automation_paused_until is not None
        and f_p1_row.automation_paused_until > now + timedelta(seconds=max(_REPLY_COOLDOWN_S + 60, 300))
    ):
        return {"status": "ok", "reason": "p1_fan_paused", "replies_sent": 0}
    if not still_paid:
        # Transaction reversed/refunded between settlement and P1 timer! Clear pending P1 cleanly.
        snap_rev = await _cat.load_fan_snapshot(aid, fid, now=now)
        if snap_rev.pending_post_buy_offer_id == offer_id and not dry_run:
            tr_clr = _fsm.TransitionResult(
                action=_fsm.ACT_NOOP,
                next_state=replace(snap_rev, pending_post_buy_offer_id=None, pending_post_buy_step_label=None),
                reason="p1_payment_no_longer_valid",
                clear_fields=("pending_post_buy_offer_id", "pending_post_buy_step_label"),
            )
            await _persist_cursor_or_hold(
                aid, fid, tr=tr_clr, expected_revision=snap_rev.revision, snap_before=snap_rev,
                now=now, run_id=run_id, reply_epoch=reply_epoch,
            )
        return {"status": "ok", "reason": "p1_payment_reversed_or_unpaid", "replies_sent": 0}

    lease_tok = await ax.acquire_fan_lease_token(aid, fid, ENGINE_KIND)
    if lease_tok is None:
        if not dry_run and p1_retry < _P1_BUSY_MAX_RETRIES:
            rq_p1 = {
                **payload,
                "_p1_retry": p1_retry + 1,
                "use_llm": bool(use_llm),
                "use_jev": bool(use_jev),
                "use_p14_resolver": bool(use_p14_resolver),
                "dry_run": bool(dry_run),
            }
            if model_override:
                rq_p1["model"] = str(model_override)
            async with get_session() as s:
                s.add(ScheduledJob(
                    account_id=aid,
                    kind=ENGINE_KIND,
                    payload_json=json.dumps(rq_p1),
                    run_at=now + timedelta(seconds=_P1_BUSY_RETRY_S),
                    status="pending",
                ))
        return {"status": "ok", "skipped_locked": 1, "replies_sent": 0}

    client_holder: list[Any] = [None]
    try:
        snap = await _cat.load_fan_snapshot(aid, fid, now=now)
        unlocked_at = _cat._parse_dt(payload.get("unlocked_at")) or snap.last_event_at
        thread = await _load_normalized_thread(
            aid, fid, limit=12,
            human_since=unlocked_at or datetime.min, burst_since=snap.last_in_at or datetime.min)

        # Defer P1 whenever ANY unanswered inbound message exists (even before/at unlock,
        # so P1 NEVER swallows a fan's question or opt-out!) OR any fan/human turn after unlock.
        unanswered_in = _extract_unanswered_burst(thread, snap=snap, allow_welcome=False)
        fan_replied = bool(unanswered_in)
        human_replied = False
        for m in thread:
            if unlocked_at is not None and m.created_at is not None and m.created_at <= unlocked_at:
                continue
            if m.direction == "in" and not m.is_synthetic_tip:
                fan_replied = True
            elif _is_human_outbound(m):
                human_replied = True

        ev = _fsm.TurnEvent(
            kind=_fsm.EV_P1_TIMER,
            now=now,
            unlocked_offer_id=offer_id,
            fan_replied_since_unlock=fan_replied,
            human_replied_since_unlock=human_replied,
        )
        tr = _fsm.transition(snap, ev, _fsm.TurnFacts())
        if tr.action == _fsm.ACT_NOOP:
            if tr.next_state != snap and not dry_run:
                await _persist_cursor_or_hold(
                    aid, fid, tr=tr, expected_revision=snap.revision, snap_before=snap,
                    now=now, run_id=run_id, reply_epoch=reply_epoch,
                )
            return {"status": "ok", "reason": tr.reason, "replies_sent": 0}

        return await _write_and_send_timer_turn(
            aid, fid,
            label="p1", source_event=f"p1:{offer_id}", res_action="p1_post_buy",
            tr=tr, snap=snap, thread=thread, since_at=unlocked_at,
            unlocked_label=snap.pending_post_buy_step_label, is_p1=True,
            tipped=p1_offer_row.resolved_by == _rec.TIP_DELIVERED,
            lease_tok=lease_tok, client_holder=client_holder,
            admitted_epoch=admitted_epoch, reply_epoch=reply_epoch, run_id=run_id,
            dry_run=dry_run, use_llm=use_llm, use_jev=use_jev, model_override=model_override,
        )
    finally:
        await asyncio.shield(ax.release_fan_lease(aid, fid, holder=ENGINE_KIND, token=lease_tok))


# ── Post-PPV Hype Timer Runner ───────────────────────────────────────────────


def _moved_since_offer(thread: list[NormMsg], snap: _fsm.FanSnapshot, offer_mid: int) -> str:
    for m in thread:
        newer = int(m.message_id) > offer_mid
        after_turn = _is_after_cursor(m.created_at, m.message_id, snap.last_in_at, snap.last_in_id)
        if m.direction == "in" and not m.is_synthetic_tip and (newer or after_turn):
            return "fan_replied"
        if _is_human_outbound(m) and (newer or after_turn):
            return "human_replied"
        if newer and _row_answers_him(m):
            return "other_send"
    return ""


async def _run_post_ppv_hype_timer(
    account_id: str,
    payload: dict[str, Any],
    *,
    dry_run: bool,
    use_llm: bool,
    use_jev: bool = True,
    use_p14_resolver: bool = True,
    model_override: str | None,
    admitted_epoch: int | None,
    reply_epoch: int,
    run_id: int,
) -> dict[str, Any]:
    aid = str(account_id)
    fid = int(payload.get("fan_id") or 0)
    offer_id = int(payload.get("offer_id") or 0)
    if not fid or not offer_id:
        return {"status": "skipped", "reason": "hype_missing_ids", "replies_sent": 0}

    now = datetime.utcnow()
    if not (await _cat.load_script_config(aid)).get("enabled", False):
        return {"status": "skipped", "reason": "script_chatter_disabled", "replies_sent": 0}
    if fid in await _hard_excluded_fans(aid, {fid}, now):
        return {"status": "ok", "reason": "hype_hard_excluded", "replies_sent": 0}
    if not (await audience_include.audience_allows_fan(aid, fid, kind=ENGINE_KIND))[0]:
        return {"status": "ok", "reason": "hype_audience_excluded", "replies_sent": 0}
    if why := await _hype_offer_problem(aid, fid, offer_id):
        return {"status": "ok", "reason": why, "replies_sent": 0}
    if not await _journaled_as_hype(aid, fid, offer_id):
        return {"status": "ok", "reason": "hype_arm_not_journaled", "replies_sent": 0}
    async with get_session() as s:
        offer = await s.get(ContentOffer, offer_id)
        offered_at, offer_mid = offer.offered_at, int(offer.offer_message_id)

    lease_tok = await ax.acquire_fan_lease_token(aid, fid, ENGINE_KIND)
    if lease_tok is None:
        retry_at = now + timedelta(seconds=_HYPE_BUSY_RETRY_S)
        if not dry_run and not _fsm.hype_too_old(offered_at, retry_at):
            async with get_session() as s:
                s.add(ScheduledJob(
                    account_id=aid,
                    kind=ENGINE_KIND,
                    payload_json=json.dumps(payload),
                    run_at=retry_at,
                    status="pending",
                ))
        return {"status": "ok", "skipped_locked": 1, "replies_sent": 0}

    try:
        snap = await _cat.load_fan_snapshot(aid, fid, now=now)
        thread = await _load_normalized_thread(aid, fid, limit=12, human_since=snap.last_in_at or datetime.min)
        tr = _fsm.transition(
            snap,
            _fsm.TurnEvent(
                kind=_fsm.EV_POST_PPV_HYPE_TIMER,
                now=now,
                hype_offer_id=offer_id,
                hype_offered_at=offered_at,
                hype_thread_moved=_moved_since_offer(thread, snap, offer_mid),
            ),
            _fsm.TurnFacts(),
        )
        if tr.action == _fsm.ACT_NOOP:
            return {"status": "ok", "reason": tr.reason, "replies_sent": 0}
        return await _write_and_send_timer_turn(
            aid, fid,
            label="hype", source_event=f"hype:{offer_id}", res_action="post_ppv_hype",
            tr=tr, snap=snap, thread=thread, since_at=snap.last_in_at,
            media_facts=_writer.GroundedMediaFacts(True, "generic"), hype_offer_id=offer_id,
            lease_tok=lease_tok, client_holder=[None],
            admitted_epoch=admitted_epoch, reply_epoch=reply_epoch, run_id=run_id,
            dry_run=dry_run, use_llm=use_llm, use_jev=use_jev, model_override=model_override,
        )
    finally:
        await asyncio.shield(ax.release_fan_lease(aid, fid, holder=ENGINE_KIND, token=lease_tok))


# ── P15 Mystery Box Free Bonus Delivery & +180s Invite Timers ────────────────


async def _run_p15_bonus_timer(
    account_id: str,
    payload: dict[str, Any],
    *,
    dry_run: bool,
    use_llm: bool,
    use_jev: bool = True,
    use_p14_resolver: bool = True,
    model_override: str | None,
    admitted_epoch: int | None,
    reply_epoch: int,
    run_id: int,
) -> dict[str, Any]:
    """Deliver 1 idempotent free unseen bonus video for a verified paid P15 Mystery Box
    entry (`OWED -> DELIVERED`), surviving drain/rollback/hold. Uses deterministic
    verified celebration copy so LLM caps can NEVER stall or drop a paid bonus."""
    aid = str(account_id)
    fid = int(payload.get("fan_id") or 0)
    offer_id = int(payload.get("offer_id") or 0)
    entry_msg_id = int(payload.get("entry_msg_id") or 0)
    p15_retry = int(payload.get("_p15_retry") or 0)
    if not fid or not entry_msg_id:
        return {"status": "skipped", "reason": "p15_bonus_missing_ids", "replies_sent": 0}

    now = datetime.utcnow()

    def _enqueue_bonus_retry_sync(s_db, delay_s: int) -> None:
        rq = {
            **payload,
            "_p15_retry": p15_retry + 1,
            "_reconcile_issuer": ENGINE_KIND,
            "use_llm": False,
            "use_jev": bool(use_jev),
            "use_p14_resolver": bool(use_p14_resolver),
            "dry_run": bool(dry_run),
        }
        if model_override:
            rq["model"] = str(model_override)
        s_db.add(ScheduledJob(
            account_id=aid,
            kind=ENGINE_KIND,
            payload_json=json.dumps(rq),
            run_at=now + timedelta(seconds=delay_s),
            status="pending",
        ))

    # Strict verification: require an exact matching paid ContentOffer for (aid, fid, entry_msg_id)!
    # Missing or mismatched offer rows FAIL CLOSED (never default still_paid=True!).
    async with get_session() as s:
        o_row: ContentOffer | None = None
        if offer_id:
            cand_o = await s.get(ContentOffer, int(offer_id))
            if (
                cand_o is not None
                and cand_o.account_id == aid
                and int(cand_o.fan_id) == fid
                and cand_o.offer_message_id is not None
                and int(cand_o.offer_message_id) == entry_msg_id
            ):
                o_row = cand_o
        else:
            o_row = (await s.execute(
                select(ContentOffer).where(
                    ContentOffer.account_id == aid,
                    ContentOffer.fan_id == fid,
                    ContentOffer.issuer_kind == ENGINE_KIND,
                    ContentOffer.offer_message_id == entry_msg_id,
                ).order_by(ContentOffer.id.desc()).limit(1)
            )).scalar_one_or_none()
        if o_row is None:
            return {"status": "ok", "reason": "p15_bonus_unverified_offer", "replies_sent": 0}
        pay_st, _ptok, _pat = await _rec.classify_offer_payment_in_session(s, aid, fid, o_row, now=now)
        still_paid = pay_st == "paid"

    if not still_paid:
        snap_rev = await _cat.load_fan_snapshot(aid, fid, now=now)
        if pay_st == "reversed" and entry_msg_id in snap_rev.all_p15_owed_ids and not dry_run:
            popped_rev, _rem_rev, _next_rev = _fsm.pop_p15_owed(
                snap_rev, entry_msg_id, clear_bonus_when_empty=True
            )
            tr_clr = _fsm.TransitionResult(
                action=_fsm.ACT_NOOP,
                next_state=popped_rev,
                reason="p15_bonus_payment_reversed",
            )
            await _persist_cursor_or_hold(
                aid, fid, tr=tr_clr, expected_revision=snap_rev.revision, snap_before=snap_rev,
                now=now, run_id=run_id, reply_epoch=reply_epoch,
                pop_p15_owed_entry=entry_msg_id,
            )
        return {"status": "ok", "reason": f"p15_bonus_not_paid:{pay_st}", "replies_sent": 0}

    lease_tok = await ax.acquire_fan_lease_token(aid, fid, ENGINE_KIND)
    if lease_tok is None:
        if not dry_run and p15_retry < _P15_BONUS_BUSY_MAX_RETRIES:
            async with get_session() as s:
                _enqueue_bonus_retry_sync(s, _P15_BONUS_BUSY_RETRY_S)
        return {"status": "ok", "skipped_locked": 1, "replies_sent": 0}

    client_holder: list[Any] = [None]
    try:
        cfg = await _cat.load_script_config(aid)
        snap = await _cat.load_fan_snapshot(aid, fid, now=now)
        if entry_msg_id not in snap.all_p15_owed_ids:
            return {"status": "ok", "reason": "p15_bonus_no_outstanding_debt", "replies_sent": 0}
        # Re-verify entry payment INSIDE the fan lease (`Codex #10`) so a reversal
        # arriving while waiting for the lease never delivers a bonus!
        async with get_session() as s:
            o_fresh = (await s.execute(
                select(ContentOffer).where(
                    ContentOffer.account_id == aid,
                    ContentOffer.fan_id == fid,
                    ContentOffer.issuer_kind == ENGINE_KIND,
                    ContentOffer.offer_message_id == entry_msg_id,
                ).order_by(ContentOffer.id.desc()).limit(1)
            )).scalar_one_or_none()
            if o_fresh is None:
                return {"status": "ok", "reason": "p15_bonus_unverified_offer", "replies_sent": 0}
            fresh_pay_st, _ft, _fa = await _rec.classify_offer_payment_in_session(s, aid, fid, o_fresh, now=now)
        if fresh_pay_st != "paid":
            if fresh_pay_st == "reversed" and not dry_run:
                popped_f, _rf, _hf = _fsm.pop_p15_owed(snap, entry_msg_id, clear_bonus_when_empty=True)
                await _persist_cursor_or_hold(
                    aid, fid,
                    tr=_fsm.TransitionResult(_fsm.ACT_NOOP, popped_f, "p15_bonus_payment_reversed"),
                    expected_revision=snap.revision, snap_before=snap, now=now, run_id=run_id, reply_epoch=reply_epoch,
                    pop_p15_owed_entry=entry_msg_id,
                )
            return {"status": "ok", "reason": f"p15_bonus_not_paid:{fresh_pay_st}", "replies_sent": 0}

        source_event = f"p15_bonus:{entry_msg_id}"
        res_action = "p15_bonus"
        prev_st, prev_meta = await _er.get_effect_meta(aid, fid, source_event, res_action)
        if prev_st in ("sent", "confirmed", "suppressed"):
            return {"status": "ok", "reason": f"p15_bonus_already_{prev_st}", "replies_sent": 0}

        prev_attempts = int(prev_meta.get("attempts") or 0)
        rejected_mids: set[int] = {
            int(x) for x in (prev_meta.get("rejected_bonus_mids") or []) if x
        }
        if prev_attempts >= _P15_BONUS_MAX_ATTEMPTS or await _p15_bonus_blocked(aid, fid):
            tr_cap = _fsm.TransitionResult(
                action=_fsm.ACT_HOLD_HUMAN,
                next_state=replace(
                    snap,
                    phase=_fsm.PHASE_HOLD_HUMAN,
                    hold_at=snap.hold_at or now,
                    hold_reason=(
                        snap.hold_reason
                        if (snap.phase == _fsm.PHASE_HOLD_HUMAN and snap.hold_reason)
                        else "p15_bonus_permanent_stop_or_cap"
                    ),
                ),
                reason="p15_bonus_permanent_stop_or_cap",
            )
            if not dry_run:
                await _er.complete_effect_by_key(
                    aid, fid, source_event, res_action, status="suppressed",
                    meta={**prev_meta, "why": "p15_bonus_permanent_stop_or_cap", "attempts": prev_attempts},
                )
                await _persist_cursor_or_hold(
                    aid, fid, tr=tr_cap, expected_revision=snap.revision, snap_before=snap,
                    now=now, run_id=run_id, reply_epoch=reply_epoch,
                )
            return {"status": "ok", "reason": "p15_bonus_permanent_stop_or_cap", "replies_sent": 0, "errors": 1}

        # Exclude all scripted paid plan media + previously rejected clips so bonus swaps
        # NEVER give away paid finales or retry broken media forever!
        default_plan = await _cat.load_published_revision(aid, cfg.get("active_series_key"))
        active_plan = (
            await _cat.load_revision_by_id(aid, int(snap.active_script_id))
            if snap.active_script_id is not None else default_plan
        ) or default_plan
        _pivot_plan, reserved_media = await _load_next_act(
            aid, fid, active_plan, snap=snap, cfg=cfg, known=(default_plan,)
        )
        plan_excl = reserved_media | rejected_mids

        bonus_mid = int(payload.get("bonus_media_id") or snap.p15_bonus_media_id or 0)
        if (
            not bonus_mid
            or bonus_mid in plan_excl
            or not await _mon.verify_p15_bonus_video_live(aid, bonus_mid, fan_id=fid)
        ):
            repl_mid, repl_why = await _mon.pick_p15_bonus_video(
                aid, fid,
                exclude_media_ids=(plan_excl | ({bonus_mid} if bonus_mid else set())),
                folder_id=cfg.get("p15_bonus_folder_id"),
            )
            if repl_mid is None:
                # Retain `p15_owed_entry_msg_id` on stock-loss escalation so operators
                # clearly see the unfulfilled paid bonus debt in Monitor!
                tr_alert = _fsm.TransitionResult(
                    action=_fsm.ACT_HOLD_HUMAN,
                    next_state=replace(
                        snap,
                        phase=_fsm.PHASE_HOLD_HUMAN,
                        hold_at=snap.hold_at or now,
                        hold_reason=(
                            snap.hold_reason
                            if (snap.phase == _fsm.PHASE_HOLD_HUMAN and snap.hold_reason)
                            else f"p15_bonus_stock_lost:{repl_why}"
                        ),
                        p15_bonus_media_id=None,
                    ),
                    reason=f"p15_bonus_stock_lost:{repl_why}",
                    clear_fields=("p15_bonus_media_id",),
                )
                if not dry_run:
                    await _persist_cursor_or_hold(
                        aid, fid, tr=tr_alert, expected_revision=snap.revision, snap_before=snap,
                        now=now, run_id=run_id, reply_epoch=reply_epoch,
                    )
                return {
                    "status": "ok",
                    "reason": f"p15_bonus_stock_lost:{repl_why}",
                    "replies_sent": 0,
                    "errors": 1,
                }
            bonus_mid = int(repl_mid)

        ev = _fsm.TurnEvent(
            kind=_fsm.EV_P15_BONUS_TIMER,
            now=now,
            p15_entry_msg_id=entry_msg_id,
            p15_bonus_media_id=bonus_mid,
        )
        tr = _fsm.transition(snap, ev, _fsm.TurnFacts())
        if tr.action != _fsm.ACT_P15_DELIVER_BONUS:
            return {"status": "ok", "reason": tr.reason, "replies_sent": 0}

        banned = await _wordfilter.load_banned_words(aid)
        res_id = None
        if not dry_run:
            won, res_id = await _er.reserve_effect(
                aid, fid, source_event, res_action,
                engine=ENGINE_KIND, reply_epoch=reply_epoch, state_revision=snap.revision,
                media_ids=[bonus_mid],
                meta={**prev_meta, "p15_bonus_media_id": bonus_mid, "entry_msg_id": entry_msg_id},
            )
            if not won:
                return {"status": "ok", "reason": "p15_bonus_reservation_lost", "replies_sent": 0}

        bonus_step = _fsm.StepSpec(
            step_key=f"p15_bonus_{bonus_mid}",
            position=1,
            item_id=0,
            label="Mystery Box Free Bonus Video",
            media_ids=(bonus_mid,),
            price_cents=0,
            is_free_teaser=True,
            kind="video",
        )
        bonus_mf = await _writer.build_grounded_media_facts(aid, bonus_step)
        thread = await _load_normalized_thread(aid, fid, limit=12)
        seen_ids = frozenset(m.message_id for m in thread)
        fan_name = await _load_fan_name(aid, fid)
        her_lines = [m.body for m in thread if m.direction == "out" and m.body][-8:]
        recent_lines = [f"{'her' if m.direction == 'out' else 'fan'}: {m.body}" for m in thread if m.body][-8:]
        # Deterministic verified celebration copy for paid bonus fulfillment:
        # eliminates LLM cap delays & writer rejections on an already-paid obligation!
        wres = await _writer.write_script_reply(
            aid, fid,
            action=tr.action,
            fan_name=fan_name,
            fan_burst_text="",
            recent_thread_lines=recent_lines,
            her_recent_lines=her_lines,
            step=bonus_step,
            media_facts=(bonus_mf if bonus_mf.ok else None),
            use_llm=False,
            use_jev_validator=False,
            model_override=model_override,
            hoisted_banned=banned,
        )

        fb_reasons = {wres.fallback_reason or "unknown": 1} if wres.is_fallback else {}
        owner_rej = _count_reason_codes(wres.owner_reject_reasons)
        jev_miss = _count_reason_codes(wres.jev_missing_reasons)
        jev_log = _count_reason_codes(wres.jev_logged_reasons)
        jev_unavail = int(wres.jev_unavailable_count)
        if wres.failed_closed or not wres.text:
            if res_id is not None:
                await _er.complete_effect(
                    res_id, status="failed",
                    meta={**prev_meta, "why": wres.reason, "attempts": prev_attempts + 1},
                )
            return {
                "status": "ok",
                "reason": wres.reason,
                "replies_sent": 0,
                "fallbacks": 1 if wres.is_fallback else 0,
                "fallback_reasons": fb_reasons,
                "owner_caption_rejects": owner_rej,
                "jev_outbound_missing": jev_miss,
                "jev_outbound_logged": jev_log,
                "jev_outbound_unavailable": jev_unavail,
                "errors": 1,
            }

        postwire_exc = False
        try:
            ok, why, _oid = await _execute_send_pipeline(
                aid, fid,
                tr=tr, snap_before=snap, text=wres.text,
                source_event=source_event, res_action=res_action,
                res_id=res_id,
                res_attempts=int(prev_meta.get("attempts") or 0),
                cancelled_attempts=int(prev_meta.get("cancelled_attempts") or 0),
                lease_tok=lease_tok, client_holder=client_holder,
                admitted_epoch=admitted_epoch, reply_epoch=reply_epoch,
                since_at=None,
                last_in_id=snap.last_in_id,
                last_out_id=snap.last_out_id,
                seen_msg_ids=seen_ids,
                allow_welcome=False,
                reply_to_msg_id=None,
                dry_run=dry_run,
                is_p1=False,
                is_p15_bonus=True,
                p15_invite_delay_s=int(cfg.get("p15_invite_delay_s") or 180),
                use_llm=use_llm,
                use_jev=use_jev,
                use_p14_resolver=use_p14_resolver,
                model_override=model_override,
                run_id=run_id,
            )
        except Exception as pipe_exc:
            log.exception(
                "p15_bonus_pipeline_error account=%s fan=%s entry=%s",
                aid, fid, entry_msg_id,
            )
            cur_res_st = await _er.get_effect_status(aid, fid, source_event, res_action)
            if cur_res_st in ("sent", "confirmed"):
                # Wire send already landed (or committed); NEVER overwrite `"sent"` back to `"failed"`!
                postwire_exc = True
                ok, why, _oid = False, f"postwire_exc:{type(pipe_exc).__name__}", None
            else:
                ok, why, _oid = False, f"prewire_exc:{type(pipe_exc).__name__}", None

        if not ok and not dry_run and not postwire_exc and why not in (
            "uncertain_send_error",
            "missing_provider_message_id",
            "missing_media_attachment",
        ):
            next_att = prev_attempts + 1
            # Distinguish permanent fan-unreachable / cap-exhausted failures from
            # transient 429/5xx/prewire blips so an unreachable fan NEVER retries forever
            # AND temporary repairs/funnels NEVER permanently cancel a paid bonus!
            fan_now_unreachable = (
                why.startswith("unreachable_fan:")
                or await _p15_bonus_blocked(aid, fid)
            )
            is_permanent = fan_now_unreachable or next_att >= _P15_BONUS_MAX_ATTEMPTS
            if why.startswith("media_rejected:"):
                rejected_mids.add(int(bonus_mid))
            fail_meta = {
                **prev_meta,
                "why": f"p15_bonus_failed:{why}",
                "attempts": next_att,
                "cancelled_attempts": 0,
                "rejected_bonus_mids": sorted(rejected_mids),
            }
            if is_permanent:
                await _er.complete_effect_by_key(
                    aid, fid, source_event, res_action, status="suppressed", meta=fail_meta,
                )
                tr_hold = _fsm.TransitionResult(
                    action=_fsm.ACT_HOLD_HUMAN,
                    next_state=replace(
                        snap,
                        phase=_fsm.PHASE_HOLD_HUMAN,
                        hold_at=snap.hold_at or now,
                        hold_reason=(
                            snap.hold_reason
                            if (snap.phase == _fsm.PHASE_HOLD_HUMAN and snap.hold_reason)
                            else f"p15_bonus_permanent_failure:{why}"
                        ),
                    ),
                    reason=f"p15_bonus_permanent_failure:{why}",
                )
                await _persist_cursor_or_hold(
                    aid, fid, tr=tr_hold, expected_revision=snap.revision, snap_before=snap,
                    now=now, run_id=run_id, reply_epoch=reply_epoch,
                )
            else:
                await _er.complete_effect_by_key(
                    aid, fid, source_event, res_action, status="failed", meta=fail_meta,
                )
                if p15_retry < _P15_BONUS_BUSY_MAX_RETRIES:
                    async with get_session() as s:
                        _enqueue_bonus_retry_sync(s, min(300, _P15_BONUS_BUSY_RETRY_S * max(1, p15_retry + 1)))
        return {
            "status": "ok",
            "reason": why,
            "replies_sent": 1 if (ok and not dry_run) else 0,
            "p15_bonus_delivered": 1 if (ok and not dry_run) else 0,
            "would_send": 1 if (ok and dry_run) else 0,
            "fallbacks": 1 if wres.is_fallback else 0,
            "fallback_reasons": fb_reasons,
            "owner_caption_rejects": owner_rej,
            "jev_outbound_missing": jev_miss,
            "jev_outbound_logged": jev_log,
            "jev_outbound_unavailable": jev_unavail,
            "errors": 0 if ok else 1,
        }
    finally:
        await asyncio.shield(ax.release_fan_lease(aid, fid, holder=ENGINE_KIND, token=lease_tok))


async def _run_p15_invite_timer(
    account_id: str,
    payload: dict[str, Any],
    *,
    dry_run: bool,
    use_llm: bool,
    use_jev: bool = True,
    use_p14_resolver: bool = True,
    model_override: str | None,
    admitted_epoch: int | None,
    reply_epoch: int,
    run_id: int,
) -> dict[str, Any]:
    """Send 1 free next-round Mystery Box invite +180s after bonus delivery ONLY
    if script_chatter is enabled, fan stayed silent since entry/delivery, no human
    takeover/hold, AND both fresh unseen bonus stock and an eligible game step exist."""
    aid = str(account_id)
    fid = int(payload.get("fan_id") or 0)
    entry_msg_id = int(payload.get("entry_msg_id") or 0)
    inv_retry = int(payload.get("_p15_inv_retry") or 0)
    if not fid or not entry_msg_id:
        return {"status": "skipped", "reason": "p15_invite_missing_ids", "replies_sent": 0}

    now = datetime.utcnow()
    cfg_check = await _cat.load_script_config(aid)
    if not cfg_check.get("enabled", False):
        return {"status": "skipped", "reason": "script_chatter_disabled", "replies_sent": 0}
    if fid in await _hard_excluded_fans(aid, {fid}, now):
        return {"status": "ok", "reason": "p15_invite_hard_excluded", "replies_sent": 0}
    allowed_aud, _ = await audience_include.audience_allows_fan(aid, fid, kind=ENGINE_KIND)
    if not allowed_aud:
        return {"status": "ok", "reason": "p15_invite_audience_excluded", "replies_sent": 0}

    async with get_session() as s:
        f_row = await s.get(Fan, (aid, fid))
    if (
        f_row is not None
        and f_row.automation_paused_until is not None
        and f_row.automation_paused_until > now + timedelta(seconds=_REPLY_COOLDOWN_S + 60)
    ):
        return {"status": "ok", "reason": "p15_invite_fan_paused", "replies_sent": 0}

    lease_tok = await ax.acquire_fan_lease_token(aid, fid, ENGINE_KIND)
    if lease_tok is None:
        if not dry_run and inv_retry < _P15_INVITE_BUSY_MAX_RETRIES:
            rq = {
                **payload,
                "_p15_inv_retry": inv_retry + 1,
                "use_llm": bool(use_llm),
                "use_jev": bool(use_jev),
                "use_p14_resolver": bool(use_p14_resolver),
                "dry_run": bool(dry_run),
            }
            if model_override:
                rq["model"] = str(model_override)
            async with get_session() as s:
                s.add(ScheduledJob(
                    account_id=aid,
                    kind=ENGINE_KIND,
                    payload_json=json.dumps(rq),
                    run_at=now + timedelta(seconds=_P15_INVITE_BUSY_RETRY_S),
                    status="pending",
                ))
        return {"status": "ok", "skipped_locked": 1, "replies_sent": 0}

    client_holder: list[Any] = [None]
    try:
        cfg = await _cat.load_script_config(aid)
        if not cfg.get("enabled", False):
            return {"status": "skipped", "reason": "script_chatter_disabled", "replies_sent": 0}
        if not cfg.get("p15_game_enabled", False):
            return {"status": "ok", "reason": "p15_game_disabled", "replies_sent": 0}
        snap = await _cat.load_fan_snapshot(aid, fid, now=now)
        # Re-verify entry payment is STILL paid (not reversed) before sending next-round invite (`Codex #10`).
        async with get_session() as s:
            o_inv = (await s.execute(
                select(ContentOffer).where(
                    ContentOffer.account_id == aid,
                    ContentOffer.fan_id == fid,
                    ContentOffer.issuer_kind == ENGINE_KIND,
                    ContentOffer.offer_message_id == entry_msg_id,
                ).order_by(ContentOffer.id.desc()).limit(1)
            )).scalar_one_or_none()
            inv_pay_st = (
                (await _rec.classify_offer_payment_in_session(s, aid, fid, o_inv, now=now))[0]
                if o_inv is not None else "unpaid"
            )
        if inv_pay_st != "paid":
            if snap.p15_invite_pending_entry_msg_id == entry_msg_id and not dry_run:
                await _persist_cursor_or_hold(
                    aid, fid,
                    tr=_fsm.TransitionResult(
                        _fsm.ACT_NOOP,
                        replace(snap, p15_invite_pending_entry_msg_id=None),
                        f"p15_invite_entry_not_paid:{inv_pay_st}",
                        clear_fields=("p15_invite_pending_entry_msg_id",),
                    ),
                    expected_revision=snap.revision, snap_before=snap, now=now, run_id=run_id, reply_epoch=reply_epoch,
                )
            return {"status": "ok", "reason": f"p15_invite_entry_not_paid:{inv_pay_st}", "replies_sent": 0}
        delivered_at = _cat._parse_dt(payload.get("delivered_at")) or snap.p15_last_delivered_at
        thread = await _load_normalized_thread(
            aid, fid, limit=16,
            human_since=delivered_at or datetime.min, burst_since=snap.last_in_at or datetime.min)
        seen_ids = frozenset(m.message_id for m in thread)

        # Cancel invite if fan has ANY unanswered inbound message (including before bonus
        # delivery — `script_chatter_bonus` is turn-neutral!) OR replied after entry/delivery.
        unanswered_in = _extract_unanswered_burst(thread, snap=snap, allow_welcome=False)
        fan_replied = bool(unanswered_in)
        human_replied = False
        for m in thread:
            if m.direction == "in" and not m.is_synthetic_tip and int(m.message_id) > entry_msg_id:
                fan_replied = True
            if delivered_at is not None and m.created_at is not None and m.created_at <= delivered_at:
                continue
            if m.direction == "in" and not m.is_synthetic_tip:
                fan_replied = True
            elif _is_human_outbound(m):
                human_replied = True

        # Require BOTH fresh unseen bonus video (excluding plan media) AND an eligible
        # unowned game entry step before inviting to Round 2!
        default_plan = await _cat.load_published_revision(aid, cfg.get("active_series_key"))
        active_plan = (
            await _cat.load_revision_by_id(aid, int(snap.active_script_id))
            if snap.active_script_id is not None else default_plan
        ) or default_plan
        pivot_plan, reserved_media = await _load_next_act(
            aid, fid, active_plan, snap=snap, cfg=cfg, known=(default_plan,)
        )
        plans_for_p15 = [active_plan, pivot_plan]
        owned = frozenset(await ownership.owned_or_seen_media(aid, fid))
        seen = await _free_seen_media(aid, fid)
        other_open, superseded_m, other_err = await _open_other_lane_media(aid, fid)
        _kinds, _facts_map, unavailable_keys = await _load_plan_media_facts(aid, plans_for_p15)
        next_game_step = (
            None if other_err else _find_p15_entry_step(
                plans_for_p15,
                owned=owned,
                seen=seen,
                other_open=(other_open | superseded_m),
                completed_keys=(
                    frozenset(snap.completed_step_keys),
                    await _cat.load_completed_step_keys_for_script(aid, fid, pivot_plan) if pivot_plan else frozenset(),
                ),
                blocked_keys=unavailable_keys,
            )
        )
        fresh_mid: int | None = None
        if next_game_step is not None:
            excl_p15 = reserved_media | other_open
            fresh_mid, _fresh_why = await _mon.pick_p15_bonus_video(
                aid, fid,
                exclude_media_ids=excl_p15,
                folder_id=cfg.get("p15_bonus_folder_id"),
            )
        ev = _fsm.TurnEvent(
            kind=_fsm.EV_P15_INVITE_TIMER,
            now=now,
            p15_entry_msg_id=entry_msg_id,
            p15_delivered_at=delivered_at,
            fan_replied_since_delivery=fan_replied,
            human_replied_since_delivery=human_replied,
        )
        tr = _fsm.transition(
            snap,
            ev,
            _fsm.TurnFacts(
                p15_game_enabled=True,
                p15_entry_step=next_game_step,
                p15_fresh_bonus_available=(fresh_mid is not None),
            ),
        )
        if tr.action != _fsm.ACT_P15_NEXT_ROUND_INVITE:
            if tr.next_state != snap and not dry_run:
                await _persist_cursor_or_hold(
                    aid, fid, tr=tr, expected_revision=snap.revision, snap_before=snap,
                    now=now, run_id=run_id, reply_epoch=reply_epoch,
                )
            return {"status": "ok", "reason": tr.reason, "replies_sent": 0}

        source_event = f"p15_invite:{entry_msg_id}"
        res_action = "p15_invite"
        prev_st, prev_meta = await _er.get_effect_meta(aid, fid, source_event, res_action)
        if prev_st in ("sent", "confirmed", "suppressed"):
            return {"status": "ok", "reason": f"p15_invite_already_{prev_st}", "replies_sent": 0}

        res_id = None
        if not dry_run:
            won, res_id = await _er.reserve_effect(
                aid, fid, source_event, res_action,
                engine=ENGINE_KIND, reply_epoch=reply_epoch, state_revision=snap.revision,
                meta=prev_meta,
            )
            if not won:
                return {"status": "ok", "reason": "p15_invite_reservation_lost", "replies_sent": 0}

        fan_name = await _load_fan_name(aid, fid)
        her_lines = [m.body for m in thread if m.direction == "out" and m.body][-8:]
        recent_lines = [f"{'her' if m.direction == 'out' else 'fan'}: {m.body}" for m in thread if m.body][-8:]
        try:
            wres = await _writer.write_script_reply(
                aid, fid,
                action=tr.action,
                fan_name=fan_name,
                fan_burst_text="",
                recent_thread_lines=recent_lines,
                her_recent_lines=her_lines,
                use_llm=use_llm,
                use_jev_validator=use_jev,
                model_override=model_override,
            )
        except BaseException as exc:
            if res_id is not None:
                prev_att = int(prev_meta.get("attempts") or 0)
                prev_canc = int(prev_meta.get("cancelled_attempts") or 0)
                if isinstance(exc, (asyncio.CancelledError, llm_client.LLMCapExceeded)):
                    st_e, next_att = "cancelled", prev_att
                else:
                    next_att = prev_att + 1
                    st_e = "suppressed" if next_att >= _MAX_PREWIRE_ATTEMPTS else "failed"
                await asyncio.shield(
                    _er.complete_effect_by_key(
                        aid, fid, source_event, res_action, status=st_e,
                        meta={"why": f"p15_invite_exc:{type(exc).__name__}", "attempts": next_att, "cancelled_attempts": prev_canc},
                    )
                )
            raise

        fb_reasons = {wres.fallback_reason or "unknown": 1} if wres.is_fallback else {}
        owner_rej = _count_reason_codes(wres.owner_reject_reasons)
        jev_miss = _count_reason_codes(wres.jev_missing_reasons)
        jev_log = _count_reason_codes(wres.jev_logged_reasons)
        jev_unavail = int(wres.jev_unavailable_count)
        inv_tuning = _build_jev_tuning_details(None, wres)
        if wres.failed_closed or not wres.text:
            if res_id is not None:
                await _er.complete_effect(res_id, status="suppressed", meta={"why": wres.reason})
            if not dry_run:
                fc_inv = dict(inv_tuning) if inv_tuning else {}
                intended_inv = int(tr.price_cents) if (tr.action in _fsm.PRICED_ACTIONS and tr.price_cents > 0) else 0
                if intended_inv > 0:
                    fc_inv["intended_price_cents"] = intended_inv
                fc_inv["intended_reason"] = tr.reason
                gate = fc_inv.get("draft_block_rule") or wres.reason
                await _er.record_decision(
                    aid, fid,
                    run_id=run_id,
                    engine=ENGINE_KIND,
                    engine_version=ENGINE_VERSION,
                    reply_epoch=reply_epoch,
                    event_type=_fsm.EV_P15_INVITE_TIMER,
                    action=tr.action,
                    phase_before=snap.phase,
                    phase_after=snap.phase,
                    reason=f"blocked:{gate}",
                    gate_blocked=gate,
                    price_cents=0,
                    details=fc_inv,
                )
            return {
                "status": "ok",
                "reason": wres.reason,
                "replies_sent": 0,
                "fallbacks": 1 if wres.is_fallback else 0,
                "fallback_reasons": fb_reasons,
                "owner_caption_rejects": owner_rej,
                "jev_outbound_missing": jev_miss,
                "jev_outbound_logged": jev_log,
                "jev_outbound_unavailable": jev_unavail,
                "errors": 1,
            }

        tr, demoted = _demote_deflection(
            tr,
            wres=wres,
            base_snap=snap,
            now=now,
            clear_p15_invite_pending=True,
        )

        ok, why, _oid = await _execute_send_pipeline(
            aid, fid,
            tr=tr, snap_before=snap, text=wres.text,
            source_event=source_event, res_action=res_action,
            res_id=res_id,
            res_attempts=int(prev_meta.get("attempts") or 0),
            cancelled_attempts=int(prev_meta.get("cancelled_attempts") or 0),
            lease_tok=lease_tok, client_holder=client_holder,
            admitted_epoch=admitted_epoch, reply_epoch=reply_epoch,
            since_at=delivered_at,
            last_in_id=snap.last_in_id,
            last_out_id=snap.last_out_id,
            seen_msg_ids=seen_ids,
            allow_welcome=False,
            reply_to_msg_id=None,
            dry_run=dry_run,
            is_p1=False,
            is_p15_invite=True,
            use_llm=use_llm,
            use_jev=use_jev,
            use_p14_resolver=use_p14_resolver,
            model_override=model_override,
            bubbles=wres.bubbles,
            run_id=run_id,
            tuning_details=inv_tuning,
        )
        return {
            "status": "ok",
            "reason": why,
            "replies_sent": 1 if (ok and not dry_run) else 0,
            "p15_invite_sent": 1 if (ok and not dry_run and not demoted) else 0,
            "would_send": 1 if (ok and dry_run) else 0,
            "fallbacks": 1 if wres.is_fallback else 0,
            "fallback_reasons": fb_reasons,
            "owner_caption_rejects": owner_rej,
            "jev_outbound_missing": jev_miss,
            "jev_outbound_logged": jev_log,
            "jev_outbound_unavailable": jev_unavail,
            "errors": 0 if ok else 1,
        }
    finally:
        await asyncio.shield(ax.release_fan_lease(aid, fid, holder=ENGINE_KIND, token=lease_tok))


# ── Single Fan Inbound Turn Processor ────────────────────────────────────────


def _count_reason_codes(codes: tuple[str, ...]) -> dict[str, int]:
    out: dict[str, int] = {}
    for code in codes:
        key = code or "unknown"
        out[key] = out.get(key, 0) + 1
    return out


def _build_jev_tuning_details(
    jev_scores: Mapping[str, Any] | None,
    wres: _writer.WriterResult | None,
    *,
    jev_inbound_asked: bool | None = None,
    jev_inbound_unavailable: bool = False,
    photo_scores: Mapping[str, float] | None = None,
    photo_unavailable: bool = False,
) -> dict[str, Any] | None:
    writer_active = bool(
        wres is not None
        and (wres.writer_ran or wres.jev_outbound_attempts or wres.failed_closed)
    )
    photo_active = bool(photo_scores) or bool(photo_unavailable)
    inbound_active = bool(jev_inbound_asked) or bool(jev_inbound_unavailable) or bool(jev_scores)
    if not inbound_active and not photo_active and not writer_active:
        if jev_inbound_asked is False:
            return {"jev_inbound_asked": False}
        return None

    out: dict[str, Any] = {
        "jev_thresholds": {
            **{k: float(v) for k, v in _sjev.CALIBRATED_THRESHOLDS.items()},
            _sjev.PAYMENT_FAILED: _sjev.PAYMENT_FAILED_CUTOFF,
            _sjev.DISPUTE: _sjev.DISPUTE_CUTOFF,
        },
    }
    if jev_inbound_asked is False:
        out["jev_inbound_asked"] = False
    in_scores: dict[str, Any] = {}
    if isinstance(jev_scores, Mapping):
        for qid, spec in {
            **_sjev.SCRIPT_INTENT_QUESTIONS, **_sjev.PAYMENT_FAILED_QUESTION, **_sjev.DISPUTE_QUESTION,
        }.items():
            if qid not in jev_scores:
                continue
            raw_v = jev_scores[qid]
            if spec.get("type") == "choice":
                valid = (spec.get("criteria") or {}).keys()
                if isinstance(raw_v, str) and raw_v in valid:
                    in_scores[qid] = raw_v
            elif isinstance(raw_v, (int, float)) and not isinstance(raw_v, bool) and math.isfinite(float(raw_v)):
                in_scores[qid] = float(raw_v)
        raw_ml = jev_scores.get("money_labels")
        if isinstance(raw_ml, Mapping):
            clean_ml: dict[str, str] = {}
            for c, lbl in raw_ml.items():
                if isinstance(c, int) and not isinstance(c, bool) and isinstance(lbl, str):
                    clean_ml[str(c)] = lbl
            out["jev_money_labels"] = dict(sorted(clean_ml.items(), key=lambda kv: int(kv[0])))
    if isinstance(photo_scores, Mapping) and "rateable_self_photo" in photo_scores:
        raw_ps = photo_scores["rateable_self_photo"]
        if isinstance(raw_ps, (int, float)) and not isinstance(raw_ps, bool) and math.isfinite(float(raw_ps)):
            in_scores["rateable_self_photo"] = float(raw_ps)
    if in_scores:
        out["jev_inbound_scores"] = in_scores
    if jev_inbound_unavailable:
        out["jev_inbound_unavailable"] = True
    if photo_unavailable:
        out["jev_photo_unavailable"] = True
    if writer_active and wres is not None:
        if wres.card_hint:
            out["card_hint"] = True
        out["jev_outbound_attempts"] = [
            {
                "scores": {str(k): float(v) for k, v in sc},
                "blocked": bool(blk),
                "rule": rule,
            }
            for sc, blk, rule in wres.jev_outbound_attempts
        ]
        if not wres.failed_closed and bool(wres.text) and wres.jev_outbound_scores:
            out["jev_outbound_scores"] = {str(k): float(v) for k, v in wres.jev_outbound_scores}
        block_rules = [str(rule) for _sc, blk, rule in wres.jev_outbound_attempts if blk and rule]
        if wres.failed_closed and not block_rules:
            block_rules.append(str(wres.fallback_reason or wres.reason or "failed_closed"))
        out["draft_blocked"] = bool(block_rules)
        out["draft_block_rule"] = block_rules[-1] if block_rules else None
        out["draft_block_rules"] = block_rules
        out["jev_outbound_logged_ids"] = list(
            dict.fromkeys(
                r.split(":", 1)[1] if ":" in r else r
                for r in wres.jev_logged_reasons
            )
        )
        if wres.jev_missing_reasons:
            out["jev_outbound_missing_ids"] = list(
                dict.fromkeys(
                    r.split(":", 1)[1] if ":" in r else r
                    for r in wres.jev_missing_reasons
                )
            )
        if wres.jev_unavailable_count:
            out["jev_outbound_unavailable"] = int(wres.jev_unavailable_count)
    return out


def _plan_media_set(plans: list[_fsm.ScriptPlan | None]) -> set[int]:
    out: set[int] = set()
    for p in plans:
        if p is None:
            continue
        for st in p.steps:
            out.update(int(m) for m in st.media_ids if m)
    return out


def _find_p15_entry_step(
    plans: list[_fsm.ScriptPlan | None],
    *,
    owned: frozenset[int],
    seen: frozenset[int],
    other_open: frozenset[int],
    completed_keys: tuple[frozenset[str], ...],
    blocked_keys: frozenset[str] = frozenset(),
) -> _fsm.StepSpec | None:
    """`completed_keys` has one set per plan: two acts may use the same step key."""
    blocked = owned | seen | other_open
    for p, done in zip(plans, completed_keys, strict=True):
        if p is None:
            continue
        for st in p.steps:
            if not st.is_game_entry:
                continue
            if st.step_key in done:
                continue
            if f"{int(p.script_id)}:{st.step_key}" in blocked_keys:
                continue
            if set(st.locked_media_ids or st.media_ids) & blocked:
                continue
            return st
    return None


async def _build_grounded_detour_step(
    account_id: str,
    *,
    step_key: str,
    item_id: int,
    mids: tuple[int, ...],
    label: str,
    desc: str,
    dur_s: int,
    kind_s: str,
    price_cents: int,
    min_price_cents: int,
    max_price_cents: int,
) -> tuple[_fsm.StepSpec | None, _writer.GroundedMediaFacts | None]:
    """Shared detour step builder: verifies every media ID is still live in
    `VaultItem` (`removed_at IS NULL`) and passes `build_grounded_media_facts`
    (fail-closed -> returns `(None, None)` if removed or ungrounded)."""
    if not mids:
        return None, None
    aid = str(account_id)
    async with get_session() as s:
        live_rows = (await s.execute(
            select(VaultItem.media_id).where(
                VaultItem.account_id == aid,
                VaultItem.media_id.in_(list(mids)),
                VaultItem.removed_at.is_(None),
            )
        )).scalars().all()
    live_set = {int(x) for x in live_rows}
    if any(int(m) not in live_set for m in mids):
        return None, None
    d_step = _fsm.StepSpec(
        step_key=step_key,
        position=1,
        item_id=int(item_id),
        label=label,
        media_ids=mids,
        price_cents=int(price_cents),
        min_price_cents=int(min_price_cents),
        max_price_cents=int(max_price_cents),
        duration_sec=int(dur_s),
        description_for_ai=desc,
        kind=kind_s,
        is_authored_fixed_price=False,
    )
    mf = await _writer.build_grounded_media_facts(aid, d_step)
    if not mf.ok:
        return None, None
    return d_step, mf


async def _hydrate_open_offer_detour(
    account_id: str,
    snap: _fsm.FanSnapshot,
    cfg: dict[str, Any],
) -> tuple[_fsm.StepSpec | None, _writer.GroundedMediaFacts | None, frozenset[int], datetime | None]:
    """When the fan's currently open offer is a P14 detour (not present in the
    home `ScriptPlan`), hydrate its real `StepSpec`, `GroundedMediaFacts`, and
    exact media IDs so open-offer Q&A, repricing, and smaller-alternative
    exclusion never lose the detour's media truth. The last value is when the
    offer went out."""
    if snap.open_offer_id is None:
        return None, None, frozenset(), None
    aid = str(account_id)
    async with get_session() as s:
        o_row = await s.get(ContentOffer, int(snap.open_offer_id))
        if o_row is None or o_row.account_id != aid:
            return None, None, frozenset(), None
        offered_at = o_row.offered_at
        it_row = await s.get(CatalogItem, int(o_row.item_id)) if o_row.item_id else None
    if it_row is None or it_row.account_id != aid:
        return None, None, frozenset(), offered_at
    try:
        mids = tuple(int(m) for m in json.loads(it_row.media_ids or "[]") if m)
    except (TypeError, ValueError):
        mids = ()
    open_mids = frozenset(mids)
    is_detour = bool(
        _fsm.is_detour_key(snap.open_offer_step_key)
        or (snap.detour_offer_id is not None and int(snap.detour_offer_id) == int(snap.open_offer_id))
    )
    if not is_detour or not mids:
        return None, None, open_mids, offered_at

    px = int(snap.open_offer_price_cents or it_row.price_cents or 0)
    pmin = max(300, _cat.account_price_min_cents(cfg))
    d_step, mf = await _build_grounded_detour_step(
        aid,
        step_key=snap.open_offer_step_key or f"detour:{mids[0]}",
        item_id=int(it_row.id),
        mids=mids,
        label=str(it_row.label or f"Detour {mids[0]}"),
        desc=str(it_row.description_for_ai or ""),
        dur_s=int(it_row.duration_sec or 0),
        kind_s=str(it_row.kind or "video"),
        price_cents=px,
        min_price_cents=(_cat.default_floor_cents(px, pmin) if px > 0 else pmin),
        max_price_cents=_cat.account_price_max_cents(cfg),
    )
    return d_step, mf, open_mids, offered_at


async def _hydrate_pending_reprice_detour(
    account_id: str,
    snap: _fsm.FanSnapshot,
    cfg: dict[str, Any],
) -> tuple[_fsm.StepSpec | None, _writer.GroundedMediaFacts | None]:
    """Hydrate a failed P14 detour reprice (`pending_reprice_step_key='detour:...'`)
    from `CatalogItem` / `VaultItem` with strict account ownership, live-vault,
    and grounding checks so retries resume the EXACT live detour clip at the
    agreed price (and fail closed to warm chat if removed/ungrounded)."""
    pkey = str(snap.pending_reprice_step_key or "")
    if not _fsm.is_detour_key(pkey) or int(snap.pending_reprice_cents or 0) <= 0:
        return None, None
    aid = str(account_id)
    it_row: CatalogItem | None = None
    if snap.pending_reprice_item_id:
        async with get_session() as s:
            cand = await s.get(CatalogItem, int(snap.pending_reprice_item_id))
            if cand is not None and cand.account_id == aid:
                it_row = cand
    mids: tuple[int, ...] = ()
    label = pkey
    desc = ""
    dur_s = 0
    kind_s = "video"
    item_id = 0
    if it_row is not None:
        item_id = int(it_row.id)
        try:
            mids = tuple(int(m) for m in json.loads(it_row.media_ids or "[]") if m)
        except (TypeError, ValueError):
            mids = ()
        label = str(it_row.label or pkey)
        desc = str(it_row.description_for_ai or "")
        dur_s = int(it_row.duration_sec or 0)
        kind_s = str(it_row.kind or "video")
    if not mids and ":" in pkey:
        tail = pkey.split(":", 1)[1].strip()
        if tail.isdigit():
            mid_fallback = int(tail)
            async with get_session() as s:
                vi = await s.get(VaultItem, (aid, mid_fallback))
            if vi is not None and vi.removed_at is None:
                mids = (mid_fallback,)
                label = f"Detour {mid_fallback}"
                desc = str(vi.description or vi.video_description or "")[:300]
                dur_s = int(vi.duration_seconds or 0)
                kind_s = str(vi.kind or "video")
    if not mids:
        return None, None
    px = int(snap.pending_reprice_cents)
    return await _build_grounded_detour_step(
        aid,
        step_key=pkey,
        item_id=item_id,
        mids=mids,
        label=label,
        desc=desc,
        dur_s=dur_s,
        kind_s=kind_s,
        price_cents=px,
        min_price_cents=px,  # the agreed price is the floor on resume
        max_price_cents=_cat.account_price_max_cents(cfg),
    )


async def _load_bailouts(account_id: str, fan_id: int) -> tuple[dict[int, int], frozenset[str]]:
    """`({act he bailed from: where he goes on in it}, series he bailed into)`. Read from the sends
    themselves, because the session reset clears `bailed_from_script_ids`."""
    async with get_session() as s:
        raw = (await s.execute(
            select(ScriptEffectReservation.meta_json).where(
                ScriptEffectReservation.account_id == str(account_id),
                ScriptEffectReservation.fan_id == int(fan_id),
                ScriptEffectReservation.action == "inbound_turn",
                ScriptEffectReservation.status.in_(("sent", "confirmed")),
                ScriptEffectReservation.provider_message_id.is_not(None),
                ScriptEffectReservation.meta_json.contains('"bailout_from_script_id"'),
            )
        )).scalars().all()
        if not raw:
            return {}, frozenset()
        metas = [json.loads(m) for m in raw]
        series = (await s.execute(
            select(CatalogScript.series_key).where(CatalogScript.id.in_([int(m["script_id"]) for m in metas]))
        )).scalars().all()
    resume: dict[int, int] = {}
    for m in metas:
        sid = int(m["bailout_from_script_id"])
        resume[sid] = max(resume.get(sid, 0), int(m["bailout_resume_position"]))
    return resume, frozenset(series)


async def _load_turn_facts(
    account_id: str,
    fan_id: int,
    *,
    snap: _fsm.FanSnapshot,
    active_plan: _fsm.ScriptPlan | None,
    pivot_plan: _fsm.ScriptPlan | None,
    cfg: dict[str, Any],
    vision_enabled: bool,
    creator_voice: str,
    aggressive_sales_active: bool = False,
    hoisted_acct_cap: int | None = None,
    hoisted_plan_media: _autobuild.PlanMedia | None = None,
    hoisted_plan_ids: tuple[int | None, int | None] | None = None,
    reserved_media: frozenset[int] = frozenset(),
) -> tuple[_fsm.TurnFacts, dict[str, _writer.GroundedMediaFacts], _writer.GroundedMediaFacts | None, _writer.GroundedMediaFacts | None]:
    aid, fid = str(account_id), int(fan_id)
    pivot_pos = 1
    pivot_completed: frozenset[str] = frozenset()
    bailout_resume, bailed_into = await _load_bailouts(aid, fid)
    if pivot_plan is not None:
        pivot_pos, _ = await _cat.load_progress_for_script(aid, fid, pivot_plan.script_id)
        if pivot_plan.series_key in bailed_into:    # the free opener he skipped stays skipped in a newer version
            pivot_pos = max(pivot_pos, next((st.position for st in pivot_plan.steps if not st.is_free_teaser), 1))
        pivot_completed = await _cat.load_completed_step_keys_for_script(aid, fid, pivot_plan)

    owned = frozenset(await ownership.owned_or_seen_media(aid, fid))
    seen = await _free_seen_media(aid, fid) | await _tips.covered_media(aid, fid)
    other_open, superseded_m, other_err = await _open_other_lane_media(
        aid, fid,
        exclude_offer_id=snap.open_offer_id,
        exclude_msg_id=snap.open_offer_msg_id,
    )
    unresolved_priced, unresolved_free, has_priced_unres, unresolved_err = await _er.unresolved_media_for_fan(
        aid, fid, engine=ENGINE_KIND
    )
    cur_plan_ids = (
        active_plan.script_id if active_plan else None,
        pivot_plan.script_id if pivot_plan else None,
    )
    if hoisted_plan_media is not None and hoisted_plan_ids == cur_plan_ids:
        media_kinds, facts_by_key, unavailable_keys = hoisted_plan_media
    else:
        media_kinds, facts_by_key, unavailable_keys = await _load_plan_media_facts(
            aid, [active_plan, pivot_plan]
        )

    open_detour_step, open_detour_mf, open_offer_mids, open_offered_at = await _hydrate_open_offer_detour(
        aid, snap, cfg
    )
    pending_reprice_step, pending_reprice_mf = await _hydrate_pending_reprice_detour(
        aid, snap, cfg
    )

    p15_enabled = bool(cfg.get("p15_game_enabled", False))
    p15_entry_step = None
    p15_bonus_mid = None
    p15_held: frozenset[int] = frozenset()
    if p15_enabled:
        plans_p15 = [active_plan, pivot_plan]
        find_entry = partial(
            _find_p15_entry_step,
            plans_p15,
            owned=owned,
            seen=(seen | unresolved_free),
            completed_keys=(frozenset(snap.completed_step_keys), pivot_completed),
            blocked_keys=unavailable_keys,
        )
        p15_entry_step = find_entry(other_open=(other_open | unresolved_priced | superseded_m))
        # With a bonus reserved, a game another lane holds open reads as blocked for now, not as out of stock.
        if p15_entry_step is not None or find_entry(other_open=superseded_m) is not None:
            # Exclude ALL scripted paid plan media so P15 bonus picker NEVER gives away paid finales!
            entry_excl = (
                _plan_media_set(plans_p15)
                | reserved_media
                | set(other_open)
                | set(unresolved_priced)
                | set(unresolved_free)
            )
            p15_bonus_mid, _ = await _mon.pick_p15_bonus_video(
                aid, fid,
                exclude_media_ids=entry_excl,
                folder_id=cfg.get("p15_bonus_folder_id"),
            )
        # A reprice keeps the bonus the box holds; the same checks as in `_run_p15_bonus_timer`.
        p15_held = frozenset([
            mid for mid in {snap.p15_bonus_media_id, snap.pending_reprice_bonus_media_id} - {None} - reserved_media
            if await _mon.verify_p15_bonus_video_live(aid, mid, fan_id=fid)
        ])

    if hoisted_acct_cap is not None:
        acct_cap: int | None = hoisted_acct_cap
    else:
        async with get_session() as s:
            ai_row = await s.get(AccountAiConfig, aid)
        acct_cap = _cat.account_cap_cents(ai_row.ai_chatter_config_json if ai_row else None)

    facts = _fsm.TurnFacts(
        active_plan=active_plan,
        pivot_plan=pivot_plan,
        pivot_progress_position=pivot_pos,
        pivot_completed_step_keys=pivot_completed,
        owned_media=owned,
        seen_media=(seen | unresolved_free),
        other_lane_open_media=(other_open | unresolved_priced),
        superseded_media=superseded_m,
        media_kinds=media_kinds,
        unavailable_step_keys=unavailable_keys,
        other_lane_parse_error=(other_err or unresolved_err),
        unresolved_priced_in_flight=bool(has_priced_unres or unresolved_err),
        account_cap_cents=acct_cap,
        price_min_cents=_cat.account_price_min_cents(cfg),
        price_max_cents=_cat.account_price_max_cents(cfg),
        vision_enabled=vision_enabled,
        creator_voice=creator_voice,
        open_offer_step_override=open_detour_step,
        open_offer_media_ids=open_offer_mids,
        open_offer_offered_at=open_offered_at,
        pending_reprice_step_override=pending_reprice_step,
        p15_game_enabled=p15_enabled,
        p15_entry_step=p15_entry_step,
        p15_reserved_bonus_media_id=p15_bonus_mid,
        p15_valid_held_bonus_ids=p15_held,
        p15_fresh_bonus_available=(p15_bonus_mid is not None),
        aggressive_sales_active=bool(aggressive_sales_active),
        auto_unsend_minutes=int(cfg.get("auto_unsend_minutes") or 0),
        bailout_enabled=bool(cfg.get("bailout_enabled", False)),
        bailout_after_stalls=int(cfg.get("bailout_after_stalls") or 2),
        bailout_resume_positions=bailout_resume,
    )
    return facts, facts_by_key, open_detour_mf, pending_reprice_mf


async def _load_next_act(
    account_id: str,
    fan_id: int,
    plan: _fsm.ScriptPlan | None,
    *,
    snap: _fsm.FanSnapshot,
    cfg: dict[str, Any],
    known: tuple[_fsm.ScriptPlan | None, ...] = (),
) -> tuple[_fsm.ScriptPlan | None, frozenset[int]]:
    """`(next act, reserved media)`. The next act is the older version of the linked series
    this fan may still buy from, else the newest one. A version without a link uses the link of
    the newest version of its own series, and the next act comes back with the link it has in
    practice: none when this series is archived. No bonus or detour may take reserved
    media: every clip of this act, of the next one and of the newest version of both.
    `known` has the newest versions the caller already loaded."""
    aid, fid = str(account_id), int(fan_id)
    if plan is None:
        return None, frozenset()

    async def _newest(series_key: str) -> _fsm.ScriptPlan | None:
        have = next((p for p in known if p is not None and p.series_key == series_key), None)
        return have or await _cat.load_published_revision(aid, series_key)

    own_newest = await _newest(plan.series_key)
    next_key = plan.act_next_series_key
    if not next_key and own_newest is not None and own_newest.act_next_series_key != plan.series_key:
        next_key = own_newest.act_next_series_key
    if not next_key:
        return None, frozenset(_plan_media_set([plan, own_newest]))
    newest = await _newest(next_key)
    reserved = frozenset(_plan_media_set([plan, own_newest, newest]))
    if newest is None:
        return None, reserved

    def _linked(act: _fsm.ScriptPlan) -> _fsm.ScriptPlan:
        back = (act.act_next_series_key or newest.act_next_series_key) if own_newest is not None else None
        return replace(act, act_next_series_key=back)

    started_id = await _cat.latest_started_script_id(aid, fid, newest.series_key)
    if started_id is None or started_id == newest.script_id:
        return _linked(newest), reserved
    started = await _cat.load_revision_by_id(aid, started_id)
    if started is None:
        return _linked(newest), reserved
    facts = (await _load_turn_facts(
        aid, fid, snap=snap, active_plan=None, pivot_plan=started,
        cfg=cfg, vision_enabled=False, creator_voice="her", reserved_media=reserved,
    ))[0]
    # A PPV he left unpaid can be offered again once it expires, so it still counts as unfinished.
    step, _pos, blocked = _fsm._pick_next_eligible_step(
        started, facts.pivot_progress_position, replace(facts, superseded_media=frozenset()),
        completed_keys=facts.pivot_completed_step_keys,
    )
    holds_open_offer = _fsm.open_offer_step(snap, None, facts)[0] is not None
    if step is None and not blocked and not holds_open_offer:
        return _linked(newest), reserved
    return _linked(started), reserved | _plan_media_set([started])


async def _process_inbound_fan(
    account_id: str,
    fan_id: int,
    *,
    cfg: dict[str, Any],
    default_plan: _fsm.ScriptPlan | None,
    vision_enabled: bool,
    creator_voice: str,
    allow_welcome: bool,
    sibling_retry: int,
    turn_handoff_ids: set[int],
    dry_run: bool,
    use_llm: bool,
    use_jev: bool,
    use_p14_resolver: bool = True,
    model_override: str | None,
    admitted_epoch: int | None,
    reply_epoch: int,
    run_id: int,
    client_holder: list[Any],
    aggressive_sales_active: bool = False,
    aggressive_auto_paused: bool = False,
    hoisted_pivot_plan: _fsm.ScriptPlan | None = None,
    hoisted_plan_media: _autobuild.PlanMedia | None = None,
    hoisted_plan_ids: tuple[int | None, int | None] | None = None,
    hoisted_identity: tuple[str, str] | None = None,
    hoisted_voice_blocks: Any = None,
    hoisted_language: str | None = None,
    hoisted_banned: tuple[list[str], str] | None = None,
    hoisted_acct_cap: int | None = None,
    hoisted_ai_cfg: dict[str, Any] | None = None,
) -> dict[str, Any]:
    aid, fid = str(account_id), int(fan_id)
    t_turn_start = time.monotonic()
    now = datetime.utcnow()
    # Master LLM disable guard: use_llm=False ALWAYS disables paid P14 resolver too!
    eff_use_p14 = bool(use_llm) and bool(use_p14_resolver)
    res_out = {
        "sent": 0, "offers": 0, "would_send": 0, "would_offer": 0,
        "skipped_locked": 0, "skipped_cooldown": 0, "requeued": 0,
        "fallbacks": 0, "fallback_reasons": {}, "owner_caption_rejects": {},
        "jev_outbound_missing": {}, "jev_outbound_logged": {},
        "jev_outbound_unavailable": 0, "errors": 0,
    }

    if await ax.fan_on_cooldown(aid, fid):
        res_out["skipped_cooldown"] = 1
        return res_out

    if await _er.has_active_reservation(aid, fid, actions=_SIBLING_HOLD_ACTIONS):
        if sibling_retry < _RESERVATION_HOLD_MAX_RETRIES and not dry_run:
            pl_rq: dict[str, Any] = {
                "only_fan_ids": [fid],
                "_sibling_retry": sibling_retry + 1,
                "_reply_epoch": reply_epoch,
                "use_llm": bool(use_llm),
                "use_jev": bool(use_jev),
                "use_p14_resolver": bool(eff_use_p14),
                "dry_run": bool(dry_run),
            }
            if model_override:
                pl_rq["model"] = str(model_override)
            if fid in turn_handoff_ids:
                pl_rq["turn_handoff_ids"] = [fid]
            async with get_session() as s:
                s.add(ScheduledJob(
                    account_id=aid,
                    kind=ENGINE_KIND,
                    payload_json=json.dumps(pl_rq),
                    run_at=now + timedelta(seconds=_RESERVATION_HOLD_RETRY_S),
                    status="pending",
                ))
            res_out["requeued"] = 1
        return res_out

    lease_tok = await ax.acquire_fan_lease_token(aid, fid, ENGINE_KIND)
    if lease_tok is None:
        res_out["skipped_locked"] = 1
        return res_out

    try:
        snap = await _cat.load_fan_snapshot(aid, fid, default_plan=default_plan, now=now)
        if snap.jump_offer_id is not None and (await _offer_problem(aid, fid, snap.jump_offer_id))[0]:
            snap = _fsm.clear_jump_ref(snap)
        held = snap.phase == _fsm.PHASE_HOLD_HUMAN
        thread = await _load_normalized_thread(
            aid, fid, limit=20,
            human_since=(snap.hold_at or snap.last_event_at or datetime.min) if held else datetime.max,
            # `_extract_unanswered_pic` looks 12 h back, whatever was already handled.
            burst_since=min(snap.last_in_at or datetime.min, now - timedelta(hours=12)),
        )
        seen_ids = frozenset(m.message_id for m in thread)
        burst = _extract_unanswered_burst(thread, snap=snap, allow_welcome=allow_welcome)
        if not burst:
            return res_out

        last_in = burst[-1]
        tips = tuple(
            t for m in burst if m.is_tip and (t := _tips.read_tip(m.message_id, m.raw_json, _clean_body))
        )
        tip_notes = {t.message_id: t.note for t in tips}
        tip_fact = {"tip_fact": _tips.fact_line(tips)} if tips else {}
        source_event = f"in:{last_in.message_id}"
        covered = (
            await _tips.cover_open_offer(aid, fid, tips, snap=snap, source_event=source_event, dry_run=dry_run)
            or await _tips.owed_offer(aid, fid)
        )
        if covered is not None and (not covered.owed or snap.open_offer_id == covered.offer_id):
            snap = _cat.without_open_offer(snap)
        tip_journal = _tips.journal_details(covered, tips)

        def _said(m: NormMsg) -> str:
            return tip_notes.get(m.message_id, m.body)

        burst_text = "\n".join(_said(m) for m in burst if _said(m)).strip()
        direct_tip_ids = {t.message_id for t in tips if not t.campaign}
        last_act = next((m for m in reversed(burst) if _said(m) or m.message_id in direct_tip_ids), None)
        burst_at = last_in.created_at or now
        res_action = "inbound_turn"
        human_since_hold = False
        if snap.phase == _fsm.PHASE_HOLD_HUMAN:
            from .ai_chatter import _automation_emp_id

            human_since_hold = _human_replied_since_hold(
                thread, snap=snap, burst=burst, automation_emp_id=await _automation_emp_id(),
            )

        # Fast-path skip HOLD_HUMAN with zero Jev/LLM cost ONLY when already locked on
        # `hard_stop_hold_human`! For non-hard-stop holds (e.g. `p15_bonus_*`,
        # `operator_paused_fan`, or legacy `None`) with `not human_since_hold`, run
        # `classify_script_turn` (no P14, no writer, no send) so Jev-detected disputes
        # upgrade `hold_reason` to `hard_stop_hold_human` and refresh `hold_at` (`FC-M1`).
        if snap.phase == _fsm.PHASE_HOLD_HUMAN and not human_since_hold:
            hold_jev_asked = bool(
                snap.hold_reason != "hard_stop_hold_human"
                and use_jev
                and burst_text
            )
            hold_jev_scores: dict[str, Any] | None = None
            hold_jev_down = True
            hold_jev_outage = False
            if hold_jev_asked:
                jev_hist_h = [
                    {"direction": m.direction, "body": _said(m)}
                    for m in thread[-10:] if _said(m)
                ]
                jev_h = await _sjev.classify_script_turn(
                    aid, fid, burst_text, jev_hist_h,
                    pending_offer="none",
                    at=burst_at,
                    **tip_fact,
                )
                hold_jev_scores = jev_h.scores
                hold_jev_down = not jev_h.available
                hold_jev_outage = hold_jev_down
            tr_hold = _fsm.transition(
                snap,
                _fsm.TurnEvent(
                    kind=_fsm.EV_INBOUND_BURST, now=now, text=burst_text,
                    inbound_msg_id=last_in.message_id, inbound_at=burst_at,
                    human_replied_since_hold=False,
                    jev_scores=hold_jev_scores,
                    jev_unavailable=hold_jev_down,
                ),
                _fsm.TurnFacts(),
            )
            if not dry_run:
                if covered is not None and not covered.owed:
                    await _tips.never_owe(covered.offer_id, _rec.TIP_CANCELLED)
                if tr_hold.action == _fsm.ACT_HOLD_HUMAN or _fsm.is_minor_in_scenario(
                    hold_jev_scores, jev_unavailable=hold_jev_down, text=burst_text
                ):
                    await _tips.cancel_owed(aid, fid)
                await _persist_cursor_or_hold(
                    aid, fid, tr=tr_hold, expected_revision=snap.revision, snap_before=snap,
                    now=now, run_id=run_id, reply_epoch=reply_epoch,
                    details={**(_build_jev_tuning_details(
                        hold_jev_scores, None,
                        jev_inbound_asked=hold_jev_asked,
                        jev_inbound_unavailable=hold_jev_outage,
                    ) or {}), **tip_journal} or None,
                )
            return res_out

        # Turn-level reservation gate BEFORE any Jev or LLM call
        prev_st, prev_meta = await _er.get_effect_meta(aid, fid, source_event, res_action)
        if prev_st in ("sent", "confirmed", "suppressed"):
            return res_out

        if default_plan is not None and snap.active_script_id == default_plan.script_id:
            active_plan: _fsm.ScriptPlan | None = default_plan
        else:
            active_plan = (
                await _cat.load_revision_by_id(aid, int(snap.active_script_id))
                if snap.active_script_id is not None else default_plan
            ) or default_plan
        pivot_plan, reserved_media = await _load_next_act(
            aid, fid, active_plan, snap=snap, cfg=cfg, known=(default_plan, hoisted_pivot_plan)
        )

        res_id: int | None = None
        if not dry_run:
            won, res_id = await _er.reserve_effect(
                aid, fid, source_event, res_action,
                engine=ENGINE_KIND, reply_epoch=reply_epoch, state_revision=snap.revision,
                meta={
                    "attempts": int(prev_meta.get("attempts") or 0),
                    "cancelled_attempts": int(prev_meta.get("cancelled_attempts") or 0),
                },
            )
            if not won:
                return res_out

        facts, facts_by_key, open_detour_mf, pending_reprice_mf = await _load_turn_facts(
            aid, fid,
            snap=snap, active_plan=active_plan, pivot_plan=pivot_plan,
            cfg=cfg, vision_enabled=vision_enabled, creator_voice=creator_voice,
            aggressive_sales_active=aggressive_sales_active,
            hoisted_acct_cap=hoisted_acct_cap,
            hoisted_plan_media=hoisted_plan_media,
            hoisted_plan_ids=hoisted_plan_ids,
            reserved_media=reserved_media,
        )
        pic_id, pic_desc = _extract_unanswered_pic(
            thread, allow_welcome=allow_welcome, now=now
        )
        quoted_id: int | None = None
        quoted_body: str | None = None
        burst_ids = {m.message_id for m in burst}
        qref = await _quotes.resolve(aid, fid)
        if qref is not None and int(qref.his_id) in burst_ids:
            quoted_id = int(qref.quoted_id)
            quoted_body = qref.preview or next(
                (tm.body for tm in thread if tm.message_id == quoted_id), None
            )

        try:
            if vision_enabled:
                try:
                    facts = replace(facts, dare_armed=await _dare_armed(aid, fid, snap=snap, thread=thread, now=now))
                except Exception:    # no dare this turn, he still gets his answer
                    log.warning("script_chatter dare lookup failed account=%s fan=%s", aid, fid, exc_info=True)

            # ONE single calibrated Jev `/v1/systemone` call per fan burst covering:
            # inbound intent, hard_stop, thinks_not_her, money_cap_type, heat,
            # positive_after_buy, AND P14 names_specific_content!
            jev_hist = [
                {"direction": m.direction, "body": _said(m)}
                for m in thread[-10:] if _said(m)
            ]

            async def _locked() -> str:
                if dry_run:
                    return "unopened"
                if prev_meta.get("why") == _LOCKED_BLOCKS["unknown"]:    # else this turn could go round and round
                    return "unknown"
                return await _locked_message_state(aid, fid, covered.msg_id, client_holder)

            if covered is not None and covered.owed and await _locked() != "unopened":
                covered = None    # an ordinary turn, he is still owed it
            tip = await _tips.load_tip_turn(aid, fid, tips, covered, dry_run=dry_run)
            facts = replace(facts, tip_debt=await _tips.has_debt(aid, fid))
            eff_snap_pre, _ = _fsm.normalize_turn_snapshot(
                snap, active_plan, now,
                human_replied_since_hold=human_since_hold,
                is_hard_stop_msg=False,
            )
            pending_offer_desc = "none"
            if eff_snap_pre.open_offer_id is not None:
                _o_plan, o_step = _fsm.open_offer_step(eff_snap_pre, active_plan, facts)
                pending_offer_desc = _sjev.format_pending_offer(
                    eff_snap_pre.open_offer_price_cents,
                    label=(o_step.label if o_step else None),
                    step_key=eff_snap_pre.open_offer_step_key,
                )
            eff_snap_pre = _fsm.drop_unavailable_offer(eff_snap_pre, active_plan, facts)
            if snap.open_offer_id is not None and eff_snap_pre.open_offer_id is None:
                facts = replace(facts, superseded_media=facts.superseded_media | facts.open_offer_media_ids)

            jev_inbound_asked = False
            if not burst_text and (pic_id is not None or tips):
                jev_turn = _sjev.ScriptJevTurnResult(scores={})
            elif use_jev and burst_text:
                jev_inbound_asked = True
                jev_turn = await _sjev.classify_script_turn(
                    aid, fid, burst_text, jev_hist,
                    pending_offer=pending_offer_desc,
                    at=burst_at,
                    **tip_fact,
                )
            else:
                jev_turn = _sjev.ScriptJevTurnResult(scores=None, error="jev_disabled_or_empty")

            jev_scores = jev_turn.scores
            jev_down = not jev_turn.available
            jev_inbound_outage = bool(jev_inbound_asked and jev_down)

            # Pre-FSM eligibility gate for photo check, P14, and closed-vault fallback:
            # NEVER call paid content_resolver or photo check on minor_in_scenario turns.
            pre_intent, pre_bud, _bp, pre_cnt, _cp, _hg = _fsm.classify_from_jev(
                burst_text,
                jev_scores=jev_scores,
                jev_unavailable=jev_down,
                open_offer=(eff_snap_pre.open_offer_id is not None),
                after_pitch=bool(eff_snap_pre.last_out_was_pitch or eff_snap_pre.pending_reprice_step_key),
                open_offer_price_cents=int(eff_snap_pre.open_offer_price_cents or 0),
                jev_not_her=jev_turn.not_her,
            )

            # Photo rateability: 1 calibrated Jev photo call ONLY when fan sent a described photo!
            from .ai_chatter import _DESC_OFF_LIMITS_RE, _desc_says, _is_rateable

            pic_rateable = False
            photo_scores: dict[str, float] = {}
            photo_unavail = False
            if pic_id is not None and pic_desc and vision_enabled and use_jev and not jev_down and pre_intent != "minor_in_scenario":
                pic_rateable = await _sjev.check_photo_rateable(aid, fid, pic_desc, scores_out=photo_scores)
                if not photo_scores and not pic_rateable:
                    photo_unavail = True
                    pic_rateable = _is_rateable(pic_desc)

            p14_pre_eligible = (
                eff_use_p14
                and not jev_down
                and jev_scores is not None
                and eff_snap_pre.phase != _fsm.PHASE_HOLD_HUMAN
                and eff_snap_pre.open_offer_id is None
                and pic_id is None
                and bool(burst_text)
                and not facts.unresolved_priced_in_flight
                and not facts.other_lane_parse_error
                and not (tip and (tip.custom or tip.covered))
                and pre_intent not in ("hard_stop", "plain_stop", "minor_in_scenario", "bot_accusation", "farewell", "soft_pass")
                and not (pre_intent == "budget_objection" and pre_bud is None and pre_cnt is None)
                and float(jev_scores.get("names_specific_content") or 0.0) >= _w2.P14_SPECIFIC_THRESHOLD
                and float(jev_scores.get("wants_content") or 0.0) >= _w2.P14_WANTS_THRESHOLD
            )

            p14_out = _w2.P14TurnOutcome()
            if p14_pre_eligible and jev_scores is not None:
                resolver_cfg = {**(hoisted_ai_cfg or {}), **cfg}
                p14_out = await _w2.resolve_p14_detour_for_turn(
                    aid, fid,
                    burst_text=burst_text,
                    jev_scores=jev_scores,
                    snap=eff_snap_pre,
                    cfg=cfg,
                    owned_media=facts.owned_media,
                    seen_media=facts.seen_media,
                    other_open_media=facts.other_lane_open_media,
                    superseded_media=facts.superseded_media,
                    plan_media=reserved_media,
                    resolver_cfg=resolver_cfg,
                )
                # He said yes as well: with no detour to sell, the next step still goes out this turn.
                if (
                    pre_intent == "accept_offer"
                    and p14_out.detour_step is None
                    and p14_out.clarify_reason not in ("custom_request", "exclusions_only")
                ):
                    p14_out = replace(p14_out, clarify_reason=None, resolution_failed=False, subject=None)
                if (
                    p14_out.detour_step is not None
                    or p14_out.clarify_reason is not None
                    or p14_out.resolution_failed
                ):
                    facts = replace(
                        facts,
                        detour_step=p14_out.detour_step,
                        detour_clarify_reason=p14_out.clarify_reason,
                        detour_resolution_failed=p14_out.resolution_failed,
                        detour_subject=p14_out.subject,
                    )

            # Vault fallback: if all published scripts are exhausted (either already
            # PHASE_CLOSED OR no remaining eligible steps on active/pivot plan with no
            # temporary block) and fan is buying/hot, offer 1 unseen approved vault pack!
            scripts_exhausted = eff_snap_pre.phase == _fsm.PHASE_CLOSED
            if not scripts_exhausted and active_plan is not None and eff_snap_pre.open_offer_id is None:
                _ns_chk, _np_chk, _tb_chk = _fsm._pick_next_eligible_step(
                    active_plan, eff_snap_pre.step_position, facts,
                    completed_keys=frozenset(eff_snap_pre.completed_step_keys),
                )
                if _ns_chk is None and not _tb_chk:
                    if pivot_plan is None or pivot_plan.script_id == active_plan.script_id:
                        scripts_exhausted = True
                    else:
                        _ps_chk, _pp_chk, _ptb_chk = _fsm._pick_next_eligible_step(
                            pivot_plan, max(1, int(facts.pivot_progress_position or 1)), facts,
                            completed_keys=facts.pivot_completed_step_keys,
                        )
                        if _ps_chk is None and not _ptb_chk:
                            scripts_exhausted = True
            closed_fb_mf: _writer.GroundedMediaFacts | None = None
            if (
                eff_snap_pre.open_offer_id is None
                and eff_snap_pre.phase != _fsm.PHASE_HOLD_HUMAN
                and scripts_exhausted
                and p14_out.detour_step is None
                and not p14_out.clarify_reason
                and not p14_out.resolution_failed
                and not jev_down
                and pre_intent not in ("hard_stop", "plain_stop", "minor_in_scenario", "bot_accusation", "farewell", "soft_pass")
                and not facts.unresolved_priced_in_flight
                and not facts.other_lane_parse_error
            ):
                fb_excl = (
                    set(facts.owned_media)
                    | set(facts.seen_media)
                    | set(facts.other_lane_open_media)
                    | set(facts.superseded_media)
                )
                fb_step, closed_fb_mf = await _w2.resolve_closed_vault_fallback(
                    aid, fid, cfg=cfg, exclude_media_ids=fb_excl, last_resort_media_ids=reserved_media
                )
                if fb_step is not None:
                    facts = replace(facts, closed_fallback_step=fb_step)

            ev = _fsm.TurnEvent(
                kind=_fsm.EV_INBOUND_BURST,
                now=now,
                text=burst_text,
                inbound_msg_id=last_in.message_id,
                inbound_at=burst_at,
                unanswered_pic_id=pic_id,
                unanswered_pic_desc=pic_desc,
                unanswered_pic_rateable=pic_rateable,
                unanswered_pic_scorable=bool(
                    vision_enabled and pic_desc and not _desc_says(_DESC_OFF_LIMITS_RE, pic_desc)),
                quoted_message_id=quoted_id,
                quoted_message_body=quoted_body,
                jev_scores=jev_scores,
                jev_unavailable=jev_down,
                human_replied_since_hold=human_since_hold,
                jev_not_her=jev_turn.not_her,
                tip=tip,
                tip_covered_after_words=(
                    covered is not None and not covered.owed and last_act is not None and not _said(last_act)),
            )
            tr = _fsm.transition(snap, ev, facts)
            for _ in range(_CLOSED_FALLBACK_MAX_CANDIDATES - 1):
                if not tr.closed_fallback_unpriced:
                    break
                fb_excl.update(facts.closed_fallback_step.media_ids)
                fb_step, closed_fb_mf = await _w2.resolve_closed_vault_fallback(
                    aid, fid, cfg=cfg, exclude_media_ids=fb_excl, last_resort_media_ids=reserved_media
                )
                if fb_step is None:
                    break
                facts = replace(facts, closed_fallback_step=fb_step)
                tr = _fsm.transition(snap, ev, facts)
            if tr.closed_fallback_unpriced:
                tr = _fsm.transition(snap, ev, replace(facts, closed_fallback_step=None))

            if (
                tr.action == _fsm.ACT_DELIVER_TIPPED_OFFER and not covered.owed
                and await _locked() == "unknown"    # `opened` ends the turn right before the wire
            ):
                ev = replace(ev, tip=replace(tip, covered=replace(covered, step=None)))
                tr = _fsm.transition(snap, ev, facts)

            if (
                not dry_run
                and _fsm.PHASE_HOLD_HUMAN not in (snap.phase, tr.next_state.phase)
                and tr.next_state.hold_reason != snap.hold_reason
            ):
                rev = await _save_stop_mark(aid, fid, tr.next_state.hold_reason, snap=snap, res_id=res_id, now=now)
                snap = replace(snap, hold_reason=tr.next_state.hold_reason, revision=rev)
                eff_snap_pre = replace(eff_snap_pre, hold_reason=tr.next_state.hold_reason, revision=rev)
                tr = replace(tr, next_state=replace(tr.next_state, revision=rev))

            if not dry_run and tr.action in (_fsm.ACT_MINOR_DEFLECT, _fsm.ACT_HOLD_HUMAN):
                await _tips.cancel_owed(aid, fid)

            if tr.action in (_fsm.ACT_NOOP, _fsm.ACT_HOLD_HUMAN):
                if not dry_run:
                    await _persist_cursor_or_hold(
                        aid, fid, tr=tr, expected_revision=snap.revision, snap_before=snap,
                        now=now, run_id=run_id, reply_epoch=reply_epoch,
                        details={**(_build_jev_tuning_details(
                            jev_scores, None,
                            jev_inbound_asked=(True if jev_inbound_asked else None),
                            jev_inbound_unavailable=jev_inbound_outage,
                            photo_scores=photo_scores,
                            photo_unavailable=photo_unavail,
                        ) or {}), **tip_journal} or None,
                    )
                if res_id is not None:
                    await _er.complete_effect(res_id, status="confirmed", meta={"action": tr.action})
                return res_out

            if not dry_run and res_id is None:
                log.error("script_pre_writer_missing_reservation account=%s fan=%s ev=%s", aid, fid, source_event)
                res_out["errors"] = 1
                return res_out

            fan_name = await _load_fan_name(aid, fid)
            her_lines = [m.body for m in thread if m.direction == "out" and m.body][-8:]
            recent_lines = [f"{'her' if m.direction == 'out' else 'fan'}: {_said(m)}" for m in thread if _said(m)][-8:]
            step_sid = tr.next_state.active_script_id or (active_plan.script_id if active_plan else None)
            if tr.action == _fsm.ACT_SEND_DETOUR_OFFER:
                if tr.details and tr.details.get("closed_vault_fallback"):
                    step_mf = closed_fb_mf
                elif tr.details and tr.details.get("detour_reprice"):
                    step_mf = pending_reprice_mf
                else:
                    step_mf = p14_out.detour_media_facts
                step_plan = None
            elif tr.action == _fsm.ACT_DELIVER_TIPPED_OFFER:
                mf = await _writer.build_grounded_media_facts(aid, tr.step)
                step_mf = mf if mf.ok else None
                step_plan = None
            elif tr.step is not None and _fsm.is_detour_key(tr.step.step_key):
                step_mf = open_detour_mf
                step_plan = None
            else:
                step_plan = next(
                    (p for p in (active_plan, pivot_plan) if p and tr.step in p.steps),
                    pivot_plan
                    if (pivot_plan is not None and step_sid == pivot_plan.script_id)
                    else active_plan,
                )
                step_mf = (
                    facts_by_key.get(f"{int(step_plan.script_id)}:{tr.step.step_key}")
                    if (tr.step and step_plan) else None
                )
            anchor_mid, anchor_snippet = _writer.reply_anchor(
                quoted_id, quoted_body, last_out_id=snap.last_out_id
            )
            auto_unsend_min = int(cfg.get("auto_unsend_minutes") or 0)
            eff_writer_unsend_min = auto_unsend_min if (aggressive_sales_active and not aggressive_auto_paused and auto_unsend_min > 0) else 0

            delivers = tr.action == _fsm.ACT_DELIVER_TIPPED_OFFER
            turn_fan_amounts = frozenset(
                cents
                for cents, label in ((jev_scores or {}).get("money_labels") or {}).items()
                if label in ("total_budget", "item_counter", "rejected_price")
            )
            wres = await _writer.write_script_reply(
                aid, fid,
                action=tr.action,
                fan_name=fan_name,
                fan_burst_text=burst_text,
                recent_thread_lines=recent_lines,
                her_recent_lines=her_lines,
                step=tr.step,
                plan=step_plan,
                media_facts=step_mf,
                price_cents=tr.price_cents,
                fold_post_buy=tr.fold_post_buy,
                unlocked_label=snap.pending_post_buy_step_label,
                tipped=tr.fold_post_buy and await _tips.was_delivered(snap.pending_post_buy_offer_id),
                pic_desc=pic_desc,
                fold_pic_reaction=bool((tr.details or {}).get("fold_pic_reaction")),
                pic_rateable=bool((tr.details or {}).get("pic_rateable")),
                pic_scored=bool((tr.details or {}).get("pic_scored")),
                bot_accused=tr.intent == "bot_accusation",
                soft_gatekeep=bool((tr.details or {}).get("soft_gatekeep")),
                floor_hold=bool((tr.details or {}).get("floor_hold")),
                **_fsm.writer_offer_facts(snap, tr, tip_covered=covered is not None),
                payment_failed=_sjev.says_payment_failed(jev_scores),
                fan_amounts_cents=turn_fan_amounts,
                reply_quote_snippet=anchor_snippet,
                use_llm=use_llm,
                use_jev_validator=use_jev,
                model_override=model_override,
                auto_unsend_minutes=eff_writer_unsend_min,
                aggressive_sales_active=aggressive_sales_active,
                aggressive_auto_paused=aggressive_auto_paused,
                auto_destroy_joke_enabled=bool(cfg.get("auto_destroy_joke_enabled", False)),
                custom_captions=cfg.get("custom_captions"),
                detour_subject=p14_out.subject,
                detour_clarify_reason=p14_out.clarify_reason,
                hoisted_identity=hoisted_identity,
                hoisted_voice_blocks=hoisted_voice_blocks,
                hoisted_language=hoisted_language,
                hoisted_banned=hoisted_banned,
                **({
                    "tip_note": _tips.writer_note(tip, delivers=delivers),
                    "thank_tip": bool(tip.rows) and not tip.rewarded,
                } if tip and (tip.rows or delivers) else {}),
            )
        except BaseException as pre_exc:
            if res_id is not None:
                prev_att = int(prev_meta.get("attempts") or 0)
                prev_canc = int(prev_meta.get("cancelled_attempts") or 0)
                if isinstance(pre_exc, (asyncio.CancelledError, llm_client.LLMCapExceeded)):
                    err_status = "cancelled"
                    next_att = prev_att
                else:
                    next_att = prev_att + 1
                    err_status = "suppressed" if next_att >= _MAX_PREWIRE_ATTEMPTS else "failed"
                await asyncio.shield(
                    _er.complete_effect_by_key(
                        aid, fid, source_event, res_action, status=err_status,
                        meta={
                            "why": f"pre_send_exception:{type(pre_exc).__name__}",
                            "attempts": next_att,
                            "cancelled_attempts": prev_canc,
                        },
                    )
                )
            raise

        if wres.is_fallback:
            res_out["fallbacks"] = 1
            res_out["fallback_reasons"] = {wres.fallback_reason or "unknown": 1}
        if wres.owner_reject_reasons:
            res_out["owner_caption_rejects"] = _count_reason_codes(wres.owner_reject_reasons)
        if wres.jev_missing_reasons:
            res_out["jev_outbound_missing"] = _count_reason_codes(wres.jev_missing_reasons)
        if wres.jev_logged_reasons:
            res_out["jev_outbound_logged"] = _count_reason_codes(wres.jev_logged_reasons)
        if wres.jev_unavailable_count:
            res_out["jev_outbound_unavailable"] = int(wres.jev_unavailable_count)
        turn_tuning = _build_jev_tuning_details(
            jev_scores, wres,
            jev_inbound_asked=(True if jev_inbound_asked else None),
            jev_inbound_unavailable=jev_inbound_outage,
            photo_scores=photo_scores,
            photo_unavailable=photo_unavail,
        )
        if tip_journal:
            turn_tuning = {**(turn_tuning or {}), **tip_journal}
        if wres.failed_closed or not wres.text:
            if res_id is not None:
                await _er.complete_effect(res_id, status="suppressed", meta={"why": wres.reason})
            if not dry_run:
                fc_det_in = dict(turn_tuning) if turn_tuning else {}
                intended_in = int(tr.price_cents) if (tr.action in _fsm.PRICED_ACTIONS and tr.price_cents > 0) else 0
                if intended_in > 0:
                    fc_det_in["intended_price_cents"] = intended_in
                fc_det_in["intended_reason"] = tr.reason
                gate = fc_det_in.get("draft_block_rule") or wres.reason
                await _er.record_decision(
                    aid, fid,
                    run_id=run_id,
                    engine=ENGINE_KIND,
                    engine_version=ENGINE_VERSION,
                    reply_epoch=reply_epoch,
                    event_type=_fsm.EV_INBOUND_BURST,
                    action=tr.action,
                    phase_before=snap.phase,
                    phase_after=snap.phase,
                    reason=f"blocked:{gate}",
                    gate_blocked=gate,
                    script_id=tr.next_state.active_script_id,
                    item_id=int(tr.step.item_id) if tr.step else None,
                    price_cents=0,
                    details=fc_det_in,
                )
                await _restart_asks(aid, fid, tr)
            res_out["errors"] = 1
            return res_out

        tr, _demoted = _demote_deflection(
            tr,
            wres=wres,
            base_snap=eff_snap_pre,
            now=now,
            inbound_msg_id=last_in.message_id,
            inbound_at=burst_at,
        )

        ok, why, _oid = await _execute_send_pipeline(
            aid, fid,
            tr=tr, snap_before=snap, text=wres.text,
            source_event=source_event, res_action=res_action,
            res_id=res_id,
            res_attempts=int(prev_meta.get("attempts") or 0),
            cancelled_attempts=int(prev_meta.get("cancelled_attempts") or 0),
            lease_tok=lease_tok, client_holder=client_holder,
            admitted_epoch=admitted_epoch, reply_epoch=reply_epoch,
            since_at=burst_at,
            last_in_id=last_in.message_id,
            last_out_id=snap.last_out_id,
            seen_msg_ids=seen_ids,
            allow_welcome=allow_welcome,
            reply_to_msg_id=anchor_mid,
            dry_run=dry_run,
            is_p1=False,
            run_id=run_id,
            trigger_msg_id=last_in.message_id,
            trigger_body=last_in.body,
            auto_unsend_minutes=int(cfg.get("auto_unsend_minutes") or 0),
            aggressive_sales_active=aggressive_sales_active,
            use_llm=use_llm,
            use_jev=use_jev,
            use_p14_resolver=eff_use_p14,
            model_override=model_override,
            turn_ms=int((time.monotonic() - t_turn_start) * 1000),
            bubbles=wres.bubbles,
            tuning_details=turn_tuning,
        )
        if ok:
            is_priced = tr.action in _fsm.PRICED_ACTIONS and tr.price_cents > 0
            if dry_run:
                res_out["would_send"] = 1
                if is_priced:
                    res_out["would_offer"] = 1
            else:
                res_out["sent"] = 1
                if is_priced:
                    res_out["offers"] = 1
                if not wres.deflected and (
                    tr.action in (_fsm.ACT_BOT_DARE, _fsm.ACT_RATE_PIC) or (tr.details or {}).get("pic_rateable")
                ) and not (delivers and _writer.rating_gap(wres.text) == _writer.NO_SCORE):
                    from .ai_chatter import _bot_dare_mark

                    try:
                        await _bot_dare_mark(aid, fid)
                    except Exception:    # the message is out: a missing stamp must not fail the turn
                        log.warning("script_chatter dare stamp failed account=%s fan=%s", aid, fid, exc_info=True)
        elif not why.startswith((
            "thread_moved:", *_LOCKED_BLOCKS.values(), "owner_revoked", "audience_excluded", "sibling_reservation",
            "script_chatter_disabled", "stalled_offer_",
        )):
            res_out["errors"] = 1
            if why.startswith((
                "missing_media_attachment", "media_rejected:", "unreachable_fan:", "prewire_send_error:",
            )):
                await _restart_asks(aid, fid, tr)
        return res_out
    finally:
        await asyncio.shield(ax.release_fan_lease(aid, fid, holder=ENGINE_KIND, token=lease_tok))


# ── Registered Automation Entrypoint ─────────────────────────────────────────


@register(ENGINE_KIND)
async def run(account_id: str, payload: dict, *, run_id: int) -> dict:
    """Wave 2 `script_chatter` entrypoint (P15 bonus, reconcile-only, P1/P15 timers, or inbound sweep)."""
    aid = str(account_id)
    payload = payload or {}
    dry_run = bool_knob(payload, "dry_run", False)
    use_llm = bool_knob(payload, "use_llm", True)
    use_jev = bool_knob(payload, "use_jev", True)
    # Master switch: use_llm=False ALWAYS disables paid P14 resolver too!
    use_p14_resolver = bool(use_llm) and bool_knob(payload, "use_p14_resolver", True)
    model_override = str(payload.get("model") or "").strip() or None
    only_fan_ids = (
        coerce_ids(payload["only_fan_ids"])
        if payload.get("only_fan_ids") is not None
        else None
    )
    turn_handoff_ids = coerce_ids(payload.get("turn_handoff_ids")) or set()
    admitted_epoch = payload.get("_admitted_epoch")
    reconcile_only = payload.get("_reconcile_issuer") == ENGINE_KIND
    reconcile_retry = int(payload.get("_reconcile_retry") or 0)
    sibling_retry = int(payload.get("_sibling_retry") or 0)

    owner_st = await _reply_owner.load_owner_state(aid, fresh=True)
    reply_epoch = int(admitted_epoch) if admitted_epoch is not None else owner_st.epoch

    recovered_orphans = 0
    if not dry_run:
        recovered_orphans = await _rec.recover_orphaned_sent_offers(
            aid, only_fan_ids=only_fan_ids
        )

    rec_stats = await _rec.reconcile_script_offers(
        aid,
        dry_run=dry_run,
        only_fan_ids=only_fan_ids,
        reconcile_only=reconcile_only,
        admitted_epoch=admitted_epoch,
        reconcile_retry=reconcile_retry,
        run_id=run_id,
        use_llm=use_llm,
        use_jev=use_jev,
        use_p14_resolver=use_p14_resolver,
        model_override=model_override,
    )

    # Owed P15 free bonus video delivery runs BEFORE `reconcile_only` & `cfg.enabled`
    # checks because paid Mystery Box buyers MUST receive their promised bonus even
    # during drain, disable, or rollback (`_reconcile_issuer == "script_chatter"`).
    if payload.get("timer") == "p15_bonus":
        b_res = await _run_p15_bonus_timer(
            aid, payload,
            dry_run=dry_run,
            use_llm=False,
            use_jev=use_jev,
            use_p14_resolver=use_p14_resolver,
            model_override=model_override,
            admitted_epoch=admitted_epoch,
            reply_epoch=reply_epoch,
            run_id=run_id,
        )
        return {
            **rec_stats,
            **b_res,
            "fallbacks": int(b_res.get("fallbacks", 0)),
            "fallback_reasons": dict(b_res.get("fallback_reasons") or {}),
            "owner_caption_rejects": dict(b_res.get("owner_caption_rejects") or {}),
            "jev_outbound_missing": dict(b_res.get("jev_outbound_missing") or {}),
            "jev_outbound_logged": dict(b_res.get("jev_outbound_logged") or {}),
            "jev_outbound_unavailable": int(b_res.get("jev_outbound_unavailable", 0)),
            "errors": int(rec_stats.get("errors", 0)) + int(b_res.get("errors", 0)),
            "recovered_orphans": recovered_orphans,
        }

    if reconcile_only:
        return {
            **rec_stats,
            "status": "ok",
            "mode": "reconcile_only",
            "fallbacks": 0,
            "fallback_reasons": {},
            "owner_caption_rejects": {},
            "jev_outbound_missing": {},
            "jev_outbound_logged": {},
            "jev_outbound_unavailable": 0,
            "recovered_orphans": recovered_orphans,
        }

    free_timer = {
        "p15_invite": _run_p15_invite_timer,
        "post_ppv_hype": _run_post_ppv_hype_timer,
    }.get(payload.get("timer"))
    if free_timer is not None:
        try:
            inv_res = await free_timer(
                aid, payload,
                dry_run=dry_run,
                use_llm=use_llm,
                use_jev=use_jev,
                use_p14_resolver=use_p14_resolver,
                model_override=model_override,
                admitted_epoch=admitted_epoch,
                reply_epoch=reply_epoch,
                run_id=run_id,
            )
            return {
                **rec_stats,
                **inv_res,
                "fallbacks": int(inv_res.get("fallbacks", 0)),
                "fallback_reasons": dict(inv_res.get("fallback_reasons") or {}),
                "owner_caption_rejects": dict(inv_res.get("owner_caption_rejects") or {}),
                "jev_outbound_missing": dict(inv_res.get("jev_outbound_missing") or {}),
                "jev_outbound_logged": dict(inv_res.get("jev_outbound_logged") or {}),
                "jev_outbound_unavailable": int(inv_res.get("jev_outbound_unavailable", 0)),
                "errors": int(rec_stats.get("errors", 0)) + int(inv_res.get("errors", 0)),
                "recovered_orphans": recovered_orphans,
            }
        except llm_client.LLMCapExceeded:
            return {
                **rec_stats,
                "status": "cap_stopped", "cap_stopped": True,
                "replies_sent": 0, "fallbacks": 0, "fallback_reasons": {},
                "owner_caption_rejects": {}, "jev_outbound_missing": {}, "jev_outbound_logged": {},
                "jev_outbound_unavailable": 0,
                "recovered_orphans": recovered_orphans,
            }

    if payload.get("timer") == "p1_post_buy":
        try:
            p1_res = await _run_p1_timer(
                aid, payload,
                dry_run=dry_run,
                use_llm=use_llm,
                use_jev=use_jev,
                use_p14_resolver=use_p14_resolver,
                model_override=model_override,
                admitted_epoch=admitted_epoch,
                reply_epoch=reply_epoch,
                run_id=run_id,
            )
            return {
                **rec_stats,
                **p1_res,
                "fallbacks": int(p1_res.get("fallbacks", 0)),
                "fallback_reasons": dict(p1_res.get("fallback_reasons") or {}),
                "owner_caption_rejects": dict(p1_res.get("owner_caption_rejects") or {}),
                "jev_outbound_missing": dict(p1_res.get("jev_outbound_missing") or {}),
                "jev_outbound_logged": dict(p1_res.get("jev_outbound_logged") or {}),
                "jev_outbound_unavailable": int(p1_res.get("jev_outbound_unavailable", 0)),
                "errors": int(rec_stats.get("errors", 0)) + int(p1_res.get("errors", 0)),
                "recovered_orphans": recovered_orphans,
            }
        except llm_client.LLMCapExceeded:
            cap_retry = int(payload.get("_p1_cap_retry") or 0)
            if not dry_run and cap_retry < 6:
                rq_cap = {
                    **payload,
                    "_p1_cap_retry": cap_retry + 1,
                    "use_llm": bool(use_llm),
                    "use_jev": bool(use_jev),
                    "use_p14_resolver": bool(use_p14_resolver),
                    "dry_run": bool(dry_run),
                }
                if model_override:
                    rq_cap["model"] = str(model_override)
                async with get_session() as s:
                    s.add(ScheduledJob(
                        account_id=aid,
                        kind=ENGINE_KIND,
                        payload_json=json.dumps(rq_cap),
                        run_at=datetime.utcnow() + timedelta(seconds=300),
                        status="pending",
                    ))
            return {
                **rec_stats,
                "status": "cap_stopped", "cap_stopped": True,
                "replies_sent": 0, "fallbacks": 0, "fallback_reasons": {},
                "owner_caption_rejects": {}, "jev_outbound_missing": {}, "jev_outbound_logged": {},
                "jev_outbound_unavailable": 0,
                "recovered_orphans": recovered_orphans,
            }

    cfg = await _cat.load_script_config(aid)
    if not cfg.get("enabled", False):
        return {
            **rec_stats,
            "status": "skipped",
            "reason": "script_chatter_disabled",
            "candidates": 0, "replies_sent": 0, "offers_made": 0,
            "would_send": 0, "would_offer": 0,
            "skipped_locked": 0, "skipped_cooldown": 0, "requeued": 0,
            "fallbacks": 0, "fallback_reasons": {}, "owner_caption_rejects": {},
            "jev_outbound_missing": {}, "jev_outbound_logged": {},
            "jev_outbound_unavailable": 0, "errors": rec_stats["errors"],
            "recovered_orphans": recovered_orphans,
        }

    raw_max = payload.get("max_replies")
    max_replies = int(raw_max) if (raw_max is not None and int(raw_max) > 0) else int(cfg.get("max_replies_per_tick") or 8)

    now = datetime.utcnow()
    page_size = max(50, max_replies * 4)
    cands: list[int] = []
    seen_raw: set[int] = set()
    max_pages = 1 if only_fan_ids is not None else 8
    for _pg in range(max_pages):
        raw_cands, scanned_fids = await _gather_inbound_candidates_page(
            aid,
            only_fan_ids=only_fan_ids,
            turn_handoff_ids=turn_handoff_ids,
            limit=page_size,
            exclude_fan_ids=seen_raw if seen_raw else None,
        )
        if not scanned_fids:
            break
        seen_raw.update(scanned_fids)
        if raw_cands:
            owned_cands = await _reply_owner.filter_fans_for_kind(aid, ENGINE_KIND, raw_cands, assign=not dry_run)
            aud_cands = await audience_include.filter_candidates(aid, owned_cands, kind=ENGINE_KIND)
            hard_excl = await _hard_excluded_fans(aid, set(aud_cands), now)
            cands.extend(f for f in aud_cands if f not in hard_excl)
        if len(cands) >= max_replies or len(scanned_fids) < page_size:
            break

    if not cands:
        return {
            **rec_stats,
            "status": "ok",
            "candidates": 0, "replies_sent": 0, "offers_made": 0,
            "would_send": 0, "would_offer": 0,
            "skipped_locked": 0, "skipped_cooldown": 0, "requeued": 0,
            "fallbacks": 0, "fallback_reasons": {}, "owner_caption_rejects": {},
            "jev_outbound_missing": {}, "jev_outbound_logged": {},
            "jev_outbound_unavailable": 0, "errors": rec_stats["errors"],
            "recovered_orphans": recovered_orphans,
        }

    # Hoist ALL account-level loads ONCE per tick outside the per-fan loop!
    default_plan = await _cat.load_published_revision(aid, cfg.get("active_series_key"))
    if default_plan is None and not dry_run:
        await _autobuild.ensure_auto_script(aid)
        cfg = await _cat.load_script_config(aid)
        default_plan = await _cat.load_published_revision(aid, cfg.get("active_series_key"))
    hoisted_pivot = (
        await _cat.load_published_revision(aid, default_plan.act_next_series_key)
        if (default_plan and default_plan.act_next_series_key) else None
    )
    hoisted_plan_ids = (
        default_plan.script_id if default_plan else None,
        hoisted_pivot.script_id if hoisted_pivot else None,
    )
    hoisted_plan_media = await _load_plan_media_facts(aid, [default_plan, hoisted_pivot])
    vision_enabled, creator_voice = await _account_vision_and_voice(aid)
    cb_mon = await _mon.compute_chargeback_monitor(
        aid, cfg=cfg, now=now, persist_pause=(not dry_run), run_id=run_id
    )
    aggressive_active = bool(cb_mon.get("aggressive_sales_active"))
    aggressive_auto_paused = bool(cb_mon.get("aggressive_auto_paused"))

    hoisted_identity = await _writer._load_creator_identity(aid)
    hoisted_voice_blocks = await load_voice_blocks(aid)
    hoisted_language = await _language.load_account_language(aid)
    hoisted_banned = await _wordfilter.load_banned_words(aid)

    hoisted_ai_cfg: dict[str, Any] = {}
    async with get_session() as s:
        ai_row = await s.get(AccountAiConfig, aid)
    hoisted_acct_cap = _cat.account_cap_cents(ai_row.ai_chatter_config_json if ai_row else None)
    if ai_row and ai_row.ai_chatter_config_json:
        try:
            parsed_ac = json.loads(ai_row.ai_chatter_config_json)
            if isinstance(parsed_ac, dict):
                hoisted_ai_cfg = parsed_ac
        except (TypeError, ValueError):
            pass

    totals = {
        "sent": 0, "offers": 0, "would_send": 0, "would_offer": 0,
        "skipped_locked": 0, "skipped_cooldown": 0, "requeued": 0,
        "fallbacks": 0, "jev_outbound_unavailable": 0, "errors": rec_stats["errors"],
    }
    fallback_reasons: dict[str, int] = {}
    owner_caption_rejects: dict[str, int] = {}
    jev_outbound_missing: dict[str, int] = {}
    jev_outbound_logged: dict[str, int] = {}
    cap_stopped = False
    client_holder: list[Any] = [None]
    sem = asyncio.Semaphore(_FAN_CONCURRENCY)

    async def _run_one_fan(fid_i: int) -> tuple[dict[str, Any] | None, bool, bool]:
        async with sem:
            try:
                r = await _process_inbound_fan(
                    aid, fid_i,
                    cfg=cfg,
                    default_plan=default_plan,
                    vision_enabled=vision_enabled,
                    creator_voice=creator_voice,
                    allow_welcome=(fid_i in turn_handoff_ids),
                    sibling_retry=sibling_retry,
                    turn_handoff_ids=turn_handoff_ids,
                    dry_run=dry_run,
                    use_llm=use_llm,
                    use_jev=use_jev,
                    use_p14_resolver=use_p14_resolver,
                    model_override=model_override,
                    admitted_epoch=admitted_epoch,
                    reply_epoch=reply_epoch,
                    run_id=run_id,
                    client_holder=client_holder,
                    aggressive_sales_active=aggressive_active,
                    aggressive_auto_paused=aggressive_auto_paused,
                    hoisted_pivot_plan=hoisted_pivot,
                    hoisted_plan_media=hoisted_plan_media,
                    hoisted_plan_ids=hoisted_plan_ids,
                    hoisted_identity=hoisted_identity,
                    hoisted_voice_blocks=hoisted_voice_blocks,
                    hoisted_language=hoisted_language,
                    hoisted_banned=hoisted_banned,
                    hoisted_acct_cap=hoisted_acct_cap,
                    hoisted_ai_cfg=hoisted_ai_cfg,
                )
                return r, False, False
            except llm_client.LLMCapExceeded:
                log.warning("script_chatter_llm_cap_exceeded account=%s fan=%s — stopping tick", aid, fid_i)
                return None, True, False
            except Exception:
                log.warning("script_chatter_fan_error account=%s fan=%s", aid, fid_i, exc_info=True)
                return None, False, True

    # Process fans concurrently in bounded waves sized to remaining `max_replies` quota
    # so we eliminate serial typing-sleep stalls while NEVER overshooting `max_replies`!
    idx = 0
    while idx < len(cands) and not cap_stopped:
        remaining = max_replies - (totals["sent"] + totals["would_send"])
        if remaining <= 0:
            break
        batch_size = min(_FAN_CONCURRENCY, remaining)
        batch = cands[idx:idx + batch_size]
        idx += batch_size
        results = await asyncio.gather(*(_run_one_fan(f) for f in batch))
        for r, is_cap, is_err in results:
            if is_cap:
                cap_stopped = True
            if is_err:
                totals["errors"] += 1
            if r is not None:
                for k in totals:
                    totals[k] += int(r.get(k, 0))
                for rk, rc in (r.get("fallback_reasons") or {}).items():
                    fallback_reasons[rk] = fallback_reasons.get(rk, 0) + int(rc)
                for ok_k, ok_c in (r.get("owner_caption_rejects") or {}).items():
                    owner_caption_rejects[ok_k] = owner_caption_rejects.get(ok_k, 0) + int(ok_c)
                for jm_k, jm_c in (r.get("jev_outbound_missing") or {}).items():
                    jev_outbound_missing[jm_k] = jev_outbound_missing.get(jm_k, 0) + int(jm_c)
                for jl_k, jl_c in (r.get("jev_outbound_logged") or {}).items():
                    jev_outbound_logged[jl_k] = jev_outbound_logged.get(jl_k, 0) + int(jl_c)

    return {
        **rec_stats,
        "status": "ok" if not cap_stopped else "cap_stopped",
        "cap_stopped": cap_stopped,
        "candidates": len(cands),
        "replies_sent": totals["sent"],
        "offers_made": totals["offers"],
        "would_send": totals["would_send"],
        "would_offer": totals["would_offer"],
        "skipped_locked": totals["skipped_locked"],
        "skipped_cooldown": totals["skipped_cooldown"],
        "requeued": totals["requeued"],
        "fallbacks": totals["fallbacks"],
        "fallback_reasons": fallback_reasons,
        "owner_caption_rejects": owner_caption_rejects,
        "jev_outbound_missing": jev_outbound_missing,
        "jev_outbound_logged": jev_outbound_logged,
        "jev_outbound_unavailable": totals["jev_outbound_unavailable"],
        "errors": totals["errors"],
        "recovered_orphans": recovered_orphans,
    }
