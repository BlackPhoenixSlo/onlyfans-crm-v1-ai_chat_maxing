"""Unlock reconciliation and orphaned post-wire recovery for `script_chatter`.

Split out of `script_chatter.py` so payment settlement, expiry, P1 timer
scheduling, and crash recovery stay isolated and easy to audit.
"""
from __future__ import annotations

import asyncio
import json
import logging
from dataclasses import replace
from datetime import datetime, timedelta
from typing import Any

from sqlalchemy import and_, or_, select, update

import _ppv_reconcile
import automation_executor as ax
from db.engine import get_session
from db.models import (
    AccountAiConfig,
    CatalogItem,
    ContentOffer,
    Message,
    ScheduledJob,
    ScriptEffectReservation,
    ScriptFanState,
    Transaction,
    VaultSend,
)
from . import (
    _effect_reservations as _er,
    _reply_owner,
    _script_catalog as _cat,
    _script_fsm as _fsm,
    _script_monitor as _mon,
)

log = logging.getLogger("of-relay.automation.script_reconcile")

ENGINE_KIND = "script_chatter"
ENGINE_VERSION = "0.3.0-wave2"
P15_BONUS_MAX_ATTEMPTS = 12
_RECONCILE_MAX_RETRIES = 60
# `ContentOffer.resolved_by` of an offer his tips were worth. All of them are closed, and off sale for good.
TIP_COVERED = "tip_covered"        # owed to him
TIP_DELIVERED = "tip_delivered"
TIP_CUSTOM = "tip_custom"          # nobody knows whether he paid for this or for a custom
TIP_CANCELLED = "tip_cancelled"    # never owed: an under-18 signal, a dispute, a held chat, a mystery box
_OFFER_EXPIRY_HOURS = 72.0
_P1_FRESH_UNLOCK_MAX_HOURS = 24.0
_SETTLABLE_TX_STATUSES = ("cleared", "pending")  # explicitly excludes refund_pending & reversals
# Only genuine reversals (`chargedback`, `refunded`) close offers as `reversed`;
# `failed` card attempts stay open/re-tryable without prematurely closing!
_REVERSED_TX_STATUSES = ("chargedback", "refunded")


async def supersede_open_script_offers_in_session(
    s,
    account_id: str,
    fan_id: int,
    *,
    exclude_offer_id: int | None = None,
    older_than_msg_id: int | None = None,
) -> int:
    """Shared supersede helper (`Struct S-m2`) used by BOTH live send commit and
    orphan crash recovery: marks prior `open` `script_chatter` offers for
    `(account_id, fan_id)` as `superseded` without letting an older orphan close
    a newer offer."""
    q = select(ContentOffer).where(
        ContentOffer.account_id == str(account_id),
        ContentOffer.fan_id == int(fan_id),
        ContentOffer.issuer_kind == ENGINE_KIND,
        ContentOffer.status == "open",
    )
    if exclude_offer_id is not None:
        q = q.where(ContentOffer.id != int(exclude_offer_id))
    rows = (await s.execute(q)).scalars().all()
    count = 0
    for old_o in rows:
        if (
            older_than_msg_id is not None
            and old_o.offer_message_id is not None
            and int(old_o.offer_message_id) >= int(older_than_msg_id)
        ):
            continue
        old_o.status = "superseded"
        count += 1
    return count


def apply_wire_offer_to_snapshot(
    snap: _fsm.FanSnapshot,
    *,
    offer_id: int | None,
    msg_id: int,
    step_key: str | None,
    price_cents: int,
    phase: str | None = None,
    reprice_used: bool | None = None,
) -> _fsm.FanSnapshot:
    """Single canonical builder stamping wire-confirmed offer fields onto FanSnapshot."""
    return replace(
        snap,
        phase=(phase if phase is not None else snap.phase),
        open_offer_id=offer_id,
        open_offer_msg_id=int(msg_id),
        open_offer_step_key=step_key,
        open_offer_price_cents=int(price_cents),
        open_offer_reprice_used=(
            snap.open_offer_reprice_used if reprice_used is None else bool(reprice_used)
        ),
        last_out_id=int(msg_id),
        last_out_was_pitch=False,
    )


async def ensure_offer_and_vault_in_session(
    s,
    *,
    account_id: str,
    fan_id: int,
    item_id: int,
    msg_id: int,
    price_cents: int,
    media_ids: list[int],
    offered_at: datetime,
) -> int:
    """Idempotently ensure one `ContentOffer` + `VaultSend` + `Message.media_ids`
    for `(account_id, fan_id, offer_message_id)`. Shared by live post-wire commit
    and orphan recovery so concurrent runs can NEVER create duplicate offers."""
    aid, fid, mid = str(account_id), int(fan_id), int(msg_id)
    existing_o = (await s.execute(
        select(ContentOffer).where(
            ContentOffer.account_id == aid,
            ContentOffer.fan_id == fid,
            ContentOffer.offer_message_id == mid,
        ).limit(1)
    )).scalar_one_or_none()
    if existing_o is not None:
        offer_id = int(existing_o.id)
    else:
        o = ContentOffer(
            account_id=aid,
            fan_id=fid,
            item_id=int(item_id),
            issuer_kind=ENGINE_KIND,
            mode="ppv",
            price_cents=int(price_cents),
            offer_message_id=mid,
            status="open",
            offered_at=offered_at,
        )
        s.add(o)
        await s.flush()
        offer_id = int(o.id)

    if media_ids:
        existing_vs = {
            int(x) for x in (await s.execute(
                select(VaultSend.media_id).where(
                    VaultSend.account_id == aid,
                    VaultSend.fan_id == fid,
                    VaultSend.message_id == mid,
                )
            )).scalars().all()
        }
        for m_id in media_ids:
            if int(m_id) not in existing_vs:
                s.add(VaultSend(
                    account_id=aid,
                    fan_id=fid,
                    media_id=int(m_id),
                    message_id=mid,
                    price_cents=int(price_cents),
                    was_purchased=False,
                    sent_at=offered_at,
                ))
        msg_obj = await s.get(Message, (aid, fid, mid))
        if msg_obj is not None:
            msg_obj.media_ids = json.dumps([int(x) for x in media_ids])
            msg_obj.media_count = len(media_ids)

    return offer_id


def p1_timer_job(
    account_id: str, fan_id: int, offer_id: int, *, unlocked_at: datetime, run_at: datetime,
    use_llm: bool, use_jev: bool, use_p14_resolver: bool, model_override: str | None,
    reply_epoch: int, reply_owner: str | None,
) -> ScheduledJob:
    p1_pl: dict[str, Any] = {
        "timer": "p1_post_buy",
        "fan_id": fan_id,
        "offer_id": offer_id,
        "unlocked_at": unlocked_at.isoformat(),
        "only_fan_ids": [fan_id],
        "use_llm": bool(use_llm),
        "use_jev": bool(use_jev),
        "use_p14_resolver": bool(use_p14_resolver),
        "_reply_epoch": reply_epoch,
        "_reply_owner": reply_owner,
    }
    if model_override:
        p1_pl["model"] = str(model_override)
    return ScheduledJob(
        account_id=account_id, kind=ENGINE_KIND, payload_json=json.dumps(p1_pl), run_at=run_at, status="pending")


async def finish_tipped_offer_in_session(s, account_id: str, fan_id: int, offer_id: int, *, now: datetime) -> None:
    """He has the media: book no sale, and take the locked message back."""
    offer = await s.get(ContentOffer, int(offer_id))
    if offer is None:
        return
    if offer.resolved_by == TIP_COVERED and (
        await classify_offer_payment_in_session(s, account_id, fan_id, offer, now=now)
    )[0] == "unpaid":
        offer.resolved_by = TIP_DELIVERED
    s.add(ScheduledJob(
        account_id=str(account_id),
        kind="unsend_messages",
        payload_json=json.dumps({
            "targets": [{"fan_id": int(fan_id), "message_id": int(offer.offer_message_id), "require_unpaid": True}],
            "require_unpaid": True,
            "source": "script_chatter_auto_unsend",
        }),
        run_at=now + timedelta(seconds=5),
        status="pending",
    ))


async def classify_offer_payment_in_session(
    s,
    account_id: str,
    fan_id: int,
    offer: ContentOffer,
    *,
    now: datetime | None = None,
) -> tuple[str, str | None, datetime | None]:
    """Single canonical payment state predicate shared by settlement, expiry,
    reversal cleanup, and P1 pre-send re-verification.

    Returns `(state, reason_or_token, paid_at)` where `state` is one of:
    - `"paid"` (settled `cleared`/`pending` linked tx OR `Message.is_paid` with no reversal)
    - `"reversed"` (linked tx is `chargedback`/`refunded`)
    - `"pending_return"` (linked tx is `refund_pending` or `failed`)
    - `"unpaid"`
    """
    if not offer.offer_message_id:
        return "unpaid", None, None
    aid, fid, mid = str(account_id), int(fan_id), int(offer.offer_message_id)
    tx = (await s.execute(
        select(Transaction).where(
            Transaction.account_id == aid,
            Transaction.fan_id == fid,
            Transaction.message_id == mid,
            Transaction.kind.in_(("ppv", "ppv_message")),
        ).order_by(Transaction.id.desc()).limit(1)
    )).scalar_one_or_none()
    if tx is not None:
        st = str(tx.status or "")
        if st in _SETTLABLE_TX_STATUSES:
            resolved_by = "ppv_ledger" if tx.source == "ledger" else "ppv_txn"
            return "paid", resolved_by, tx.occurred_at
        if st in _REVERSED_TX_STATUSES:
            return "reversed", st, tx.occurred_at
        return "pending_return", st, None

    msg = await s.get(Message, (aid, fid, mid))
    if msg is not None and msg.is_paid is True:
        # Never fall back to `msg.created_at` (when the PPV was sent): pre-purchase Q&A
        # would look newer than `unlocked_at` and suppress P1! Use discovery `now` instead.
        return "paid", "ppv_fastpath", (msg.purchased_at or now or datetime.utcnow())
    return "unpaid", None, None


async def verify_paid_in_session(
    s,
    account_id: str,
    fan_id: int,
    offer: ContentOffer,
    *,
    now: datetime | None = None,
) -> tuple[bool, str | None, datetime | None]:
    """Exact unlock check inside an active transaction (thin wrapper around
    `classify_offer_payment_in_session`)."""
    st, tok, paid_at = await classify_offer_payment_in_session(
        s, account_id, fan_id, offer, now=now
    )
    if st == "paid":
        return True, tok, paid_at
    return False, None, None


async def blocking_script_offers_in_session(s, account_id: str) -> int:
    """Live script offers a rollback must wait for: recent ones, and old ones he paid.
    Old unpaid ones would block it for good, the bot that expires them is parked."""
    cutoff = datetime.utcnow() - timedelta(hours=_OFFER_EXPIRY_HOURS)
    offers = (await s.execute(select(ContentOffer).where(
        ContentOffer.account_id == str(account_id),
        ContentOffer.status.in_(_reply_owner.LIVE_OFFER_STATUSES),
        ContentOffer.issuer_kind == ENGINE_KIND,
    ))).scalars().all()
    blocking = 0
    for o in offers:
        if o.offered_at >= cutoff or (
            await classify_offer_payment_in_session(s, account_id, o.fan_id, o)
        )[0] == "paid":
            blocking += 1
    return blocking


async def _reconcile_idless_sent_reservations(account_id: str) -> int:
    """Match recent ID-less `status='sent'` reservations (from wire timeouts/5xx)
    against unowned outbound `Message` rows synced from OF within a tight window,
    strictly excluding employee sends, other automations, mass runs, and messages
    already claimed by any `ContentOffer` or `ScriptEffectReservation`."""
    aid = str(account_id)
    idless = await _er.list_idless_sent_reservations(aid, engine=ENGINE_KIND)
    linked = 0
    for res in idless:
        fid = int(res.fan_id)
        price_c = int(res.price_cents or 0)
        try:
            want_mids = {int(m) for m in json.loads(res.media_ids_json or "[]") if m}
        except (TypeError, ValueError):
            want_mids = set()
        if not want_mids:
            continue
        sent_ts = res.updated_at or datetime.utcnow()
        since = sent_ts - timedelta(seconds=15)
        until = sent_ts + timedelta(seconds=180)
        async with get_session() as s:
            owned_by_offer = (
                select(ContentOffer.id)
                .where(
                    ContentOffer.account_id == aid,
                    ContentOffer.fan_id == fid,
                    ContentOffer.offer_message_id == Message.message_id,
                )
                .exists()
            )
            owned_by_res = (
                select(ScriptEffectReservation.id)
                .where(
                    ScriptEffectReservation.account_id == aid,
                    ScriptEffectReservation.fan_id == fid,
                    ScriptEffectReservation.provider_message_id == Message.message_id,
                )
                .exists()
            )
            cand_msgs = (await s.execute(
                select(Message).where(
                    Message.account_id == aid,
                    Message.fan_id == fid,
                    Message.direction == "out",
                    Message.price_cents == price_c,
                    Message.mass_run_id.is_(None),
                    or_(
                        Message.automation_kind == ENGINE_KIND,
                        and_(
                            Message.automation_kind.is_(None),
                            Message.sent_by_employee_id.is_(None),
                        ),
                    ),
                    Message.created_at >= since,
                    Message.created_at <= until,
                    ~owned_by_offer,
                    ~owned_by_res,
                ).order_by(Message.created_at.asc(), Message.message_id.asc()).limit(10)
            )).scalars().all()
            matched_mid: int | None = None
            for m in cand_msgs:
                try:
                    mm_set = {int(x) for x in json.loads(m.media_ids or "[]") if x}
                except (TypeError, ValueError):
                    mm_set = set()
                if mm_set == want_mids or want_mids.issubset(mm_set):
                    matched_mid = int(m.message_id)
                    break
        if matched_mid is not None:
            await _er.complete_effect(int(res.id), status="sent", provider_message_id=matched_mid)
            linked += 1
    return linked


async def recover_orphaned_sent_offers(
    account_id: str,
    *,
    min_age_s: float = 120.0,
    only_fan_ids: set[int] | None = None,
) -> int:
    """Reconstruct missing `Message` attribution / `ContentOffer` / `VaultSend` /
    `ScriptFanState` / `unsend_messages` / `p15_invite` for aged (`>= min_age_s`)
    `status='sent'` reservations that got a `provider_message_id` before a crash.
    Preserves `PHASE_HOLD_HUMAN` and only confirms the reservation after CAS succeeds."""
    aid = str(account_id)
    if only_fan_ids is not None and not only_fan_ids:
        return 0
    await _reconcile_idless_sent_reservations(aid)
    orphans = await _er.list_orphaned_sent_reservations(
        aid, engine=ENGINE_KIND, min_age_s=min_age_s
    )
    if only_fan_ids is not None:
        orphans = [r for r in orphans if int(r.fan_id) in only_fan_ids]
    recovered = 0
    now = datetime.utcnow()
    for res in orphans:
        fid = int(res.fan_id)
        lease_tok = await ax.acquire_fan_lease_token(aid, fid, ENGINE_KIND)
        if lease_tok is None:
            continue
        try:
            cur_st = await _er.get_effect_status(
                aid, fid, res.source_event, res.action, part=int(res.part or 0)
            )
            if cur_st != "sent":
                continue
            mid = int(res.provider_message_id)
            meta = json.loads(res.meta_json or "{}") if res.meta_json else {}
            mids = [int(m) for m in (json.loads(res.media_ids_json or "[]") if res.media_ids_json else []) if m]
            price_c = int(res.price_cents or 0)
            act_name = str(meta.get("action") or "")
            sent_ts = res.updated_at or now
            is_detour_orphan = bool(
                act_name == _fsm.ACT_SEND_DETOUR_OFFER
                or meta.get("detour_offer")
                or _fsm.is_detour_key(meta.get("step_key"))
            )
            meta_p15_bonus = (
                int(meta["p15_bonus_media_id"])
                if meta.get("p15_bonus_media_id") else None
            )
            meta_auto_unsend_min = int(meta.get("auto_unsend_minutes") or 0)

            meta_sid: int | None = (
                int(meta["script_id"]) if meta.get("script_id") is not None else None
            )
            target_plan = (
                await _cat.load_revision_by_id(aid, meta_sid)
                if (meta_sid is not None and not is_detour_orphan) else None
            )
            target_pos, target_done = 1, frozenset()
            if target_plan is not None:
                target_step = target_plan.step_by_key(meta.get("step_key"))
                sent_pos = meta.get("step_position") or (target_step.position if target_step is not None else 1)
                target_pos, _ = await _cat.load_progress_for_script(aid, fid, target_plan.script_id)
                target_pos = max(target_pos, int(sent_pos))
                target_done = await _cat.load_completed_step_keys_for_script(aid, fid, target_plan)
            bailed_from: int | None = (
                int(meta["bailout_from_script_id"]) if meta.get("bailout_from_script_id") is not None else None
            )
            fan_owned_inv = await _reply_owner.kind_allowed_for_fan(aid, ENGINE_KIND, fid, fresh=True)

            committed = False
            for _cas_try in range(3):
                async with get_session() as s:
                    await _ppv_reconcile.begin_immediate(s)

                    # 1. Reconstruct/stamp outbound Message attribution so echo rows NEVER count as human!
                    is_p15_bonus_orphan = (
                        act_name == _fsm.ACT_P15_DELIVER_BONUS or res.action == "p15_bonus"
                    )
                    stamp_kind = "script_chatter_bonus" if is_p15_bonus_orphan else ENGINE_KIND
                    msg_obj = await s.get(Message, (aid, fid, mid))
                    eff_sent_ts = (
                        msg_obj.created_at
                        if (msg_obj is not None and msg_obj.created_at is not None)
                        else sent_ts
                    )
                    if msg_obj is None:
                        s.add(Message(
                            account_id=aid,
                            fan_id=fid,
                            message_id=mid,
                            direction="out",
                            body=str(meta.get("body") or ""),
                            price_cents=price_c,
                            is_paid=False,
                            is_tip=False,
                            media_count=len(mids),
                            media_ids=json.dumps(mids),
                            created_at=eff_sent_ts,
                            automation_kind=stamp_kind,
                        ))
                        await s.flush()
                    else:
                        if (
                            msg_obj.automation_kind is None
                            and msg_obj.sent_by_employee_id is None
                            and msg_obj.mass_run_id is None
                        ):
                            msg_obj.automation_kind = stamp_kind
                        if mids and not msg_obj.media_count:
                            msg_obj.media_ids = json.dumps(mids)
                            msg_obj.media_count = len(mids)

                    # 2. Reconstruct ContentOffer / VaultSend idempotently
                    offer_id: int | None = None
                    resolved_sid = meta_sid
                    if res.item_id is not None and resolved_sid is None:
                        it_row = await s.get(CatalogItem, int(res.item_id))
                        if it_row is not None and it_row.script_id is not None:
                            resolved_sid = int(it_row.script_id)

                    if price_c > 0 and res.item_id is not None:
                        offer_id = await ensure_offer_and_vault_in_session(
                            s,
                            account_id=aid,
                            fan_id=fid,
                            item_id=int(res.item_id),
                            msg_id=mid,
                            price_cents=price_c,
                            media_ids=mids,
                            offered_at=eff_sent_ts,
                        )
                    elif mids:
                        existing_vs = {
                            int(x) for x in (await s.execute(
                                select(VaultSend.media_id).where(
                                    VaultSend.account_id == aid,
                                    VaultSend.fan_id == fid,
                                    VaultSend.message_id == mid,
                                )
                            )).scalars().all()
                        }
                        for m_id in mids:
                            if m_id not in existing_vs:
                                s.add(VaultSend(
                                    account_id=aid,
                                    fan_id=fid,
                                    media_id=m_id,
                                    message_id=mid,
                                    price_cents=0,
                                    was_purchased=False,
                                    sent_at=eff_sent_ts,
                                ))

                    # 3. Reconstruct/merge ScriptFanState (handles first send, pivot send,
                    # smaller alt, free teaser, P1 reaction, AND strictly preserves PHASE_HOLD_HUMAN!)
                    row = await s.get(ScriptFanState, (aid, fid))
                    cur = (
                        _cat.row_to_snapshot(row)
                        if row is not None
                        else _fsm.FanSnapshot(
                            account_id=aid,
                            fan_id=fid,
                            revision=0,
                        )
                    )
                    offer_row = await s.get(ContentOffer, int(offer_id)) if offer_id is not None else None
                    offer_is_open = offer_row is not None and offer_row.status == "open"
                    is_teaser = act_name == _fsm.ACT_SEND_FREE_TEASER
                    if offer_is_open or is_teaser:    # adopting it advances the clock, which hides the gap from the next reset
                        left_plan = (
                            await _cat.load_revision_by_id(aid, cur.active_script_id)
                            if cur.active_script_id is not None else target_plan
                        )
                        cur, _ = _fsm.normalize_turn_snapshot(cur, left_plan, eff_sent_ts)
                    ns = cur
                    in_mid = meta.get("inbound_msg_id")
                    orphan_is_current = (
                        (in_mid is None or cur.last_in_id is None or int(in_mid) >= int(cur.last_in_id))
                        and (cur.last_out_id is None or mid >= int(cur.last_out_id))
                    )
                    # The reply folded in the post-buy line of the state it was written from. A line armed
                    # since then is still owed. A reprice saves the state once itself, before its send.
                    sent_from_rev = int(res.state_revision or 0) + int(act_name == _fsm.ACT_REPRICE_SAME_SET)
                    if orphan_is_current and (offer_is_open or is_teaser) and cur.revision <= sent_from_rev:
                        ns = replace(ns, pending_post_buy_offer_id=None, pending_post_buy_step_label=None)
                    # He may have chatted on in the act he bailed from before this recovery ran.
                    if (
                        bailed_from is not None
                        and cur.active_script_id == bailed_from
                        and (cur.open_offer_msg_id is None or mid > int(cur.open_offer_msg_id))
                    ):
                        orphan_is_current = True
                    if (
                        resolved_sid is not None
                        and ns.active_script_id != resolved_sid
                        and (ns.active_script_id is None or orphan_is_current)
                    ):
                        ns = replace(
                            ns,
                            active_script_id=resolved_sid,
                            active_series_key=(
                                target_plan.series_key if target_plan is not None else ns.active_series_key
                            ),
                            active_script_version=(
                                target_plan.version if target_plan is not None else ns.active_script_version
                            ),
                            step_position=(target_pos if target_plan is not None else ns.step_position),
                            completed_step_keys=(
                                tuple(sorted(target_done)) if target_plan is not None else ns.completed_step_keys
                            ),
                        )
                        if bailed_from is not None:
                            ns = replace(
                                ns,
                                stall_count=0,
                                stall_offer_id=None,
                                jump_used_kinds=tuple(dict.fromkeys((*ns.jump_used_kinds, _fsm.JUMP_BAILOUT))),
                                bailed_from_script_ids=tuple(dict.fromkeys((*ns.bailed_from_script_ids, bailed_from))),
                            )
                            for prog_sid, prog_pos in (
                                (resolved_sid, target_pos), (bailed_from, int(meta["bailout_resume_position"])),
                            ):
                                await _cat.upsert_progress_in_session(
                                    s, aid, fid, prog_sid, position=prog_pos, status="active", now=now,
                                )
                    elif ns.active_script_id == resolved_sid:
                        ns = replace(ns, step_position=max(ns.step_position, int(meta.get("step_position") or 1)))
                    if in_mid is not None and (ns.last_in_id is None or int(in_mid) > int(ns.last_in_id)):
                        ns = replace(ns, last_in_id=int(in_mid))

                    # Separate "may this orphan move the active script?" (`orphan_is_current`)
                    # from "does this orphan belong to the fan's currently active script?"
                    # (`orphan_matches_active`), so warm chat during the 120s recovery delay
                    # NEVER orphans a live same-script PPV or lets a stale Act 1 teaser mark
                    # Act 2's same-named step complete.
                    orphan_matches_active = (
                        resolved_sid is None
                        or ns.active_script_id is None
                        or int(resolved_sid) == int(ns.active_script_id)
                    )

                    if is_p15_bonus_orphan:
                        entry_m = int(meta["entry_msg_id"]) if meta.get("entry_msg_id") else None
                        if entry_m is not None:
                            popped_ns, _rem_owed, next_owed = _fsm.pop_p15_owed(
                                ns, entry_m, clear_bonus_when_empty=False
                            )
                        else:
                            popped_ns = replace(ns, p15_owed_entry_msg_id=None, p15_owed_queue=())
                            next_owed = None
                        can_inv = bool(
                            entry_m
                            and next_owed is None
                            and fan_owned_inv
                            and cur.phase != _fsm.PHASE_HOLD_HUMAN
                        )
                        ns = replace(
                            popped_ns,
                            p15_bonus_media_id=None,
                            p15_bonus_offer_id=None,
                            p15_invite_pending_entry_msg_id=(entry_m if can_inv else None),
                            p15_last_delivered_at=eff_sent_ts,
                            last_out_id=max(int(ns.last_out_id or 0), mid),
                        )
                        if can_inv:
                            inv_delay = max(30, int(meta.get("p15_invite_delay_s") or 180))
                            cfg_r = await s.get(AccountAiConfig, aid)
                            cur_ep_r = int(cfg_r.reply_epoch or 0) if cfg_r is not None else 0
                            cur_ow_r = _reply_owner.norm_reply_owner(cfg_r.reply_owner) if cfg_r is not None else None
                            if cur_ow_r in ("script", "split"):
                                rec_inv_pl: dict[str, Any] = {
                                    "timer": "p15_invite",
                                    "fan_id": fid,
                                    "entry_msg_id": entry_m,
                                    "delivered_at": eff_sent_ts.isoformat(),
                                    "only_fan_ids": [fid],
                                    "use_llm": bool(meta.get("use_llm", True)),
                                    "use_jev": bool(meta.get("use_jev", True)),
                                    "use_p14_resolver": bool(meta.get("use_p14_resolver", True)),
                                    "_reply_epoch": cur_ep_r,
                                    "_reply_owner": cur_ow_r,
                                }
                                if meta.get("model"):
                                    rec_inv_pl["model"] = str(meta["model"])
                                s.add(ScheduledJob(
                                    account_id=aid,
                                    kind=ENGINE_KIND,
                                    payload_json=json.dumps(rec_inv_pl),
                                    run_at=max(now, eff_sent_ts + timedelta(seconds=inv_delay)),
                                    status="pending",
                                ))
                    elif act_name == _fsm.ACT_P1_POST_BUY_REACTION or res.action == "p1_post_buy":
                        ns = replace(
                            ns,
                            pending_post_buy_offer_id=None,
                            pending_post_buy_step_label=None,
                            last_out_id=max(int(ns.last_out_id or 0), mid),
                        )
                    elif act_name == _fsm.ACT_POST_PPV_HYPE:
                        ns = replace(cur, last_out_id=max(int(cur.last_out_id or 0), mid))
                    elif offer_id is not None:
                        ns = _fsm.clear_jump_ref(ns)
                        if res.item_id == cur.pending_reprice_item_id:    # this was the cheaper replacement
                            ns = _fsm.clear_pending_reprice(ns)
                        is_smaller = act_name == _fsm.ACT_OFFER_SMALLER_ALTERNATIVE
                        smaller_newer_same_script = (
                            is_smaller
                            and orphan_matches_active
                            and (cur.open_offer_msg_id is None or mid > int(cur.open_offer_msg_id))
                        )
                        newer_current_offer = (
                            orphan_is_current
                            and (cur.open_offer_msg_id is None or mid > int(cur.open_offer_msg_id))
                        )
                        should_adopt = bool(
                            offer_is_open
                            and (
                                (cur.open_offer_id is None and (orphan_is_current or orphan_matches_active or is_detour_orphan))
                                or newer_current_offer
                                or smaller_newer_same_script
                            )
                        )
                        if should_adopt:
                            await supersede_open_script_offers_in_session(
                                s, aid, fid,
                                exclude_offer_id=int(offer_id),
                                older_than_msg_id=mid,
                            )
                            if cur.phase == _fsm.PHASE_HOLD_HUMAN:
                                next_ph = _fsm.PHASE_HOLD_HUMAN
                            elif is_detour_orphan:
                                next_ph = _fsm.PHASE_DETOUR
                            elif is_smaller or act_name == _fsm.ACT_REPRICE_SAME_SET:
                                next_ph = _fsm.PHASE_RECOVERY
                            else:
                                next_ph = _fsm.PHASE_OFFER_OPEN
                            ns = apply_wire_offer_to_snapshot(
                                ns,
                                offer_id=offer_id,
                                msg_id=mid,
                                step_key=meta.get("step_key") or ns.open_offer_step_key,
                                price_cents=price_c,
                                phase=next_ph,
                                reprice_used=bool(meta.get("reprice_used", (
                                    True if act_name == _fsm.ACT_REPRICE_SAME_SET
                                    else (False if is_smaller else ns.open_offer_reprice_used)
                                ))),
                            )
                            # Else the next turn reads the old session gap and drops this PPV as stale.
                            ns = replace(ns, last_event_at=max(ns.last_event_at or eff_sent_ts, eff_sent_ts))
                            if bailed_from is not None:
                                ns = replace(ns, last_out_id=max(int(cur.last_out_id or 0), mid))
                            if is_detour_orphan:
                                ns = replace(
                                    ns,
                                    detour_offer_id=offer_id,
                                    home_script_id=(
                                        int(meta["home_script_id"])
                                        if meta.get("home_script_id") is not None else ns.home_script_id
                                    ),
                                    home_step_position=(
                                        int(meta["home_step_position"])
                                        if meta.get("home_step_position") is not None else ns.home_step_position
                                    ),
                                )
                            elif meta_p15_bonus is not None:
                                ns = replace(
                                    ns,
                                    p15_bonus_media_id=meta_p15_bonus,
                                    p15_bonus_offer_id=offer_id,
                                )
                        else:
                            ns = replace(ns, last_out_id=max(int(ns.last_out_id or 0), mid))
                        # Recover scheduled targeted auto-unsend if the caption promised it
                        if offer_is_open and meta_auto_unsend_min > 0:
                            s.add(ScheduledJob(
                                account_id=aid,
                                kind="unsend_messages",
                                payload_json=json.dumps({
                                    "targets": [{"fan_id": fid, "message_id": mid}],
                                    "require_unpaid": True,
                                    "source": "script_chatter_auto_unsend_recovered",
                                }),
                                run_at=max(now, eff_sent_ts + timedelta(minutes=meta_auto_unsend_min)),
                                status="pending",
                            ))
                    else:
                        step_k = meta.get("step_key")
                        if is_teaser and step_k and orphan_matches_active:
                            new_comp = tuple(sorted(set(ns.completed_step_keys) | {str(step_k)}))
                            ns = replace(ns, completed_step_keys=new_comp)
                            if orphan_is_current and cur.phase != _fsm.PHASE_HOLD_HUMAN:
                                ns = replace(
                                    ns, phase=_fsm.PHASE_QUALIFY, last_out_was_pitch=True,
                                    last_event_at=max(ns.last_event_at or eff_sent_ts, eff_sent_ts))
                        if act_name == _fsm.ACT_P15_NEXT_ROUND_INVITE and orphan_is_current:
                            ns = replace(
                                ns, p15_invite_open=True, p15_invite_pending_entry_msg_id=None, last_out_was_pitch=True)
                        elif orphan_is_current:
                            if act_name in (_fsm.ACT_MINOR_DEFLECT, _fsm.ACT_STOP_JOKE):
                                ns = replace(ns, last_out_was_pitch=False)
                            if res.action == "p15_invite":    # a deflection went out in its place
                                ns = replace(
                                    ns, p15_invite_open=False, p15_invite_pending_entry_msg_id=None,
                                    last_out_was_pitch=False)
                        if act_name == _fsm.ACT_DELIVER_TIPPED_OFFER:
                            if ns.open_offer_id == int(meta["covered_offer_id"]):
                                ns = _cat.without_open_offer(ns)
                            if orphan_matches_active:
                                ns = replace(ns, completed_step_keys=tuple(sorted(
                                    {*ns.completed_step_keys, *meta.get("completed_step_keys", ())})))
                            if ns.open_offer_id is None and ns.phase != _fsm.PHASE_HOLD_HUMAN:
                                ns = replace(ns, phase=_fsm.PHASE_POST_BUY)
                            await finish_tipped_offer_in_session(s, aid, fid, meta["covered_offer_id"], now=now)
                        ns = replace(ns, last_out_id=max(int(ns.last_out_id or 0), mid))
                    if offer_id is None and orphan_is_current and "last_out_was_pitch" in meta:
                        # A purchase booked since the send has answered the pitch: do not bring it back.
                        if not meta["last_out_was_pitch"] or cur.revision <= sent_from_rev:
                            ns = replace(ns, last_out_was_pitch=bool(meta["last_out_was_pitch"]))

                    ok_cas, _ = await _cat.cas_save_fan_snapshot_in_session(
                        s, ns, expected_revision=cur.revision, now=now
                    )
                    if not ok_cas:
                        await s.rollback()
                        continue
                    committed = True
                    break

            if committed:
                await _er.complete_effect(int(res.id), status="confirmed")
                recovered += 1
        except Exception:
            log.warning("script_recover_orphan_failed account=%s res_id=%s", aid, res.id, exc_info=True)
        finally:
            await asyncio.shield(ax.release_fan_lease(aid, fid, holder=ENGINE_KIND, token=lease_tok))
    return recovered


async def _expire_old_unpaid_offers(
    account_id: str,
    *,
    only_fan_ids: set[int] | None,
    now: datetime,
) -> int:
    """Close unpaid-unsent, reversed (`chargedback`/`refunded`), and >72h unpaid
    offers using O(1) set-based SQL pre-checks (NEVER N+1 across thousands of
    historical `expired` offers, ZERO SQLite write lock when nothing to close,
    and payment ALWAYS takes precedence over `is_unsent`)."""
    aid = str(account_id)
    if only_fan_ids is not None and not only_fan_ids:
        return 0
    expiry_cutoff = now - timedelta(hours=_OFFER_EXPIRY_HOURS)
    fan_filter = (
        [ContentOffer.fan_id.in_([int(f) for f in only_fan_ids])]
        if only_fan_ids is not None else []
    )

    paid_tx_ex = (
        select(Transaction.id)
        .where(
            Transaction.account_id == ContentOffer.account_id,
            Transaction.fan_id == ContentOffer.fan_id,
            Transaction.message_id == ContentOffer.offer_message_id,
            Transaction.kind.in_(("ppv", "ppv_message")),
            Transaction.status.in_(_SETTLABLE_TX_STATUSES),
        )
        .exists()
    )
    rev_tx_ex = (
        select(Transaction.id)
        .where(
            Transaction.account_id == ContentOffer.account_id,
            Transaction.fan_id == ContentOffer.fan_id,
            Transaction.message_id == ContentOffer.offer_message_id,
            Transaction.kind.in_(("ppv", "ppv_message")),
            Transaction.status.in_(_REVERSED_TX_STATUSES),
        )
        .exists()
    )
    paid_msg_ex = (
        select(Message.message_id)
        .where(
            Message.account_id == ContentOffer.account_id,
            Message.fan_id == ContentOffer.fan_id,
            Message.message_id == ContentOffer.offer_message_id,
            Message.is_paid.is_(True),
        )
        .exists()
    )
    unsent_msg_ex = (
        select(Message.message_id)
        .where(
            Message.account_id == ContentOffer.account_id,
            Message.fan_id == ContentOffer.fan_id,
            Message.message_id == ContentOffer.offer_message_id,
            Message.is_unsent.is_(True),
        )
        .exists()
    )

    async with get_session() as s:
        # 1. Unpaid live offers whose message was unsent (payment ALWAYS checked first!)
        to_unsent = [
            int(x) for x in (await s.execute(
                select(ContentOffer.id).where(
                    ContentOffer.account_id == aid,
                    ContentOffer.issuer_kind == ENGINE_KIND,
                    ContentOffer.status.in_(_reply_owner.LIVE_OFFER_STATUSES),
                    unsent_msg_ex,
                    ~paid_tx_ex,
                    ~paid_msg_ex,
                    ~rev_tx_ex,
                    *fan_filter,
                )
            )).scalars().all()
        ]
        # 2. Offers with a reversed (`chargedback`/`refunded`) linked tx (scans expired ONLY when rev_tx_ex matches!)
        rev_cand_ids = [
            int(x) for x in (await s.execute(
                select(ContentOffer.id).where(
                    ContentOffer.account_id == aid,
                    ContentOffer.issuer_kind == ENGINE_KIND,
                    ContentOffer.status.in_(("open", "superseded", "expired")),
                    rev_tx_ex,
                    *fan_filter,
                )
            )).scalars().all()
        ]
        # 3. Unpaid live offers older than 72h (never scans already-expired rows!)
        to_expire = [
            int(x) for x in (await s.execute(
                select(ContentOffer.id).where(
                    ContentOffer.account_id == aid,
                    ContentOffer.issuer_kind == ENGINE_KIND,
                    ContentOffer.status.in_(_reply_owner.LIVE_OFFER_STATUSES),
                    ContentOffer.offered_at < expiry_cutoff,
                    ~paid_tx_ex,
                    ~paid_msg_ex,
                    ~unsent_msg_ex,
                    ~rev_tx_ex,
                    *fan_filter,
                )
            )).scalars().all()
        ]

    if not to_unsent and not rev_cand_ids and not to_expire:
        return 0

    closed_expired = 0
    async with get_session() as s:
        await _ppv_reconcile.begin_immediate(s)
        if to_unsent:
            # Repeat unpaid guard inside write transaction so a concurrent payment wins!
            await s.execute(
                update(ContentOffer)
                .where(
                    ContentOffer.id.in_(to_unsent),
                    ContentOffer.status.in_(_reply_owner.LIVE_OFFER_STATUSES),
                    ~paid_tx_ex,
                    ~paid_msg_ex,
                    ~rev_tx_ex,
                )
                .values(status="cancelled", resolved_at=now, resolved_by="unsent")
            )
        for oid in rev_cand_ids:
            fresh_o = await s.get(ContentOffer, oid)
            if fresh_o is None or fresh_o.status not in ("open", "superseded", "expired"):
                continue
            pay_st, pay_tok, _ = await classify_offer_payment_in_session(
                s, aid, int(fresh_o.fan_id), fresh_o, now=now
            )
            if pay_st == "reversed":
                fresh_o.status = "reversed"
                fresh_o.resolved_at = now
                fresh_o.resolved_by = pay_tok or "reversed"
        if to_expire:
            res = await s.execute(
                update(ContentOffer)
                .where(
                    ContentOffer.id.in_(to_expire),
                    ContentOffer.status.in_(_reply_owner.LIVE_OFFER_STATUSES),
                    ~paid_tx_ex,
                    ~paid_msg_ex,
                    ~rev_tx_ex,
                )
                .values(status="expired", resolved_at=now, resolved_by="auto_expired")
            )
            closed_expired = int(res.rowcount or 0)
    return closed_expired


async def _settle_single_offer(
    account_id: str,
    offer: ContentOffer,
    *,
    admitted_epoch: int | None,
    now: datetime,
    run_id: int,
    use_llm: bool = True,
    use_jev: bool = True,
    use_p14_resolver: bool = True,
    model_override: str | None = None,
) -> tuple[bool, bool]:
    """Settle one paid offer under `BEGIN IMMEDIATE` with CAS retries.
    Schedules P1 whenever `script_chatter` STILL owns this fan (even on
    `_reconcile_issuer` hook runs!) and suppresses P1 ONLY when draining/off/legacy.
    Returns `(settled, p1_scheduled)`."""
    aid, fid = str(account_id), int(offer.fan_id)
    # Check fan ownership & hidden detour script ID BEFORE write lock (no nested sessions inside BEGIN IMMEDIATE!)
    fan_still_owned = await _reply_owner.kind_allowed_for_fan(aid, ENGINE_KIND, fid, fresh=True)
    detour_sid = await _mon.get_detour_script_id(aid)

    for _cas_try in range(3):
        async with get_session() as s_ro:
            item = await s_ro.get(CatalogItem, int(offer.item_id)) if offer.item_id else None
            pre_snap_row = await s_ro.get(ScriptFanState, (aid, fid))
            pre_active_sid = (
                int(pre_snap_row.active_script_id)
                if (pre_snap_row is not None and pre_snap_row.active_script_id is not None)
                else None
            )
            # Check if this offer's sending reservation recorded P15 bonus metadata
            # (handles late P15 unlocks even after open_offer moved or account rolled back!).
            res_p15_bonus_mid: int | None = None
            res_is_p15_entry = False
            if offer.offer_message_id:
                res_row = (await s_ro.execute(
                    select(ScriptEffectReservation.meta_json).where(
                        ScriptEffectReservation.account_id == aid,
                        ScriptEffectReservation.fan_id == fid,
                        ScriptEffectReservation.provider_message_id == int(offer.offer_message_id),
                    ).limit(1)
                )).scalar_one_or_none()
                if res_row:
                    try:
                        rmeta = json.loads(res_row)
                    except (TypeError, ValueError):
                        rmeta = {}
                    if isinstance(rmeta, dict) and rmeta.get("p15_bonus_media_id"):
                        res_is_p15_entry = True
                        res_p15_bonus_mid = int(rmeta["p15_bonus_media_id"])
            s_ro.expunge_all()

        unlocked_sid = int(item.script_id) if (item and item.script_id) else None
        is_detour_offer = bool(
            (detour_sid is not None and unlocked_sid == detour_sid)
            or (detour_sid is not None and offer.script_id is not None and int(offer.script_id) == detour_sid)
        )
        unlocked_plan = (
            await _cat.load_revision_by_id(aid, unlocked_sid)
            if (unlocked_sid is not None and not is_detour_offer) else None
        )
        active_plan = (
            unlocked_plan
            if (pre_active_sid is None or pre_active_sid == unlocked_sid)
            else await _cat.load_revision_by_id(aid, pre_active_sid)
        )
        unlocked_step = None
        if unlocked_plan is not None and item is not None:
            for st in unlocked_plan.steps:
                if st.item_id == int(item.id) or (item.position and st.position == int(item.position)):
                    unlocked_step = st
                    break

        unlock_facts = _fsm.TurnFacts(active_plan=active_plan)
        if unlocked_plan is not None:
            prog_pos, _ = await _cat.load_progress_for_script(aid, fid, unlocked_plan.script_id)
            unlock_facts = _fsm.TurnFacts(
                active_plan=active_plan,
                pivot_plan=unlocked_plan,
                pivot_progress_position=prog_pos,
                pivot_completed_step_keys=await _cat.load_completed_step_keys_for_script(aid, fid, unlocked_plan),
            )

        settled_info: dict[str, Any] | None = None
        p1_scheduled = False
        p15_bonus_scheduled = False
        async with get_session() as s:
            await _ppv_reconcile.begin_immediate(s)
            fresh_offer = await s.get(ContentOffer, int(offer.id))
            if fresh_offer is None or fresh_offer.status not in _reply_owner.SETTLABLE_OFFER_STATUSES:
                return False, False

            paid, resolved_by, paid_at = await verify_paid_in_session(s, aid, fid, fresh_offer, now=now)
            if not paid:
                return False, False

            snap_row = await s.get(ScriptFanState, (aid, fid))
            snap = (
                _cat.row_to_snapshot(snap_row)
                if snap_row is not None
                else _fsm.FanSnapshot(account_id=aid, fan_id=fid, revision=0)
            )
            is_detour_ev = bool(
                is_detour_offer
                or (snap.detour_offer_id is not None and int(snap.detour_offer_id) == int(fresh_offer.id))
            )
            is_p15_ev = bool(
                res_is_p15_entry
                or (
                    snap.open_offer_id is not None
                    and int(snap.open_offer_id) == int(fresh_offer.id)
                    and snap.p15_bonus_media_id is not None
                    and (
                        snap.p15_bonus_offer_id is None
                        or int(snap.p15_bonus_offer_id) == int(fresh_offer.id)
                    )
                )
            )
            ev_p15_bonus = res_p15_bonus_mid or (
                snap.p15_bonus_media_id
                if is_p15_ev and (snap.open_offer_id is not None and int(snap.open_offer_id) == int(fresh_offer.id))
                else None
            )
            ev = _fsm.TurnEvent(
                kind=_fsm.EV_UNLOCK_VERIFIED,
                now=now,
                unlocked_offer_id=int(fresh_offer.id),
                unlocked_script_id=None if is_detour_ev else unlocked_sid,
                unlocked_step_key=(
                    f"detour:{fresh_offer.item_id}" if is_detour_ev
                    else (unlocked_step.step_key if unlocked_step else None)
                ),
                unlocked_step_position=(
                    None if is_detour_ev else (
                        unlocked_step.position if unlocked_step
                        else (int(item.position) if (item and item.position) else None)
                    )
                ),
                unlocked_step_label=(
                    unlocked_step.label if unlocked_step
                    else (item.label if item else None)
                ),
                unlocked_price_cents=int(fresh_offer.price_cents or 0),
                unlocked_paid_at=paid_at,
                is_detour_unlock=is_detour_ev,
                is_p15_entry_unlock=is_p15_ev,
                p15_entry_msg_id=int(fresh_offer.offer_message_id) if fresh_offer.offer_message_id else None,
                p15_bonus_media_id=ev_p15_bonus,
            )
            tr = _fsm.transition(snap, ev, unlock_facts)

            fresh_offer.status = "delivered"
            fresh_offer.resolved_at = paid_at or now
            fresh_offer.resolved_by = resolved_by or "ppv_txn"

            if fresh_offer.offer_message_id:
                await s.execute(
                    update(VaultSend)
                    .where(
                        VaultSend.account_id == aid,
                        VaultSend.fan_id == fid,
                        VaultSend.message_id == int(fresh_offer.offer_message_id),
                    )
                    .values(was_purchased=True)
                )

            if tr.advance_progress_script_id and tr.advance_progress_to:
                plan_for_prog = (
                    unlocked_plan
                    if unlocked_plan and unlocked_plan.script_id == tr.advance_progress_script_id
                    else active_plan
                )
                is_done = bool(
                    plan_for_prog
                    and plan_for_prog.steps
                    and tr.advance_progress_to > plan_for_prog.steps[-1].position
                )
                await _cat.upsert_progress_in_session(
                    s, aid, fid, int(tr.advance_progress_script_id),
                    position=int(tr.advance_progress_to),
                    status="complete" if is_done else "active",
                    now=now,
                )

            # Re-check account owner mode inside BEGIN IMMEDIATE so draining suppresses P1.
            # Also suppress fresh P1 reactions for ancient (>24h old) late-settled purchases!
            cfg_row = await s.get(AccountAiConfig, aid)
            cur_owner = (
                _reply_owner.norm_reply_owner(cfg_row.reply_owner)
                if cfg_row is not None else None
            )
            cur_ep = int(cfg_row.reply_epoch or 0) if cfg_row is not None else 0
            is_fresh_unlock = (
                paid_at is None
                or (now - paid_at) <= timedelta(hours=_P1_FRESH_UNLOCK_MAX_HOURS)
            )
            can_schedule_p1 = (
                fan_still_owned
                and cur_owner in ("script", "split")
                and is_fresh_unlock
                and tr.schedule_p1_delay_s is not None
                and tr.next_state.pending_post_buy_offer_id is not None
            )
            next_state = tr.next_state
            if not can_schedule_p1 and next_state.pending_post_buy_offer_id is not None:
                next_state = replace(
                    next_state,
                    pending_post_buy_offer_id=None,
                    pending_post_buy_step_label=None,
                )

            ok_cas, _ = await _cat.cas_save_fan_snapshot_in_session(
                s, next_state, expected_revision=snap.revision, now=now
            )
            if not ok_cas:
                await s.rollback()
                continue

            if tr.schedule_p15_bonus and tr.p15_bonus_media_id and fresh_offer.offer_message_id:
                # Owed P15 free bonus video REPLACES P1 and carries `_reconcile_issuer`
                # so it delivers cleanly even if the account rolled back or entered drain!
                p15_pl: dict[str, Any] = {
                    "timer": "p15_bonus",
                    "_reconcile_issuer": ENGINE_KIND,
                    "fan_id": fid,
                    "offer_id": int(fresh_offer.id),
                    "entry_msg_id": int(fresh_offer.offer_message_id),
                    "bonus_media_id": int(tr.p15_bonus_media_id),
                    "only_fan_ids": [fid],
                    "use_llm": False,
                    "use_jev": bool(use_jev),
                    "use_p14_resolver": bool(use_p14_resolver),
                }
                if model_override:
                    p15_pl["model"] = str(model_override)
                s.add(ScheduledJob(
                    account_id=aid,
                    kind=ENGINE_KIND,
                    payload_json=json.dumps(p15_pl),
                    run_at=now + timedelta(seconds=5),
                    status="pending",
                ))
                p15_bonus_scheduled = True
            elif can_schedule_p1:
                s.add(p1_timer_job(
                    aid, fid, int(fresh_offer.id),
                    unlocked_at=paid_at or now, run_at=now + timedelta(seconds=int(tr.schedule_p1_delay_s)),
                    use_llm=use_llm, use_jev=use_jev, use_p14_resolver=use_p14_resolver,
                    model_override=model_override, reply_epoch=cur_ep, reply_owner=cur_owner,
                ))
                p1_scheduled = True

            settled_info = {
                "phase_before": snap.phase,
                "phase_after": next_state.phase,
                "reason": tr.reason,
                "resolved_by": resolved_by,
                "p15_bonus_scheduled": p15_bonus_scheduled,
            }

        if settled_info is not None:
            if p15_bonus_scheduled:
                ax.wake_supervisor()
            await _er.record_decision(
                aid, fid,
                run_id=run_id,
                engine=ENGINE_KIND,
                engine_version=ENGINE_VERSION,
                event_type=_fsm.EV_UNLOCK_VERIFIED,
                action=_fsm.ACT_NOOP,
                phase_before=settled_info["phase_before"],
                phase_after=settled_info["phase_after"],
                reason=settled_info["reason"],
                offer_id=int(offer.id),
                sent_message_id=int(offer.offer_message_id) if offer.offer_message_id else None,
                price_cents=int(offer.price_cents or 0),
                details={
                    "resolved_by": settled_info["resolved_by"],
                    "p1_scheduled": p1_scheduled,
                    "p15_bonus_scheduled": settled_info["p15_bonus_scheduled"],
                },
            )
            return True, p1_scheduled
    return False, False


async def reconcile_script_offers(
    account_id: str,
    *,
    dry_run: bool,
    only_fan_ids: set[int] | None,
    reconcile_only: bool,
    admitted_epoch: int | None,
    reconcile_retry: int = 0,
    run_id: int = 0,
    use_llm: bool = True,
    use_jev: bool = True,
    use_p14_resolver: bool = True,
    model_override: str | None = None,
) -> dict[str, int]:
    """Expire old unpaid offers and settle any paid `open`/`superseded`/`expired`
    `script_chatter` offers via ONE joined query with per-offer isolation."""
    aid = str(account_id)
    stats = {
        "unlocked_ppv": 0, "would_unlock": 0,
        "reconcile_requeued": 0, "post_buy_scheduled": 0,
        "expired_offers": 0, "errors": 0,
    }
    now = datetime.utcnow()
    lease_busy_fans: set[int] = set()

    if not dry_run:
        stats["expired_offers"] = await _expire_old_unpaid_offers(
            aid, only_fan_ids=only_fan_ids, now=now
        )

    async with get_session() as s:
        paid_msg_exists = (
            select(Message.message_id)
            .where(
                Message.account_id == ContentOffer.account_id,
                Message.fan_id == ContentOffer.fan_id,
                Message.message_id == ContentOffer.offer_message_id,
                Message.is_paid.is_(True),
            )
            .exists()
        )
        latest_tx_status = (
            select(Transaction.status)
            .where(
                Transaction.account_id == ContentOffer.account_id,
                Transaction.fan_id == ContentOffer.fan_id,
                Transaction.message_id == ContentOffer.offer_message_id,
                Transaction.kind.in_(("ppv", "ppv_message")),
            )
            .order_by(Transaction.id.desc())
            .limit(1)
            .scalar_subquery()
        )
        q = (
            select(ContentOffer)
            .where(
                ContentOffer.account_id == aid,
                ContentOffer.issuer_kind == ENGINE_KIND,
                ContentOffer.status.in_(_reply_owner.SETTLABLE_OFFER_STATUSES),
                ContentOffer.offer_message_id.is_not(None),
                or_(
                    latest_tx_status.in_(_SETTLABLE_TX_STATUSES),
                    and_(
                        ContentOffer.status != "reversed",
                        latest_tx_status.is_(None),
                        paid_msg_exists,
                    ),
                ),
            )
            .order_by(ContentOffer.offered_at.asc(), ContentOffer.id.asc())
        )
        if only_fan_ids is not None:
            if not only_fan_ids:
                return stats
            q = q.where(ContentOffer.fan_id.in_([int(f) for f in only_fan_ids]))
        offers = (await s.execute(q)).scalars().all()
        s.expunge_all()

    for offer in offers:
        try:
            fid = int(offer.fan_id)
            if dry_run:
                async with get_session() as s:
                    paid, _by, _at = await verify_paid_in_session(s, aid, fid, offer)
                if paid:
                    stats["would_unlock"] += 1
                continue

            lease_tok = await ax.acquire_fan_lease_token(aid, fid, ENGINE_KIND)
            if lease_tok is None:
                if reconcile_only:
                    lease_busy_fans.add(fid)
                continue
            try:
                settled, p1_sched = await _settle_single_offer(
                    aid, offer,
                    admitted_epoch=admitted_epoch,
                    now=now,
                    run_id=run_id,
                    use_llm=use_llm,
                    use_jev=use_jev,
                    use_p14_resolver=use_p14_resolver,
                    model_override=model_override,
                )
                if settled:
                    stats["unlocked_ppv"] += 1
                if p1_sched:
                    stats["post_buy_scheduled"] += 1
            finally:
                await asyncio.shield(
                    ax.release_fan_lease(aid, fid, holder=ENGINE_KIND, token=lease_tok)
                )
        except Exception:
            stats["errors"] += 1
            log.warning("script_reconcile_offer_failed account=%s offer=%s", aid, offer.id, exc_info=True)

    if reconcile_only and lease_busy_fans and reconcile_retry < _RECONCILE_MAX_RETRIES:
        rq_rec: dict[str, Any] = {
            "only_fan_ids": sorted(lease_busy_fans),
            "_reconcile_issuer": ENGINE_KIND,
            "_reconcile_retry": reconcile_retry + 1,
            "use_llm": bool(use_llm),
            "use_jev": bool(use_jev),
            "use_p14_resolver": bool(use_p14_resolver),
        }
        if model_override:
            rq_rec["model"] = str(model_override)
        async with get_session() as s:
            s.add(ScheduledJob(
                account_id=aid,
                kind=ENGINE_KIND,
                payload_json=json.dumps(rq_rec),
                run_at=now + timedelta(seconds=15),
                status="pending",
            ))
        stats["reconcile_requeued"] += len(lease_busy_fans)

    if not dry_run:
        stats["p15_rearmed"] = await rearm_owed_p15_bonuses(
            aid,
            only_fan_ids=only_fan_ids,
            now=now,
            use_llm=use_llm,
            use_jev=use_jev,
            use_p14_resolver=use_p14_resolver,
            model_override=model_override,
        )
    else:
        stats["p15_rearmed"] = 0

    return stats


async def rearm_owed_p15_bonuses(
    account_id: str,
    *,
    only_fan_ids: set[int] | None = None,
    now: datetime | None = None,
    use_llm: bool = True,
    use_jev: bool = True,
    use_p14_resolver: bool = True,
    model_override: str | None = None,
) -> int:
    """Re-arm any stranded paid P15 bonus obligation (`p15_owed_entry_msg_id IS NOT NULL`)
    that has no pending `p15_bonus` job and no `sent`/`confirmed` reservation so a paid
    Mystery Box buyer can NEVER lose their guaranteed bonus across owner switches,
    429s, busy leases, or restarts."""
    aid = str(account_id)
    now_dt = now or datetime.utcnow()
    if only_fan_ids is not None and not only_fan_ids:
        return 0

    async with get_session() as s:
        q = select(ScriptFanState).where(
            ScriptFanState.account_id == aid,
            ScriptFanState.state_json.is_not(None),
        )
        if only_fan_ids is not None:
            q = q.where(ScriptFanState.fan_id.in_([int(f) for f in only_fan_ids]))
        st_rows = (await s.execute(q)).scalars().all()

        owed_fans: list[_fsm.FanSnapshot] = []
        for r in st_rows:
            if not r.state_json or "p15_owed" not in r.state_json:
                continue
            snap = _cat.row_to_snapshot(r)
            if snap.all_p15_owed_ids:
                owed_fans.append(snap)
        if not owed_fans:
            return 0

        # Check existing pending or currently running p15_bonus jobs
        pend_rows = (await s.execute(
            select(ScheduledJob.payload_json).where(
                ScheduledJob.account_id == aid,
                ScheduledJob.kind == ENGINE_KIND,
                ScheduledJob.status.in_(("pending", "running")),
            )
        )).scalars().all()
        pending_keys: set[tuple[int, int]] = set()
        for pjson in pend_rows:
            if not pjson or "p15_bonus" not in pjson:
                continue
            try:
                pl = json.loads(pjson)
            except (TypeError, ValueError):
                continue
            if isinstance(pl, dict) and pl.get("timer") == "p15_bonus":
                pending_keys.add((int(pl.get("fan_id") or 0), int(pl.get("entry_msg_id") or 0)))

        rearmed = 0
        for snap in owed_fans:
            fid = int(snap.fan_id)
            suppressed_entries: list[str] = []
            for entry_mid in list(snap.all_p15_owed_ids):
                # 1. FIRST check offer payment status (EVEN while fan is in HOLD_HUMAN or
                # reservation was suppressed!) so charged-back/reversed debts are always
                # scrubbed cleanly and never block rollback or Resume (`Struct S-m1`).
                offer_row = (await s.execute(
                    select(ContentOffer).where(
                        ContentOffer.account_id == aid,
                        ContentOffer.fan_id == fid,
                        ContentOffer.issuer_kind == ENGINE_KIND,
                        ContentOffer.offer_message_id == entry_mid,
                    ).order_by(ContentOffer.id.desc()).limit(1)
                )).scalar_one_or_none()
                if offer_row is None:
                    continue
                pay_st, _tok, _pat = await classify_offer_payment_in_session(s, aid, fid, offer_row, now=now_dt)
                if pay_st == "reversed":
                    popped_r, _rem_r, _head_r = _fsm.pop_p15_owed(snap, entry_mid, clear_bonus_when_empty=True)
                    ok_r, new_r = await _cat.cas_save_fan_snapshot_in_session(
                        s, popped_r, expected_revision=snap.revision, now=now_dt
                    )
                    if ok_r:
                        snap = replace(popped_r, revision=new_r)
                    continue
                if pay_st != "paid":
                    continue

                if snap.phase == _fsm.PHASE_HOLD_HUMAN:
                    continue
                if (fid, entry_mid) in pending_keys:
                    continue
                src_ev = f"p15_bonus:{entry_mid}"
                res_row = (await s.execute(
                    select(
                        ScriptEffectReservation.status,
                        ScriptEffectReservation.meta_json,
                        ScriptEffectReservation.provider_message_id,
                        ScriptEffectReservation.updated_at,
                    ).where(
                        ScriptEffectReservation.account_id == aid,
                        ScriptEffectReservation.fan_id == fid,
                        ScriptEffectReservation.source_event == src_ev,
                        ScriptEffectReservation.action == "p15_bonus",
                    ).limit(1)
                )).first()
                res_st = res_row[0] if res_row else None
                res_meta: dict[str, Any] = {}
                if res_row and res_row[1]:
                    try:
                        parsed_m = json.loads(res_row[1])
                        if isinstance(parsed_m, dict):
                            res_meta = parsed_m
                    except (TypeError, ValueError):
                        res_meta = {}
                res_prov_mid = res_row[2] if res_row else None
                res_upd_at = res_row[3] if res_row else None
                total_attempts = int(res_meta.get("attempts") or 0)
                if res_st == "confirmed":
                    continue
                if res_st == "sent":
                    # An ID-less `"sent"` reservation aged >= 15m (uncertain 5xx/timeout)
                    # must NOT silently strand a paid bonus without operator alert (`Opus Corr #4`).
                    if (
                        res_prov_mid is None
                        and res_upd_at is not None
                        and (now_dt - res_upd_at) >= timedelta(minutes=15)
                    ):
                        suppressed_entries.append("p15_bonus_uncertain")
                    continue
                if res_st == "suppressed" or total_attempts >= P15_BONUS_MAX_ATTEMPTS:
                    # Record suppressed/capped entry and CONTINUE so later deliverable
                    # queue entries are STILL armed (`Corr Minor 2`)!
                    suppressed_entries.append(
                        "p15_bonus_suppressed" if res_st == "suppressed" else "p15_bonus_retry_cap_exceeded"
                    )
                    continue

                p15_pl: dict[str, Any] = {
                    "timer": "p15_bonus",
                    "_reconcile_issuer": ENGINE_KIND,
                    "fan_id": fid,
                    "offer_id": int(offer_row.id),
                    "entry_msg_id": entry_mid,
                    "only_fan_ids": [fid],
                    "use_llm": False,
                    "use_jev": bool(use_jev),
                    "use_p14_resolver": bool(use_p14_resolver),
                }
                if snap.p15_bonus_media_id is not None:
                    p15_pl["bonus_media_id"] = int(snap.p15_bonus_media_id)
                if model_override:
                    p15_pl["model"] = str(model_override)
                s.add(ScheduledJob(
                    account_id=aid,
                    kind=ENGINE_KIND,
                    payload_json=json.dumps(p15_pl),
                    run_at=now_dt + timedelta(seconds=5),
                    status="pending",
                ))
                pending_keys.add((fid, entry_mid))
                rearmed += 1
            if suppressed_entries and snap.phase != _fsm.PHASE_HOLD_HUMAN:
                ns_cap = replace(
                    snap,
                    phase=_fsm.PHASE_HOLD_HUMAN,
                    hold_at=snap.hold_at or now_dt,
                    hold_reason=suppressed_entries[0],
                )
                await _cat.cas_save_fan_snapshot_in_session(
                    s, ns_cap, expected_revision=snap.revision, now=now_dt
                )

    if rearmed > 0:
        ax.wake_supervisor()
    return rearmed
