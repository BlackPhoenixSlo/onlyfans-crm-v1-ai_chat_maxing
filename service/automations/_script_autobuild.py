"""Draft a priced script from the account's own vault. Bot-picked media only: every
item comes from `_vault_pool.sellable()` and passes the writer's grounding check."""
from __future__ import annotations

import asyncio
import logging
import re
from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import Any

from sqlalchemy import Row, select

from db.engine import get_session
from db.models import VaultFolderItem, VaultItem
from jsonsafe import load_dict
from vault_catalog_seed import preview_fields_ok
from . import (
    _common, _script_catalog as _cat, _script_fsm as _fsm, _script_monitor as _mon, _script_writer as _writer,
    _vault_pool, upsell,
)
from .pack_pricing import FILLER_MAX_CENTS, clamp_count, item_value_cents

log = logging.getLogger("of-relay.automation.script_autobuild")

SERIES_KEY = "vault_auto"
SERIES_NAME = "Vault script"
SERIES_KEY_2 = "vault_auto_2"
SERIES_NAME_2 = "Vault script 2"

_MIN_RUNGS = 3
_MIN_PHOTOS = 2
_TEASER_TIERS = ("sfw", "suggestive")
_NEED = {"videos": _MIN_RUNGS, "photos": _MIN_RUNGS * _MIN_PHOTOS}
_ENTRY_USD = 29
_ACT1_USD = (33, 45, 65, 89)
_CHARM_ENDINGS = (2, 5, 9)
_STEP_MIN_PCT = 115
_STEP_MAX_PCT = 145
_SNAP_MAX_PCT = 150
_MAX_VIDEOS = 3
_CARD_PHOTOS = 3
_TREAT_FROM_CENTS = 10_000
_GAME_MIN_VIDEOS = 8
_SPARE_VIDEOS = {1: 0, 2: 1, 3: 2}
_BUILD_FAILED = "The script could not be built from the vault. Check the price and delay settings, or publish a script yourself."


class PriceBoundsError(ValueError):
    """Its message is written for the owner."""


async def _described_rows(account_id: str) -> Sequence[Row]:
    async with get_session() as s:
        return (await s.execute(
            select(
                VaultItem.media_id, VaultItem.kind, VaultItem.description,
                VaultItem.describe_status, VaultItem.ai_fields_json,
                VaultItem.duration_seconds, VaultItem.explicitness_tier,
            ).where(
                VaultItem.account_id == account_id,
                VaultItem.describe_status == "described",
                VaultItem.removed_at.is_(None),
            )
        )).all()


def _facts(label: str, media_ids: list[int], vault_map: dict[int, Row]) -> _writer.GroundedMediaFacts:
    probe = _fsm.StepSpec(step_key="draft", position=1, item_id=0, label=label, media_ids=tuple(media_ids))
    return _writer.grounded_facts_from_map(probe, vault_map)


def _usable(
    pool: _vault_pool.VaultPool, rows: Sequence[Row]
) -> tuple[list[_vault_pool.PoolItem], dict[int, Row]]:
    vault_map = {int(r.media_id): r for r in rows}
    return [i for i in pool.sellable() if _facts("", [i.media_id], vault_map).ok], vault_map


def _scene_words(item: _vault_pool.PoolItem, vault_map: dict[int, Row]) -> set[str]:
    return set(re.findall(r"\w{4,}", str(vault_map[item.media_id].description or "").lower()))


def _free_ok(item: _vault_pool.PoolItem, vault_map: dict[int, Row]) -> bool:
    row = vault_map[item.media_id]
    return item.tier in _TEASER_TIERS and preview_fields_ok(
        load_dict(row.ai_fields_json), text=str(row.description or ""))


async def _price_bounds(account_id: str) -> tuple[int, int, int]:
    """`(account minimum, lowest whole-dollar price, highest whole-dollar price)`."""
    cfg = await _cat.load_script_config(account_id)
    row = await _common.get_account_ai_config(account_id)
    pmin = _cat.account_price_min_cents(cfg)
    pmax = _cat.account_price_max_cents(cfg)
    cap = _cat.account_cap_cents(row.ai_chatter_config_json if row else None)
    top = min(pmax, cap or pmax, upsell.OF_PRICE_MAX_CENTS)
    if top == _cat._SELL_NOTHING_CENTS:
        raise PriceBoundsError("the maximum price in the settings cannot be read, set it again")
    low, high = _fsm._ceil_dollars(pmin), _fsm._floor_dollars(top)
    if high < low:
        raise PriceBoundsError(
            f"no whole-dollar price fits between the ${pmin / 100:.2f} minimum and the ${top / 100:.2f} maximum")
    return pmin, low, high


def _vault_tier(videos: int, photos: int) -> int:
    if videos < _MIN_RUNGS or photos < _MIN_RUNGS * _MIN_PHOTOS:
        return 0
    if videos >= 12 and photos >= 60:
        return 3
    return 2 if videos >= 6 and photos >= 20 else 1


def _rising(targets: Sequence[int], cap: int) -> list[int]:
    out: list[int] = []
    for usd in targets:
        usd = min(usd, cap)
        if out and usd * 100 < out[-1] * _STEP_MIN_PCT:
            break
        out.append(usd)
    return out


def _ladder(entry: int, cap: int, n: int) -> list[int]:
    """Whole-dollar prices, at most `n`: shorter when the cap leaves no room for a real step up."""
    ratio = (cap / entry) ** (1 / (n - 1))
    ratio = max(_STEP_MIN_PCT / 100, min(ratio, _STEP_MAX_PCT / 100))
    out = [min(entry, cap)]
    for k in range(1, n):
        raw = entry * ratio ** k
        charms = (
            d for d in range(out[-1] + 1, cap + 1)
            if d % 10 in _CHARM_ENDINGS and out[-1] * _STEP_MIN_PCT <= d * 100 <= out[-1] * _SNAP_MAX_PCT)
        nxt = min(charms, key=lambda d: (abs(d - raw), d), default=min(cap, out[-1] * _SNAP_MAX_PCT // 100))
        if nxt * 100 < out[-1] * _STEP_MIN_PCT:
            break
        out.append(nxt)
    return out


def _act1_ladder(low: int, cap: int, n: int) -> list[int]:
    if low > _ACT1_USD[0] or cap < _ACT1_USD[2]:
        return _ladder(max(_ACT1_USD[0], low), cap, n)
    return _rising(_ACT1_USD[:n], cap)


def _ladders(tier: int, videos: int, photos: int, low: int, cap: int) -> list[list[int]]:
    entry = max(_ENTRY_USD, low)
    if tier == 1:
        return [_ladder(entry, cap, min(5, videos, photos // _MIN_PHOTOS))]
    if tier == 2:
        return [_act1_ladder(low, cap, 3), _ladder(entry, cap, max(3, min(videos - 5, 5)))]
    return [_act1_ladder(low, cap, 3 if videos == 12 else 4), _ladder(entry, cap, 6)]


def _value(items: Sequence[_vault_pool.PoolItem]) -> int:
    return sum(item_value_cents(i.kind, i.duration, i.tier) for i in items)


@dataclass
class _Rung:
    act: int
    target: int
    videos: list[_vault_pool.PoolItem]
    photos: list[_vault_pool.PoolItem]
    items: list[_vault_pool.PoolItem] = field(default_factory=list)
    price: int = 0


def _deal_videos(
    ladders: Sequence[Sequence[int]], videos: Sequence[_vault_pool.PoolItem], left: int
) -> list[_Rung]:
    """Rungs of all acts, cheapest first, with rising video tiers. `left` is how many
    videos may go on top of one per rung."""
    rungs = sorted(
        (_Rung(a, usd * 100, [], []) for a, act in enumerate(ladders) for usd in act), key=lambda r: r.target)
    slots = [1] * len(rungs)
    for i in reversed(range(len(rungs))):
        extra = max(0, min(left, _MAX_VIDEOS - 1, clamp_count(rungs[i].target) - 1 - _MIN_PHOTOS))
        slots[i] += extra
        left -= extra
    clips = iter(sorted(videos[:sum(slots)], key=lambda i: (i.rank, i.duration)))
    for r, k in zip(rungs, slots, strict=True):
        r.videos = [next(clips) for _ in range(k)]
    return rungs


def _fill(r: _Rung, target: int, surplus: list[_vault_pool.PoolItem], low: int) -> None:
    """Moves photos from the front of `surplus` until the value reaches `target`. A photo
    can raise the allowed item count, so every longer prefix is tried."""
    for skip in range(len(r.videos)):
        base = r.videos[skip:] + r.photos
        value, take = _value(base), None
        for k in range(clamp_count(target) - len(base) + 1):
            if len(base) + k <= clamp_count(max(low, min(target, value))):
                take = k
            if value >= target or k == len(surplus):
                break
            value += _value([surplus[k]])
        if take is not None:
            r.items = base + surplus[:take]
            del surplus[:take]
            return


def _price_rungs(
    rungs: list[_Rung], stock: list[_vault_pool.PoolItem], low: int
) -> tuple[list[list[_Rung]], dict[int, int], list[_vault_pool.PoolItem]]:
    """`(kept rungs by act, first value-limited rung by act, unused photos)`. A dropped
    rung ends its act, and every rung left is filled again with its photos in stock."""
    cut: set[int] = set()
    while True:
        surplus = sorted(stock, key=lambda i: -_value([i]))
        acts: list[list[_Rung]] = [[] for _ in range(1 + max(r.act for r in rungs))]
        limited: dict[int, int] = {}
        for r in rungs:
            kept = acts[r.act]
            target = r.target
            if r.act in limited:
                target = min(target, _fsm._floor_dollars(kept[-1].price * _STEP_MAX_PCT // 100))
            _fill(r, target, surplus, low)
            value = _value(r.items)
            if value < target:
                limited.setdefault(r.act, len(kept) + 1)
            r.price = max(low, min(target, _fsm._floor_dollars(value)))
            if kept and r.price * 100 < kept[-1].price * _STEP_MIN_PCT:
                break
            kept.append(r)
        else:
            return acts, {**{a: len(acts[a]) + 1 for a in cut}, **limited}, surplus
        cut.add(r.act)
        stock = stock + [p for x in rungs if x.act == r.act and x.target >= r.target for p in x.photos]
        rungs = [x for x in rungs if x.act != r.act or x.target < r.target]


def _compose(
    tier: int, ladders: Sequence[Sequence[int]], videos: Sequence[_vault_pool.PoolItem], extra_videos: int,
    photos: Sequence[_vault_pool.PoolItem], vault_map: dict[int, Row], low: int,
) -> tuple[list[list[_Rung]], dict[int, int], dict[str, list[_vault_pool.PoolItem]]]:
    """`(rungs by act, first value-limited rung by act, free photos by step key)`."""
    rungs = _deal_videos(ladders, videos, extra_videos)
    reserve = len(rungs) * _MIN_PHOTOS
    room = len(photos) - reserve
    free: dict[str, list[_vault_pool.PoolItem]] = {}
    tame = [p for p in [*photos[reserve:], *reversed(photos[:reserve])] if _free_ok(p, vault_map)]
    if room > 0 and tame:
        scene = _scene_words(next(r for r in rungs if r.act == 0).videos[-1], vault_map)
        teaser = max(
            (p for p in photos[reserve:] if _free_ok(p, vault_map)),
            key=lambda p: len(scene & _scene_words(p, vault_map)), default=tame[0])
        free["teaser"] = [teaser]
        tame.remove(teaser)
        room -= 1
    if tier > 1 and room >= _CARD_PHOTOS and len(tame) >= _CARD_PHOTOS:
        free["act2_card"] = tame[:_CARD_PHOTOS]

    given = {p.media_id for ps in free.values() for p in ps}
    stock = [p for p in photos if p.media_id not in given]
    stills = sorted(stock[:reserve], key=lambda i: i.rank)
    for k, r in enumerate(rungs):
        r.photos = stills[k * _MIN_PHOTOS:(k + 1) * _MIN_PHOTOS]
    acts, limited, surplus = _price_rungs(rungs, stock[reserve:], low)

    if tier == 3 and any(r.price >= _TREAT_FROM_CENTS for r in acts[1]):
        treat = next((p for p in reversed(surplus) if _free_ok(p, vault_map)), None)
        if treat is not None:
            free["act2_treat"] = [treat]
            surplus.remove(treat)
    filler = [p for p in surplus if _value([p]) <= FILLER_MAX_CENTS]
    for r in sorted((r for act in acts for r in act), key=lambda r: -r.price):
        while filler and len(r.items) < clamp_count(r.price):
            r.items.append(filler.pop())
    return acts, limited, free


def _free_step(key: str, label: str, items: Sequence[_vault_pool.PoolItem]) -> dict[str, Any]:
    return {
        "step_key": key, "label": label, "media_ids": [i.media_id for i in items],
        "price_cents": 0, "min_price_cents": 0, "is_free_teaser": True,
    }


def _paid_step(
    key: str, label: str, items: Sequence[_vault_pool.PoolItem], price: int, pmin: int,
    vault_map: dict[int, Row], *, game: bool = False,
) -> dict[str, Any]:
    media_ids = [i.media_id for i in items]
    return {
        "step_key": key, "label": label, "media_ids": media_ids, "price_cents": price,
        "min_price_cents": _cat.default_floor_cents(price, pmin),
        "is_free_teaser": False, "is_game_entry": game,
        "pitch_variants": _writer.build_default_pitch_variants(
            label, _facts(label, media_ids, vault_map), is_game_entry=game),
        "pitch_source": "default",
    }


async def _game_price_cents(account_id: str, low: int, high: int) -> int:
    default = _cat.DEFAULT_SCRIPT_CONFIG["p15_entry_price_cents"]
    cfg = await _cat.load_script_config(account_id)
    return max(low, min(_cat._limit_cents(
        cfg.get("p15_entry_price_cents"), missing=default, unreadable=default), high))


async def _bonus_ids(account_id: str, pool: _vault_pool.VaultPool) -> set[int]:
    """What `_script_monitor.pick_p15_bonus_video` may give a fan who has seen nothing."""
    folder_id = (await _cat.load_script_config(account_id)).get("p15_bonus_folder_id")
    q = select(VaultItem).where(
        VaultItem.account_id == account_id,
        VaultItem.kind == "video",
        VaultItem.describe_status == "described",
        VaultItem.removed_at.is_(None),
    )
    if folder_id is not None:
        q = q.where(VaultItem.media_id.in_(select(VaultFolderItem.media_id).where(
            VaultFolderItem.account_id == account_id,
            VaultFolderItem.folder_id == int(folder_id),
        )))
    async with get_session() as s:
        rows = (await s.execute(q)).scalars().all()
        s.expunge_all()
    company = {i.media_id for i in pool.paid if i.company}

    def _live() -> set[int]:
        return {int(vi.media_id) for vi in rows if _mon._vault_row_is_live_bonus_video(vi, pool.denied)}
    return await asyncio.to_thread(_live) - company


async def draft_auto_script(account_id: str, *, fresh: bool = False) -> dict[str, Any]:
    """Read-only. `acts` holds the one or two linked series to publish, empty when the vault
    cannot fill the shortest ladder; `steps` is the first act's, the `steps` value of a POST
    `/sequences/publish` body. `tier` is 0-3 and `spare_videos` counts the videos no step uses.
    An act's `flattened_rung` is one past its last rung when the value-limited rung was dropped.
    `fresh` skips the vault pool cache: a published draft is frozen, so it must not be built
    from stale tags. Raises `PriceBoundsError` when the account's price limits leave no price
    to charge."""
    aid = str(account_id)
    pool = await _vault_pool.load_pool(aid, fresh=fresh)
    usable, vault_map = await asyncio.to_thread(_usable, pool, await _described_rows(aid))
    videos = [i for i in usable if i.kind == "video"]
    photos = [i for i in usable if i.kind == "photo"]
    tier = _vault_tier(len(videos), len(photos))
    draft: dict[str, Any] = {
        "status": "ready" if tier else "vault_too_thin",
        "series_key": SERIES_KEY,
        "name": SERIES_NAME,
        "steps": [],
        "have": {"videos": len(videos), "photos": len(photos)},
        "need": dict(_NEED),
        "undescribed": len(pool.unpaid - pool.denied),
        "denied": len(pool.denied),
        "tier": tier,
        "spare_videos": len(videos),
        "flattened": False,
        "acts": [],
    }
    if not tier:
        return draft

    pmin, low, high = await _price_bounds(aid)
    bonus = await _bonus_ids(aid, pool) if len(videos) >= _GAME_MIN_VIDEOS else set()
    while True:
        ladders = _ladders(tier, len(videos), len(photos), low // 100, high // 100)
        spare = _SPARE_VIDEOS[tier]
        held = [v for v in reversed(videos) if v.media_id in bonus][:spare]
        extra_videos = len(videos) - 1 - spare - sum(map(len, ladders)) if tier == 3 else 0
        rungs, limited, free = _compose(
            tier, ladders, [v for v in videos if v not in held], extra_videos, photos, vault_map, low)
        if tier == 1 or all(len(act) >= _MIN_RUNGS for act in rungs):
            break
        tier = 1

    used = {i.media_id for act in rungs for r in act for i in r.items}
    unused = [v for v in videos if v.media_id not in used]
    for a, act in enumerate(rungs):
        prefix = "act2_" if a else ""
        steps: list[dict[str, Any]] = []
        opener = "act2_card" if a else "teaser"
        if opener in free:
            steps.append(_free_step(opener, "a little gift" if a else "a little tease", free[opener]))
        treat = free.get("act2_treat") if a else None
        for k, r in enumerate(act, start=1):
            if treat and r.price >= _TREAT_FROM_CENTS:
                steps.append(_free_step("act2_treat", "a little treat", treat))
                treat = None
            step = _paid_step(
                f"{prefix}rung_{k}", f"part {k} of {len(act)}", r.items, r.price, pmin, vault_map)
            step["silent_fire"] = bool(a and steps)
            steps.append(step)
        if a and bonus:
            game = next(v for v in unused if v not in held)
            unused.remove(game)
            steps.append(_paid_step(
                "act2_game", "the mystery box", [game], await _game_price_cents(aid, low, high),
                pmin, vault_map, game=True))
        for position, step in enumerate(steps, start=1):
            step["position"] = position
        draft["acts"].append({
            "series_key": SERIES_KEY_2 if a else SERIES_KEY,
            "name": SERIES_NAME_2 if a else SERIES_NAME,
            "act_next_series_key": None if len(rungs) == 1 else SERIES_KEY if a else SERIES_KEY_2,
            "steps": steps,
            "flattened": a in limited,
            "flattened_rung": limited.get(a),
        })
    draft.update(
        tier=tier, steps=draft["acts"][0]["steps"], spare_videos=len(unused), flattened=bool(limited))
    return draft


# The limits of `script_chatter_api._validate_and_normalize_config`; settings import skips them.
_PACING_LIMITS: dict[str, tuple[type, float, float]] = {
    "step_ratio_max": (float, 1.0, 5.0),
    "session_reset_hours": (float, 0.5, 72.0),
    "p1_delay_min_s": (int, 5, 600),
    "p1_delay_max_s": (int, 5, 600),
}


def _pacing(cfg: dict[str, Any]) -> dict[str, Any]:
    """A number the settings page would refuse becomes the default. Raises for a value that
    is no number at all."""
    out: dict[str, Any] = {}
    for key, (cast, low, high) in _PACING_LIMITS.items():
        value = float(cfg[key])
        ok = low <= value <= high and not isinstance(cfg[key], bool)
        out[key] = cast(value) if ok else _cat.DEFAULT_SCRIPT_CONFIG[key]
    if out["p1_delay_min_s"] > out["p1_delay_max_s"]:
        out.update({k: _cat.DEFAULT_SCRIPT_CONFIG[k] for k in ("p1_delay_min_s", "p1_delay_max_s")})
    return out


def _reason(exc: Exception) -> str:
    return str(exc) if isinstance(exc, (PriceBoundsError, _cat.UnreadableConfigError)) else _BUILD_FAILED


async def ensure_auto_script(account_id: str, *, fresh: bool = False) -> str | None:
    """Publish the account's first script, all acts at once, once ever. The caller checks that
    script_chatter is on. Never raises: returns why the build failed, else None.
    Without `fresh` the vault pool is rebuilt only when the cached one is ready, so
    a tick on a thin vault stays cheap."""
    aid = str(account_id)
    try:
        if await _cat.has_series(aid):
            return None
        pacing = _pacing(await _cat.load_script_config(aid))
        if not fresh and (await draft_auto_script(aid))["status"] != "ready":
            return None
        draft = await draft_auto_script(aid, fresh=True)
        if draft["status"] != "ready":
            return None
        await _cat.publish_script_bundle(
            aid, draft["acts"], **pacing, set_active=True, origin="auto", only_if_no_series=True)
    except Exception as exc:
        log.warning("auto_script_build_failed account=%s", aid, exc_info=True)
        return _reason(exc)
    return None


async def rebuild_auto_script(account_id: str) -> tuple[dict[str, Any], list[_fsm.ScriptPlan]]:
    """Owner action: replace the vault script with one built now. Returns the draft and what
    was published, which is nothing when the vault is too thin. Raises when the build fails."""
    aid = str(account_id)
    draft = await draft_auto_script(aid, fresh=True)
    if draft["status"] != "ready":
        return draft, []
    plans = await _cat.publish_script_bundle(
        aid, draft["acts"], **_pacing(await _cat.load_script_config(aid)), origin="auto",
        take_over_from=(SERIES_KEY, SERIES_KEY_2), archive_series_keys=(SERIES_KEY_2,))
    return draft, plans or []


# (kind by media id, facts by step, steps to skip for good); steps are "<script_id>:<step_key>"
PlanMedia = tuple[dict[int, str], dict[str, _writer.GroundedMediaFacts], frozenset[str]]


async def load_plan_media_facts(account_id: str, plans: Sequence[_fsm.ScriptPlan | None]) -> PlanMedia:
    """A step is skipped when one of its items is gone or, in a script the bot built,
    may no longer be sold or described to the fan, or given free."""
    aid = str(account_id)
    live_plans = [p for p in plans if p is not None]
    media_ids = {m for p in live_plans for st in p.steps for m in st.media_ids}
    vmap: dict[int, VaultItem] = {}
    if media_ids:
        async with get_session() as s:
            rows = (await s.execute(
                select(VaultItem).where(
                    VaultItem.account_id == aid,
                    VaultItem.media_id.in_(sorted(media_ids)),
                )
            )).scalars().all()
            s.expunge_all()
        vmap = {int(r.media_id): r for r in rows}

    gone = {m for m, vi in vmap.items() if _cat.is_gone(vi)}
    unsellable: set[int] = set()
    not_free: set[int] = set()
    if any(p.origin == "auto" for p in live_plans):
        by_id = {i.media_id: i for i in (await _vault_pool.load_pool(aid)).sellable()}
        unsellable = media_ids - set(by_id)
        not_free = {m for m in media_ids
                    if m not in by_id or m not in vmap or not _free_ok(by_id[m], vmap)}
    facts_by_key: dict[str, _writer.GroundedMediaFacts] = {}
    skipped: set[str] = set()
    for p in live_plans:
        typed = p.origin == "owner"
        dead = gone if typed else gone | unsellable
        for st in p.steps:
            key = f"{int(p.script_id)}:{st.step_key}"
            mf = facts_by_key[key] = _writer.grounded_facts_from_map(st, vmap, typed=typed)
            if not mf.ok or dead.intersection(st.media_ids) or (
                    st.is_free_teaser and not typed and not_free.intersection(st.media_ids)):
                skipped.add(key)
    kinds = {m: str(vi.kind or "").lower() for m, vi in vmap.items()}
    return kinds, facts_by_key, frozenset(skipped)


async def _stale_steps(account_id: str) -> int:
    cfg = await _cat.load_script_config(account_id)
    plan = await _cat.load_published_revision(account_id, cfg.get("active_series_key"))
    if plan is None or plan.origin != "auto":
        return 0
    nxt = await _cat.load_published_revision(account_id, plan.act_next_series_key) if plan.act_next_series_key else None
    plans = [plan, nxt if nxt is not None and nxt.origin == "auto" else None]
    return len((await load_plan_media_facts(account_id, plans))[2])


async def auto_script_status(account_id: str, *, build_error: str | None = None) -> dict[str, Any]:
    """Live, read-only. The vault counts are None when no draft was needed.
    `stale_steps` counts the skipped steps of an active bot-built script and its next act.
    `build_error` is what `ensure_auto_script` just returned, if the caller ran it."""
    aid = str(account_id)
    out: dict[str, Any] = {
        "status": "error", "have": None, "need": dict(_NEED), "undescribed": None, "denied": None,
        "reason": None, "stale_steps": 0,
    }
    try:
        presence = await _cat.script_presence(aid)
        if presence == "active":
            return {**out, "status": "exists", "stale_steps": await _stale_steps(aid)}
        if presence is not None:
            return {**out, "status": "no_active_script"}
        if build_error:
            return {**out, "reason": build_error}
        draft = await draft_auto_script(aid)
        _pacing(await _cat.load_script_config(aid))
    except Exception as exc:
        log.warning("auto_script_status_failed account=%s", aid, exc_info=True)
        return {**out, "reason": _reason(exc)}
    return {**out, **{k: draft[k] for k in ("status", "have", "undescribed", "denied")}}
