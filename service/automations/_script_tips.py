"""What a live tip tells the Script Chatter: his note, the amount, and whether a campaign got it."""
from __future__ import annotations

import json
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime, timedelta

from sqlalchemy import func, or_, select, update

import _ppv_reconcile
from db.engine import get_session
from db.models import (
    CatalogItem, ContentOffer, Fan, Message, ScriptDecisionJournal, ScriptEffectReservation, ScriptFanState,
    TipRewardLog,
)
from . import (
    _customs, _effect_reservations as _er, _script_catalog as _cat, _script_fsm as _fsm, _script_reconcile as _rec,
)
from .customs_watch import order_floor, watch_flags

_OFF_SALE = (_rec.TIP_COVERED, _rec.TIP_CUSTOM, _rec.TIP_CANCELLED)
_OWED_FOR = timedelta(days=7)
_REFUSED = "refused_delivery"
_REFUSED_REST = timedelta(hours=1)
_MEDIA_TRIES = 2    # a message can be accepted and still come back without its media


@dataclass(frozen=True)
class TipRow:
    message_id: int
    note: str
    cents: int
    campaign: bool


@dataclass(frozen=True)
class CoveredOffer:
    """The offer his direct tips were worth."""
    offer_id: int
    msg_id: int
    price_cents: int
    script_id: int | None
    step: _fsm.StepSpec | None    # what he gets for it; None = thanks only
    owed: bool = False            # the tips came in an earlier turn


@dataclass(frozen=True)
class TipTurn:
    """The tips of one burst, or none of them when an earlier tip is still owed its content."""
    rows: tuple[TipRow, ...]
    rewarded_ids: frozenset[int] = frozenset()    # `tip_reward` sent media for these
    custom: bool = False                          # a custom is owed, or this pays for one
    after_minor_block: bool = False
    covered: CoveredOffer | None = None
    dared_lately: bool = False                    # she may owe his photo a score

    @property
    def direct_cents(self) -> int:
        return sum(r.cents for r in self.rows if not r.campaign)

    @property
    def rewarded(self) -> bool:
        return bool(self.rows) and all(r.message_id in self.rewarded_ids for r in self.rows)

    def opens_offer(self, *, bare: bool) -> bool:
        return not self.custom and not self.after_minor_block and any(
            bare if r.message_id in self.rewarded_ids else not r.campaign for r in self.rows
        )


def read_tip(message_id: int, raw_json: str | None, clean: Callable[[str | None], str]) -> TipRow | None:
    """None when the stored event does not say what he wrote with it: the row then stays plain text."""
    try:
        ev = json.loads(raw_json or "")
        note, cents, campaign = ev["tipText"], round(float(ev["tipAmount"]) * 100), bool(ev["isFundRaisingTip"])
    except (ValueError, TypeError, KeyError, OverflowError):
        return None
    if cents <= 0 or not isinstance(note, str | None):
        return None
    return TipRow(int(message_id), clean(note), cents, campaign)


def fact_line(rows: tuple[TipRow, ...]) -> str:
    """The tip as a fact beside his words, so that its amount is never read as money talk."""
    if not rows:
        return ""
    parts = []
    for campaign, what in ((False, "tip"), (True, "contribution to her tip campaign")):
        cents = sum(r.cents for r in rows if r.campaign is campaign)
        if cents:
            usd = f"${cents // 100}" if cents % 100 == 0 else f"${cents / 100:.2f}"
            parts.append(f"a {usd} {what}")
    return (
        f"He just sent her {' and '.join(parts)}. It is already paid and a gift, "
        "not a price, a budget or a counter-offer."
    )


def writer_note(tip: TipTurn, *, delivers: bool) -> str:
    note = ""
    if tip.covered is not None and tip.covered.owed and delivers:
        note += " What you attach is for a tip he sent you earlier: say so, and never that he tipped just now."
    if not tip.rows:
        return f"{note} Never write the amount and never ask for another tip."
    note += f" {fact_line(tip.rows)}"
    if tip.rewarded:
        note += " You already thanked him for it with a free gift: do not thank him again"
        note += "." if delivers else ", and give nothing more for it."
    else:
        note += " Thank him for it once, warmly and in your own words."
    note += " Never write the amount, never ask for another tip or say how much more he should send"
    note += "." if delivers else ", and never say or deny that he gets something for it."
    if any(r.campaign for r in tip.rows):
        note += " You do not know what that campaign promised him, so say nothing about it."
    if tip.custom or (tip.covered is not None and not tip.covered.owed and not delivers):
        note += " Just thank him and chat: offer him nothing and promise him nothing."
    return note


def journal_details(covered: CoveredOffer | None, rows: tuple[TipRow, ...]) -> dict[str, int]:
    if covered is None:
        return {}
    return {
        **({} if covered.owed else {"tip_cents": sum(r.cents for r in rows if not r.campaign)}),
        "covered_offer_id": covered.offer_id,
        "covered_offer_cents": covered.price_cents,
        "covered_offer_msg_id": covered.msg_id,
    }


async def cover_open_offer(
    account_id: str, fan_id: int, rows: tuple[TipRow, ...], *, snap: _fsm.FanSnapshot, source_event: str,
    dry_run: bool,
) -> CoveredOffer | None:
    """The open offer these tips are worth. It is closed here, before anything is decided or sent, so
    nothing can push it again; the saved pointer still names it until a turn has answered him."""
    cents = sum(r.cents for r in rows if not r.campaign)
    if not cents:
        return None
    aid, fid = str(account_id), int(fan_id)
    async with get_session() as s:
        await _ppv_reconcile.begin_immediate(s)
        row = await s.get(ScriptFanState, (aid, fid))
        saved = _cat.row_to_snapshot(row) if row is not None else None
        offer = await s.get(ContentOffer, saved.open_offer_id) if saved and saved.open_offer_id else None
        if (
            offer is None or not offer.offer_message_id
            or not 0 < int(offer.price_cents or 0) <= cents
            or not (snap.open_offer_id == offer.id or offer.resolved_by in _OFF_SALE)
            or (await _rec.classify_offer_payment_in_session(s, aid, fid, offer))[0] != "unpaid"
        ):
            return None
        # The bonus of a mystery box only goes out for a payment of the box itself.
        box = saved.p15_bonus_offer_id == offer.id
        if offer.status == "open" and not dry_run:
            offer.status, offer.resolved_at = "expired", datetime.utcnow()
            offer.resolved_by = _rec.TIP_CANCELLED if box else _rec.TIP_COVERED
        step = None
        if not box and offer.resolved_by not in (_rec.TIP_CUSTOM, _rec.TIP_CANCELLED):
            step = await _step_to_deliver(s, offer, saved.open_offer_step_key, retry_of=source_event)
        item = await s.get(CatalogItem, offer.item_id)
        return CoveredOffer(
            int(offer.id), int(offer.offer_message_id), int(offer.price_cents),
            item.script_id if item else None, step)


async def _step_to_deliver(
    s, offer: ContentOffer, step_key: str | None, *, retry_of: str | None = None,
) -> _fsm.StepSpec | None:
    """None when it has no media, or when it was sent, maybe sent, or refused by the platform: for good, or in
    the last hour. `retry_of` is the turn of the tip itself, which may try again at once."""
    refused = (await s.execute(select(ScriptEffectReservation.id).where(
        ScriptEffectReservation.account_id == offer.account_id,
        ScriptEffectReservation.fan_id == offer.fan_id,
        ScriptEffectReservation.action == _REFUSED,
        ScriptEffectReservation.source_event != (retry_of or ""),
        ScriptEffectReservation.updated_at > datetime.utcnow() - _REFUSED_REST,
        func.json_extract(ScriptEffectReservation.meta_json, "$.offer_id") == int(offer.id),
    ).limit(1))).first()
    if refused is not None:
        return None
    tries = (await s.execute(select(
        ScriptEffectReservation.status, func.json_extract(ScriptEffectReservation.meta_json, "$.why"),
    ).where(
        ScriptEffectReservation.account_id == offer.account_id,
        ScriptEffectReservation.fan_id == offer.fan_id,
        ScriptEffectReservation.action == "inbound_turn",
        ScriptEffectReservation.status.in_(("sent", "confirmed", "suppressed")),
        func.json_extract(ScriptEffectReservation.meta_json, "$.covered_offer_id") == int(offer.id),
    ))).all()
    if len(tries) >= _MEDIA_TRIES or any(t != ("suppressed", "missing_media_attachment") for t in tries):
        return None
    item = await s.get(CatalogItem, offer.item_id)
    msg = await s.get(Message, (offer.account_id, offer.fan_id, int(offer.offer_message_id)))
    media = json.loads((msg.media_ids if msg else None) or (item.media_ids if item else None) or "[]")
    if not media:
        return None
    return _fsm.StepSpec(
        step_key=step_key or f"tipped:{offer.id}",
        position=int((item.position if item else None) or 1),
        item_id=int(offer.item_id),
        label=(item.label if item else None) or "",
        media_ids=tuple(int(m) for m in media),
        description_for_ai=(item.description_for_ai if item else None) or "",
        duration_sec=int((item.duration_sec if item else None) or 0),
        kind=(item.kind if item else None) or "",
    )


async def has_debt(account_id: str, fan_id: int) -> bool:
    """A tip of his paid for an offer he did not get, whether or not a turn may send it now."""
    async with get_session() as s:
        for offer in await _covered_offers(s, str(account_id), int(fan_id)):
            if (await _rec.classify_offer_payment_in_session(s, str(account_id), int(fan_id), offer))[0] == "unpaid":
                return True
    return False


async def _covered_offers(s, aid: str, fid: int) -> list[ContentOffer]:
    return list((await s.execute(select(ContentOffer).where(
        ContentOffer.account_id == aid,
        ContentOffer.fan_id == fid,
        ContentOffer.resolved_by == _rec.TIP_COVERED,
        ContentOffer.resolved_at > datetime.utcnow() - _OWED_FOR,
    ).order_by(ContentOffer.id.desc()))).scalars())


async def owed_offer(account_id: str, fan_id: int) -> CoveredOffer | None:
    """What an earlier tip of his paid for and no turn has sent yet."""
    aid, fid = str(account_id), int(fan_id)
    async with get_session() as s:
        for offer in await _covered_offers(s, aid, fid):
            if (await _rec.classify_offer_payment_in_session(s, aid, fid, offer))[0] != "unpaid":
                continue
            step_key = (await s.execute(select(
                func.json_extract(ScriptEffectReservation.meta_json, "$.step_key"),
            ).where(
                ScriptEffectReservation.account_id == aid,
                ScriptEffectReservation.fan_id == fid,
                ScriptEffectReservation.provider_message_id == offer.offer_message_id,
            ).limit(1))).scalar()
            step = await _step_to_deliver(s, offer, step_key)
            if step is not None:
                item = await s.get(CatalogItem, offer.item_id)
                return CoveredOffer(
                    int(offer.id), int(offer.offer_message_id), int(offer.price_cents),
                    item.script_id if item else None, step, owed=True)
    return None


async def cancel_owed(account_id: str, fan_id: int) -> None:
    """He is owed nothing any more, for good. What he tipped for stays off sale."""
    async with get_session() as s:
        await s.execute(update(ContentOffer).where(
            ContentOffer.account_id == str(account_id),
            ContentOffer.fan_id == int(fan_id),
            ContentOffer.resolved_by == _rec.TIP_COVERED,
        ).values(resolved_by=_rec.TIP_CANCELLED))


async def never_owe(offer_id: int, why: str) -> None:
    async with get_session() as s:
        await s.execute(update(ContentOffer).where(
            ContentOffer.id == int(offer_id), ContentOffer.resolved_by == _rec.TIP_COVERED,
        ).values(resolved_by=why))


async def note_refused(account_id: str, fan_id: int, source_event: str, offer_id: int, *, reply_epoch: int) -> None:
    """Its own row: the one of the turn is written over when she answers him without the media."""
    await _er.reserve_effect(
        account_id, fan_id, source_event, _REFUSED, engine="script_chatter", reply_epoch=reply_epoch,
        meta={"offer_id": int(offer_id)},
    )


async def was_delivered(offer_id: int | None) -> bool:
    """He got this offer for a tip, so she must not say that he unlocked it."""
    async with get_session() as s:
        offer = await s.get(ContentOffer, int(offer_id)) if offer_id else None
    return offer is not None and offer.resolved_by == _rec.TIP_DELIVERED


async def covered_media(account_id: str, fan_id: int) -> frozenset[int]:
    """Media of offers his tips were worth but which were not sent: never for sale again."""
    async with get_session() as s:
        raw = (await s.execute(
            select(CatalogItem.media_ids).join(ContentOffer, ContentOffer.item_id == CatalogItem.id).where(
                ContentOffer.account_id == str(account_id),
                ContentOffer.fan_id == int(fan_id),
                ContentOffer.resolved_by.in_(_OFF_SALE),
            )
        )).scalars().all()
    return frozenset(int(m) for ids in raw for m in json.loads(ids or "[]"))


async def load_tip_turn(
    account_id: str, fan_id: int, rows: tuple[TipRow, ...], covered: CoveredOffer | None, *, dry_run: bool,
) -> TipTurn | None:
    if not rows and covered is None:
        return None
    from .ai_chatter import _bot_dare_recent

    aid, fid = str(account_id), int(fan_id)
    async with get_session() as s:
        rewarded = frozenset(int(i) for i in (await s.execute(select(TipRewardLog.tip_message_id).where(
            TipRewardLog.account_id == aid,
            TipRewardLog.tip_message_id.in_([r.message_id for r in rows]),
            TipRewardLog.images_sent > 0,
        ))).scalars())
        fan = await s.get(Fan, (aid, fid))
        owed, dared_lately = _customs.is_owed(fan), _bot_dare_recent(fan, datetime.utcnow())
        journaled = (await s.execute(select(ScriptDecisionJournal.created_at, ScriptDecisionJournal.action).where(
            ScriptDecisionJournal.account_id == aid,
            ScriptDecisionJournal.fan_id == fid,
            ScriptDecisionJournal.action != _fsm.ACT_NOOP,
            or_(ScriptDecisionJournal.action != _fsm.ACT_MINOR_DEFLECT,
                ScriptDecisionJournal.event_type == _fsm.EV_INBOUND_BURST),
        ).order_by(ScriptDecisionJournal.created_at.desc(), ScriptDecisionJournal.id.desc()).limit(1))).first()
        # The journal is best effort. This one was written before the message went out. Crash recovery
        # sets `updated_at` on old rows, so only `created_at` has the order of the turns.
        wire_action = func.json_extract(ScriptEffectReservation.meta_json, "$.action")
        on_wire = (await s.execute(select(ScriptEffectReservation.created_at, wire_action).where(
            ScriptEffectReservation.account_id == aid,
            ScriptEffectReservation.fan_id == fid,
            ScriptEffectReservation.status.in_(("sent", "confirmed")),
            wire_action != _fsm.ACT_NOOP,
            or_(wire_action != _fsm.ACT_MINOR_DEFLECT, ScriptEffectReservation.action == "inbound_turn"),
        ).order_by(ScriptEffectReservation.created_at.desc(), ScriptEffectReservation.id.desc()).limit(1))).first()
    last_action = max((r for r in (journaled, on_wire) if r), key=lambda r: r[0], default=(None, None))[1]
    after_minor_block = last_action == _fsm.ACT_MINOR_DEFLECT
    watching, rule = await watch_flags(aid)
    custom = owed or (watching and bool(rows) and sum(r.cents for r in rows) >= order_floor(rule))
    if covered is not None and covered.owed:
        if custom or after_minor_block:
            covered = None
            if not rows:
                return None
    elif covered is not None and not dry_run:
        if after_minor_block:
            await cancel_owed(aid, fid)
        elif custom:
            await never_owe(covered.offer_id, _rec.TIP_CUSTOM)
    return TipTurn(
        rows=rows,
        rewarded_ids=rewarded,
        custom=custom,
        after_minor_block=after_minor_block,
        covered=covered,
        dared_lately=dared_lately,
    )
