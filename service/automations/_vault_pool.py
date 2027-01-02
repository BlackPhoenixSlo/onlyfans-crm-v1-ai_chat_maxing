"""What the bot may attach — the one home of the media rules (owner, 2026-12-26).

  NEVER, paid or free   text burned into the media, a photo of nobody, an item
                        marked unsellable, an item removed from the vault
  PAID, on top of that  it is described, and she is alone in it unless he asked
                        for company. Media that already SOLD (a paid unlock, sent
                        to 2+ distinct fans) goes FIRST; clean unsold media only
                        fills what the sold stock cannot, and is logged when it does

A priced lane that cannot fill its minimum from both makes NO offer. An item nobody
tagged is unknown, and unknown passes.
"""
from __future__ import annotations

import asyncio
import logging
import os
import time
from collections.abc import Collection, Iterable
from dataclasses import dataclass

from sqlalchemy import and_, case, func, select

from db.engine import get_session
from db.models import Message, MessageMedia, VaultItem, VaultSend
from jsonsafe import load_dict
from ownership import item_media, seen_media

from ._slot_cost import PER_ITEM, SlotCost
from .vault_meaning import (_DEFAULT_TIER_RANKS as TIER_RANK,
                            _parse_of_folder_ids, solo_flag)

log = logging.getLogger("of-relay.automation.vault_pool")

MIN_SOLD_FANS = 2
Tiers = tuple[str | None, str | None]       # (floor, cap), None = unbounded

# The build parses every vault row's JSON (measured on prod 2026-12-26: 0.1-2.3 s an
# account) and the lanes ask per fan per tick. Nothing about a FAN is in here.
CACHE_TTL_S = float(os.environ.get("VAULT_POOL_CACHE_TTL_S", "300"))
_CACHE: dict[str, tuple[float, VaultPool]] = {}


@dataclass(frozen=True)
class PoolItem:
    media_id: int
    kind: str
    duration: int
    tier: str | None
    company: bool
    sold: bool
    folders: frozenset[int]         # OF list ids

    @property
    def rank(self) -> int:
        return TIER_RANK.get(self.tier or "", TIER_RANK["suggestive"])


@dataclass(frozen=True)
class VaultPool:
    denied: frozenset[int]
    unpaid: frozenset[int]          # everything a price may NOT carry
    paid: tuple[PoolItem, ...]      # sold first, newest first within each half

    @property
    def sold(self) -> set[int]:
        return {i.media_id for i in self.paid if i.sold}

    def sellable(self, *, company: bool = False) -> list[PoolItem]:
        return [i for i in self.paid if company or not i.company]

    def unsellable(self, *, company: bool = False, tiers: Tiers = (None, None)) -> set[int]:
        """The complement, for a picker that takes an exclusion set."""
        return set(self.unpaid) | self.off_tier(tiers) | (
            set() if company else {i.media_id for i in self.paid if i.company})

    def off_tier(self, tiers: Tiers) -> set[int]:
        """What breaks the tier bounds he set (`content_contract.tier_bounds`).
        Unlike everywhere else, an unknown tier does not pass."""
        if tiers == (None, None):
            return set()
        lo = TIER_RANK[tiers[0] or "sfw"]
        hi = TIER_RANK[tiers[1] or "hardcore"]
        return set(self.unpaid) | {i.media_id for i in self.paid
                                   if not lo <= TIER_RANK.get(i.tier or "", -1) <= hi}


def _denied(kind: str, fields: dict, removed: bool) -> bool:
    if removed or fields.get("sellable") is False:
        return True
    tags = _jev_tags(fields)
    if tags.get("added_text") == "caption_text":
        return True
    # Photos only: a real clip can open on black.
    return kind == "photo" and (
        fields.get("people_count") == 0
        or tags.get("people_count") == "none" or tags.get("person_present") == "n")


def _jev_tags(fields: dict) -> dict:
    jev = fields.get("_jev")
    tags = jev.get("tags") if isinstance(jev, dict) else None
    return tags if isinstance(tags, dict) else {}


async def _sold(account_id: str) -> set[int]:
    """Paid for by somebody and sent to 2+ distinct fans, over all three send
    records. Most human and mass sends exist only in `messages.media_ids`; those are
    grouped by the raw list, because a mass send repeats one list per fan.

    Two fans or more is `min(fan) != max(fan)`, which unlike a distinct count adds
    up across the three."""
    def by(media, fan, bought):
        return select(media, func.min(fan), func.max(fan),
                      func.max(case((bought, 1), else_=0))).group_by(media)

    bought = and_(Message.price_cents > 0, Message.is_paid.is_(True))
    single = by(VaultSend.media_id, VaultSend.fan_id, VaultSend.was_purchased.is_(True)
                ).where(VaultSend.account_id == account_id).union_all(
        by(MessageMedia.media_id, MessageMedia.fan_id, bought).join(
            Message, (Message.account_id == MessageMedia.account_id)
            & (Message.fan_id == MessageMedia.fan_id)
            & (Message.message_id == MessageMedia.message_id)
        ).where(MessageMedia.account_id == account_id, Message.direction == "out"))
    lists = by(Message.media_ids, Message.fan_id, bought).where(
        Message.account_id == account_id, Message.direction == "out",
        Message.media_ids != "[]")
    fans: dict[int, set[int]] = {}
    paid: set[int] = set()
    async with get_session() as s:
        rows = [([int(m)], *rest) for m, *rest in await s.execute(single)]
        rows += [(item_media(r), *r[1:]) for r in await s.execute(lists)]
    for media, lo, hi, was_paid in rows:
        for mid in media:
            fans.setdefault(mid, set()).update((lo, hi))
            if was_paid:
                paid.add(mid)
    return {m for m in paid if len(fans[m]) >= MIN_SOLD_FANS}


async def _items(account_id: str):
    async with get_session() as s:
        return (await s.execute(
            select(VaultItem.media_id, VaultItem.kind, VaultItem.duration_seconds,
                   VaultItem.explicitness_tier, VaultItem.describe_status,
                   VaultItem.ai_fields_json, VaultItem.removed_at,
                   VaultItem.of_folder_ids)
            .where(VaultItem.account_id == str(account_id))
            .order_by(VaultItem.created_at.desc(), VaultItem.media_id.desc())
        )).all()


async def denied_ids(account_id: str) -> frozenset[int]:
    return (await load_pool(account_id)).denied


async def load_pool(account_id: str, *, fresh: bool = False) -> VaultPool:
    key = str(account_id)
    hit = None if fresh else _CACHE.get(key)
    if hit and time.monotonic() - hit[0] < CACHE_TTL_S:
        return hit[1]
    pool = await asyncio.to_thread(_build, await _items(key), await _sold(key))
    _CACHE[key] = (time.monotonic(), pool)
    return pool


def _build(rows, sold: set[int]) -> VaultPool:
    denied: set[int] = set()
    unpaid: set[int] = set()
    paid: list[PoolItem] = []
    for r in rows:
        mid, fields = int(r.media_id), load_dict(r.ai_fields_json)
        if _denied(r.kind, fields, r.removed_at is not None):
            denied.add(mid)
            unpaid.add(mid)
        elif r.describe_status != "described":
            unpaid.add(mid)
        else:
            paid.append(PoolItem(mid, r.kind, int(r.duration_seconds or 0),
                                 r.explicitness_tier, solo_flag(fields) < 0, mid in sold,
                                 frozenset(_parse_of_folder_ids(r.of_folder_ids))))
    paid.sort(key=lambda i: not i.sold)
    return VaultPool(frozenset(denied), frozenset(unpaid), tuple(paid))


def log_fallback(account_id: str, fan_id: int, lane: str, picked: list[int],
                 sold: Collection[int]) -> None:
    """One line per priced set that needed unsold media: the fallback rate."""
    n_sold = sum(m in sold for m in picked)
    if n_sold < len(picked):
        log.info("vault_pool fallback account=%s fan=%s lane=%s n_sold=%d n_unsold=%d",
                 account_id, fan_id, lane, n_sold, len(picked) - n_sold)


def log_dry(account_id: str, fan_id: int, lane: str, why: str = "") -> None:
    log.info("vault_pool dry account=%s fan=%s lane=%s%s", account_id, fan_id, lane,
             f" why={why}" if why else "")


async def paid_pool(account_id: str, fan_id: int, *, max_tier: str | None = None,
                    seen: Iterable[int] = (), company: bool = False) -> list[PoolItem]:
    """What THIS fan may be charged for: sellable, unseen by him, within his tier.
    Sold media first."""
    ceiling = TIER_RANK[max_tier] if max_tier else max(TIER_RANK.values())
    out = set(seen) | await seen_media(account_id, fan_id)
    return [i for i in (await load_pool(account_id)).sellable(company=company)
            if i.media_id not in out and i.rank <= ceiling]


def draw(pool: list[PoolItem], slots: int, *,
         cost: SlotCost = PER_ITEM) -> tuple[list[PoolItem], int]:
    """`(items, slots used)`, in pool order. An item that overflows is skipped."""
    picked: list[PoolItem] = []
    used = 0
    for i in pool:
        c = cost(i.media_id, i.kind, i.duration)
        if c is None or used + c > slots:
            continue
        picked.append(i)
        used += c
    return picked, used


async def pick_paid_set(account_id: str, fan_id: int, *, lane: str, slots: int,
                        minimum: int = 1, seen: Iterable[int] = (),
                        cost: SlotCost = PER_ITEM) -> list[PoolItem]:
    """The media of one priced send, or nothing at all when the pool runs dry."""
    from .pack_pricing import spend_bounds      # local: avoid an import cycle

    _cap, max_tier = await spend_bounds(account_id, fan_id)
    return take_set(account_id, fan_id,
                    await paid_pool(account_id, fan_id, max_tier=max_tier, seen=seen),
                    lane=lane, slots=slots, minimum=minimum, cost=cost)


def take_set(account_id: str, fan_id: int, pool: list[PoolItem], *, lane: str,
             slots: int, minimum: int = 1, cost: SlotCost = PER_ITEM) -> list[PoolItem]:
    """`draw` for a price: the set, or nothing. Logs the fallback and the dry lane."""
    picked, used = draw(pool, slots, cost=cost)
    if not picked or used < min(minimum, slots):
        log_dry(account_id, fan_id, lane, f"{used}/{slots} slots")
        return []
    log_fallback(account_id, fan_id, lane, [i.media_id for i in picked],
                 {i.media_id for i in picked if i.sold})
    return picked
