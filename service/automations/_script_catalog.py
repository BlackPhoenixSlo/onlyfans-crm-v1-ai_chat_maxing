"""Immutable script revision store, `ScriptFanState` CAS, and monotonic `CatalogProgress`.

Guarantees:
1. Published revisions are immutable `(series_key, version)` snapshots; prior
   revisions are archived, NEVER deleted or mutated in place.
2. `CatalogItem.position` is unique and 1-based within each `script_id`.
3. `load_revision_by_id` is strictly scoped by `account_id`.
4. `ScriptFanState` updates use strict compare-and-swap on `revision`.
5. `CatalogProgress` is strictly monotonic (position never rewinds; `"complete"`
   never reverts to `"active"`).
"""
from __future__ import annotations

import json
import logging
from collections.abc import Iterable, Sequence
from dataclasses import replace
from datetime import datetime, timedelta
from typing import Any

from sqlalchemy import func as sa_func, select, update
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

import _ppv_reconcile
from db.engine import get_session
from db.models import (
    AccountAiConfig,
    CatalogItem,
    CatalogProgress,
    CatalogScript,
    ContentOffer,
    Message,
    ScriptFanState,
    VaultItem,
)
from jsonsafe import load_dict
from . import _script_fsm as _fsm, upsell

log = logging.getLogger("of-relay.automation.script_catalog")

_OFFER_EXPIRY_HOURS = 72.0

# Forward-compatible account config defaults (Wave 1 reads core knobs; Wave 2
# adds P13 aggressive_sales_flag, auto_unsend_minutes, custom_captions).
DEFAULT_SCRIPT_CONFIG: dict[str, Any] = {
    "enabled": False,
    "active_series_key": None,
    "max_replies_per_tick": 8,
    "price_min_cents": 300,
    "price_max_cents": 20000,
    "step_ratio_max": 1.40,
    "session_reset_hours": 4.0,
    "p1_delay_min_s": 30,
    "p1_delay_max_s": 90,
    # Wave 2 P14 arbitrary kink detour
    "p14_detour_enabled": True,
    "p14_detour_default_price_cents": 2500,
    "p14_timeout_s": 12.0,
    # Wave 2 P15 "Always Lucky" Mystery Box + free unseen bonus video
    "p15_game_enabled": False,
    "p15_entry_price_cents": 3500,
    "p15_invite_delay_s": 180,
    "p15_bonus_folder_id": None,
    # Wave 2 P13 default-off aggressive flag + 30d same-cohort chargeback auto-pause
    "aggressive_sales_flag": False,
    "auto_unsend_minutes": 0,
    "auto_destroy_joke_enabled": False,
    "cb_alert_rate": 0.02,
    "cb_min_gross_cents": 10000,
    "cb_auto_pause_aggressive": True,
    "aggressive_auto_paused_at": None,
    "aggressive_auto_pause_reason": None,
    # Wave 4
    "post_ppv_hype_pct": 50,
    "bailout_enabled": True,
    "bailout_after_stalls": 2,
    "shortcut_enabled": True,
    "shortcut_max_cents": 13000,
    "finale_skip_enabled": True,
    "silent_fire_enabled": False,
    "silent_fire_holdout_pct": 50,
    "silent_fire_max_chain": 1,
    "outreach_enabled": False,
    "outreach_mode": "hook_plus_step1",
    "outreach_max_per_day": 20,
    "outreach_cooldown_days": 7,
    "outreach_cold_hours": 24,
    "outreach_max_price_cents": 4000,
    # Split (A/B) rollout params:
    # - `pilot_allowlist`: list[int] => pilot mode (ONLY listed fan IDs);
    #   None => hash-split cohort mode at `split_ratio` (default 0.50) under `experiment_id`.
    "pilot_allowlist": [],
    "split_ratio": 0.5,
    "experiment_id": "default",
    # Editable custom-caption slots (empty by default — OF-impersonation & fake odds
    # are NEVER shipped in default copy; owner configures these explicitly if desired).
    "custom_captions": {
        "urgency": "",
        "game": "",
    },
}


def merge_script_config(raw: dict[str, Any] | None) -> dict[str, Any]:
    out = dict(DEFAULT_SCRIPT_CONFIG)
    out["custom_captions"] = dict(DEFAULT_SCRIPT_CONFIG["custom_captions"])
    if isinstance(raw, dict):
        for k, v in raw.items():
            if k == "custom_captions" and isinstance(v, dict):
                out["custom_captions"].update({str(ck): str(cv or "") for ck, cv in v.items()})
            elif not str(k).startswith("_"):
                out[k] = v
    return out


async def load_script_config(account_id: str) -> dict[str, Any]:
    async with get_session() as s:
        return await _script_config_in_session(s, account_id)


async def _script_config_in_session(s, account_id: str) -> dict[str, Any]:
    row = await s.get(AccountAiConfig, str(account_id))
    raw: dict[str, Any] | None = None
    if row is not None and row.script_chatter_config_json:
        try:
            raw = json.loads(row.script_chatter_config_json)
        except (TypeError, ValueError):
            raw = None
    return merge_script_config(raw)


# ── Strict step validation & immutable publishing ────────────────────────────


def _parse_strict_bool(val: Any, field: str, *, default: bool = False) -> bool:
    if val is None:
        return default
    if isinstance(val, bool):
        return val
    raise ValueError(f"{field} must be a boolean, got {val!r}")


def _parse_media_ids(raw: Any, field: str) -> list[int]:
    if raw is None:
        return []
    if not isinstance(raw, (list, tuple)):
        raise ValueError(f"{field} must be a list of media IDs")
    out: list[int] = []
    seen: set[int] = set()
    for x in raw:
        if isinstance(x, bool):
            raise ValueError(f"{field} contains boolean {x!r}")
        mid = int(x)
        if mid <= 0:
            raise ValueError(f"{field} contains non-positive id {mid}")
        if mid not in seen:
            seen.add(mid)
            out.append(mid)
    return out


# Below every price floor, so nothing priced can be sold. Not 0: `effective_ceiling`
# reads a maximum of 0 as "no maximum".
_SELL_NOTHING_CENTS = 1


def _limit_cents(raw: Any, *, missing: int | None, unreadable: int) -> int | None:
    """Settings import can store a value that is not a positive number."""
    if isinstance(raw, bool):
        return unreadable
    if raw in (None, "", 0):
        return missing
    try:
        cents = int(raw)
    except (TypeError, ValueError, OverflowError):
        return unreadable
    return cents if cents > 0 else unreadable


def account_price_min_cents(cfg: dict[str, Any]) -> int:
    default = DEFAULT_SCRIPT_CONFIG["price_min_cents"]
    return _limit_cents(cfg.get("price_min_cents"), missing=default, unreadable=default)


def account_price_max_cents(cfg: dict[str, Any]) -> int:
    return min(upsell.OF_PRICE_MAX_CENTS, _limit_cents(
        cfg.get("price_max_cents"),
        missing=DEFAULT_SCRIPT_CONFIG["price_max_cents"], unreadable=_SELL_NOTHING_CENTS,
    ))


def account_cap_cents(ai_chatter_config_json: str | None) -> int | None:
    """The account-wide price cap, None when the owner set none."""
    try:
        ai_cfg = json.loads(ai_chatter_config_json or "null")
    except (TypeError, ValueError):
        return _SELL_NOTHING_CENTS
    if ai_cfg is None:
        return None
    if not isinstance(ai_cfg, dict):
        return _SELL_NOTHING_CENTS
    return _limit_cents(ai_cfg.get("max_price_cents"), missing=None, unreadable=_SELL_NOTHING_CENTS)


def detour_default_price_cents(cfg: dict[str, Any]) -> int:
    default = DEFAULT_SCRIPT_CONFIG["p14_detour_default_price_cents"]
    return _limit_cents(cfg.get("p14_detour_default_price_cents"), missing=default, unreadable=default)


def default_floor_cents(price_cents: int, price_min_cents: int) -> int:
    """70% of the price, rounded up to a whole dollar, inside [account minimum, price]."""
    floor = _fsm._ceil_dollars((price_cents * 7 + 9) // 10)
    return min(price_cents, max(floor, _fsm._ceil_dollars(price_min_cents)))


_ACCESS_CODE_MAX_CHARS = 64


def _parse_access_code(val: Any) -> str:
    if val is None:
        return ""
    if not isinstance(val, str):
        raise ValueError(f"access_code must be a string, got {val!r}")
    code = val.strip()
    if len(code) > _ACCESS_CODE_MAX_CHARS:
        raise ValueError(f"access_code must be at most {_ACCESS_CODE_MAX_CHARS} characters")
    return code


def _validate_steps_payload(
    steps_raw: list[dict[str, Any]], *, price_min_cents: int
) -> list[dict[str, Any]]:
    if not isinstance(steps_raw, list) or not steps_raw:
        raise ValueError("steps must be a non-empty list")

    validated: list[dict[str, Any]] = []
    seen_pos: set[int] = set()
    seen_keys: set[str] = set()

    for idx, raw in enumerate(steps_raw, start=1):
        if not isinstance(raw, dict):
            raise ValueError(f"step #{idx} must be a dict")
        raw_pos = raw.get("position")
        if raw_pos is None:
            pos = idx
        else:
            if isinstance(raw_pos, bool):
                raise ValueError(f"step #{idx} position must be an integer >= 1")
            pos = int(raw_pos)
        if pos < 1:
            raise ValueError(f"step #{idx} position must be >= 1, got {pos}")
        if pos in seen_pos:
            raise ValueError(f"duplicate step position {pos}")
        seen_pos.add(pos)

        step_key = str(raw.get("step_key") or f"step_{pos}").strip()
        if not step_key:
            raise ValueError(f"step #{pos} step_key must be non-empty")
        if _fsm.is_detour_key(step_key):
            raise ValueError(f"step_key {step_key!r} is reserved for detours")
        if step_key in seen_keys:
            raise ValueError(f"duplicate step_key {step_key!r}")
        seen_keys.add(step_key)

        label = str(raw.get("label") or step_key).strip()
        is_free = _parse_strict_bool(raw.get("is_free_teaser"), "is_free_teaser", default=False)
        allowed_override = _parse_strict_bool(raw.get("allowed_override"), "allowed_override", default=False)
        is_game_entry = _parse_strict_bool(raw.get("is_game_entry"), "is_game_entry", default=False)
        if is_free and is_game_entry:
            raise ValueError(f"step {step_key!r} cannot be both is_free_teaser and is_game_entry")

        price_c = int(raw.get("price_cents") or 0)
        min_c = int(raw.get("min_price_cents") or 0)
        max_c = int(raw.get("max_price_cents") or 0)
        if price_c < 0 or min_c < 0 or max_c < 0:
            raise ValueError(f"step {step_key!r} has negative price")
        if is_free and price_c > 0:
            raise ValueError(f"step {step_key!r} cannot be both is_free_teaser=True and price_cents={price_c}")
        if not is_free and price_c <= 0:
            raise ValueError(f"paid step {step_key!r} requires price_cents > 0")
        if min_c > 0 and not is_free and min_c > price_c:
            raise ValueError(f"step {step_key!r} min_price_cents ({min_c}) > price_cents ({price_c})")
        if max_c > 0 and price_c > 0 and max_c < price_c:
            raise ValueError(f"step {step_key!r} max_price_cents ({max_c}) < price_cents ({price_c})")

        media_ids = _parse_media_ids(raw.get("media_ids"), f"step {step_key!r} media_ids")
        preview_ids = _parse_media_ids(raw.get("preview_ids"), f"step {step_key!r} preview_ids")
        if not media_ids:
            raise ValueError(f"step {step_key!r} requires at least one media_id")
        if any(p not in media_ids for p in preview_ids):
            raise ValueError(f"step {step_key!r} preview_ids must be a subset of media_ids")
        locked_ids = [m for m in media_ids if m not in set(preview_ids)]
        if not is_free and not locked_ids:
            raise ValueError(f"paid step {step_key!r} must have at least one non-preview locked media_id")

        kind = str(raw.get("kind") or "").strip().lower()
        if kind not in ("", "video", "photo", "mixed"):
            raise ValueError(f"step {step_key!r} invalid kind {kind!r}")

        dur_s = int(raw.get("duration_sec") or 0)
        if dur_s < 0:
            raise ValueError(f"step {step_key!r} duration_sec cannot be negative")

        raw_pitches = raw.get("pitch_variants")
        pitch_variants: list[str] = []
        if isinstance(raw_pitches, (list, tuple)):
            for pv in raw_pitches[:6]:
                pvs = str(pv or "").strip()
                if pvs:
                    pitch_variants.append(pvs[:_fsm.OWNER_PITCH_CHAR_LIMIT])
        pitch_source = raw.get("pitch_source") or "default"
        if pitch_source not in ("owner", "default"):
            raise ValueError(f"step {step_key!r} invalid pitch_source {pitch_source!r}")

        validated.append({
            "step_key": step_key,
            "position": pos,
            "label": label,
            "media_ids": media_ids,
            "preview_ids": preview_ids,
            "price_cents": 0 if is_free else price_c,
            "min_price_cents": 0 if is_free else (min_c or default_floor_cents(price_c, price_min_cents)),
            "max_price_cents": 0 if is_free else max_c,
            "is_free_teaser": is_free,
            "duration_sec": dur_s,
            "description_for_ai": str(raw.get("description_for_ai") or "").strip(),
            "kind": kind,
            "allowed_override": allowed_override,
            "is_game_entry": is_game_entry,
            "pitch_variants": pitch_variants,
            "pitch_source": pitch_source,
            "silent_fire": _parse_strict_bool(raw.get("silent_fire"), "silent_fire"),
            "shortcut_entry": _parse_strict_bool(raw.get("shortcut_entry"), "shortcut_entry"),
            "is_finale": _parse_strict_bool(raw.get("is_finale"), "is_finale"),
            "access_code": _parse_access_code(raw.get("access_code")),
        })

    validated.sort(key=lambda x: x["position"])
    return validated


async def _infer_step_kinds_in_session(
    s, account_id: str, steps: list[dict[str, Any]]
) -> None:
    all_mids: set[int] = set()
    for st in steps:
        all_mids.update(st["media_ids"])
    if not all_mids:
        return
    rows = (await s.execute(
        select(VaultItem.media_id, VaultItem.kind).where(
            VaultItem.account_id == str(account_id),
            VaultItem.media_id.in_(sorted(all_mids)),
        )
    )).all()
    vmap = {int(m): str(k or "").lower() for m, k in rows}
    for st in steps:
        if st["kind"]:
            continue
        locked = [m for m in st["media_ids"] if m not in set(st["preview_ids"])] or st["media_ids"]
        found = {vmap[m] for m in locked if m in vmap and vmap[m]}
        if found == {"video"} or found == {"gif"}:
            st["kind"] = "video"
        elif found == {"photo"}:
            st["kind"] = "photo"
        elif len(found) > 1:
            st["kind"] = "mixed"


async def _has_series_in_session(s, account_id: str) -> bool:
    return (await s.execute(
        select(CatalogScript.id).where(
            CatalogScript.account_id == str(account_id),
            CatalogScript.series_key.is_not(None),
            CatalogScript.series_key != "__detour__",
        ).limit(1)
    )).first() is not None


async def has_series(account_id: str) -> bool:
    """True once the account has had any script series, published or archived."""
    async with get_session() as s:
        return await _has_series_in_session(s, account_id)


async def script_presence(account_id: str) -> str | None:
    """`active`, `inactive` (has had a series, but none is active and published now)
    or None (never had one). One statement, because SQLite gives each SELECT of a
    session its own snapshot."""
    async with get_session() as s:
        rows = (await s.execute(
            select(
                CatalogScript.series_key, CatalogScript.status, AccountAiConfig.script_chatter_config_json,
            ).select_from(CatalogScript)
            .outerjoin(AccountAiConfig, AccountAiConfig.account_id == CatalogScript.account_id)
            .where(
                CatalogScript.account_id == str(account_id),
                CatalogScript.series_key.is_not(None),
                CatalogScript.series_key != "__detour__",
            )
        )).all()
    if not rows:
        return None
    active = load_dict(rows[0].script_chatter_config_json).get("active_series_key")
    live = {r.series_key for r in rows if r.status == "published"}
    return "active" if (str(active) in live if active else live) else "inactive"


async def _archive_series_in_session(s, account_id: str, series_keys: Iterable[str], now: datetime) -> None:
    """Published revisions become archived; nothing is ever deleted."""
    await s.execute(
        update(CatalogScript)
        .where(
            CatalogScript.account_id == account_id,
            CatalogScript.series_key.in_(list(series_keys)),
            CatalogScript.status == "published",
        )
        .values(status="archived", updated_at=now)
    )


def _clean_series_keys(series_key: Any, act_next_series_key: Any) -> tuple[str, str | None]:
    skey = str(series_key or "").strip()
    if not skey or skey == "__detour__":
        raise ValueError("series_key is required and cannot be '__detour__'")
    next_skey = str(act_next_series_key or "").strip() or None
    if next_skey == skey:
        raise ValueError("act_next_series_key cannot reference the same series_key")
    return skey, next_skey


async def _publish_revision_in_session(
    s,
    aid: str,
    now: datetime,
    *,
    skey: str,
    next_skey: str | None,
    name: str,
    steps: list[dict[str, Any]],
    step_ratio_max: float,
    session_reset_hours: float,
    p1_delay_min_s: int,
    p1_delay_max_s: int,
    origin: str,
    silent_fire_on: bool = False,
    outreach_on: bool = False,
) -> _fsm.ScriptPlan:
    cfg = await _script_config_in_session(s, aid)
    clean_steps = _validate_steps_payload(steps, price_min_cents=account_price_min_cents(cfg))
    await _infer_step_kinds_in_session(s, aid, clean_steps)

    max_ver = (await s.execute(
        select(sa_func.max(CatalogScript.version)).where(
            CatalogScript.account_id == aid,
            CatalogScript.series_key == skey,
        )
    )).scalar_one_or_none()
    new_ver = int(max_ver or 0) + 1

    await _archive_series_in_session(s, aid, [skey], now)

    display_name = str(name or skey).strip()
    # `ix_catalog_scripts_account` is UNIQUE(account_id, name), so versioned name stays unique
    row_name = f"{skey}:v{new_ver}"
    meta = {
        "display_name": display_name,
        "origin": origin,
        "step_ratio_max": float(step_ratio_max),
        "session_reset_hours": float(session_reset_hours),
        "act_next_series_key": next_skey,
        "p1_delay_min_s": int(p1_delay_min_s),
        "p1_delay_max_s": int(p1_delay_max_s),
        "silent_fire_enabled": silent_fire_on,
        "outreach_entry": outreach_on,
        "steps": clean_steps,
    }
    script_row = CatalogScript(
        account_id=aid,
        name=row_name,
        series_key=skey,
        version=new_ver,
        status="published",
        plan_json=json.dumps(meta),
        created_at=now,
        updated_at=now,
    )
    s.add(script_row)
    await s.flush()
    sid = int(script_row.id)

    step_specs: list[_fsm.StepSpec] = []
    for st in clean_steps:
        item_row = CatalogItem(
            account_id=aid,
            script_id=sid,
            position=int(st["position"]),
            kind=st["kind"] or "video",
            label=st["label"],
            description_for_ai=st["description_for_ai"] or None,
            media_ids=json.dumps(st["media_ids"]),
            preview_media_ids=json.dumps(st["preview_ids"]),
            price_cents=int(st["price_cents"]),
            is_free_teaser=bool(st["is_free_teaser"]),
            duration_sec=int(st["duration_sec"]) if st["duration_sec"] else None,
            enabled=True,
            created_at=now,
            updated_at=now,
        )
        s.add(item_row)
        await s.flush()
        st["item_id"] = int(item_row.id)
        step_specs.append(_fsm.StepSpec(
            step_key=st["step_key"],
            position=int(st["position"]),
            item_id=int(item_row.id),
            label=st["label"],
            media_ids=tuple(st["media_ids"]),
            preview_ids=tuple(st["preview_ids"]),
            price_cents=int(st["price_cents"]),
            min_price_cents=int(st["min_price_cents"]),
            max_price_cents=int(st["max_price_cents"]),
            is_free_teaser=bool(st["is_free_teaser"]),
            duration_sec=int(st["duration_sec"]),
            description_for_ai=st["description_for_ai"],
            kind=st["kind"],
            allowed_override=bool(st["allowed_override"]),
            is_game_entry=bool(st.get("is_game_entry", False)),
            pitch_variants=tuple(st.get("pitch_variants") or ()),
            pitch_source=st["pitch_source"],
            silent_fire=st["silent_fire"],
            shortcut_entry=st["shortcut_entry"],
            is_finale=st["is_finale"],
            access_code=st["access_code"],
        ))

    # Freeze item_ids inside plan_json at publish time
    meta["steps"] = clean_steps
    script_row.plan_json = json.dumps(meta)

    return _fsm.ScriptPlan(
        script_id=sid,
        series_key=skey,
        version=new_ver,
        name=str(name or skey).strip(),
        steps=tuple(step_specs),
        step_ratio_max=float(step_ratio_max),
        session_reset_hours=float(session_reset_hours),
        act_next_series_key=next_skey,
        p1_delay_min_s=int(p1_delay_min_s),
        p1_delay_max_s=int(p1_delay_max_s),
        origin=origin,
        silent_fire_enabled=silent_fire_on,
        outreach_entry=outreach_on,
    )


class UnreadableConfigError(ValueError):
    """Its message is written for the owner."""


def _select_published(aid: str, what: Any):
    """Published revisions, first the one that runs when no series is active. Acts published
    together share `created_at`, and the first of them wins."""
    return select(what).where(
        CatalogScript.account_id == aid,
        CatalogScript.series_key.is_not(None),
        CatalogScript.series_key != "__detour__",
        CatalogScript.status == "published",
    ).order_by(CatalogScript.version.desc(), CatalogScript.created_at.desc(), CatalogScript.id.asc())


async def _running_series_in_session(s, aid: str) -> str | None:
    """The active key if it is still published (a dead one means nothing runs, as in
    `script_presence`), or without one the series `load_published_revision` falls back to.
    Raises `UnreadableConfigError` when the stored config is not an object."""
    row = await s.get(AccountAiConfig, aid)
    try:
        cfg = json.loads((row.script_chatter_config_json if row else None) or "null")
    except ValueError:
        cfg = False
    if cfg is not None and not isinstance(cfg, dict):
        raise UnreadableConfigError("the saved Script Chatter settings cannot be read, save them again")
    active = (cfg or {}).get("active_series_key")
    if active:
        live = (await s.execute(
            _select_published(aid, CatalogScript.id).where(CatalogScript.series_key == str(active)).limit(1)
        )).scalar_one_or_none()
        return str(active) if live is not None else None
    return (await s.execute(_select_published(aid, CatalogScript.series_key).limit(1))).scalar_one_or_none()


async def _set_active_series_in_session(s, aid: str, skey: str, now: datetime) -> None:
    cfg_row = await s.get(AccountAiConfig, aid, populate_existing=True)
    blob: dict[str, Any] = {}
    if cfg_row is not None and cfg_row.script_chatter_config_json:
        try:
            parsed = json.loads(cfg_row.script_chatter_config_json)
            if isinstance(parsed, dict):
                blob = parsed
        except (TypeError, ValueError):
            blob = {}
    # Stored raw: a merged default `pilot_allowlist: []` would turn a hash split into a pilot.
    merged = {**blob, "active_series_key": skey}
    await s.execute(
        sqlite_insert(AccountAiConfig)
        .values(
            account_id=aid,
            utc_offset=0,
            script_chatter_config_json=json.dumps(merged),
            updated_at=now,
        )
        .on_conflict_do_update(
            index_elements=["account_id"],
            set_={
                "script_chatter_config_json": json.dumps(merged),
                "updated_at": now,
            },
        )
    )


async def publish_script_revision(
    account_id: str,
    *,
    series_key: str,
    name: str,
    steps: list[dict[str, Any]],
    step_ratio_max: float = 1.40,
    session_reset_hours: float = 4.0,
    act_next_series_key: str | None = None,
    p1_delay_min_s: int = 30,
    p1_delay_max_s: int = 90,
    set_active: bool = False,
    origin: str = "owner",
    only_if_no_series: bool = False,
    silent_fire_enabled: bool = False,
    outreach_entry: bool = False,
) -> _fsm.ScriptPlan | None:
    """Publish an immutable `(series_key, version)` revision and archive any prior
    published version of the same `series_key`. Never mutates or deletes prior rows.
    When `set_active=True`, updates `AccountAiConfig.script_chatter_config_json`
    atomically inside the SAME `BEGIN IMMEDIATE` transaction. `only_if_no_series`
    returns None without writing when the account already has any series."""
    aid = str(account_id)
    skey, next_skey = _clean_series_keys(series_key, act_next_series_key)
    silent_fire_on = _parse_strict_bool(silent_fire_enabled, "silent_fire_enabled")
    outreach_on = _parse_strict_bool(outreach_entry, "outreach_entry")
    async with get_session() as s:
        await _ppv_reconcile.begin_immediate(s)
        if only_if_no_series and await _has_series_in_session(s, aid):
            return None
        now = datetime.utcnow()
        plan = await _publish_revision_in_session(
            s, aid, now, skey=skey, next_skey=next_skey, name=name, steps=steps,
            step_ratio_max=step_ratio_max, session_reset_hours=session_reset_hours,
            p1_delay_min_s=p1_delay_min_s, p1_delay_max_s=p1_delay_max_s, origin=origin,
            silent_fire_on=silent_fire_on, outreach_on=outreach_on,
        )
        if set_active:
            await _set_active_series_in_session(s, aid, skey, now)
    return plan


async def publish_script_bundle(
    account_id: str,
    acts: Sequence[dict[str, Any]],
    *,
    set_active: bool = False,
    take_over_from: Iterable[str] | None = None,
    origin: str = "owner",
    only_if_no_series: bool = False,
    archive_series_keys: Iterable[str] = (),
    step_ratio_max: float = 1.40,
    session_reset_hours: float = 4.0,
    p1_delay_min_s: int = 30,
    p1_delay_max_s: int = 90,
) -> list[_fsm.ScriptPlan] | None:
    """`publish_script_revision` for several linked series in one transaction: all of them,
    the archiving of `archive_series_keys` and the config write, or nothing. An act has
    `series_key`, `name`, `steps` and maybe `act_next_series_key`; `set_active` picks the first.
    `take_over_from` picks it only when one of those series, or none, is running; any other
    running series is saved as the active one, so that a higher version here cannot replace it."""
    aid = str(account_id)
    keys = [_clean_series_keys(act["series_key"], act.get("act_next_series_key")) for act in acts]
    if not keys or len({skey for skey, _next in keys}) != len(keys):
        raise ValueError("a bundle needs at least one act, each with its own series_key")
    async with get_session() as s:
        await _ppv_reconcile.begin_immediate(s)
        if only_if_no_series and await _has_series_in_session(s, aid):
            return None
        now = datetime.utcnow()
        running = await _running_series_in_session(s, aid) if take_over_from is not None else None
        await _archive_series_in_session(s, aid, archive_series_keys, now)
        plans = [
            await _publish_revision_in_session(
                s, aid, now, skey=skey, next_skey=next_skey, name=act["name"], steps=act["steps"],
                step_ratio_max=step_ratio_max, session_reset_hours=session_reset_hours,
                p1_delay_min_s=p1_delay_min_s, p1_delay_max_s=p1_delay_max_s, origin=origin,
            )
            for act, (skey, next_skey) in zip(acts, keys, strict=True)
        ]
        if take_over_from is not None:
            keep = running is not None and running not in set(take_over_from)
            await _set_active_series_in_session(s, aid, running if keep else keys[0][0], now)
        elif set_active:
            await _set_active_series_in_session(s, aid, keys[0][0], now)
    return plans


def _hydrate_plan(
    script_row: CatalogScript,
    items: list[CatalogItem],
) -> _fsm.ScriptPlan | None:
    # Ignore legacy ai_chatter rows where series_key IS NULL
    if not script_row.series_key:
        return None
    try:
        meta = json.loads(script_row.plan_json or "{}")
    except (TypeError, ValueError):
        meta = {}
    if not isinstance(meta, dict):
        meta = {}

    items_by_id = {int(it.id): it for it in items}
    items_by_pos = {int(it.position or 0): it for it in items if it.position}
    raw_steps = meta.get("steps") or []
    specs: list[_fsm.StepSpec] = []

    for idx, st in enumerate(raw_steps, start=1):
        if not isinstance(st, dict):
            continue
        pos = int(st.get("position") or idx)
        it = items_by_id.get(int(st["item_id"])) if st.get("item_id") else items_by_pos.get(pos)
        if it is None:
            continue
        try:
            mids = tuple(int(m) for m in json.loads(it.media_ids or "[]") if m)
        except (TypeError, ValueError):
            mids = ()
        try:
            pids = tuple(int(m) for m in json.loads(it.preview_media_ids or "[]") if m)
        except (TypeError, ValueError):
            pids = ()
        is_free = bool(st.get("is_free_teaser", it.is_free_teaser))
        specs.append(_fsm.StepSpec(
            step_key=str(st.get("step_key") or f"step_{pos}"),
            position=pos,
            item_id=int(it.id),
            label=str(st.get("label") or it.label or f"step_{pos}"),
            media_ids=mids,
            preview_ids=pids,
            price_cents=0 if is_free else int(it.price_cents or 0),
            min_price_cents=0 if is_free else int(st.get("min_price_cents") or 0),
            max_price_cents=0 if is_free else int(st.get("max_price_cents") or 0),
            is_free_teaser=is_free,
            duration_sec=int(it.duration_sec or st.get("duration_sec") or 0),
            description_for_ai=str(st.get("description_for_ai") or it.description_for_ai or "").strip(),
            # The item row stores "video" for an unknown kind, which must not reach the copy.
            kind=str(st.get("kind", it.kind) or "").strip().lower(),
            allowed_override=bool(st.get("allowed_override", False)),
            is_game_entry=bool(st.get("is_game_entry", False)),
            pitch_variants=tuple(str(p) for p in (st.get("pitch_variants") or []) if p),
            pitch_source="owner" if st.get("pitch_source") == "owner" else "default",
            silent_fire=bool(st.get("silent_fire", False)),
            shortcut_entry=bool(st.get("shortcut_entry", False)),
            is_finale=bool(st.get("is_finale", False)),
            access_code=str(st.get("access_code") or ""),
        ))

    specs.sort(key=lambda x: x.position)
    return _fsm.ScriptPlan(
        script_id=int(script_row.id),
        series_key=str(script_row.series_key),
        version=int(script_row.version or 1),
        name=str(meta.get("display_name") or script_row.name or script_row.series_key),
        steps=tuple(specs),
        step_ratio_max=float(meta.get("step_ratio_max", 1.40)),
        session_reset_hours=float(meta.get("session_reset_hours", 4.0)),
        act_next_series_key=meta.get("act_next_series_key") or None,
        p1_delay_min_s=int(meta.get("p1_delay_min_s", 30)),
        p1_delay_max_s=int(meta.get("p1_delay_max_s", 90)),
        origin="auto" if meta.get("origin") == "auto" else "owner",
        silent_fire_enabled=bool(meta.get("silent_fire_enabled", False)),
        outreach_entry=bool(meta.get("outreach_entry", False)),
    )


async def load_revision_by_id(account_id: str, script_id: int) -> _fsm.ScriptPlan | None:
    """Account-scoped load of a frozen script revision (published OR archived)."""
    aid = str(account_id)
    async with get_session() as s:
        row = (await s.execute(
            select(CatalogScript).where(
                CatalogScript.id == int(script_id),
                CatalogScript.account_id == aid,
            ).limit(1)
        )).scalar_one_or_none()
        if row is None or not row.series_key:
            return None
        items = (await s.execute(
            select(CatalogItem).where(
                CatalogItem.account_id == aid,
                CatalogItem.script_id == int(row.id),
            ).order_by(CatalogItem.position.asc())
        )).scalars().all()
        s.expunge_all()
    return _hydrate_plan(row, list(items))


async def load_published_revision(
    account_id: str, series_key: str | None = None
) -> _fsm.ScriptPlan | None:
    """Load the currently published revision for `(account_id, series_key)` (or
    the account's latest published revision when `series_key` is None)."""
    aid = str(account_id)
    async with get_session() as s:
        q = _select_published(aid, CatalogScript)
        if series_key:
            q = q.where(CatalogScript.series_key == str(series_key))
        row = (await s.execute(q.limit(1))).scalar_one_or_none()
        if row is None:
            return None
        items = (await s.execute(
            select(CatalogItem).where(
                CatalogItem.account_id == aid,
                CatalogItem.script_id == int(row.id),
            ).order_by(CatalogItem.position.asc())
        )).scalars().all()
        s.expunge_all()
    return _hydrate_plan(row, list(items))


def is_gone(item: Any) -> bool:
    """OnlyFans deleted this vault item, or it was removed from the vault."""
    return item.describe_status == "gone" or item.removed_at is not None


async def gone_media_ids(account_id: str, media_ids: Iterable[int]) -> set[int]:
    async with get_session() as s:
        rows = (await s.execute(
            select(VaultItem.media_id, VaultItem.describe_status, VaultItem.removed_at).where(
                VaultItem.account_id == str(account_id),
                VaultItem.media_id.in_(sorted(set(media_ids))),
            )
        )).all()
    return {int(r.media_id) for r in rows if is_gone(r)}


async def list_revisions(
    account_id: str, *, include_archived: bool = True
) -> list[dict[str, Any]]:
    """List published & archived script revisions for `(account_id)` (excludes
    legacy `series_key IS NULL` rows and hidden `__detour__` system rows)."""
    aid = str(account_id)
    async with get_session() as s:
        q = select(CatalogScript).where(
            CatalogScript.account_id == aid,
            CatalogScript.series_key.is_not(None),
            CatalogScript.series_key != "__detour__",
        )
        if not include_archived:
            q = q.where(CatalogScript.status == "published")
        rows = (await s.execute(
            q.order_by(CatalogScript.series_key.asc(), CatalogScript.version.desc(), CatalogScript.id.desc())
        )).scalars().all()
        sids = [int(r.id) for r in rows]
        items_by_sid: dict[int, list[CatalogItem]] = {}
        if sids:
            items = (await s.execute(
                select(CatalogItem).where(
                    CatalogItem.account_id == aid,
                    CatalogItem.script_id.in_(sids),
                ).order_by(CatalogItem.position.asc())
            )).scalars().all()
            for it in items:
                items_by_sid.setdefault(int(it.script_id), []).append(it)
        s.expunge_all()

    plans = [(r, p) for r in rows if (p := _hydrate_plan(r, items_by_sid.get(int(r.id), []))) is not None]
    gone = await gone_media_ids(aid, (m for _, p in plans for st in p.steps for m in st.media_ids))
    out: list[dict[str, Any]] = []
    for r, plan in plans:
        out.append({
            "script_id": plan.script_id,
            "series_key": plan.series_key,
            "version": plan.version,
            "name": plan.name,
            "origin": plan.origin,
            "status": str(r.status or "published"),
            "step_ratio_max": plan.step_ratio_max,
            "session_reset_hours": plan.session_reset_hours,
            "act_next_series_key": plan.act_next_series_key,
            "p1_delay_min_s": plan.p1_delay_min_s,
            "p1_delay_max_s": plan.p1_delay_max_s,
            "silent_fire_enabled": plan.silent_fire_enabled,
            "outreach_entry": plan.outreach_entry,
            "created_at": r.created_at.isoformat() if r.created_at else None,
            "updated_at": r.updated_at.isoformat() if r.updated_at else None,
            "steps": [
                {
                    "step_key": st.step_key,
                    "position": st.position,
                    "item_id": st.item_id,
                    "label": st.label,
                    "media_ids": list(st.media_ids),
                    "gone_media_ids": [m for m in st.media_ids if m in gone],
                    "preview_ids": list(st.preview_ids),
                    "price_cents": st.price_cents,
                    "min_price_cents": st.min_price_cents,
                    "max_price_cents": st.max_price_cents,
                    "is_free_teaser": st.is_free_teaser,
                    "is_game_entry": st.is_game_entry,
                    "duration_sec": st.duration_sec,
                    "description_for_ai": st.description_for_ai,
                    "kind": st.kind,
                    "allowed_override": st.allowed_override,
                    "pitch_variants": list(st.pitch_variants),
                    "pitch_source": st.pitch_source,
                    "silent_fire": st.silent_fire,
                    "shortcut_entry": st.shortcut_entry,
                    "is_finale": st.is_finale,
                    "access_code": st.access_code,
                }
                for st in plan.steps
            ],
        })
    return out


async def archive_revision(account_id: str, script_id: int) -> bool:
    """Archive a script revision (NEVER deletes — protects active fan checkpoints!)."""
    aid, sid = str(account_id), int(script_id)
    now = datetime.utcnow()
    async with get_session() as s:
        await _ppv_reconcile.begin_immediate(s)
        row = (await s.execute(
            select(CatalogScript).where(
                CatalogScript.id == sid,
                CatalogScript.account_id == aid,
                CatalogScript.series_key.is_not(None),
                CatalogScript.series_key != "__detour__",
            ).limit(1)
        )).scalar_one_or_none()
        if row is None:
            return False
        row.status = "archived"
        row.updated_at = now
    return True


# ── FanSnapshot serialization, CAS persistence & monotonic CatalogProgress ───


def _parse_dt(val: Any) -> datetime | None:
    if not val:
        return None
    if isinstance(val, datetime):
        return val
    try:
        return datetime.fromisoformat(str(val))
    except ValueError:
        return None


def _fmt_dt(val: datetime | None) -> str | None:
    return val.isoformat() if val is not None else None


def _snapshot_to_json(snap: _fsm.FanSnapshot) -> str:
    all_owed = snap.all_p15_owed_ids
    return json.dumps({
        "active_series_key": snap.active_series_key,
        "active_script_version": snap.active_script_version,
        "step_position": int(snap.step_position),
        "completed_step_keys": list(snap.completed_step_keys),
        "open_offer_id": snap.open_offer_id,
        "open_offer_msg_id": snap.open_offer_msg_id,
        "open_offer_step_key": snap.open_offer_step_key,
        "open_offer_price_cents": snap.open_offer_price_cents,
        "open_offer_reprice_used": snap.open_offer_reprice_used,
        "last_out_was_pitch": snap.last_out_was_pitch,
        "pending_post_buy_offer_id": snap.pending_post_buy_offer_id,
        "pending_post_buy_step_label": snap.pending_post_buy_step_label,
        "budget_cents": snap.budget_cents,
        "budget_until": _fmt_dt(snap.budget_until),
        "budget_spent_since_cents": snap.budget_spent_since_cents,
        "session_peak_cents": snap.session_peak_cents,
        "last_paid_cents": snap.last_paid_cents,
        "bot_strikes": snap.bot_strikes,
        "bot_accused_in_id": snap.bot_accused_in_id,
        "qualify_asks": snap.qualify_asks,
        "qualify_step": snap.qualify_step,
        "reminder_count": snap.reminder_count,
        "reminder_offer_id": snap.reminder_offer_id,
        "exit_sent": snap.exit_sent,
        "last_in_id": snap.last_in_id,
        "last_in_at": _fmt_dt(snap.last_in_at),
        "last_out_id": snap.last_out_id,
        "last_event_at": _fmt_dt(snap.last_event_at),
        "hold_at": _fmt_dt(snap.hold_at),
        "hold_reason": snap.hold_reason,
        "pending_reprice_step_key": snap.pending_reprice_step_key,
        "pending_reprice_cents": int(snap.pending_reprice_cents or 0),
        "pending_reprice_script_id": snap.pending_reprice_script_id,
        "pending_reprice_bonus_media_id": snap.pending_reprice_bonus_media_id,
        "pending_reprice_item_id": snap.pending_reprice_item_id,
        "home_script_id": snap.home_script_id,
        "home_step_position": snap.home_step_position,
        "detour_offer_id": snap.detour_offer_id,
        "last_clarified_subject": snap.last_clarified_subject,
        "p15_bonus_media_id": snap.p15_bonus_media_id,
        "p15_bonus_offer_id": snap.p15_bonus_offer_id,
        "p15_owed_entry_msg_id": (all_owed[0] if all_owed else None),
        "p15_owed_queue": list(all_owed),
        "p15_invite_pending_entry_msg_id": snap.p15_invite_pending_entry_msg_id,
        "p15_invite_open": snap.p15_invite_open,
        "p15_last_delivered_at": _fmt_dt(snap.p15_last_delivered_at),
        "stall_count": snap.stall_count,
        "stall_offer_id": snap.stall_offer_id,
        "jump_kind": snap.jump_kind,
        "jump_script_id": snap.jump_script_id,
        "jump_step_key": snap.jump_step_key,
        "jump_used_kinds": list(snap.jump_used_kinds),
        "jump_offer_id": snap.jump_offer_id,
        "jump_offer_price_cents": snap.jump_offer_price_cents,
        "jump_offer_step_key": snap.jump_offer_step_key,
        "bailed_from_script_ids": list(snap.bailed_from_script_ids),
        "shortcut_origin_pos": snap.shortcut_origin_pos,
        "silent_fire_pending_offer_id": snap.silent_fire_pending_offer_id,
        "silent_fire_chain": snap.silent_fire_chain,
        "access_code": snap.access_code,
        "last_outreach_at": _fmt_dt(snap.last_outreach_at),
        "outreach_unanswered": snap.outreach_unanswered,
    })


def row_to_snapshot(row: ScriptFanState) -> _fsm.FanSnapshot:
    try:
        blob = json.loads(row.state_json or "{}")
    except (TypeError, ValueError):
        blob = {}
    if not isinstance(blob, dict):
        blob = {}
    norm_q = _fsm.owed_ids_from_blob(blob)
    norm_head = norm_q[0] if norm_q else None
    return _fsm.FanSnapshot(
        account_id=str(row.account_id),
        fan_id=int(row.fan_id),
        revision=int(row.revision or 0),
        active_script_id=int(row.active_script_id) if row.active_script_id is not None else None,
        active_series_key=blob.get("active_series_key") or None,
        active_script_version=int(blob.get("active_script_version") or 0),
        phase=str(row.phase or _fsm.PHASE_QUALIFY),
        step_position=max(1, int(blob.get("step_position") or 1)),
        completed_step_keys=tuple(str(k) for k in (blob.get("completed_step_keys") or []) if k),
        open_offer_id=(
            int(blob["open_offer_id"]) if blob.get("open_offer_id") is not None
            else (int(row.open_offer_id) if row.open_offer_id is not None else None)
        ),
        open_offer_msg_id=int(blob["open_offer_msg_id"]) if blob.get("open_offer_msg_id") is not None else None,
        open_offer_step_key=blob.get("open_offer_step_key") or None,
        open_offer_price_cents=int(blob.get("open_offer_price_cents") or 0),
        open_offer_reprice_used=bool(blob.get("open_offer_reprice_used", False)),
        last_out_was_pitch=bool(blob.get("last_out_was_pitch", False)),
        pending_post_buy_offer_id=(
            int(blob["pending_post_buy_offer_id"])
            if blob.get("pending_post_buy_offer_id") is not None else None
        ),
        pending_post_buy_step_label=blob.get("pending_post_buy_step_label") or None,
        budget_cents=(
            int(blob["budget_cents"]) if blob.get("budget_cents") is not None
            else (int(row.budget_cents) if row.budget_cents is not None else None)
        ),
        budget_until=_parse_dt(blob.get("budget_until")) or row.budget_until,
        budget_spent_since_cents=int(blob.get("budget_spent_since_cents") or 0),
        session_peak_cents=int(blob.get("session_peak_cents") or row.session_peak_cents or 0),
        last_paid_cents=int(blob.get("last_paid_cents") or 0),
        bot_strikes=int(blob.get("bot_strikes") or 0),
        bot_accused_in_id=int(blob["bot_accused_in_id"]) if blob.get("bot_accused_in_id") is not None else None,
        qualify_asks=int(blob.get("qualify_asks") or 0),
        qualify_step=blob.get("qualify_step") or None,
        reminder_count=int(blob.get("reminder_count") or 0),
        reminder_offer_id=int(blob["reminder_offer_id"]) if blob.get("reminder_offer_id") is not None else None,
        exit_sent=bool(blob.get("exit_sent", False)),
        last_in_id=(
            int(blob["last_in_id"]) if blob.get("last_in_id") is not None
            else (int(row.last_in_id) if row.last_in_id is not None else None)
        ),
        last_in_at=_parse_dt(blob.get("last_in_at")),
        last_out_id=(
            int(blob["last_out_id"]) if blob.get("last_out_id") is not None
            else (int(row.last_out_id) if row.last_out_id is not None else None)
        ),
        last_event_at=_parse_dt(blob.get("last_event_at")) or row.last_activity_at,
        hold_at=_parse_dt(blob.get("hold_at")),
        hold_reason=(str(blob["hold_reason"]) if blob.get("hold_reason") else None),
        pending_reprice_step_key=blob.get("pending_reprice_step_key") or None,
        pending_reprice_cents=int(blob.get("pending_reprice_cents") or 0),
        pending_reprice_script_id=(
            int(blob["pending_reprice_script_id"])
            if blob.get("pending_reprice_script_id") is not None else None
        ),
        pending_reprice_bonus_media_id=(
            int(blob["pending_reprice_bonus_media_id"])
            if blob.get("pending_reprice_bonus_media_id") is not None else None
        ),
        pending_reprice_item_id=(
            int(blob["pending_reprice_item_id"])
            if blob.get("pending_reprice_item_id") is not None else None
        ),
        home_script_id=int(blob["home_script_id"]) if blob.get("home_script_id") is not None else None,
        home_step_position=(
            int(blob["home_step_position"])
            if blob.get("home_step_position") is not None else None
        ),
        detour_offer_id=int(blob["detour_offer_id"]) if blob.get("detour_offer_id") is not None else None,
        last_clarified_subject=blob.get("last_clarified_subject") or None,
        p15_bonus_media_id=int(blob["p15_bonus_media_id"]) if blob.get("p15_bonus_media_id") is not None else None,
        p15_bonus_offer_id=int(blob["p15_bonus_offer_id"]) if blob.get("p15_bonus_offer_id") is not None else None,
        p15_owed_entry_msg_id=norm_head,
        p15_owed_queue=norm_q,
        p15_invite_pending_entry_msg_id=(
            int(blob["p15_invite_pending_entry_msg_id"])
            if blob.get("p15_invite_pending_entry_msg_id") is not None else None
        ),
        p15_invite_open=bool(blob.get("p15_invite_open", False)),
        p15_last_delivered_at=_parse_dt(blob.get("p15_last_delivered_at")),
        stall_count=int(blob.get("stall_count") or 0),
        stall_offer_id=int(blob["stall_offer_id"]) if blob.get("stall_offer_id") is not None else None,
        jump_kind=blob.get("jump_kind") or None,
        jump_script_id=int(blob["jump_script_id"]) if blob.get("jump_script_id") is not None else None,
        jump_step_key=blob.get("jump_step_key") or None,
        jump_used_kinds=tuple(str(k) for k in (blob.get("jump_used_kinds") or []) if k),
        jump_offer_id=int(blob["jump_offer_id"]) if blob.get("jump_offer_id") is not None else None,
        jump_offer_price_cents=int(blob.get("jump_offer_price_cents") or 0),
        jump_offer_step_key=blob.get("jump_offer_step_key") or None,
        bailed_from_script_ids=tuple(int(i) for i in (blob.get("bailed_from_script_ids") or []) if i),
        shortcut_origin_pos=(
            int(blob["shortcut_origin_pos"]) if blob.get("shortcut_origin_pos") is not None else None
        ),
        silent_fire_pending_offer_id=(
            int(blob["silent_fire_pending_offer_id"])
            if blob.get("silent_fire_pending_offer_id") is not None else None
        ),
        silent_fire_chain=int(blob.get("silent_fire_chain") or 0),
        access_code=blob.get("access_code") or None,
        last_outreach_at=_parse_dt(blob.get("last_outreach_at")),
        outreach_unanswered=int(blob.get("outreach_unanswered") or 0),
    )


async def load_progress_for_script(
    account_id: str, fan_id: int, script_id: int
) -> tuple[int, str]:
    """Return `(position, status)` from `CatalogProgress`, defaulting to `(1, 'active')`."""
    async with get_session() as s:
        prog = await s.get(CatalogProgress, (str(account_id), int(fan_id), int(script_id)))
    if prog is None:
        return 1, "active"
    return max(1, int(prog.position or 1)), str(prog.status or "active")


async def latest_started_script_id(account_id: str, fan_id: int, series_key: str) -> int | None:
    """The newest version of the series this fan has a progress row on."""
    async with get_session() as s:
        return (await s.execute(
            select(CatalogScript.id)
            .join(CatalogProgress, CatalogProgress.script_id == CatalogScript.id)
            .where(
                CatalogScript.account_id == str(account_id),
                CatalogScript.series_key == str(series_key),
                CatalogProgress.account_id == str(account_id),
                CatalogProgress.fan_id == int(fan_id),
            )
            .order_by(CatalogScript.version.desc()).limit(1)
        )).scalar_one_or_none()


async def load_completed_step_keys_for_script(
    account_id: str, fan_id: int, plan: _fsm.ScriptPlan
) -> frozenset[str]:
    """Return step keys already delivered for `(account_id, fan_id, plan)`."""
    if not plan.steps:
        return frozenset()
    item_to_key = {int(st.item_id): st.step_key for st in plan.steps}
    async with get_session() as s:
        delivered_ids = (await s.execute(
            select(ContentOffer.item_id).where(
                ContentOffer.account_id == str(account_id),
                ContentOffer.fan_id == int(fan_id),
                ContentOffer.item_id.in_(list(item_to_key.keys())),
                ContentOffer.status == "delivered",
            )
        )).scalars().all()
    return frozenset(item_to_key[int(i)] for i in delivered_ids if int(i) in item_to_key)


def without_open_offer(snap: _fsm.FanSnapshot) -> _fsm.FanSnapshot:
    clear_detour = bool(
        snap.phase == _fsm.PHASE_DETOUR
        or (snap.detour_offer_id is not None and snap.detour_offer_id == snap.open_offer_id)
    )
    clear_bonus = not bool(snap.all_p15_owed_ids)
    return replace(
        snap,
        open_offer_id=None,
        open_offer_msg_id=None,
        open_offer_step_key=None,
        open_offer_price_cents=0,
        open_offer_reprice_used=False,
        detour_offer_id=(None if clear_detour else snap.detour_offer_id),
        home_script_id=(None if clear_detour else snap.home_script_id),
        home_step_position=(None if clear_detour else snap.home_step_position),
        p15_bonus_media_id=(None if clear_bonus else snap.p15_bonus_media_id),
        p15_bonus_offer_id=(None if clear_bonus else snap.p15_bonus_offer_id),
        phase=(
            _fsm.PHASE_QUALIFY
            if snap.phase in (_fsm.PHASE_OFFER_OPEN, _fsm.PHASE_RECOVERY, _fsm.PHASE_DETOUR)
            else snap.phase
        ),
    )


async def load_fan_snapshot(
    account_id: str,
    fan_id: int,
    *,
    default_plan: _fsm.ScriptPlan | None = None,
    now: datetime | None = None,
) -> _fsm.FanSnapshot:
    """Strictly READ-ONLY load of `ScriptFanState`, synced against `CatalogProgress`
    and live `ContentOffer` + `Message.is_unsent` (never writes to DB during reads
    or `dry_run`!)."""
    aid, fid = str(account_id), int(fan_id)
    now_dt = now or datetime.utcnow()
    expiry_cutoff = now_dt - timedelta(hours=_OFFER_EXPIRY_HOURS)

    async with get_session() as s:
        row = await s.get(ScriptFanState, (aid, fid))
        if row is None:
            snap = _fsm.FanSnapshot(account_id=aid, fan_id=fid, revision=0)
        else:
            snap = row_to_snapshot(row)

        if snap.active_script_id is None and default_plan is not None:
            snap = replace(
                snap,
                active_script_id=default_plan.script_id,
                active_series_key=default_plan.series_key,
                active_script_version=default_plan.version,
            )

        if snap.active_script_id is not None:
            prog = await s.get(CatalogProgress, (aid, fid, int(snap.active_script_id)))
            if prog is not None and int(prog.position or 0) > snap.step_position:
                snap = replace(snap, step_position=int(prog.position))

        # Read-only view: treat closed, unsent, or unpaid >72h offers as no longer open
        # in the in-memory snapshot WITHOUT mutating DB rows (expiry belongs to reconcile).
        if snap.open_offer_id is not None:
            offer = await s.get(ContentOffer, int(snap.open_offer_id))
            hide_open = False
            if offer is None or offer.status != "open":
                hide_open = True
            else:
                msg = (
                    await s.get(Message, (aid, fid, int(offer.offer_message_id)))
                    if offer.offer_message_id else None
                )
                if msg is not None and msg.is_unsent is True:
                    hide_open = True
                elif (
                    (msg is None or msg.is_paid is not True)
                    and offer.offered_at is not None
                    and offer.offered_at < expiry_cutoff
                ):
                    hide_open = True
            if hide_open:
                snap = without_open_offer(snap)
    return snap


async def upsert_progress_in_session(
    s,
    account_id: str,
    fan_id: int,
    script_id: int,
    *,
    position: int,
    status: str = "active",
    now: datetime | None = None,
) -> None:
    """Strictly monotonic `CatalogProgress` upsert:
    - `position` NEVER rewinds backwards (`max(existing, position)`).
    - Once `status == "complete"`, it NEVER reverts back to `"active"`.
    """
    aid, fid, sid = str(account_id), int(fan_id), int(script_id)
    now_dt = now or datetime.utcnow()
    pos = max(1, int(position))
    existing = await s.get(CatalogProgress, (aid, fid, sid))
    if existing is None:
        s.add(CatalogProgress(
            account_id=aid,
            fan_id=fid,
            script_id=sid,
            position=pos,
            status=str(status),
            started_at=now_dt,
            updated_at=now_dt,
        ))
        return
    if pos > int(existing.position or 0):
        existing.position = pos
    if existing.status != "complete" and str(status) == "complete":
        existing.status = "complete"
    existing.updated_at = now_dt


async def cas_save_fan_snapshot_in_session(
    s,
    snap: _fsm.FanSnapshot,
    *,
    expected_revision: int,
    now: datetime | None = None,
) -> tuple[bool, int]:
    """Strict compare-and-swap on `ScriptFanState.revision`.
    Caller MUST check `ok`! Returns `(ok, new_revision)`."""
    aid, fid = str(snap.account_id), int(snap.fan_id)
    now_dt = now or datetime.utcnow()
    blob = _snapshot_to_json(snap)
    next_rev = int(expected_revision) + 1

    col_vals: dict[str, Any] = {
        "active_script_id": snap.active_script_id,
        "phase": snap.phase,
        "open_offer_id": snap.open_offer_id,
        "last_in_id": snap.last_in_id,
        "last_out_id": snap.last_out_id,
        "last_activity_at": snap.last_event_at or now_dt,
        "session_peak_cents": int(snap.session_peak_cents or 0),
        "budget_cents": snap.budget_cents,
        "budget_until": snap.budget_until,
        "state_json": blob,
        "revision": next_rev,
        "updated_at": now_dt,
    }
    if int(expected_revision) == 0:
        existing = await s.get(ScriptFanState, (aid, fid))
        if existing is None:
            stmt = (
                sqlite_insert(ScriptFanState)
                .values(account_id=aid, fan_id=fid, **col_vals)
                .on_conflict_do_nothing(index_elements=["account_id", "fan_id"])
            )
            res = await s.execute(stmt)
            if (res.rowcount or 0) > 0:
                return True, 1
            return False, 0
        # Existing revision=0 row (e.g. seeded or freshly initialized): CAS update WHERE revision == 0!
        res = await s.execute(
            update(ScriptFanState)
            .where(
                ScriptFanState.account_id == aid,
                ScriptFanState.fan_id == fid,
                ScriptFanState.revision == 0,
            )
            .values(**col_vals)
        )
        if (res.rowcount or 0) > 0:
            return True, 1
        return False, int(existing.revision or 0)

    res = await s.execute(
        update(ScriptFanState)
        .where(
            ScriptFanState.account_id == aid,
            ScriptFanState.fan_id == fid,
            ScriptFanState.revision == int(expected_revision),
        )
        .values(**col_vals)
    )
    if (res.rowcount or 0) > 0:
        return True, next_rev
    return False, int(expected_revision)


async def resume_fan_hold(account_id: str, fan_id: int) -> bool:
    """Explicit operator resume: clears `PHASE_HOLD_HUMAN` -> `PHASE_QUALIFY` under BEGIN IMMEDIATE."""
    aid, fid = str(account_id), int(fan_id)
    now = datetime.utcnow()
    async with get_session() as s:
        await _ppv_reconcile.begin_immediate(s)
        row = await s.get(ScriptFanState, (aid, fid))
        if row is None or row.phase != _fsm.PHASE_HOLD_HUMAN:
            return False
        snap = row_to_snapshot(row)
        ns = replace(
            snap,
            phase=_fsm.PHASE_QUALIFY,
            hold_at=None,
            hold_reason=None,
            last_out_was_pitch=False,
            exit_sent=False,
        )
        ok, _rev = await cas_save_fan_snapshot_in_session(
            s, ns, expected_revision=snap.revision, now=now
        )
        return ok


async def settle_p15_bonus_manually(
    account_id: str, fan_id: int, *, entry_msg_id: int | None = None
) -> tuple[bool, int | None, int]:
    """Operator escape hatch (`Corr N8`, `Struct N4`, `Corr MAJ-4`): mark ONE owed
    P15 bonus delivered manually. Pops ONLY `entry_msg_id` (or the head entry when
    omitted — never silently wiping multiple queued bonuses), and lifts `HOLD_HUMAN`
    ONLY when the hold was caused by a P15 bonus failure (`hold_reason` starting
    with `'p15_bonus'`), NEVER lifting a dispute or operator pause hold!"""
    aid, fid = str(account_id), int(fan_id)
    now = datetime.utcnow()
    async with get_session() as s:
        await _ppv_reconcile.begin_immediate(s)
        row = await s.get(ScriptFanState, (aid, fid))
        if row is None:
            return False, None, 0
        snap = row_to_snapshot(row)
        owed_all = snap.all_p15_owed_ids
        if not owed_all:
            return False, None, 0
        target = int(entry_msg_id) if entry_msg_id is not None else int(owed_all[0])
        if target not in owed_all:
            return False, owed_all[0], len(owed_all)
        popped, rem, next_head = _fsm.pop_p15_owed(snap, target, clear_bonus_when_empty=True)
        lift_p15_hold = bool(
            next_head is None
            and snap.phase == _fsm.PHASE_HOLD_HUMAN
            and str(snap.hold_reason or "").startswith("p15_bonus")
        )
        ns = replace(
            popped,
            phase=(_fsm.PHASE_QUALIFY if lift_p15_hold else snap.phase),
            hold_at=(None if lift_p15_hold else snap.hold_at),
            hold_reason=(None if lift_p15_hold else snap.hold_reason),
            last_event_at=now,
        )
        ok, _rev = await cas_save_fan_snapshot_in_session(
            s, ns, expected_revision=snap.revision, now=now
        )
        return ok, next_head, len(rem)
