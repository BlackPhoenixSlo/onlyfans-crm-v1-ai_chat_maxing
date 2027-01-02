"""Build the common action result documented in fan_sandbox.worker.

Import service code only after the worker has installed the clock and guards.
"""
from __future__ import annotations

import datetime as _dt
import json
from collections import defaultdict
from typing import Any

from . import reasons

_TUNING_KEYS = (
    "jev_inbound_asked", "jev_inbound_scores", "jev_inbound_unavailable",
    "jev_photo_unavailable", "jev_money_labels", "jev_thresholds",
    "jev_outbound_scores", "jev_outbound_attempts", "jev_outbound_logged_ids",
    "jev_outbound_missing_ids", "jev_outbound_unavailable", "jev_outbound_logged",
    "jev_outbound_missing", "draft_blocked", "draft_block_rule", "draft_block_rules",
)
_STOP_COUNTERS = {
    "hard_stops": "hard_stop", "letdown_stops": "letdown_stop",
    "spend_regret_stops": "spend_regret",
}
# The last three only drop the offer. The turn still goes on to write a reply.
_GATE_COUNTERS = {
    **_STOP_COUNTERS, "gate_blocked": "gate_blocked",
    "customs_owed_skips": "customs_owed", "spend_capped": "spend_capped",
}
_RUN_TUNING = ("jev_outbound_logged", "jev_outbound_missing", "jev_outbound_unavailable")


async def resolve_models(account_id: str, engine: str) -> dict[str, dict[str, str]]:
    import llm_client
    from automations import _common, _script_jev

    from . import meta

    out = {}
    for purpose in meta.ENGINE_PURPOSES[engine]:
        model = await _common.resolve_model(account_id, purpose)
        out[purpose] = {"model": model, "provider": llm_client.MODELS[model].provider}
    out["classifier"] = {"model": _script_jev.MODEL, "provider": "typesafe"}
    return out


def job_details(raw_payload: str) -> tuple[str, int | None]:
    """Project only scheduling metadata. A resume can carry a private draft."""
    import automation_executor as ax
    import webhook_dispatch

    payload, error = ax._parse_claimed_payload(raw_payload)
    if error:
        return "malformed", None
    if payload.get("rhythm_resume"):
        return "rhythm_resume", None
    for key in webhook_dispatch._NON_REPLY_PAYLOAD_KEYS:
        value = payload.get(key)
        if value is None:
            continue
        if key == "timer":
            return f"timer:{value}", None
        if key in ("post_buy", "aftercare"):
            return key, int(value) if str(value).isdigit() else None
        return {"nudge_fan_ids": "nudge", "_reconcile_issuer": "reconcile"}.get(key, key), None
    return "reply", None


def _wait(reason, until, now, job_id=None):
    return {
        "reason": reason, "until": until.isoformat(), "job_id": job_id,
        "wait_s": max(0.0, (until - now).total_seconds()),
    }


async def current_resume(account_id, fan_id, now):
    """The queued wake of her current rhythm pause, or None.

    `held` is True only while she is away. Ordinary reply pacing books the same kind
    of job with the same counter, so the stored context is what tells them apart."""
    import automation_registry as reg
    from automations import ai_chatter, rhythm
    from db.engine import get_session
    from db.models import RhythmState, ScheduledJob
    from sqlalchemy import select

    async with get_session() as s:
        state = await s.get(RhythmState, (account_id, fan_id))
        if state is None or state.wake_at is None or state.wake_at <= now:
            return None
        rows = (await s.execute(select(
            ScheduledJob.id, ScheduledJob.kind, ScheduledJob.payload_json, ScheduledJob.run_at,
        ).where(
            ScheduledJob.account_id == account_id, ScheduledJob.status == "pending",
        ).order_by(ScheduledJob.run_at, ScheduledJob.id))).all()
    if not (await ai_chatter._load_config(account_id)).get("rhythm_enabled"):
        return None
    for job_id, kind, payload, run_at in rows:
        if (reg.canonical_kind(str(kind)) == "ai_chatter"
                and job_details(payload)[0] == "rhythm_resume"
                and rhythm.resume_is_current(state.wake_at, run_at)):
            return {
                "job_id": int(job_id), "run_at": run_at, "context": state.context,
                "held": state.context in (rhythm.CONTEXT_UNAVAILABLE, rhythm.CONTEXT_STEPOUT),
            }
    return None


async def _rhythm_wait(account_id, fan_id, now):
    from automations import ai_chatter, rhythm

    resume = await current_resume(account_id, fan_id, now)
    if resume is None or not resume["held"]:
        return None
    reason = "rhythm_stepout"
    if resume["context"] == rhythm.CONTEXT_UNAVAILABLE:
        cfg = await ai_chatter._load_config(account_id)
        row = await ai_chatter.load_cfg_row(account_id)
        offset = rhythm.tz_offset_for(row.timezone, row.utc_offset, now)
        window = await ai_chatter.sleep_window(
            account_id, offset, cfg.get("sleep_window"), cfg.get("rhythm_sleep_source") or "default",
        )
        ctx = rhythm.RhythmCtx(
            account_id=account_id, fan_id=fan_id, sleep_window=window,
            tz_offset_minutes=offset, no_sleep=bool(cfg.get("rhythm_no_sleep")),
        )
        asleep = rhythm.sleeping_pause(ctx, resume["run_at"], now)
        reason = "rhythm_asleep" if asleep else "rhythm_away"
    return _wait(reason, resume["run_at"], now, resume["job_id"])


def _skip(engine, source, reason, job_id=None, *, until=None, detail=None):
    return {
        "engine": engine, "source": source, "reason": reason, "job_id": job_id,
        "until": until, "detail": detail,
    }


async def _dispatch_skip(account_id, fan_id, engine, now, errors):
    """The dispatcher returns no status when it deliberately queues nothing."""
    from automations import ai_chatter
    from db.engine import get_session
    from db.models import Fan

    async with get_session() as s:
        fan = await s.get(Fan, (account_id, fan_id))
    if errors:
        return _skip(engine, "dispatch", "error:" + errors[0]["type"]), None
    if fan is not None:
        if fan.is_muted or fan.creator_check_status == "creator":
            return _skip(engine, "dispatch", "muted_creator"), None
        if engine == "ai_chatter":
            gate = await ai_chatter.gate_for(account_id)
            if gate is not None and (fan.lifetime_spend_cents or 0) >= gate:
                return _skip(engine, "dispatch", "spend_gate"), None
        if fan.automation_paused_until and fan.automation_paused_until > now:
            wait = _wait("paused", fan.automation_paused_until, now)
            return _skip(engine, "dispatch", "paused", until=wait["until"]), wait
    return _skip(engine, "dispatch", "dispatch_skipped"), None


def _run_skips(run, wait, rows, why):
    """Every reason this run gives, in the order fan_sandbox.worker documents. The
    first one is the run's primary reason."""
    stats, silent = run["result"], not run["sent_message_ids"]
    out = {}

    def add(reason, *, source="run_stats", until=None, detail=None):
        out.setdefault(str(reason), _skip(
            run["kind"], source, str(reason), run["job_id"], until=until, detail=detail))

    if silent:
        for row in reversed(rows):
            add(row.reason or row.gate_blocked or row.action, source="journal", detail=row.gate_blocked)
    if stats.get("rhythm_deferred") or stats.get("rhythm_waiting"):
        if wait:
            add(wait["reason"], source="rhythm", until=wait["until"])
        else:
            add("rhythm_deferred" if stats.get("rhythm_deferred") else "rhythm_waiting", source="rhythm")
    if stats.get("cap_stopped") or stats.get("cap_hit") or stats.get("status") == "cap_stopped":
        add("cap_stopped")
    if stats.get("reason") and (stats.get("status") == "skipped" or silent):
        add(stats["reason"])
    if silent and why:
        add(why, source="reservation")
    for key, count in stats.items():
        if (key.startswith("skipped_") or key in ("requeued", "nudge_skipped")) and count:
            add("spend_gate" if key == "skipped_whale" else key)
    if silent:
        for key, reason in _STOP_COUNTERS.items():
            if stats.get(key):
                add(reason)
        if stats.get("quota_enforced") and stats.get("quota_held"):
            add("quota_held", detail=",".join(sorted(stats.get("quota_reasons") or {})))
    for key, count in (stats.get("stale_drops") or {}).items():
        if count:
            add(f"stale_drop:{key}")
    if silent:
        for key in ("blocked_banned", "dropped_empty", "unbacked_stripped"):
            if stats.get(key):
                add(key)
        for key, count in (stats.get("fallback_reasons") or {}).items():
            if count:
                add(key, detail="fallback_reason")
    if stats.get("status") == "error" or stats.get("errors"):
        add("run_error")
    if silent and not out and run["subtype"] != "reconcile":
        add("no_candidates" if stats.get("candidates", 1) == 0 else "no_send")
    return list(out.values())


def _decision(run):
    stats = run["result"]
    subtype = run["subtype"]
    tuning = dict.fromkeys(_TUNING_KEYS)
    if run["kind"] == "script_chatter":
        tuning.update({key: stats.get(key) for key in _RUN_TUNING})
    return {
        "engine": run["kind"], "job_id": run["job_id"], "run_id": stats.get("run_id"),
        "event_type": "inbound" if subtype == "reply" else subtype,
        "action": "skip", "reason": None, "until": None,
        "sent_message_ids": [], "offer_id": run["offer_id"],
        "price_cents": None, "intended_price_cents": None, "intended_reason": None,
        "phase_before": None, "phase_after": None, "gate_blocked": None, **tuning,
    }


def is_unlock(row):
    from automations import _script_fsm
    return row.event_type == _script_fsm.EV_UNLOCK_VERIFIED


def _ids_by_row(rows, sent_ids):
    """Share a run's messages out over its send rows. The journal stores only the last
    bubble of a send, so a row owns everything since the previous row's message."""
    sends = sorted((r for r in rows if r.sent_message_id in sent_ids and not is_unlock(r)),
                   key=lambda r: sent_ids.index(r.sent_message_id))
    out, start = {}, 0
    for i, row in enumerate(sends):
        end = len(sent_ids) if i == len(sends) - 1 else sent_ids.index(row.sent_message_id) + 1
        out[row.id] = sent_ids[start:end]
        start = end
    return out


def _journal_decision(run, row, mids):
    out = _decision(run)
    details = json.loads(row.details_json or "{}")
    for key in (*_TUNING_KEYS, "intended_price_cents", "intended_reason"):
        if key in details:
            out[key] = details[key]
    for key in ("event_type", "action", "reason", "offer_id", "price_cents",
                "phase_before", "phase_after", "gate_blocked"):
        out[key] = getattr(row, key)
    if not mids:
        out["reason"] = row.reason or row.gate_blocked or row.action
    out["sent_message_ids"] = mids
    return out


def _run_decision(run, skips, prices, offers):
    out = _decision(run)
    stats, mids = run["result"], run["sent_message_ids"]
    out["sent_message_ids"] = mids
    out["gate_blocked"] = next((name for key, name in _GATE_COUNTERS.items() if stats.get(key)), None)
    if mids:
        priced = next((mid for mid in mids if prices[mid] > 0), None)
        if priced is not None:
            out.update(action="offer", price_cents=prices[priced], offer_id=offers.get(priced))
        elif stats.get("unlocked_ppv") or stats.get("unlocked_tip"):
            out["action"] = "unlock"
        elif run["subtype"] in ("nudge", "post_buy", "post_buy_tx", "aftercare"):
            out["action"] = run["subtype"]
        else:
            out["action"] = "reply"
    elif skips:
        first = skips[0]
        out.update(reason=first["reason"], until=first["until"])
        if first["source"] == "rhythm":
            out["action"] = "defer"
    else:
        out.update(action="reconcile", reason="reconcile_only")
    return out


def _is_failure(code):
    return code == "run_error" or code.startswith("error:") or reasons.is_crash(code)


def run_failed(run, row, decision):
    """Script Chatter also counts ordinary stops in `errors`. AI Chatter counts only failures
    there, and its run still ends as `ok`."""
    if run["sent_message_ids"] or (row is not None and is_unlock(row)):
        return False
    stats = run["result"]
    return ("error" in (run.get("status"), stats.get("status")) or decision["reason"] == "run_error"
            or (row is None and _is_failure(str(decision["reason"])))
            or (run["kind"] == "ai_chatter" and bool(stats.get("errors"))))


def action_failed(result):
    """An action which sent nothing ended with a failure the owner is told about, and not
    with a decision of the engine."""
    code = result["no_reply_reason"] or ""
    return bool(result["leaks"] or result["run_failed"] or _is_failure(code)
                or (not code and result["errors"]))


def decide_run(run, rows, wait, why, prices, offers):
    """What a run decided, each with its journal row or None, and the reasons it gives."""
    own = [row for row in rows if not is_unlock(row)]
    ids = _ids_by_row(rows, run["sent_message_ids"])
    skips = _run_skips(run, wait, own, None if own else why)
    pairs = [(row, _journal_decision(run, row, ids.get(row.id, []))) for row in rows]
    if not own or (run["sent_message_ids"] and not ids):
        pairs.append((None, _run_decision(run, skips, prices, offers)))
    return pairs, skips


async def _reservation_reasons(s, account_id, fan_id, runs):
    """A script turn stopped before the wire leaves its reason only here. The stored
    meta can also hold the written text, so nothing but `why` is read."""
    from sqlalchemy import func, select
    from db.models import ScriptEffectReservation as Reservation

    script_runs = [r for r in runs if r["kind"] == "script_chatter"]
    if not script_runs:
        return {}
    started = [(_dt.datetime.fromisoformat(r["ran_at"]), r["job_id"]) for r in script_runs]
    rows = await s.execute(select(
        Reservation.updated_at, func.json_extract(Reservation.meta_json, "$.why"),
    ).where(
        Reservation.account_id == account_id, Reservation.fan_id == fan_id,
        Reservation.status.in_(("cancelled", "failed", "suppressed")),
        Reservation.updated_at >= started[0][0],
    ).order_by(Reservation.updated_at, Reservation.id))
    out = {}
    for updated_at, why in rows:
        if why:
            out[[job_id for at, job_id in started if at <= updated_at][-1]] = str(why)
    return out


async def _records(account_id, fan_id, runs, prices):
    from sqlalchemy import select
    from db.engine import get_session
    from db.models import ContentOffer, ScriptDecisionJournal as Journal

    journals = defaultdict(list)
    offers = {}
    run_ids = [r["result"]["run_id"] for r in runs
               if r["kind"] == "script_chatter" and r["result"].get("run_id") is not None]
    paid_ids = [mid for mid, cents in prices.items() if cents > 0]
    async with get_session() as s:
        if run_ids:
            rows = await s.scalars(select(Journal).where(
                Journal.account_id == account_id, Journal.fan_id == fan_id,
                Journal.run_id.in_(run_ids),
            ).order_by(Journal.id))
            for row in rows:
                journals[row.run_id].append(row)
        if paid_ids:
            rows = await s.execute(select(ContentOffer.offer_message_id, ContentOffer.id).where(
                ContentOffer.account_id == account_id, ContentOffer.fan_id == fan_id,
                ContentOffer.offer_message_id.in_(paid_ids),
            ))
            offers = dict(rows.all())
        whys = await _reservation_reasons(s, account_id, fan_id, runs)
    return journals, offers, whys


async def build_action_summary(
    *, action_kind: str, account_id: str, fan_id: int, active_engine: str,
    runs: list[dict[str, Any]], sent: list[dict[str, Any]],
    holds: list[dict[str, Any]], errors: list[dict[str, Any]], sandbox_now: _dt.datetime,
    pending: list[dict[str, Any]], jobs_before: int = 0,
) -> dict[str, Any]:
    prices = {m["id"]: round(m["price"] * 100) for m in sent}
    journals, offers, whys = await _records(account_id, fan_id, runs, prices)
    wait = None
    if not sent and active_engine == "ai_chatter":
        wait = await _rhythm_wait(account_id, fan_id, sandbox_now)

    decisions, skipped, deciding, last = [], [], None, None
    for run in runs:
        rows = journals.get(run["result"].get("run_id"), [])
        pairs, skips = decide_run(run, rows, wait, whys.get(run["job_id"]), prices, offers)
        decisions.extend(decision for _, decision in pairs)
        skipped.extend(skips)
        if skips:
            last = (skips[0]["reason"], any(run_failed(run, row, decision) for row, decision in pairs))
            if run["kind"] == active_engine and run["subtype"] in ("reply", "rhythm_resume"):
                deciding = last

    if action_kind in ("message", "tip") and not sent and deciding is None:
        entry, pause = await _dispatch_skip(account_id, fan_id, active_engine, sandbox_now, errors)
        if wait and entry["reason"] == "dispatch_skipped":
            entry = _skip(active_engine, "rhythm", wait["reason"], wait["job_id"], until=wait["until"])
        else:
            wait = pause
        skipped.append(entry)
        deciding = (entry["reason"], False)

    reason, failed = None, False
    if not sent:
        reason, failed = (wait["reason"], False) if wait else deciding or last or (None, False)
        if reason is None and errors:
            reason = "error:" + errors[0]["type"]
        if reason is None and action_kind == "unlock" and any(
                p["job_id"] > jobs_before
                and p["subtype"] not in ("reply", "rhythm_resume", "reconcile") for p in pending):
            reason = "reaction_later"
    return {
        "holds_total_s": round(sum(h["seconds"] for h in holds), 3),
        "skipped": skipped, "wait": wait, "no_reply_reason": reason, "run_failed": failed,
        "decisions": decisions,
    }
