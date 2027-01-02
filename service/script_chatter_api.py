"""Owner-gated Admin API for the sibling `script_chatter` engine.

All routes live under `/admin/script-chatter/*` (owner-only; blocked for chatter
sessions in `service/chatters.py` `_CHATTER_BLOCKED_ADMIN_PREFIXES`):

  GET  /admin/script-chatter/config?account_id=          Config + owner state + 30d/60d CB monitor
  PUT  /admin/script-chatter/config                      Validate + save `script_chatter_config_json`
  POST /admin/script-chatter/owner                       Atomic `reply_owner` transition (`legacy|split|script|draining|off`)
  GET  /admin/script-chatter/sequences?account_id=       List immutable script revisions (excludes `__detour__`)
  GET  /admin/script-chatter/sequences/draft?account_id= Unpublished script drafted from the vault (zero DB writes)
  POST /admin/script-chatter/sequences/publish           Publish new immutable `(series_key, version)` revision
  POST /admin/script-chatter/sequences/rebuild           Replace the vault script and its Act 2 from a fresh vault read
  POST /admin/script-chatter/sequences/{script_id}/archive Archive revision (never deletes)
  POST /admin/script-chatter/simulate                    Deterministic fixture simulator (zero LLM, zero DB writes)
  GET  /admin/script-chatter/monitor?account_id=         Active fans, 30d/60d CB monitor, decision journal
  POST /admin/script-chatter/fans/{fan_id}/pause         Place fan on `HOLD_HUMAN` (+ optional cooldown hours)
  POST /admin/script-chatter/fans/{fan_id}/resume        Resume fan from `HOLD_HUMAN` and clear pause timer
"""
from __future__ import annotations

import json
import logging
import math
from dataclasses import replace
from datetime import datetime, timedelta
from typing import Any

from fastapi import APIRouter, Body, HTTPException, Query
from sqlalchemy import func as sa_func, select
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

import _ppv_reconcile
import accounts as account_registry
from auth import assert_account_owned
from automation_rules_api import ensure_kind_rule
from db.engine import get_session
from db.models import (
    AccountAiConfig,
    AutomationRule,
    ContentOffer,
    Fan,
    ScriptDecisionJournal,
    ScriptFanState,
)
from automations import (
    _effect_reservations as _er,
    _reply_owner,
    _script_autobuild as _autobuild,
    _script_catalog as _cat,
    _script_fsm as _fsm,
    _script_jev as _sjev,
    _script_money as _smoney,
    _script_monitor as _mon,
    _script_reconcile as _rec,
    _script_writer as _writer,
    upsell,
)

log = logging.getLogger("of-relay.script_chatter_api")

router = APIRouter(prefix="/admin/script-chatter", tags=["script_chatter"])

_CUSTOM_CAPTIONS_NOTICE = (
    'Default shipped copy never includes "OnlyFans™ Will Automatically Delete This" '
    'or "[1 in 100 Chance]". If you want custom urgency or game lines, set them '
    "explicitly under Custom captions → Urgency / Game."
)


def _require_int(val: Any, name: str, lo: int, hi: int) -> int:
    if isinstance(val, bool):
        raise HTTPException(status_code=422, detail=f"{name} must be an integer")
    try:
        iv = int(val)
    except (TypeError, ValueError):
        raise HTTPException(status_code=422, detail=f"{name} must be an integer")
    if iv < lo or iv > hi:
        raise HTTPException(status_code=422, detail=f"{name} must be between {lo} and {hi}")
    return iv


def _require_strict_int(val: Any, name: str, lo: int, hi: int) -> int:
    if not isinstance(val, int):
        raise HTTPException(status_code=422, detail=f"{name} must be an integer")
    return _require_int(val, name, lo, hi)


def _require_float(val: Any, name: str, lo: float, hi: float) -> float:
    if isinstance(val, bool):
        raise HTTPException(status_code=422, detail=f"{name} must be a number")
    try:
        fv = float(val)
    except (TypeError, ValueError):
        raise HTTPException(status_code=422, detail=f"{name} must be a number")
    if not math.isfinite(fv) or fv < lo or fv > hi:
        raise HTTPException(status_code=422, detail=f"{name} must be a finite number between {lo} and {hi}")
    return fv


def _require_bool(val: Any, name: str) -> bool:
    if not isinstance(val, bool):
        raise HTTPException(status_code=422, detail=f"{name} must be a boolean")
    return val


def _serialize_plan(plan: _fsm.ScriptPlan) -> dict[str, Any]:
    return {
        "script_id": int(plan.script_id),
        "series_key": plan.series_key,
        "version": int(plan.version),
        "name": plan.name,
        "step_ratio_max": float(plan.step_ratio_max),
        "session_reset_hours": float(plan.session_reset_hours),
        "act_next_series_key": plan.act_next_series_key,
        "p1_delay_min_s": int(plan.p1_delay_min_s),
        "p1_delay_max_s": int(plan.p1_delay_max_s),
        "silent_fire_enabled": plan.silent_fire_enabled,
        "outreach_entry": plan.outreach_entry,
        "steps": [
            {
                "step_key": st.step_key,
                "position": int(st.position),
                "item_id": int(st.item_id),
                "label": st.label,
                "media_ids": list(st.media_ids),
                "preview_ids": list(st.preview_ids),
                "price_cents": int(st.price_cents),
                "min_price_cents": int(st.min_price_cents),
                "max_price_cents": int(st.max_price_cents),
                "is_free_teaser": bool(st.is_free_teaser),
                "is_game_entry": bool(st.is_game_entry),
                "duration_sec": int(st.duration_sec),
                "description_for_ai": st.description_for_ai,
                "kind": st.kind,
                "allowed_override": bool(st.allowed_override),
                "pitch_variants": list(st.pitch_variants),
                "pitch_source": st.pitch_source,
                "silent_fire": st.silent_fire,
                "shortcut_entry": st.shortcut_entry,
                "is_finale": st.is_finale,
                "access_code": st.access_code,
            }
            for st in plan.steps
        ],
    }


async def _validate_and_normalize_config(
    account_id: str, raw: dict[str, Any]
) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise HTTPException(status_code=422, detail="config must be an object")
    merged = _cat.merge_script_config(raw)

    active_series = merged.get("active_series_key")
    if active_series is not None:
        active_series = str(active_series).strip() or None
        if active_series == _mon.DETOUR_SERIES_KEY:
            raise HTTPException(status_code=422, detail="active_series_key cannot be '__detour__'")

    price_min = min(
        _require_int(merged["price_min_cents"], "price_min_cents", 300, 100_000), upsell.OF_PRICE_MAX_CENTS)
    price_max = min(
        _require_int(merged["price_max_cents"], "price_max_cents", 300, 200_000), upsell.OF_PRICE_MAX_CENTS)
    if price_min > price_max:
        raise HTTPException(status_code=422, detail="price_min_cents cannot exceed price_max_cents")

    p1_min = _require_int(merged["p1_delay_min_s"], "p1_delay_min_s", 5, 600)
    p1_max = _require_int(merged["p1_delay_max_s"], "p1_delay_max_s", 5, 600)
    if p1_min > p1_max:
        raise HTTPException(status_code=422, detail="p1_delay_min_s cannot exceed p1_delay_max_s")

    auto_unsend_min = _require_int(merged["auto_unsend_minutes"], "auto_unsend_minutes", 0, 1440)

    raw_folder = merged.get("p15_bonus_folder_id")
    bonus_folder_id = None
    if raw_folder is not None and raw_folder != "":
        bonus_folder_id = _require_int(raw_folder, "p15_bonus_folder_id", 1, 2_000_000_000)

    # Preserve distinction: `pilot_allowlist: None` => hash-split cohort at `split_ratio`;
    # `pilot_allowlist: [...]` => explicit pilot allowlist (empty list = 0 pilot fans).
    raw_allow = merged.get("pilot_allowlist")
    if raw_allow is None:
        pilot_allowlist: list[int] | None = None
    elif isinstance(raw_allow, list):
        seen_p: set[int] = set()
        pilot_allowlist = []
        for x in raw_allow[:500]:
            fid_i = _require_int(x, "pilot_allowlist item", 1, 9_000_000_000_000_000)
            if fid_i not in seen_p:
                seen_p.add(fid_i)
                pilot_allowlist.append(fid_i)
    else:
        raise HTTPException(status_code=422, detail="pilot_allowlist must be null or a list of fan IDs")

    split_ratio = _require_float(
        merged.get("split_ratio", 0.5), "split_ratio", 0.0, 1.0
    )
    exp_id = str(merged.get("experiment_id") or "default").strip()
    if not exp_id or len(exp_id) > 64:
        raise HTTPException(status_code=422, detail="experiment_id must be 1..64 characters")

    raw_caps = merged.get("custom_captions") or {}
    if not isinstance(raw_caps, dict):
        raise HTTPException(status_code=422, detail="custom_captions must be an object")
    clean_caps: dict[str, str] = {}
    for slot in ("urgency", "game"):
        raw_caption = str(raw_caps.get(slot) or "").strip()
        ok_c, why_c, cleaned_c = _writer.validate_custom_caption(slot, raw_caption)
        if not ok_c:
            raise HTTPException(
                status_code=422,
                detail=f"custom_captions.{slot} rejected: {why_c}",
            )
        clean_caps[slot] = cleaned_c

    if merged["outreach_mode"] != "hook_plus_step1":
        raise HTTPException(status_code=422, detail="outreach_mode must be 'hook_plus_step1'")

    aggressive_on = _require_bool(merged["aggressive_sales_flag"], "aggressive_sales_flag")
    # Explicit owner re-enable clears any persisted CB auto-pause stamp; otherwise preserve it
    paused_at = None if aggressive_on else merged.get("aggressive_auto_paused_at")
    pause_reason = None if aggressive_on else merged.get("aggressive_auto_pause_reason")

    return {
        "enabled": _require_bool(merged["enabled"], "enabled"),
        "active_series_key": active_series,
        "max_replies_per_tick": _require_int(merged["max_replies_per_tick"], "max_replies_per_tick", 1, 50),
        "price_min_cents": price_min,
        "price_max_cents": price_max,
        "step_ratio_max": _require_float(merged["step_ratio_max"], "step_ratio_max", 1.0, 5.0),
        "session_reset_hours": _require_float(merged["session_reset_hours"], "session_reset_hours", 0.5, 72.0),
        "p1_delay_min_s": p1_min,
        "p1_delay_max_s": p1_max,
        "p14_detour_enabled": _require_bool(merged["p14_detour_enabled"], "p14_detour_enabled"),
        "p14_detour_default_price_cents": _require_int(
            merged["p14_detour_default_price_cents"], "p14_detour_default_price_cents", 300, 200_000
        ),
        "p14_timeout_s": _require_float(merged["p14_timeout_s"], "p14_timeout_s", 2.0, 30.0),
        "p15_game_enabled": _require_bool(merged["p15_game_enabled"], "p15_game_enabled"),
        "p15_entry_price_cents": _require_int(
            merged["p15_entry_price_cents"], "p15_entry_price_cents", 300, 200_000
        ),
        "p15_invite_delay_s": _require_int(merged["p15_invite_delay_s"], "p15_invite_delay_s", 30, 3600),
        "p15_bonus_folder_id": bonus_folder_id,
        "aggressive_sales_flag": aggressive_on,
        "auto_unsend_minutes": auto_unsend_min,
        "auto_destroy_joke_enabled": _require_bool(
            merged["auto_destroy_joke_enabled"], "auto_destroy_joke_enabled"
        ),
        "cb_alert_rate": _require_float(merged["cb_alert_rate"], "cb_alert_rate", 0.001, 0.5),
        "cb_min_gross_cents": _require_int(merged["cb_min_gross_cents"], "cb_min_gross_cents", 0, 10_000_000),
        "cb_auto_pause_aggressive": _require_bool(
            merged["cb_auto_pause_aggressive"], "cb_auto_pause_aggressive"
        ),
        "aggressive_auto_paused_at": paused_at,
        "aggressive_auto_pause_reason": pause_reason,
        "post_ppv_hype_pct": _require_strict_int(merged["post_ppv_hype_pct"], "post_ppv_hype_pct", 0, 100),
        "bailout_enabled": _require_bool(merged["bailout_enabled"], "bailout_enabled"),
        "bailout_after_stalls": _require_strict_int(merged["bailout_after_stalls"], "bailout_after_stalls", 1, 20),
        "shortcut_enabled": _require_bool(merged["shortcut_enabled"], "shortcut_enabled"),
        "shortcut_max_cents": _require_strict_int(merged["shortcut_max_cents"], "shortcut_max_cents", 300, 200_000),
        "finale_skip_enabled": _require_bool(merged["finale_skip_enabled"], "finale_skip_enabled"),
        "silent_fire_enabled": _require_bool(merged["silent_fire_enabled"], "silent_fire_enabled"),
        "silent_fire_holdout_pct": _require_strict_int(
            merged["silent_fire_holdout_pct"], "silent_fire_holdout_pct", 0, 100
        ),
        "silent_fire_max_chain": _require_strict_int(merged["silent_fire_max_chain"], "silent_fire_max_chain", 0, 10),
        "outreach_enabled": _require_bool(merged["outreach_enabled"], "outreach_enabled"),
        "outreach_mode": merged["outreach_mode"],
        "outreach_max_per_day": _require_strict_int(merged["outreach_max_per_day"], "outreach_max_per_day", 0, 500),
        "outreach_cooldown_days": _require_strict_int(
            merged["outreach_cooldown_days"], "outreach_cooldown_days", 0, 365
        ),
        "outreach_cold_hours": _require_strict_int(merged["outreach_cold_hours"], "outreach_cold_hours", 1, 8760),
        "outreach_max_price_cents": _require_strict_int(
            merged["outreach_max_price_cents"], "outreach_max_price_cents", 300, 200_000
        ),
        "pilot_allowlist": pilot_allowlist,
        "split_ratio": split_ratio,
        "experiment_id": exp_id,
        "custom_captions": clean_caps,
    }


@router.get("/config")
async def get_script_chatter_config(account_id: str = Query(...)) -> dict[str, Any]:
    aid = str(account_id)
    assert_account_owned(aid)
    cfg = await _cat.load_script_config(aid)
    owner_st = await _reply_owner.load_owner_state(aid, fresh=True)
    cb_mon = await _mon.compute_chargeback_monitor(aid, cfg=cfg)
    async with get_session() as s:
        rule_on = bool((await s.execute(
            select(AutomationRule.id).where(
                AutomationRule.account_id == aid,
                AutomationRule.kind == _rec.ENGINE_KIND,
                AutomationRule.is_enabled.is_(True),
            ).limit(1)
        )).first())
    return {
        "account_id": aid,
        "config": cfg,
        "defaults": _cat.DEFAULT_SCRIPT_CONFIG,
        "reply_owner": owner_st.mode or "legacy",
        "effective_owner": owner_st.mode or "legacy",
        "reply_epoch": int(owner_st.epoch),
        "rule_enabled": rule_on,
        "cb_monitor": cb_mon,
        "auto_script": await _autobuild.auto_script_status(aid),
        "custom_captions_notice": _CUSTOM_CAPTIONS_NOTICE,
    }


@router.put("/config")
async def put_script_chatter_config(body: dict[str, Any] = Body(...)) -> dict[str, Any]:
    if not isinstance(body, dict):
        raise HTTPException(status_code=422, detail="request body must be an object")
    aid = str(body.get("account_id") or "").strip()
    if not aid:
        raise HTTPException(status_code=422, detail="account_id is required")
    assert_account_owned(aid)
    if "config" in body:
        if not isinstance(body["config"], dict):
            raise HTTPException(status_code=422, detail="config must be an object")
        raw_cfg = body["config"]
    else:
        raw_cfg = {k: v for k, v in body.items() if k != "account_id"}
    raw_cfg_ack = bool(body.get("acknowledge_cb_pause")) or bool(raw_cfg.get("acknowledge_cb_pause"))
    now = datetime.utcnow()

    async with get_session() as s:
        await _ppv_reconcile.begin_immediate(s)
        row = await s.get(AccountAiConfig, aid)
        # Preserve internal `_parked_*` keys written by `_reply_owner`!
        existing_blob: dict[str, Any] = {}
        if row is not None and row.script_chatter_config_json:
            try:
                parsed = json.loads(row.script_chatter_config_json)
                if isinstance(parsed, dict):
                    existing_blob = parsed
            except (TypeError, ValueError):
                existing_blob = {}
        # Only the keys the client sent change, so a stale tab cannot revert the rest.
        merged_cfg = {**existing_blob, **raw_cfg}
        old_caps, new_caps = existing_blob.get("custom_captions"), raw_cfg.get("custom_captions")
        if isinstance(old_caps, dict) and isinstance(new_caps, dict):
            merged_cfg["custom_captions"] = {**old_caps, **new_caps}
        clean_cfg = await _validate_and_normalize_config(aid, merged_cfg)
        # Struct N5/N6 + Corr Minor 6: NEVER let a stale client draft silently undo or
        # erase a persisted CB auto-pause! Clearing an active pause requires EXPLICIT
        # `acknowledge_cb_pause=True` (never matching timestamps, and never letting an
        # unacknowledged save with `aggressive_sales_flag=False` wipe the pause stamp).
        stored_pause_at = existing_blob.get("aggressive_auto_paused_at")
        stored_pause_reason = existing_blob.get("aggressive_auto_pause_reason")
        if stored_pause_at and not raw_cfg_ack:
            clean_cfg["aggressive_sales_flag"] = False
            clean_cfg["aggressive_auto_paused_at"] = stored_pause_at
            clean_cfg["aggressive_auto_pause_reason"] = stored_pause_reason
        elif stored_pause_at and raw_cfg_ack:
            clean_cfg["aggressive_auto_paused_at"] = None
            clean_cfg["aggressive_auto_pause_reason"] = None
        to_store = {
            **{k: v for k, v in existing_blob.items() if str(k).startswith("_")},
            **clean_cfg,
        }
        cur_owner = _reply_owner.norm_reply_owner(row.reply_owner) if row is not None else None
        await s.execute(
            sqlite_insert(AccountAiConfig)
            .values(
                account_id=aid,
                utc_offset=0,
                script_chatter_config_json=json.dumps(to_store),
                updated_at=now,
            )
            .on_conflict_do_update(
                index_elements=["account_id"],
                set_={
                    "script_chatter_config_json": json.dumps(to_store),
                    "updated_at": now,
                },
            )
        )
        # Keep the automation rule aligned inside the SAME transaction when owned by script/split.
        should_enable_rule = bool(clean_cfg["enabled"]) and cur_owner in ("script", "split")
        rule_action = await ensure_kind_rule(
            s, aid, _rec.ENGINE_KIND, enable=should_enable_rule, every_seconds=60
        )

    build_error = await _autobuild.ensure_auto_script(aid, fresh=True) if clean_cfg["enabled"] else None
    out = await get_script_chatter_config(account_id=aid)
    if build_error:
        out["auto_script"] = await _autobuild.auto_script_status(aid, build_error=build_error)
    out["rule_action"] = rule_action
    return out


@router.post("/owner")
async def switch_script_chatter_owner(body: dict[str, Any] = Body(...)) -> dict[str, Any]:
    if not isinstance(body, dict):
        raise HTTPException(status_code=422, detail="request body must be an object")
    aid = str(body.get("account_id") or "").strip()
    if not aid:
        raise HTTPException(status_code=422, detail="account_id is required")
    assert_account_owned(aid)

    if "target_owner" not in body:
        raise HTTPException(status_code=422, detail="target_owner is required (legacy|split|script|draining|off)")
    raw_target = body.get("target_owner")
    if raw_target is None:
        target: str | None = None
    elif isinstance(raw_target, str):
        target_str = raw_target.strip().lower()
        if target_str in ("legacy", "null"):
            target = None
        elif target_str in ("split", "script", "draining", "off"):
            target = target_str
        else:
            raise HTTPException(
                status_code=422,
                detail=f"Invalid target_owner {raw_target!r}; expected legacy|split|script|draining|off",
            )
    else:
        raise HTTPException(status_code=422, detail="target_owner must be a string or null")
    if target is not None and account_registry.get_platform(aid) == "fansly":
        raise HTTPException(
            status_code=409,
            detail="The script bot only works on OnlyFans accounts. This is a Fansly account, "
                   "so it stays on the normal AI chatter.",
        )

    config_patch: dict[str, Any] = {
        "enabled": target in ("script", "split"),
    }
    if "pilot_allowlist" in body:
        raw_allow = body["pilot_allowlist"]
        if raw_allow is None:
            config_patch["pilot_allowlist"] = None
        elif isinstance(raw_allow, list):
            allow_ids = sorted({
                _require_int(x, "pilot_allowlist item", 1, 9_000_000_000_000_000)
                for x in raw_allow[:500]
            })
            config_patch["pilot_allowlist"] = allow_ids
        else:
            raise HTTPException(status_code=422, detail="pilot_allowlist must be null or a list of fan IDs")
    if "split_ratio" in body and body["split_ratio"] is not None:
        config_patch["split_ratio"] = _require_float(body["split_ratio"], "split_ratio", 0.0, 1.0)
    if "experiment_id" in body and body["experiment_id"] is not None:
        exp_s = str(body["experiment_id"]).strip()
        if not exp_s or len(exp_s) > 64:
            raise HTTPException(status_code=422, detail="experiment_id must be 1..64 characters")
        config_patch["experiment_id"] = exp_s

    raw_force = body.get("force", False)
    force = _require_bool(raw_force, "force")
    try:
        res = await _reply_owner.switch_reply_owner(
            aid,
            target,
            config_patch=config_patch,
            sync_rules=True,
            wait_inflight_s=2.0,
            allow_open_script_rollback=force,
        )
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc))
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc))

    build_error = await _autobuild.ensure_auto_script(aid, fresh=True) if config_patch["enabled"] else None
    owner_st = await _reply_owner.load_owner_state(aid, fresh=True)
    return {
        **res,
        "reply_owner": owner_st.mode or "legacy",
        "effective_owner": owner_st.mode or "legacy",
        "auto_script": await _autobuild.auto_script_status(aid, build_error=build_error),
    }


@router.get("/sequences")
async def list_script_sequences(
    account_id: str = Query(...),
    include_archived: bool = Query(False),
) -> dict[str, Any]:
    aid = str(account_id)
    assert_account_owned(aid)
    revs = await _cat.list_revisions(aid, include_archived=include_archived)
    return {"account_id": aid, "sequences": revs}


@router.get("/sequences/draft")
async def draft_script_sequence(account_id: str = Query(...)) -> dict[str, Any]:
    aid = str(account_id)
    assert_account_owned(aid)
    try:
        draft = await _autobuild.draft_auto_script(aid, fresh=True)
    except Exception as exc:
        log.warning("script_draft_failed account=%s", aid, exc_info=True)
        return {"account_id": aid, "status": "error", "reason": _autobuild._reason(exc)}
    return {"account_id": aid, **draft}


@router.post("/sequences/publish")
async def publish_script_sequence(body: dict[str, Any] = Body(...)) -> dict[str, Any]:
    if not isinstance(body, dict):
        raise HTTPException(status_code=422, detail="request body must be an object")
    aid = str(body.get("account_id") or "").strip()
    if not aid:
        raise HTTPException(status_code=422, detail="account_id is required")
    assert_account_owned(aid)

    series_key = str(body.get("series_key") or "").strip()
    name = str(body.get("name") or series_key).strip()
    steps = body.get("steps")
    if not series_key:
        raise HTTPException(status_code=422, detail="series_key is required")
    if not isinstance(steps, list) or not steps:
        raise HTTPException(status_code=422, detail="steps must be a non-empty list")

    # Inherit account config defaults when the publish payload omits policy knobs so
    # saved Script Chatter settings govern newly published revisions cleanly!
    acct_cfg = await _cat.load_script_config(aid)
    step_ratio = _require_float(
        body["step_ratio_max"] if body.get("step_ratio_max") is not None else acct_cfg.get("step_ratio_max", 1.40),
        "step_ratio_max", 1.0, 5.0,
    )
    reset_h = _require_float(
        body["session_reset_hours"] if body.get("session_reset_hours") is not None else acct_cfg.get("session_reset_hours", 4.0),
        "session_reset_hours", 0.5, 72.0,
    )
    p1_min = _require_int(
        body["p1_delay_min_s"] if body.get("p1_delay_min_s") is not None else acct_cfg.get("p1_delay_min_s", 30),
        "p1_delay_min_s", 5, 600,
    )
    p1_max = _require_int(
        body["p1_delay_max_s"] if body.get("p1_delay_max_s") is not None else acct_cfg.get("p1_delay_max_s", 90),
        "p1_delay_max_s", 5, 600,
    )
    if p1_min > p1_max:
        raise HTTPException(status_code=422, detail="p1_delay_min_s cannot exceed p1_delay_max_s")
    set_active = _require_bool(body.get("set_active", False), "set_active")

    # Pre-generate validated pitch_variants for steps that didn't supply custom ones
    # and default game-entry step prices from `p15_entry_price_cents` when omitted!
    prepared_steps: list[dict[str, Any]] = []
    for s_idx, raw_st in enumerate(steps):
        if not isinstance(raw_st, dict):
            raise HTTPException(status_code=422, detail="every step must be an object")
        st_copy = dict(raw_st)
        if st_copy.get("is_game_entry") and not st_copy.get("price_cents"):
            st_copy["price_cents"] = int(acct_cfg.get("p15_entry_price_cents") or 3500)
        # Pitches sent back with the "default" they were listed or drafted with stay the bot's.
        st_copy["pitch_source"] = (st_copy.get("pitch_source") or "owner") if st_copy.get("pitch_variants") else "default"
        if st_copy["pitch_source"] == "owner" and isinstance(st_copy.get("pitch_variants"), (list, tuple)):
            cleaned_pitches: list[str] = []
            for p_idx, raw_pv_item in enumerate(st_copy["pitch_variants"][:6]):
                raw_pv = str(raw_pv_item or "").strip()
                if not raw_pv:
                    continue
                ok_pv, why_pv, clean_pv = _writer.validate_owner_pitch(raw_pv)
                if not ok_pv:
                    raise HTTPException(
                        status_code=422,
                        detail=f"steps[{s_idx}].pitch_variants[{p_idx}] rejected: {why_pv}",
                    )
                cleaned_pitches.append(clean_pv)
            st_copy["pitch_variants"] = cleaned_pitches
            if not cleaned_pitches:
                st_copy["pitch_source"] = "default"
        if not st_copy.get("pitch_variants") and not st_copy.get("is_free_teaser"):
            try:
                mids = _cat._parse_media_ids(st_copy.get("media_ids"), "media_ids")
                previews = _cat._parse_media_ids(st_copy.get("preview_ids"), "preview_ids")
                raw_px = st_copy.get("price_cents")
                if isinstance(raw_px, bool):
                    raise ValueError("price_cents must be an integer")
                probe_px = int(raw_px or 0)
            except (TypeError, ValueError) as exc:
                raise HTTPException(status_code=422, detail=f"invalid step field: {exc}") from exc
            if mids:
                probe = _fsm.StepSpec(
                    step_key=str(st_copy.get("step_key") or "step"),
                    position=1,
                    item_id=0,
                    label=str(st_copy.get("label") or "this one"),
                    media_ids=tuple(mids),
                    preview_ids=tuple(previews),
                    price_cents=probe_px,
                    is_game_entry=bool(st_copy.get("is_game_entry", False)),
                    description_for_ai=str(st_copy.get("description_for_ai") or ""),
                )
                mf = await _writer.build_grounded_media_facts(aid, probe, typed=True)
                st_copy["pitch_variants"] = _writer.build_default_pitch_variants(
                    probe.label,
                    mf,
                    is_game_entry=probe.is_game_entry,
                )
        prepared_steps.append(st_copy)

    try:
        plan = await _cat.publish_script_revision(
            aid,
            series_key=series_key,
            name=name,
            steps=prepared_steps,
            step_ratio_max=step_ratio,
            session_reset_hours=reset_h,
            act_next_series_key=body.get("act_next_series_key"),
            p1_delay_min_s=p1_min,
            p1_delay_max_s=p1_max,
            set_active=set_active,
            silent_fire_enabled=body.get("silent_fire_enabled"),
            outreach_entry=body.get("outreach_entry"),
        )
    except (ValueError, TypeError) as exc:
        raise HTTPException(status_code=422, detail=str(exc))

    gone = await _cat.gone_media_ids(aid, (m for st in plan.steps for m in st.media_ids))
    return {
        "account_id": aid,
        "sequence": _serialize_plan(plan),
        "gone_media": [
            {"step_key": st.step_key, "media_ids": [m for m in st.media_ids if m in gone]}
            for st in plan.steps if gone.intersection(st.media_ids)
        ],
    }


@router.post("/sequences/rebuild")
async def rebuild_script_sequences(body: dict[str, Any] = Body(...)) -> dict[str, Any]:
    aid = str(body.get("account_id") or "").strip()
    if not aid:
        raise HTTPException(status_code=422, detail="account_id is required")
    assert_account_owned(aid)
    try:
        draft, plans = await _autobuild.rebuild_auto_script(aid)
    except Exception as exc:
        log.warning("script_rebuild_failed account=%s", aid, exc_info=True)
        return {"account_id": aid, "status": "error", "reason": _autobuild._reason(exc), "sequences": []}
    if not plans:
        counts = {k: draft[k] for k in ("status", "have", "need", "undescribed", "denied")}
        return {"account_id": aid, **counts, "sequences": []}
    return {
        "account_id": aid,
        "status": "published",
        "sequences": [
            {**_serialize_plan(p), "status": "published", **{k: a[k] for k in ("flattened", "flattened_rung")}}
            for p, a in zip(plans, draft["acts"], strict=True)
        ],
    }


@router.post("/sequences/{script_id}/archive")
async def archive_script_sequence(
    script_id: int,
    body: dict[str, Any] = Body(default_factory=dict),
    account_id: str | None = Query(None),
) -> dict[str, Any]:
    aid = str(body.get("account_id") or account_id or "").strip()
    if not aid:
        raise HTTPException(status_code=422, detail="account_id is required")
    assert_account_owned(aid)
    ok = await _cat.archive_revision(aid, int(script_id))
    if not ok:
        raise HTTPException(status_code=404, detail="Sequence revision not found")
    return {"account_id": aid, "script_id": int(script_id), "status": "archived"}


_VALID_SIM_MONEY_LABELS: frozenset[str] = frozenset(_smoney._CHOICES) | {"not_spendable"}


def _normalize_sim_money_labels(raw: Any) -> dict[int, str] | None:
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise HTTPException(
            status_code=422, detail="jev_scores.money_labels must be an object or null"
        )
    out: dict[int, str] = {}
    for raw_k, raw_v in raw.items():
        if isinstance(raw_k, bool):
            raise HTTPException(status_code=422, detail="money_labels keys must be positive integer cents")
        if isinstance(raw_k, int):
            cents = raw_k
        elif isinstance(raw_k, str):
            stripped = raw_k.strip()
            if not stripped or not stripped.isascii() or not stripped.isdigit():
                raise HTTPException(
                    status_code=422, detail="money_labels keys must be positive integer cents"
                )
            cents = int(stripped)
        else:
            raise HTTPException(status_code=422, detail="money_labels keys must be positive integer cents")
        if cents <= 0:
            raise HTTPException(status_code=422, detail="money_labels keys must be positive integer cents")
        if not isinstance(raw_v, str):
            raise HTTPException(status_code=422, detail="money_labels values must be known choice strings")
        lbl = raw_v.strip().lower()
        if lbl not in _VALID_SIM_MONEY_LABELS:
            raise HTTPException(status_code=422, detail=f"unknown money_labels choice: {lbl!r}")
        if cents in out and out[cents] != lbl:
            raise HTTPException(status_code=422, detail="conflicting money_labels for same cents")
        out[cents] = lbl
    return out


@router.post("/simulate")
async def simulate_script_turn(body: dict[str, Any] = Body(...)) -> dict[str, Any]:
    """Deterministic fixture simulator: runs pure `_script_fsm.transition` +
    offline (`use_llm=False`) grounded writer. Zero live LLM calls, zero DB writes."""
    aid = str(body.get("account_id") or "").strip()
    if not aid:
        raise HTTPException(status_code=422, detail="account_id is required")
    assert_account_owned(aid)

    fan_text = str(body.get("fan_text") or "").strip()
    if not fan_text:
        raise HTTPException(status_code=422, detail="fan_text is required")

    cfg = await _cat.load_script_config(aid)
    cb_mon = await _mon.compute_chargeback_monitor(aid, cfg=cfg)
    series_key = str(body.get("series_key") or cfg.get("active_series_key") or "").strip() or None
    plan = await _cat.load_published_revision(aid, series_key)
    pivot_plan = (
        await _cat.load_published_revision(aid, plan.act_next_series_key)
        if (plan and plan.act_next_series_key) else None
    )

    now = datetime.utcnow()
    phase = str(body.get("phase") or _fsm.PHASE_QUALIFY).strip().upper()
    if phase not in (
        _fsm.PHASE_QUALIFY, _fsm.PHASE_OFFER_OPEN, _fsm.PHASE_RECOVERY,
        _fsm.PHASE_POST_BUY, _fsm.PHASE_HOLD_HUMAN, _fsm.PHASE_CLOSED, _fsm.PHASE_DETOUR,
    ):
        raise HTTPException(status_code=422, detail=f"Invalid phase {phase!r}")

    step_pos = _require_int(body.get("step_position", 1), "step_position", 1, 500)
    open_step_key = str(body.get("open_offer_step_key") or "").strip() or None
    open_price_c = _require_int(body.get("open_offer_price_cents", 0), "open_offer_price_cents", 0, 200_000)
    open_offer_id = 999999 if (open_step_key and open_price_c > 0) else None
    raw_bud = body.get("budget_cents")
    budget_c = _require_int(raw_bud, "budget_cents", 1, 200_000) if raw_bud not in (None, "") else None
    session_peak_c = _require_int(body.get("session_peak_cents", 0), "session_peak_cents", 0, 1_000_000)
    last_paid_c = _require_int(body.get("last_paid_cents", 0), "last_paid_cents", 0, 1_000_000)
    p15_invite_open = _require_bool(body.get("p15_invite_open", False), "p15_invite_open")
    p15_has_bonus = _require_bool(body.get("p15_has_bonus_stock", True), "p15_has_bonus_stock")
    jev_unavailable = _require_bool(body.get("jev_unavailable", False), "jev_unavailable")
    stall_count = _require_int(body.get("stall_count", 0), "stall_count", 0, 1000)
    open_offer_age_s = _require_int(body.get("open_offer_age_s", 120), "open_offer_age_s", 0, 1_000_000)

    snap = _fsm.FanSnapshot(
        account_id=aid,
        fan_id=0,
        active_script_id=(plan.script_id if plan else None),
        active_series_key=(plan.series_key if plan else None),
        active_script_version=(plan.version if plan else 0),
        phase=phase,
        step_position=step_pos,
        open_offer_id=open_offer_id,
        open_offer_msg_id=(999999 if open_offer_id else None),
        open_offer_step_key=open_step_key,
        open_offer_price_cents=open_price_c,
        stall_count=stall_count,
        stall_offer_id=open_offer_id,
        last_out_was_pitch=bool(body.get("last_out_was_pitch", phase == _fsm.PHASE_QUALIFY)),
        budget_cents=budget_c,
        budget_until=(now + timedelta(hours=float(plan.session_reset_hours if plan else 4.0))) if budget_c else None,
        session_peak_cents=session_peak_c,
        last_paid_cents=last_paid_c,
        p15_invite_open=p15_invite_open,
        last_event_at=now - timedelta(minutes=2),
    )

    p15_entry_step = None
    if plan is not None:
        for st in plan.steps:
            if st.is_game_entry:
                p15_entry_step = st
                break

    detour_step = None
    detour_subject = str(body.get("detour_subject") or "").strip() or None
    detour_clarify = str(body.get("detour_clarify_reason") or "").strip() or None
    if detour_subject and not detour_clarify and open_offer_id is None:
        detour_step = _fsm.StepSpec(
            step_key="sim_detour",
            position=1,
            item_id=0,
            label=f"Detour: {detour_subject}",
            media_ids=(888888,),
            price_cents=_cat.detour_default_price_cents(cfg),
            kind="video",
            is_authored_fixed_price=False,
        )

    _kinds, facts_by_key, unavailable_keys = await _autobuild.load_plan_media_facts(aid, [plan, pivot_plan])
    async with get_session() as s:
        ai_row = await s.get(AccountAiConfig, aid)
        acct_cap = _cat.account_cap_cents(ai_row.ai_chatter_config_json if ai_row else None)
    facts = _fsm.TurnFacts(
        active_plan=plan,
        pivot_plan=pivot_plan,
        unavailable_step_keys=unavailable_keys,
        price_min_cents=_cat.account_price_min_cents(cfg),
        price_max_cents=_cat.account_price_max_cents(cfg),
        account_cap_cents=acct_cap,
        detour_step=detour_step,
        detour_clarify_reason=detour_clarify,
        detour_subject=detour_subject,
        p15_game_enabled=bool(cfg.get("p15_game_enabled", False)),
        p15_entry_step=p15_entry_step,
        p15_reserved_bonus_media_id=(777777 if p15_has_bonus else None),
        p15_fresh_bonus_available=p15_has_bonus,
        aggressive_sales_active=bool(cb_mon.get("aggressive_sales_active")),
        auto_unsend_minutes=int(cfg.get("auto_unsend_minutes") or 0),
        open_offer_offered_at=now - timedelta(seconds=open_offer_age_s),
        bailout_enabled=bool(cfg.get("bailout_enabled", False)),
        bailout_after_stalls=int(cfg.get("bailout_after_stalls") or 2),
    )

    raw_jev = body.get("jev_scores")
    preset_used: str | None = None
    if raw_jev is not None and not isinstance(raw_jev, dict):
        raise HTTPException(status_code=422, detail="jev_scores must be an object")
    if isinstance(raw_jev, dict):
        sim_jev_scores: dict[str, Any] | None = dict(raw_jev)
        if "money_labels" in sim_jev_scores:
            sim_jev_scores["money_labels"] = _normalize_sim_money_labels(
                sim_jev_scores["money_labels"]
            )
    elif jev_unavailable:
        sim_jev_scores = None
    else:
        preset = str(body.get("intent_preset") or "accept_offer").strip().lower()
        preset_used = preset
        # Honor emergency hard-stop text even under default offline preset so typing
        # "stop messaging me" in the simulator never falsely sells a PPV!
        text_is_hard_stop = _fsm.is_emergency_hard_stop(fan_text)
        is_dispute = preset == "hard_stop" or _sjev.is_emergency_dispute(fan_text)
        cap_raw = str(
            body.get("money_cap_type")
            or ("total_budget" if budget_c else ("item_counter" if preset == "budget_objection" else "none"))
        )
        cap_norm = cap_raw.strip().lower()
        nums = _smoney.list_numbers(fan_text.splitlines() or [fan_text]) if fan_text else []
        sim_money_labels = (
            {nums[0].cents: cap_norm}
            if len(nums) == 1 and cap_norm in ("total_budget", "item_counter", "rejected_price")
            else None
        )
        sim_jev_scores = {
            "wants_content": 0.90 if preset in ("wants_content", "renewed_interest", "wants_different_item") or detour_subject else 0.05,
            "wants_different_item": 0.90 if preset == "wants_different_item" else 0.05,
            "says_yes_to_offer": 0.92 if preset == "accept_offer" else 0.05,
            "thinks_not_her": 0.92 if preset == "bot_accusation" else 0.02,
            "hard_stop": 0.95 if (preset == "hard_stop" or text_is_hard_stop) else 0.02,
            _sjev.DISPUTE: 0.95 if is_dispute else 0.02,
            "minor_in_scenario": 0.90 if preset == "minor_in_scenario" else 0.02,
            "declines_or_pauses": 0.90 if preset == "soft_pass" else 0.05,
            "price_objection": 0.90 if preset == "budget_objection" else 0.05,
            "asks_about_offer": 0.90 if preset == "content_question" else 0.05,
            "ending_convo": 0.92 if preset == "farewell" else 0.02,
            "heat": 0.90 if preset == "heat" else 0.05,
            "names_specific_content": 0.90 if detour_subject else 0.05,
            "positive_after_buy": 0.90 if preset == "positive_after_buy" else 0.05,
            "money_cap_type": cap_raw,
            "money_labels": sim_money_labels,
        }

    ev = _fsm.TurnEvent(
        kind=_fsm.EV_INBOUND_BURST,
        now=now,
        text=fan_text,
        inbound_msg_id=1,
        inbound_at=now,
        jev_scores=sim_jev_scores,
        jev_unavailable=jev_unavailable,
        jev_not_her=bool(body.get("jev_not_her", False)),
    )
    tr = _fsm.transition(snap, ev, facts)

    step_mf = None
    if tr.step is not None and tr.step.step_key != "sim_detour":
        mf = facts_by_key.get(f"{tr.next_state.active_script_id}:{tr.step.step_key}")
        if mf is not None and mf.ok:
            step_mf = mf

    reply_text = ""
    writer_reason = "no_send_action"
    if tr.action not in (_fsm.ACT_NOOP, _fsm.ACT_HOLD_HUMAN):
        sim_agg_active = bool(cb_mon.get("aggressive_sales_active"))
        sim_agg_paused = bool(cb_mon.get("aggressive_auto_paused"))
        sim_unsend_min = int(cfg.get("auto_unsend_minutes") or 0) if (sim_agg_active and not sim_agg_paused) else 0
        sim_fan_amounts = frozenset(
            cents
            for cents, label in ((sim_jev_scores or {}).get("money_labels") or {}).items()
            if label in ("total_budget", "item_counter", "rejected_price")
        )
        wres = await _writer.write_script_reply(
            aid, 0,
            action=tr.action,
            fan_name=str(body.get("fan_name") or "babe"),
            fan_burst_text=fan_text,
            recent_thread_lines=[],
            her_recent_lines=list(body.get("her_recent_lines") or []),
            step=tr.step,
            plan=plan,
            media_facts=step_mf,
            price_cents=tr.price_cents,
            fold_post_buy=tr.fold_post_buy,
            fan_amounts_cents=sim_fan_amounts,
            **_fsm.writer_offer_facts(snap, tr),
            use_llm=False,
            use_jev_validator=False,
            auto_unsend_minutes=sim_unsend_min,
            aggressive_sales_active=sim_agg_active,
            aggressive_auto_paused=sim_agg_paused,
            auto_destroy_joke_enabled=bool(cfg.get("auto_destroy_joke_enabled", False)),
            custom_captions=cfg.get("custom_captions"),
            detour_subject=detour_subject,
            detour_clarify_reason=detour_clarify,
        )
        reply_text = wres.text
        writer_reason = wres.reason

    return {
        "account_id": aid,
        "used_llm": False,
        "simulator_mode": "offline_preset" if preset_used else ("jev_outage" if jev_unavailable else "explicit_jev_scores"),
        "intent_preset_used": preset_used,
        "action": tr.action,
        "reason": tr.reason,
        "intent": tr.intent,
        "phase_before": snap.phase,
        "phase_after": tr.next_state.phase,
        "step_position_after": int(tr.next_state.step_position),
        "price_cents": int(tr.price_cents),
        "step": (
            {
                "step_key": tr.step.step_key,
                "label": tr.step.label,
                "position": int(tr.step.position),
                "is_free_teaser": bool(tr.step.is_free_teaser),
                "is_game_entry": bool(tr.step.is_game_entry),
            }
            if tr.step else None
        ),
        "p15_bonus_media_id": tr.p15_bonus_media_id,
        "reply_text": reply_text,
        "writer_reason": writer_reason,
        "media_summary": step_mf.summary_line if step_mf else "",
        "details": tr.details or {},
    }


@router.get("/monitor")
async def get_script_chatter_monitor(
    account_id: str = Query(...),
    limit: int = Query(50, ge=1, le=200),
) -> dict[str, Any]:
    aid = str(account_id)
    assert_account_owned(aid)
    cfg = await _cat.load_script_config(aid)
    owner_st = await _reply_owner.load_owner_state(aid, fresh=True)
    cb_mon = await _mon.compute_chargeback_monitor(aid, cfg=cfg)

    async with get_session() as s:
        # Compute account-wide totals independently of the `limit` pagination window!
        total_tracked = int((await s.execute(
            select(sa_func.count()).select_from(ScriptFanState).where(ScriptFanState.account_id == aid)
        )).scalar_one() or 0)
        total_hold = int((await s.execute(
            select(sa_func.count()).select_from(ScriptFanState).where(
                ScriptFanState.account_id == aid,
                ScriptFanState.phase == _fsm.PHASE_HOLD_HUMAN,
            )
        )).scalar_one() or 0)
        total_open_offers = int((await s.execute(
            select(sa_func.count()).select_from(ContentOffer).where(
                ContentOffer.account_id == aid,
                ContentOffer.issuer_kind == _rec.ENGINE_KIND,
                ContentOffer.status == "open",
            )
        )).scalar_one() or 0)
        all_state_jsons = (await s.execute(
            select(ScriptFanState.state_json).where(
                ScriptFanState.account_id == aid,
                ScriptFanState.state_json.is_not(None),
            )
        )).scalars().all()
        total_p15_owed = 0
        for raw_sj in all_state_jsons:
            if not raw_sj or "p15_owed" not in raw_sj:
                continue
            try:
                b = json.loads(raw_sj)
            except (TypeError, ValueError):
                continue
            total_p15_owed += len(_fsm.owed_ids_from_blob(b))

        st_rows = (await s.execute(
            select(ScriptFanState, Fan.of_display_name, Fan.of_username, Fan.automation_paused_until)
            .outerjoin(
                Fan,
                (Fan.account_id == ScriptFanState.account_id) & (Fan.fan_id == ScriptFanState.fan_id),
            )
            .where(ScriptFanState.account_id == aid)
            .order_by(ScriptFanState.updated_at.desc())
            .limit(int(limit))
        )).all()

        dec_rows = (await s.execute(
            select(ScriptDecisionJournal)
            .where(
                ScriptDecisionJournal.account_id == aid,
                ScriptDecisionJournal.engine == _rec.ENGINE_KIND,
            )
            .order_by(ScriptDecisionJournal.id.desc())
            .limit(int(limit))
        )).scalars().all()
        s.expunge_all()

    fans_out: list[dict[str, Any]] = []
    for st_row, disp_name, uname, paused_until in st_rows:
        snap = _cat.row_to_snapshot(st_row)
        fans_out.append({
            "fan_id": int(snap.fan_id),
            "display_name": disp_name or uname or f"Fan {snap.fan_id}",
            "username": uname,
            "phase": snap.phase,
            "active_series_key": snap.active_series_key,
            "active_script_version": int(snap.active_script_version),
            "step_position": int(snap.step_position),
            "open_offer_id": snap.open_offer_id,
            "open_offer_price_cents": int(snap.open_offer_price_cents),
            "open_offer_step_key": snap.open_offer_step_key,
            "detour_offer_id": snap.detour_offer_id,
            "home_script_id": snap.home_script_id,
            "home_step_position": snap.home_step_position,
            "p15_bonus_media_id": snap.p15_bonus_media_id,
            "p15_owed_entry_msg_id": snap.p15_owed_entry_msg_id,
            "p15_owed_count": len(snap.all_p15_owed_ids),
            "p15_owed_queue": list(snap.all_p15_owed_ids),
            "p15_invite_open": bool(snap.p15_invite_open),
            "hold_at": snap.hold_at.isoformat() if snap.hold_at else None,
            "last_event_at": snap.last_event_at.isoformat() if snap.last_event_at else None,
            "paused_until": paused_until.isoformat() if paused_until else None,
        })

    decisions_out = [
        {
            "id": int(d.id),
            "fan_id": int(d.fan_id),
            "event_type": d.event_type,
            "action": d.action,
            "phase_before": d.phase_before,
            "phase_after": d.phase_after,
            "reason": d.reason,
            "price_cents": int(d.price_cents or 0),
            "offer_id": d.offer_id,
            "sent_message_id": d.sent_message_id,
            "details": (json.loads(d.details_json) if d.details_json else {}),
            "created_at": d.created_at.isoformat() if d.created_at else None,
        }
        for d in dec_rows
    ]

    return {
        "account_id": aid,
        "reply_owner": owner_st.mode or "legacy",
        "effective_owner": owner_st.mode or "legacy",
        "reply_epoch": int(owner_st.epoch),
        "cb_monitor": cb_mon,
        "summary": {
            "tracked_fans": total_tracked,
            "open_offers": total_open_offers,
            "hold_human": total_hold,
            "p15_owed": total_p15_owed,
        },
        "fans": fans_out,
        "decisions": decisions_out,
    }


@router.post("/fans/{fan_id}/pause")
async def pause_script_fan(
    fan_id: int,
    body: dict[str, Any] = Body(...),
) -> dict[str, Any]:
    if not isinstance(body, dict):
        raise HTTPException(status_code=422, detail="request body must be an object")
    aid = str(body.get("account_id") or "").strip()
    if not aid:
        raise HTTPException(status_code=422, detail="account_id is required")
    assert_account_owned(aid)
    fid = int(fan_id)
    hours = _require_float(body.get("hours", 0), "hours", 0.0, 168.0)
    now = datetime.utcnow()

    saved = False
    for _ in range(3):
        async with get_session() as s:
            await _ppv_reconcile.begin_immediate(s)
            row = await s.get(ScriptFanState, (aid, fid))
            snap = _cat.row_to_snapshot(row) if row is not None else _fsm.FanSnapshot(account_id=aid, fan_id=fid)
            # A dispute outranks this: any app reply lifts an operator pause.
            disputed = snap.phase == _fsm.PHASE_HOLD_HUMAN and snap.hold_reason == "hard_stop_hold_human"
            ns = replace(
                snap,
                phase=_fsm.PHASE_HOLD_HUMAN,
                hold_at=now,
                hold_reason=snap.hold_reason if disputed else "operator_paused_fan",
                last_event_at=now,
            )
            ok, _rev = await _cat.cas_save_fan_snapshot_in_session(
                s, ns, expected_revision=snap.revision, now=now
            )
            if not ok:
                await s.rollback()
                continue
            if hours > 0:
                f_row = await s.get(Fan, (aid, fid))
                if f_row is not None:
                    f_row.automation_paused_until = now + timedelta(hours=hours)
            saved = True
            break

    if not saved:
        raise HTTPException(status_code=409, detail="Concurrent fan state update; retry pause")

    await _er.record_decision(
        aid, fid,
        engine=_rec.ENGINE_KIND,
        engine_version=_rec.ENGINE_VERSION,
        event_type="operator_pause",
        action=_fsm.ACT_HOLD_HUMAN,
        phase_after=_fsm.PHASE_HOLD_HUMAN,
        reason="operator_paused_fan",
    )
    return {"account_id": aid, "fan_id": fid, "phase": _fsm.PHASE_HOLD_HUMAN}


@router.post("/fans/{fan_id}/resume")
async def resume_script_fan(
    fan_id: int,
    body: dict[str, Any] = Body(...),
) -> dict[str, Any]:
    if not isinstance(body, dict):
        raise HTTPException(status_code=422, detail="request body must be an object")
    aid = str(body.get("account_id") or "").strip()
    if not aid:
        raise HTTPException(status_code=422, detail="account_id is required")
    assert_account_owned(aid)
    fid = int(fan_id)

    resumed = await _cat.resume_fan_hold(aid, fid)
    cleared_pause = False
    async with get_session() as s:
        f_row = await s.get(Fan, (aid, fid))
        if f_row is not None and f_row.automation_paused_until is not None:
            f_row.automation_paused_until = None
            cleared_pause = True
        st_row = await s.get(ScriptFanState, (aid, fid))
        actual_phase = str(st_row.phase) if st_row is not None else _fsm.PHASE_QUALIFY

    if resumed or cleared_pause:
        await _er.record_decision(
            aid, fid,
            engine=_rec.ENGINE_KIND,
            engine_version=_rec.ENGINE_VERSION,
            event_type="operator_resume",
            action="operator_resume",
            phase_after=actual_phase,
            reason="operator_resumed_fan",
        )
    return {"account_id": aid, "fan_id": fid, "resumed": bool(resumed), "phase": actual_phase}


@router.post("/fans/{fan_id}/bonus-settled")
async def settle_script_fan_bonus(
    fan_id: int,
    body: dict[str, Any] = Body(...),
) -> dict[str, Any]:
    """Operator escape hatch (`Corr N8`): mark an owed P15 bonus manually delivered."""
    if not isinstance(body, dict):
        raise HTTPException(status_code=422, detail="request body must be an object")
    aid = str(body.get("account_id") or "").strip()
    if not aid:
        raise HTTPException(status_code=422, detail="account_id is required")
    assert_account_owned(aid)
    fid = int(fan_id)
    entry_mid = (
        _require_int(body["entry_msg_id"], "entry_msg_id", 1, 9_000_000_000_000_000)
        if body.get("entry_msg_id") is not None else None
    )
    settled, next_head, rem_count = await _cat.settle_p15_bonus_manually(
        aid, fid, entry_msg_id=entry_mid
    )
    if settled:
        await _er.record_decision(
            aid, fid,
            engine=_rec.ENGINE_KIND,
            engine_version=_rec.ENGINE_VERSION,
            event_type="operator_p15_bonus_settled",
            action="operator_p15_bonus_settled",
            reason="operator_marked_bonus_delivered",
            details={"entry_msg_id": entry_mid, "remaining_owed": rem_count},
        )
    return {
        "account_id": aid,
        "fan_id": fid,
        "settled": bool(settled),
        "p15_owed_entry_msg_id": next_head,
        "remaining_owed": rem_count,
    }
