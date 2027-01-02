"""Wave 2 monitoring & stock primitives for `script_chatter`:

1. P13 30d/60d same-cohort deduplicated chargeback monitor (`compute_chargeback_monitor`,
   `persist_aggressive_auto_pause`) scoped strictly to `script_chatter` sales, null-safe
   on `Transaction.fan_id`, handling `refunded` + negative-only `chargedback` rows without
   double-counting standalone chargebacks, and persisting auto-pause durably.
2. P15 unseen approved bonus-video picker & live recheck (`pick_p15_bonus_video`,
   `verify_p15_bonus_video_live`), excluding `entry ∪ plan_media ∪ denied ∪ free_seen ∪
   owned ∪ other_open ∪ unresolved ∪ active_reserved`, and checking live `ContentOffer`
   status so unbought/expired offers release stock back to the pool.
3. P14 hidden system detour catalog item helper (`ensure_detour_catalog_item`,
   `DETOUR_SERIES_KEY`), keeping `ContentOffer.item_id` FK intact without leaking
   into `ai_chatter`'s singles (`script_id IS NULL`) or operator sequence lists.
"""
from __future__ import annotations

import json
import logging
from collections.abc import Iterable
from datetime import datetime, timedelta
from typing import Any

from sqlalchemy import select
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

import _ppv_reconcile
import ownership
from db.engine import get_session
from db.models import (
    AccountAiConfig,
    CatalogItem,
    CatalogScript,
    ContentOffer,
    Message,
    ScriptEffectReservation,
    ScriptFanState,
    Transaction,
    VaultFolderItem,
    VaultItem,
)
from vault_ai_vision_decide import REFUSED_KEY as _DESCRIBE_REFUSED_KEY
from . import _effect_reservations as _er, _script_catalog as _cat, _script_writer as _writer, _vault_pool

log = logging.getLogger("of-relay.automation.script_monitor")

DETOUR_SERIES_KEY = "__detour__"
_PPV_TX_KINDS = ("ppv", "ppv_message")
_CB_STATUSES = frozenset({"chargedback", "refunded"})
_CLEARED_STATUSES = frozenset({"cleared", "done", "paid", "completed"})


# ── P13: 30d / 60d Same-Cohort Deduplicated Chargeback Monitor ───────────────


def _cohort_window_stats(
    rows: list[tuple[int, int | None, int | None, str | None, int, str, datetime | None]],
    *,
    cutoff: datetime,
    maturity_days: int,
) -> dict[str, Any]:
    """Compute exact deduplicated same-cohort chargeback stats for script-cohort
    transactions whose original `occurred_at >= cutoff`.

    - Null-safe on `Transaction.fan_id`.
    - Deduplicates by `(fan_id, message_id)` when `message_id IS NOT NULL`, else
      pairs standalone reversal rows with a same-(fan_id, amount) original sale or
      `provider_transaction_id` so a single fully charged-back $100 sale reports
      100% (never 50% by double-counting in the denominator!).
    - Counts both `chargedback` and `refunded` as reversals.
    """
    by_key: dict[tuple[Any, ...], dict[str, Any]] = {}
    unlinked_reversals: list[tuple[int, int | None, str | None, int, datetime | None]] = []

    for tx_id, fid, mid, prov_id, amt_c, status, occ in rows:
        st = str(status or "").lower()
        if st == "failed":
            continue
        safe_fid = int(fid) if fid is not None else 0
        raw_amt = int(amt_c or 0)
        is_rev = st in _CB_STATUSES

        if mid is None and is_rev:
            # First check if provider_transaction_id already matches a recorded sale
            if prov_id:
                pkey = ("prov", safe_fid, str(prov_id))
                if pkey in by_key:
                    by_key[pkey]["status"] = st
                    if abs(raw_amt) > by_key[pkey]["amount_cents"]:
                        by_key[pkey]["amount_cents"] = abs(raw_amt)
                    continue
            unlinked_reversals.append((int(tx_id), fid, prov_id, abs(raw_amt), occ))
            continue

        key: tuple[Any, ...] = (
            ("msg", safe_fid, int(mid))
            if mid is not None
            else ("prov", safe_fid, str(prov_id or tx_id))
        )
        amt = abs(raw_amt) if is_rev else max(0, raw_amt)
        rec = by_key.get(key)
        if rec is None:
            by_key[key] = {
                "fan_id": safe_fid,
                "first_at": occ,
                "amount_cents": amt,
                "status": st,
            }
        else:
            if occ is not None and (rec["first_at"] is None or occ < rec["first_at"]):
                rec["first_at"] = occ
            if amt > rec["amount_cents"]:
                rec["amount_cents"] = amt
            rec["status"] = st

    # Pair unlinked reversals (message_id=None) against an existing non-reversed sale
    # of the same fan & amount so they never double the denominator.
    for tx_id, fid, prov_id, rev_amt, occ in unlinked_reversals:
        safe_fid = int(fid) if fid is not None else 0
        paired = False
        if safe_fid and rev_amt > 0:
            best_k = None
            best_dt = None
            for k, rec in by_key.items():
                if rec["status"] in _CB_STATUSES:
                    continue
                if rec["fan_id"] != safe_fid or int(rec["amount_cents"]) != rev_amt:
                    continue
                f_at = rec["first_at"]
                if occ is not None and f_at is not None and f_at > occ + timedelta(days=1):
                    continue
                if best_dt is None or (f_at is not None and f_at > best_dt):
                    best_k = k
                    best_dt = f_at
            if best_k is not None:
                by_key[best_k]["status"] = "chargedback"
                paired = True
        if not paired and rev_amt > 0:
            by_key[("unlinked_cb", safe_fid, str(prov_id or tx_id))] = {
                "fan_id": safe_fid,
                "first_at": occ,
                "amount_cents": rev_amt,
                "status": "chargedback",
            }

    original_gross = 0
    charged_back = 0
    cohort_cnt = 0
    cb_cnt = 0
    for rec in by_key.values():
        first_at = rec["first_at"]
        if first_at is None or first_at < cutoff:
            continue
        amt = int(rec["amount_cents"] or 0)
        if amt <= 0:
            continue
        cohort_cnt += 1
        original_gross += amt
        if rec["status"] in _CB_STATUSES:
            cb_cnt += 1
            charged_back += amt

    rate = (charged_back / original_gross) if original_gross > 0 else 0.0
    return {
        "maturity_days": int(maturity_days),
        "original_gross_cents": original_gross,
        "charged_back_cents": charged_back,
        "rate": round(rate, 6),
        "cohort_tx_count": cohort_cnt,
        "chargedback_tx_count": cb_cnt,
    }


async def persist_aggressive_auto_pause(
    account_id: str,
    *,
    rate: float,
    threshold: float,
    now: datetime | None = None,
    run_id: int | None = None,
) -> bool:
    """Atomically persist P13 auto-pause (`aggressive_sales_flag=False`, timestamp,
    and reason) under `BEGIN IMMEDIATE` so aggressive mode NEVER silently re-enables
    itself when the rate later dips. Requires explicit owner re-enable."""
    aid = str(account_id)
    now_dt = now or datetime.utcnow()
    reason = f"30d_cb_rate_{rate:.4f}>={threshold:.4f}"
    paused_now = False
    async with get_session() as s:
        await _ppv_reconcile.begin_immediate(s)
        row = await s.get(AccountAiConfig, aid, populate_existing=True)
        blob: dict[str, Any] = {}
        if row is not None and row.script_chatter_config_json:
            try:
                parsed = json.loads(row.script_chatter_config_json)
                if isinstance(parsed, dict):
                    blob = parsed
            except (TypeError, ValueError):
                blob = {}
        if not bool(blob.get("aggressive_sales_flag", False)):
            return False
        blob["aggressive_sales_flag"] = False
        blob["aggressive_auto_paused_at"] = now_dt.isoformat()
        blob["aggressive_auto_pause_reason"] = reason
        await s.execute(
            sqlite_insert(AccountAiConfig)
            .values(
                account_id=aid,
                utc_offset=0,
                script_chatter_config_json=json.dumps(blob),
                updated_at=now_dt,
            )
            .on_conflict_do_update(
                index_elements=["account_id"],
                set_={
                    "script_chatter_config_json": json.dumps(blob),
                    "updated_at": now_dt,
                },
            )
        )
        paused_now = True

    if paused_now:
        await _er.record_decision(
            aid, 0,
            run_id=run_id,
            engine="script_chatter",
            engine_version="w2",
            event_type="cb_auto_pause",
            action="cb_auto_pause",
            reason=reason,
            details={"rate": round(rate, 6), "threshold": round(threshold, 6)},
        )
    return paused_now


async def compute_chargeback_monitor(
    account_id: str,
    *,
    cfg: dict[str, Any] | None = None,
    now: datetime | None = None,
    persist_pause: bool = False,
    run_id: int | None = None,
) -> dict[str, Any]:
    """Compute script-cohort 30d & 60d deduplicated chargeback rates and enforce
    durable P13 auto-pause when the 30d script-cohort threshold is crossed."""
    aid = str(account_id)
    now_dt = now or datetime.utcnow()
    eff_cfg = cfg if cfg is not None else await _cat.load_script_config(aid)

    threshold_rate = float(eff_cfg.get("cb_alert_rate") or 0.02)
    min_gross_c = max(0, int(eff_cfg.get("cb_min_gross_cents") or 10000))
    auto_pause = bool(eff_cfg.get("cb_auto_pause_aggressive", True))
    flag_on = bool(eff_cfg.get("aggressive_sales_flag", False))
    persisted_pause_at = eff_cfg.get("aggressive_auto_paused_at")
    persisted_pause_reason = eff_cfg.get("aggressive_auto_pause_reason")

    cutoff_60 = now_dt - timedelta(days=60)
    cutoff_30 = now_dt - timedelta(days=30)
    scan_cutoff = cutoff_60 - timedelta(days=7)

    async with get_session() as s:
        # Script-cohort scope: ONLY transactions linked to a `script_chatter`
        # ContentOffer OR `script_chatter` priced Message, plus unlinked CB rows
        # matching an ACTUALLY PAID script sale (never unpaid open/expired offers!).
        offer_rows = (await s.execute(
            select(
                ContentOffer.fan_id,
                ContentOffer.offer_message_id,
                ContentOffer.price_cents,
                ContentOffer.status,
            ).where(
                ContentOffer.account_id == aid,
                ContentOffer.issuer_kind == "script_chatter",
            )
        )).all()
        msg_rows = (await s.execute(
            select(
                Message.fan_id,
                Message.message_id,
                Message.price_cents,
                Message.is_paid,
            ).where(
                Message.account_id == aid,
                Message.automation_kind == "script_chatter",
                Message.price_cents > 0,
            )
        )).all()

        script_mids: set[int] = set()
        paid_script_fan_amts: set[tuple[int, int]] = set()
        for fid_o, omid, opx, ost in offer_rows:
            if omid is not None:
                script_mids.add(int(omid))
            if fid_o is not None and opx and str(ost or "").lower() in ("delivered", "reversed"):
                paid_script_fan_amts.add((int(fid_o), int(opx)))
        for fid_m, mmid, mpx, mpaid in msg_rows:
            if mmid is not None:
                script_mids.add(int(mmid))
            if fid_m is not None and mpx and bool(mpaid):
                paid_script_fan_amts.add((int(fid_m), int(mpx)))

        if not script_mids and not paid_script_fan_amts:
            rows: list[Any] = []
        else:
            raw_rows = (await s.execute(
                select(
                    Transaction.id,
                    Transaction.fan_id,
                    Transaction.message_id,
                    Transaction.provider_transaction_id,
                    Transaction.amount_cents,
                    Transaction.status,
                    Transaction.occurred_at,
                ).where(
                    Transaction.account_id == aid,
                    Transaction.kind.in_(_PPV_TX_KINDS),
                    Transaction.occurred_at >= scan_cutoff,
                ).order_by(Transaction.id.asc())
            )).all()
            # Keep only transactions belonging to the script cohort; record cleared
            # linked script sales into `paid_script_fan_amts` too before checking unlinked CBs.
            cohort_prov_ids: set[str] = set()
            linked_rows: list[Any] = []
            unlinked_rows: list[Any] = []
            for r in raw_rows:
                _tid, r_fid, r_mid, r_prov, r_amt, r_st, _r_occ = r
                st_l = str(r_st or "").lower()
                if r_mid is not None:
                    if int(r_mid) in script_mids:
                        linked_rows.append(r)
                        if r_prov:
                            cohort_prov_ids.add(str(r_prov))
                        if r_fid is not None and r_amt and st_l in _CLEARED_STATUSES:
                            paid_script_fan_amts.add((int(r_fid), abs(int(r_amt))))
                else:
                    unlinked_rows.append(r)

            rows = list(linked_rows)
            for r in unlinked_rows:
                _tid, r_fid, _r_mid, r_prov, r_amt, r_st, _r_occ = r
                st_l = str(r_st or "").lower()
                if r_prov and str(r_prov) in cohort_prov_ids:
                    rows.append(r)
                elif (
                    st_l in _CB_STATUSES
                    and r_fid is not None
                    and (int(r_fid), abs(int(r_amt or 0))) in paid_script_fan_amts
                ):
                    rows.append(r)

    w30 = _cohort_window_stats(list(rows), cutoff=cutoff_30, maturity_days=30)
    w60 = _cohort_window_stats(list(rows), cutoff=cutoff_60, maturity_days=60)

    denom_ok = w30["original_gross_cents"] >= min_gross_c and w30["original_gross_cents"] > 0
    alert_triggered = denom_ok and w30["rate"] >= threshold_rate
    tripped_now = bool(flag_on and auto_pause and alert_triggered)

    if tripped_now and persist_pause:
        did_persist = await persist_aggressive_auto_pause(
            aid, rate=float(w30["rate"]), threshold=threshold_rate, now=now_dt, run_id=run_id
        )
        if did_persist:
            flag_on = False
            persisted_pause_at = now_dt.isoformat()
            persisted_pause_reason = f"30d_cb_rate_{float(w30['rate']):.4f}>={threshold_rate:.4f}"

    aggressive_auto_paused = bool(tripped_now or persisted_pause_at)
    aggressive_active = bool(flag_on and not aggressive_auto_paused)

    return {
        "account_id": aid,
        "computed_at": now_dt.isoformat(),
        "window_30d": w30,
        "window_60d": w60,
        "threshold_rate": threshold_rate,
        "min_gross_cents": min_gross_c,
        "alert_triggered": alert_triggered,
        "aggressive_flag_configured": flag_on,
        "aggressive_auto_paused": aggressive_auto_paused,
        "aggressive_auto_paused_at": persisted_pause_at,
        "aggressive_auto_pause_reason": persisted_pause_reason,
        "aggressive_sales_active": aggressive_active,
    }


# ── P15: Live Unseen Approved Bonus Video Picker & Verifier ──────────────────


def _vault_row_is_live_bonus_video(vi: VaultItem, denied_ids: frozenset[int]) -> bool:
    mid = int(vi.media_id)
    if mid in denied_ids:
        return False
    if vi.removed_at is not None:
        return False
    if str(vi.kind or "").strip().lower() != "video":
        return False
    if str(vi.describe_status or "").strip().lower() != "described":
        return False
    raw = getattr(vi, "ai_fields_json", None)
    if raw:
        try:
            fields = json.loads(raw)
        except (TypeError, ValueError):
            return False
        if isinstance(fields, dict):
            if fields.get(_DESCRIBE_REFUSED_KEY):
                return False
            if fields.get("sellable") is False:
                return False
    desc = str(vi.description or vi.video_description or vi.search_text or "").strip()
    if _writer._is_placeholder_desc(desc):
        return False
    return True


async def _reserved_p15_bonus_ids_for_fan(account_id: str, fan_id: int) -> set[int]:
    """Bonus video IDs currently reserved on an active owed P15 obligation, a live
    `open` (non-unsent) P15 offer, an in-flight `inbound_turn`/`p15_bonus` send,
    or an already-delivered `p15_bonus` reservation.

    Verifies live `ContentOffer(status='open')` & non-unsent `Message` so expired
    or unsent unbought P15 entry offers release their bonus video back to the pool.
    """
    aid, fid = str(account_id), int(fan_id)
    out: set[int] = set()
    async with get_session() as s:
        st_row = await s.get(ScriptFanState, (aid, fid))
        if st_row is not None and st_row.state_json:
            try:
                blob = json.loads(st_row.state_json)
            except (TypeError, ValueError):
                blob = {}
            if isinstance(blob, dict):
                bm = blob.get("p15_bonus_media_id")
                if bm:
                    if blob.get("p15_owed_entry_msg_id"):
                        out.add(int(bm))
                    elif blob.get("open_offer_id"):
                        oid = int(blob["open_offer_id"])
                        o_row = await s.get(ContentOffer, oid)
                        if o_row is not None and o_row.status == "open":
                            msg_ok = True
                            if o_row.offer_message_id:
                                m_row = await s.get(Message, (aid, fid, int(o_row.offer_message_id)))
                                if m_row is not None and m_row.is_unsent is True:
                                    msg_ok = False
                            if msg_ok:
                                out.add(int(bm))
        res_rows = (await s.execute(
            select(
                ScriptEffectReservation.action,
                ScriptEffectReservation.status,
                ScriptEffectReservation.media_ids_json,
                ScriptEffectReservation.meta_json,
            )
            .where(
                ScriptEffectReservation.account_id == aid,
                ScriptEffectReservation.fan_id == fid,
                ScriptEffectReservation.action.in_(("p15_bonus", "inbound_turn")),
                ScriptEffectReservation.status.in_(("reserved", "sent", "confirmed")),
            )
        )).all()
    for act, st, mids_raw, meta_raw in res_rows:
        if act == "inbound_turn" and st == "confirmed":
            continue
        if meta_raw:
            try:
                meta = json.loads(meta_raw)
            except (TypeError, ValueError):
                meta = {}
            if isinstance(meta, dict) and meta.get("p15_bonus_media_id"):
                out.add(int(meta["p15_bonus_media_id"]))
        if act == "p15_bonus" and mids_raw:
            try:
                for x in json.loads(mids_raw):
                    if x:
                        out.add(int(x))
            except (TypeError, ValueError):
                pass
    return out


async def verify_p15_bonus_video_live(
    account_id: str,
    media_id: int,
    *,
    fan_id: int | None = None,
) -> bool:
    """Re-verify right before P15 bonus delivery that `media_id` is still a live,
    approved, described, solo, non-denied video — and when `fan_id` is provided,
    has NOT been sent/purchased to this fan through another lane."""
    aid, mid = str(account_id), int(media_id)
    pool = await _vault_pool.load_pool(aid)
    if mid in pool.denied:
        return False
    company_ids = {i.media_id for i in pool.paid if i.company}
    if mid in company_ids:
        return False
    if fan_id is not None:
        fid = int(fan_id)
        seen = set(await ownership.seen_media(aid, fid))
        owned = set(await ownership.owned_or_seen_media(aid, fid))
        if mid in seen or mid in owned:
            return False
    async with get_session() as s:
        vi = await s.get(VaultItem, (aid, mid))
    if vi is None:
        return False
    return _vault_row_is_live_bonus_video(vi, pool.denied)


async def pick_p15_bonus_video(
    account_id: str,
    fan_id: int,
    *,
    exclude_media_ids: Iterable[int] = (),
    folder_id: int | None = None,
) -> tuple[int | None, str]:
    """Pick 1 live unseen approved solo video for a P15 Mystery Box bonus.

    Excludes: `exclude_media_ids` (entry media, ALL active/pivot scripted paid media,
    other open lane, unresolved) ∪ `vault.denied` ∪ `seen_media` ∪ `owned_media` ∪
    `reserved_p15_bonus_ids`. Returns `(media_id, reason)`.
    """
    aid, fid = str(account_id), int(fan_id)
    pool = await _vault_pool.load_pool(aid)
    seen = set(await ownership.seen_media(aid, fid))
    owned = set(await ownership.owned_or_seen_media(aid, fid))
    reserved = await _reserved_p15_bonus_ids_for_fan(aid, fid)
    excl = set(int(x) for x in exclude_media_ids if x) | set(pool.denied) | seen | owned | reserved

    company_ids = {i.media_id for i in pool.paid if i.company}
    full_excl = excl | company_ids

    if folder_id is not None:
        async with get_session() as s:
            f_rows = (await s.execute(
                select(VaultFolderItem.media_id).where(
                    VaultFolderItem.account_id == aid,
                    VaultFolderItem.folder_id == int(folder_id),
                ).order_by(
                    VaultFolderItem.manual_order.is_(None),
                    VaultFolderItem.manual_order,
                    VaultFolderItem.media_id,
                )
            )).scalars().all()
        candidate_ids = [int(m) for m in f_rows if int(m) not in full_excl]
        if not candidate_ids:
            return None, "p15_folder_exhausted"
        for i in range(0, len(candidate_ids), 400):
            chunk = candidate_ids[i:i + 400]
            async with get_session() as s:
                rows = (await s.execute(
                    select(VaultItem).where(
                        VaultItem.account_id == aid,
                        VaultItem.media_id.in_(chunk),
                        VaultItem.kind == "video",
                        VaultItem.describe_status == "described",
                        VaultItem.removed_at.is_(None),
                    )
                )).scalars().all()
                s.expunge_all()
            by_id = {int(r.media_id): r for r in rows}
            for mid in chunk:
                vi = by_id.get(mid)
                if vi is not None and _vault_row_is_live_bonus_video(vi, pool.denied):
                    return mid, "ok"
        return None, "p15_folder_exhausted"

    page_size = 200
    offset = 0
    while True:
        async with get_session() as s:
            q = select(VaultItem).where(
                VaultItem.account_id == aid,
                VaultItem.kind == "video",
                VaultItem.describe_status == "described",
                VaultItem.removed_at.is_(None),
            )
            if full_excl and len(full_excl) <= 400:
                q = q.where(VaultItem.media_id.notin_(sorted(full_excl)))
            q = (
                q.order_by(VaultItem.created_at.desc(), VaultItem.media_id.desc())
                .offset(offset)
                .limit(page_size)
            )
            rows = (await s.execute(q)).scalars().all()
            s.expunge_all()
        if not rows:
            break
        for vi in rows:
            mid = int(vi.media_id)
            if mid in full_excl:
                continue
            if not _vault_row_is_live_bonus_video(vi, pool.denied):
                continue
            return mid, "ok"
        if len(rows) < page_size:
            break
        offset += page_size
    return None, "p15_no_unseen_bonus_video"


# ── P14: Hidden System Detour Catalog Item Helper ────────────────────────────


async def get_detour_script_id(account_id: str) -> int | None:
    aid = str(account_id)
    async with get_session() as s:
        row = (await s.execute(
            select(CatalogScript.id).where(
                CatalogScript.account_id == aid,
                CatalogScript.series_key == DETOUR_SERIES_KEY,
            ).limit(1)
        )).scalar_one_or_none()
    return int(row) if row is not None else None


async def ensure_detour_catalog_item(
    account_id: str,
    media_id: int,
    *,
    label: str,
    description: str,
    duration_sec: int,
    price_cents: int,
    kind: str = "video",
) -> tuple[int, int]:
    """Ensure a permanent `(detour_script_id, catalog_item_id)` exists for a P14
    bespoke detour PPV so `ContentOffer.item_id` satisfies its NOT NULL FK
    without ever appearing in `ai_chatter`'s singles (`script_id IS NULL`) or
    operator script lists. Called ONLY right before live wire send (never on dry_run)."""
    aid, mid = str(account_id), int(media_id)
    now = datetime.utcnow()
    mids_json = json.dumps([mid])
    async with get_session() as s:
        await _ppv_reconcile.begin_immediate(s)
        script = (await s.execute(
            select(CatalogScript).where(
                CatalogScript.account_id == aid,
                CatalogScript.series_key == DETOUR_SERIES_KEY,
            ).limit(1)
        )).scalar_one_or_none()
        if script is None:
            script = CatalogScript(
                account_id=aid,
                name=f"{DETOUR_SERIES_KEY}:v1",
                series_key=DETOUR_SERIES_KEY,
                version=1,
                status="system",
                plan_json=json.dumps({"system": True, "display_name": "P14 Detours"}),
                created_at=now,
                updated_at=now,
            )
            s.add(script)
            await s.flush()
        sid = int(script.id)

        existing = (await s.execute(
            select(CatalogItem).where(
                CatalogItem.account_id == aid,
                CatalogItem.script_id == sid,
                CatalogItem.media_ids == mids_json,
            ).limit(1)
        )).scalar_one_or_none()
        if existing is not None:
            return sid, int(existing.id)

        item = CatalogItem(
            account_id=aid,
            script_id=sid,
            position=None,
            kind=str(kind or "video"),
            label=str(label or f"Detour {mid}")[:120],
            description_for_ai=str(description or "")[:500] or None,
            media_ids=mids_json,
            preview_media_ids="[]",
            price_cents=max(0, int(price_cents)),
            is_free_teaser=False,
            duration_sec=int(duration_sec) if duration_sec else None,
            enabled=False,
            created_at=now,
            updated_at=now,
        )
        s.add(item)
        await s.flush()
        return sid, int(item.id)
