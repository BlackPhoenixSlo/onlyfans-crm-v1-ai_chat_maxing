"""Wave 2 P14 arbitrary-kink detour & `PHASE_CLOSED` vault fallback resolver.

Guarantees:
- Reuses pre-computed `jev_scores` from the turn's single Jev call
  (zero duplicate `/v1/systemone` calls — dead `_jev_ask.check` fallback removed!).
- Gates `content_resolver.read_contract` strictly on `CALIBRATED_THRESHOLDS["names_specific_content"]`
  so generic 'show me' turns cost 0 extra LLM calls.
- Never writes `CatalogScript`/`CatalogItem` rows during resolution (`item_id=0`);
  `script_chatter.py` persists the catalog item ONLY right before live wire send
  so `dry_run=True` and discarded plans never touch the DB.
- Preserves contract/resolver failures & timeouts (`resolution_failed=True`) cleanly
  so the FSM never falls through to an unrelated home PPV or loops clarify prompts.
- Prices bespoke detours & closed-script vault fallbacks via `pack_pricing` value
  tables bounded by `[price_min_cents, price_max_cents]`.
"""
from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass
from typing import Any

from sqlalchemy import select

from db.engine import get_session
from db.models import VaultItem
from . import (
    _script_catalog as _cat,
    _script_fsm as _fsm,
    _script_jev as _sjev,
    _script_writer as _writer,
    _vault_pool,
    content_resolver,
    pack_pricing,
)

log = logging.getLogger("of-relay.automation.script_wave2")

P14_WANTS_THRESHOLD = _sjev.CALIBRATED_THRESHOLDS["wants_content"]
P14_SPECIFIC_THRESHOLD = _sjev.CALIBRATED_THRESHOLDS["names_specific_content"]


@dataclass(frozen=True)
class P14TurnOutcome:
    not_her: bool = False
    wants_content_score: float = 0.0
    names_specific_score: float = 0.0
    detour_step: _fsm.StepSpec | None = None
    detour_media_facts: _writer.GroundedMediaFacts | None = None
    clarify_reason: str | None = None
    resolution_failed: bool = False
    subject: str | None = None
    elapsed_ms: int = 0


async def _quote_pack_value_cents(
    account_id: str,
    media_id: int,
    *,
    kind: str,
    duration_sec: int,
    cfg: dict[str, Any],
) -> int:
    """Price a bespoke vault item via `pack_pricing.item_value_cents`, clamped to
    the account's `[price_min_cents, price_max_cents]` bounds and floored to whole dollars."""
    pmin = _fsm._ceil_dollars(max(300, _cat.account_price_min_cents(cfg)))
    pmax = max(pmin, _cat.account_price_max_cents(cfg))
    fallback_c = max(pmin, min(pmax, _cat.detour_default_price_cents(cfg)))
    try:
        async with get_session() as s:
            vi = await s.get(VaultItem, (str(account_id), int(media_id)))
        tier = str(getattr(vi, "explicitness_tier", None) or "").strip().lower() or None
        dur = int(getattr(vi, "duration_seconds", None) or duration_sec or 0)
        val = int(pack_pricing.item_value_cents(kind, dur, tier) or 0)
        if val <= 0:
            return fallback_c
        # Round to whole dollars, bounded cleanly inside [pmin, pmax]
        dollars = max(pmin // 100, min(pmax // 100, max(1, (val + 50) // 100)))
        return dollars * 100
    except Exception:
        return fallback_c


async def resolve_p14_detour_for_turn(
    account_id: str,
    fan_id: int,
    *,
    burst_text: str,
    jev_scores: dict[str, Any],
    snap: _fsm.FanSnapshot,
    cfg: dict[str, Any],
    owned_media: frozenset[int],
    seen_media: frozenset[int],
    other_open_media: frozenset[int],
    superseded_media: frozenset[int] = frozenset(),
    unresolved_media: frozenset[int] = frozenset(),
    plan_media: frozenset[int] = frozenset(),
    resolver_cfg: dict[str, Any] | None = None,
) -> P14TurnOutcome:
    """Run P14 verified `content_resolver` detour check under a strict turn deadline.

    Requires pre-computed `jev_scores` from the turn's single Jev call.
    Gates `read_contract` strictly on `CALIBRATED_THRESHOLDS["names_specific_content"]`.
    Never writes DB rows (`CatalogItem` is created only right before live wire send).
    A pick that touches `plan_media` is no detour: the script sells it at its own step.
    """
    t0 = time.monotonic()
    text = (burst_text or "").strip()
    if not text or not isinstance(jev_scores, dict):
        return P14TurnOutcome(elapsed_ms=0)

    aid, fid = str(account_id), int(fan_id)
    timeout_s = max(2.0, float(cfg.get("p14_timeout_s") or 12.0))
    deadline = t0 + timeout_s

    def _ms() -> int:
        return max(0, int((time.monotonic() - t0) * 1000))

    wants_score = float(jev_scores.get("wants_content") or 0.0)
    specific_score = float(jev_scores.get("names_specific_content") or 0.0)
    not_her = bool(
        float(jev_scores.get("thinks_not_her") or 0.0)
        >= _sjev.CALIBRATED_THRESHOLDS["thinks_not_her"]
    )
    if _fsm.is_minor_in_scenario(jev_scores):
        return P14TurnOutcome(
            not_her=not_her,
            wants_content_score=wants_score,
            names_specific_score=specific_score,
            elapsed_ms=_ms(),
        )

    if not cfg.get("p14_detour_enabled", True):
        return P14TurnOutcome(
            not_her=not_her,
            wants_content_score=wants_score,
            names_specific_score=specific_score,
            elapsed_ms=_ms(),
        )
    # Gate strictly on SPECIFIC content request so generic "show me" stays on the script
    # ladder at 0 extra LLM cost!
    if specific_score < P14_SPECIFIC_THRESHOLD or wants_score < P14_WANTS_THRESHOLD:
        return P14TurnOutcome(
            not_her=not_her,
            wants_content_score=wants_score,
            names_specific_score=specific_score,
            elapsed_ms=_ms(),
        )
    # Never stack a detour PPV on top of an already-open offer.
    if snap.open_offer_id is not None:
        return P14TurnOutcome(
            not_her=not_her,
            wants_content_score=wants_score,
            names_specific_score=specific_score,
            elapsed_ms=_ms(),
        )

    rem_s = deadline - time.monotonic()
    if rem_s <= 0.2:
        return P14TurnOutcome(
            not_her=not_her,
            wants_content_score=wants_score,
            names_specific_score=specific_score,
            resolution_failed=True,
            elapsed_ms=_ms(),
        )
    try:
        contract = await asyncio.wait_for(
            content_resolver.read_contract(aid, fid, n_msgs=20),
            timeout=rem_s,
        )
    except Exception as exc:
        log.warning("p14_read_contract_failed account=%s fan=%s: %s", aid, fid, exc)
        return P14TurnOutcome(
            not_her=not_her,
            wants_content_score=wants_score,
            names_specific_score=specific_score,
            resolution_failed=True,
            elapsed_ms=_ms(),
        )

    # Because Jev already verified `names_specific_content`, an empty/failed
    # `Contract()` from `read_contract` is an extraction failure (NOT a generic ask
    # that should fall through into an unrelated scripted PPV!).
    if not contract or not contract.asked:
        return P14TurnOutcome(
            not_her=not_her,
            wants_content_score=wants_score,
            names_specific_score=specific_score,
            resolution_failed=True,
            elapsed_ms=_ms(),
        )

    subject = (contract.subject or contract.category or "").strip() or None
    if contract.custom_request:
        return P14TurnOutcome(
            not_her=not_her,
            wants_content_score=wants_score,
            names_specific_score=specific_score,
            clarify_reason="custom_request",
            subject=subject,
            elapsed_ms=_ms(),
        )

    has_explicit_exclusions = bool(contract.exclusions) and not bool(contract.skipped_only)
    if not subject:
        if has_explicit_exclusions:
            return P14TurnOutcome(
                not_her=not_her,
                wants_content_score=wants_score,
                names_specific_score=specific_score,
                clarify_reason="exclusions_only",
                elapsed_ms=_ms(),
            )
        return P14TurnOutcome(
            not_her=not_her,
            wants_content_score=wants_score,
            names_specific_score=specific_score,
            resolution_failed=True,
            elapsed_ms=_ms(),
        )

    pool = await _vault_pool.load_pool(aid)
    tiers_arg = (
        tuple(contract.tiers)
        if isinstance(contract.tiers, (tuple, list)) and len(contract.tiers) == 2
        else (None, None)
    )
    unsell = pool.unsellable(company=bool(contract.company), tiers=tiers_arg)
    seen_all = (
        set(owned_media)
        | set(seen_media)
        | set(other_open_media)
        | set(superseded_media)
        | set(unresolved_media)
        | set(pool.denied)
        | set(unsell)
    )

    rem_s = deadline - time.monotonic()
    if rem_s <= 0.2:
        return P14TurnOutcome(
            not_her=not_her,
            wants_content_score=wants_score,
            names_specific_score=specific_score,
            resolution_failed=True,
            subject=subject,
            elapsed_ms=_ms(),
        )

    eff_resolver_cfg = dict(resolver_cfg) if isinstance(resolver_cfg, dict) else dict(cfg)
    try:
        resolution = await asyncio.wait_for(
            content_resolver.resolve(
                aid,
                fid,
                count=1,
                seen=seen_all,
                contract=contract,
                require_curated=False,
                verify=True,
                verify_curated=True,
                require_positive_subject=True,
                n_msgs=20,
                cfg=eff_resolver_cfg,
            ),
            timeout=rem_s,
        )
    except Exception as exc:
        log.warning("p14_resolve_failed account=%s fan=%s: %s", aid, fid, exc)
        return P14TurnOutcome(
            not_her=not_her,
            wants_content_score=wants_score,
            names_specific_score=specific_score,
            resolution_failed=True,
            subject=subject,
            elapsed_ms=_ms(),
        )

    if not resolution.ok or not resolution.media_ids:
        ref_code = str(resolution.refusal or "no_match").strip().lower()
        return P14TurnOutcome(
            not_her=not_her,
            wants_content_score=wants_score,
            names_specific_score=specific_score,
            clarify_reason=ref_code,
            subject=subject,
            elapsed_ms=_ms(),
        )

    # Checked after the pick: hiding plan media from the resolver would make it sell a
    # leftover item or ask a clarify question instead of letting the next step go out.
    if not plan_media.isdisjoint(int(m) for m in resolution.media_ids):
        return P14TurnOutcome(
            not_her=not_her,
            wants_content_score=wants_score,
            names_specific_score=specific_score,
            elapsed_ms=_ms(),
        )

    picked_mid = int(resolution.media_ids[0])
    if picked_mid in seen_all:
        return P14TurnOutcome(
            not_her=not_her,
            wants_content_score=wants_score,
            names_specific_score=specific_score,
            clarify_reason="already_seen_or_unsellable",
            subject=subject,
            elapsed_ms=_ms(),
        )

    probe_step = _fsm.StepSpec(
        step_key=f"detour:{picked_mid}",
        position=1,
        item_id=0,
        label=f"{subject} clip"[:80],
        media_ids=(picked_mid,),
        price_cents=_cat.detour_default_price_cents(cfg),
        is_authored_fixed_price=False,
    )
    mf = await _writer.build_grounded_media_facts(aid, probe_step)
    if not mf.ok:
        return P14TurnOutcome(
            not_her=not_her,
            wants_content_score=wants_score,
            names_specific_score=specific_score,
            clarify_reason=f"ungrounded:{mf.reason}",
            subject=subject,
            elapsed_ms=_ms(),
        )

    kind_str = "video" if mf.video_count > 0 else "photo"
    dur_s = int(mf.per_video_durations_s[0]) if mf.per_video_durations_s else 0
    quoted_c = await _quote_pack_value_cents(
        aid, picked_mid, kind=kind_str, duration_sec=dur_s, cfg=cfg
    )
    pmin = max(300, _cat.account_price_min_cents(cfg))
    detour_step = _fsm.StepSpec(
        step_key=f"detour:{picked_mid}",
        position=1,
        item_id=0,  # Created in DB ONLY right before live wire send (never on dry_run!)
        label=probe_step.label,
        media_ids=(picked_mid,),
        price_cents=quoted_c,
        min_price_cents=_cat.default_floor_cents(quoted_c, pmin),
        max_price_cents=_cat.account_price_max_cents(cfg),
        duration_sec=dur_s,
        description_for_ai="; ".join(mf.descriptions[:2]),
        kind=kind_str,
        is_authored_fixed_price=False,
    )
    return P14TurnOutcome(
        not_her=not_her,
        wants_content_score=wants_score,
        names_specific_score=specific_score,
        detour_step=detour_step,
        detour_media_facts=mf,
        subject=subject,
        elapsed_ms=_ms(),
    )


async def resolve_closed_vault_fallback(
    account_id: str,
    fan_id: int,
    *,
    cfg: dict[str, Any],
    exclude_media_ids: set[int],
    last_resort_media_ids: frozenset[int] = frozenset(),
) -> tuple[_fsm.StepSpec | None, _writer.GroundedMediaFacts | None]:
    """When a whale finishes all published scripts (`PHASE_CLOSED`), pick 1 unseen
    approved vault video/photo priced via `pack_pricing` following `_vault_pool`
    sold-first ordering, continuing past any ungrounded/refused item until one
    passes grounding. `last_resort_media_ids` (clips of unsold script steps) come after
    every other item. Pure read-only (zero DB writes)."""
    aid = str(account_id)
    pool = await _vault_pool.load_pool(aid)
    excl = set(exclude_media_ids) | set(pool.denied)
    # `pool.sellable(company=False)` is ALREADY ordered sold-first, newest-first within each half!
    candidates = [
        item for item in pool.sellable(company=False)
        if item.media_id not in excl and str(item.kind or "").lower() in ("video", "photo")
    ]
    if not candidates:
        return None, None
    candidates = (
        [i for i in candidates if i.media_id not in last_resort_media_ids][:500]
        + [i for i in candidates if i.media_id in last_resort_media_ids]
    )

    pmin = max(300, _cat.account_price_min_cents(cfg))
    pmax = _cat.account_price_max_cents(cfg)
    batch_size = 50
    for start in range(0, len(candidates), batch_size):
        batch = candidates[start:start + batch_size]
        batch_mids = [int(i.media_id) for i in batch]
        async with get_session() as s:
            vi_rows = (await s.execute(
                select(VaultItem).where(
                    VaultItem.account_id == aid,
                    VaultItem.media_id.in_(batch_mids),
                    VaultItem.describe_status == "described",
                    VaultItem.removed_at.is_(None),
                )
            )).scalars().all()
            s.expunge_all()
        by_mid = {int(v.media_id): v for v in vi_rows}
        for item in batch:
            vi = by_mid.get(int(item.media_id))
            if vi is None:
                continue
            desc = str(vi.description or vi.video_description or vi.search_text or "").strip()
            if _writer._is_placeholder_desc(desc):
                continue
            mid = int(vi.media_id)
            kind_str = str(vi.kind or item.kind or "video").strip().lower()
            dur_s = int(vi.duration_seconds or item.duration or 0)
            quoted_c = await _quote_pack_value_cents(
                aid, mid, kind=kind_str, duration_sec=dur_s, cfg=cfg
            )
            step = _fsm.StepSpec(
                step_key=f"detour:{mid}",
                position=1,
                item_id=0,
                label=f"Vault exclusive {mid}",
                media_ids=(mid,),
                price_cents=quoted_c,
                min_price_cents=_cat.default_floor_cents(quoted_c, pmin),
                max_price_cents=pmax,
                duration_sec=dur_s,
                description_for_ai=desc[:300],
                kind=kind_str,
                is_authored_fixed_price=False,
            )
            mf = await _writer.build_grounded_media_facts(aid, step)
            if mf.ok:
                return step, mf
    return None, None
