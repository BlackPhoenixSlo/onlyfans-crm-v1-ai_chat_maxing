"""Isolated sandbox worker process (`python -m fan_sandbox.worker`, cwd `service/`).

Reads one JSON action on stdin, writes one JSON result line on stdout, logs on stderr.
Refuses to start unless DATABASE_URL and CHATTERLY_DB_URL both point at
`<dir>/sandboxes/<account_id>.db` and FAN_SANDBOX_SOURCE_DB is another file.
The action's `spend` is the AI budget the relay hands over, see `spend.budget`.

Actions: message {text}, unlock {message_id}, tip {amount_cents, text}, run {kind},
skip_time {seconds}, set_engine {engine}, drain, sync. unlock takes the price from the
stored message. run queues the normal sweep of a kind for the test fan only. An unlock
or tip cut off after its payment was stored is completed by the next action. The same
unlock or tip sent again is that one, not a second payment. When the payment could not
be stored, no engine runs and errors holds PaymentNotStored.

For AI replies the sandbox sets reply_owner=NULL, enabled=true and mode="always".
Seed and re-copy turn off vault_meaning_enabled because workers have no deepinfra
key. The engine owns day_log_json after seed and checks the creator-local date.

Both engines return the following JSON on completed actions. UTC timestamps
are naive ISO strings on the sandbox clock. A refused re-copy instead returns
ok=false, needs_start_over=true and reason, with no action taken.

    ok: bool, needs_start_over: false, account_id: str, sentinel_fan_id: int
    engine: script_chatter | ai_chatter, engine_choice: engine | account
    inbound_message_id: int?, clock_offset_s: float, sandbox_now: timestamp
    sent: [{id, fan_id, text, price (dollars), media_files: [id], ...}]
    holds: [{account_id, fan_id, seconds, typing_indicator}], holds_total_s: float
    pending: [{job_id, kind, run_at, subtype}]
    not_run: [{job_id, kind, canonical_kind, run_at, reason: not_allowlisted}]
    runs: [{job_id, kind, instant, run_at, ran_at, subtype, offer_id?,
            sent_message_ids, result: executor stats}]
    skipped: [{engine, source, job_id?, reason, until?, detail?}]
            source: journal | rhythm | run_stats | reservation | dispatch
    no_reply_reason: str? (null after any send, set for every message with no send)
    wait: null | {reason, until, wait_s, job_id?}
          reason: rhythm_asleep | rhythm_away | rhythm_stepout | paused
    decisions: [{engine, job_id, run_id?, event_type, action, reason?, until?,
                 sent_message_ids: [id], offer_id?, price_cents?, intended_price_cents?,
                 intended_reason?, phase_before?, phase_after?, gate_blocked?,
                 plus tuning fields below}]
    errors: [{where, type, ...}], leaks: [object], client_calls: [object], metrics: object
    models: {purpose: {model, provider}} for each purpose the engine asks, plus classifier

A question mark denotes a nullable value, every key is always present.

Clock: a message action jumps ordinary reply delays and short cooldowns, including
a pacing delay the AI engine books after writing, and sends in the same action. It
stops when she is asleep, on a break or stepped out. Then wait is set and the reply
stays pending until skip_time advances by wait.wait_s. wait.job_id names the resume
job, while skipped names the run which met the pause. A fan pause has no job.
tip, run of the active engine and unlock with ai_chatter do the same. Any other unlock
or run only runs what is due, and its later timers wait for skip_time.

Decisions: a script run has one per journal row. A run with no row of its own, and
every AI run, has one built from executor stats.
  sent_message_ids: only messages this run sent, all bubbles included. Over all
    decisions each id in sent appears exactly once.
  event_type unlock_verified: an extra row for a payment the run found. It sent
    nothing. offer_id is the paid offer and price_cents is what that offer cost. The
    run still has its own decision beside it.
  price_cents: otherwise the price sent, 0 or null when nothing priced was sent.
  reason: why the run sent nothing. On a script row that sent, why it chose the
    action. Null on an AI send. reconcile_only for bookkeeping runs.
  until: set when wait holds this run.
  gate_blocked: the gate which refused the offer or the draft. For AI, gate_blocked,
    customs_owed and spend_capped drop only the offer, so they never explain silence
    and can stand beside a sent reply.
  intended_price_cents, intended_reason: script only. What a refused step would have
    asked and why it was chosen, beside reason "blocked:<gate>".

Primary reason of a silent run, first match wins. skipped lists a run's reasons in
this order and its decision takes the first:
  1. reason of its last own journal row
  2. rhythm pause: wait.reason, else rhythm_deferred or rhythm_waiting
  3. cap_stopped
  4. reason returned by the run
  5. reason stored on the script effect reservation (stopped before the wire)
  6. skipped_*, spend_gate, requeued, nudge_skipped
  7. hard_stop, letdown_stop, spend_regret
  8. quota_held
  9. stale_drop:<kind>
  10. blocked_banned, dropped_empty, unbacked_stripped
  11. writer fallback reason (detail fallback_reason)
  12. run_error
  13. no_candidates when the run counted none, else no_send
no_reply_reason is wait.reason if wait is set, else the primary reason of the last
reply run of the active engine. A message which queued no such run has a dispatch
entry instead: error:<type>, muted_creator, spend_gate, paused or dispatch_skipped.
run_failed is true when that reason comes from a run which failed.
A tip counts as a message. Other actions use the last run which gave a reason, and null
when none did. An unlock then gives reaction_later if a follow-up it created is pending.
inbound_message_id is set for message and tip.

Tuning fields, all nullable and all null for AI: jev_inbound_asked,
jev_inbound_scores, jev_inbound_unavailable, jev_photo_unavailable,
jev_money_labels, jev_thresholds, jev_outbound_scores, jev_outbound_attempts,
jev_outbound_logged_ids, jev_outbound_missing_ids, jev_outbound_unavailable,
jev_outbound_logged, jev_outbound_missing, draft_blocked, draft_block_rule and
draft_block_rules. Script values come from the recorded turn and run.
"""
from __future__ import annotations

import asyncio
import dataclasses
import datetime as _dt
import json
import logging
import math
import os
import resource
import sys
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

from . import clock, events as sb_events, guards, meta, result as sb_result, spend

log = logging.getLogger("of-relay.fan_sandbox.worker")

ALLOWLIST_KINDS = frozenset({"script_chatter", "ai_chatter"})
_DRAIN_JOB_LIMIT = 50


class _ActionErrorLogHandler(logging.Handler):
    """Captures exception type + logger name from swallowed-exception warnings
    without ever copying message text or row contents into the action result."""

    def __init__(self, sink: list[dict[str, str]]) -> None:
        super().__init__(level=logging.WARNING)
        self._sink = sink

    def emit(self, record: logging.LogRecord) -> None:
        if not record.exc_info or record.exc_info[0] is None:
            return
        if not record.name.startswith("of-relay.") or record.name.startswith("of-relay.fan_sandbox"):
            return
        self._sink.append(
            {
                "where": f"log:{record.name}",
                "type": str(record.exc_info[0].__name__),
            }
        )


def _parse_sqlite_url(url: str, expected_prefix: str) -> Path:
    if not url or not url.startswith(expected_prefix):
        raise ValueError(f"must start with {expected_prefix!r}")
    rest = url[len(expected_prefix):]
    if not rest or ":memory:" in rest or "mode=memory" in rest:
        raise ValueError("in-memory SQLite URL is not allowed")
    path_part = rest.split("?", 1)[0]
    if not path_part:
        raise ValueError("empty SQLite database path")
    return Path(path_part).resolve()


def validate_env(env: dict[str, str] | None = None) -> tuple[Path, Path, str]:
    src_env = os.environ if env is None else env
    db_url = (src_env.get("DATABASE_URL") or "").strip()
    sync_url = (src_env.get("CHATTERLY_DB_URL") or "").strip()
    source_raw = (src_env.get("FAN_SANDBOX_SOURCE_DB") or "").strip()

    if not db_url:
        raise RuntimeError("refused: DATABASE_URL is unset")
    if not sync_url:
        raise RuntimeError("refused: CHATTERLY_DB_URL is unset")
    if not source_raw:
        raise RuntimeError("refused: FAN_SANDBOX_SOURCE_DB is unset")

    async_path = _parse_sqlite_url(db_url, "sqlite+aiosqlite:///")
    sync_path = _parse_sqlite_url(sync_url, "sqlite:///")
    if async_path != sync_path:
        raise RuntimeError(
            f"refused: DATABASE_URL ({async_path}) != CHATTERLY_DB_URL ({sync_path})"
        )
    source_path = Path(source_raw).resolve()
    if source_path == async_path:
        raise RuntimeError("refused: sandbox path equals FAN_SANDBOX_SOURCE_DB")
    if not source_path.is_file():
        raise RuntimeError(f"refused: FAN_SANDBOX_SOURCE_DB does not exist: {source_path}")
    if async_path.exists() and os.path.samefile(source_path, async_path):
        raise RuntimeError("refused: sandbox file and source file are the same inode")
    if async_path.parent.name != "sandboxes":
        raise RuntimeError(
            f"refused: sandbox path {async_path} must live directly inside a 'sandboxes/' directory"
        )
    if async_path.suffix != ".db" or not async_path.stem or async_path.stem.startswith("."):
        raise RuntimeError(f"refused: invalid sandbox filename {async_path.name!r}")

    return async_path, source_path, async_path.stem


def _peak_rss_mb() -> float:
    rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    if sys.platform == "darwin":
        return rss / (1024.0 * 1024.0)
    return rss / 1024.0


async def _await_background_tasks(
    before_tasks: set[asyncio.Task], wake_tasks: set[Any]
) -> list[dict[str, str]]:
    errors: list[dict[str, str]] = []
    cur = asyncio.current_task()
    for rounds_left in range(8, -1, -1):
        pending = [
            t
            for t in asyncio.all_tasks()
            if t is not cur and t not in before_tasks and t not in wake_tasks and not t.done()
        ]
        if not pending:
            break
        if not rounds_left:
            errors.append({"where": "background_task", "type": "BackgroundTasksPending"})
            break
        outcomes = await asyncio.gather(*pending, return_exceptions=True)
        for out in outcomes:
            if isinstance(out, BaseException) and not isinstance(out, asyncio.CancelledError):
                errors.append({"where": "background_task", "type": type(out).__name__})

    for wt in list(wake_tasks):
        if hasattr(wt, "done") and not wt.done():
            wt.cancel()
    if wake_tasks:
        await asyncio.gather(*list(wake_tasks), return_exceptions=True)
    return errors


async def _earliest_pending_reply_job_run_at(
    account_id: str, active_engine: str
) -> _dt.datetime | None:
    """An ordinary reply delay can be a queued reply or the current rhythm resume."""
    from sqlalchemy import select

    import automation_registry as reg
    from db.engine import get_session
    from db.models import ScheduledJob

    async with get_session() as s:
        rows = (
            await s.execute(
                select(ScheduledJob.kind, ScheduledJob.payload_json, ScheduledJob.run_at)
                .where(
                    ScheduledJob.account_id == account_id,
                    ScheduledJob.status == "pending",
                )
                .order_by(ScheduledJob.run_at.asc(), ScheduledJob.id.asc())
            )
        ).all()

    due = []
    if active_engine == "ai_chatter":
        resume = await sb_result.current_resume(account_id, meta.SENTINEL_FAN_ID, clock.utcnow())
        if resume and not resume["held"]:
            due.append(resume["run_at"])
    for raw_kind, raw_pj, run_at in rows:
        canon = reg.canonical_kind(str(raw_kind))
        if canon not in ALLOWLIST_KINDS or canon != active_engine:
            continue
        if sb_result.job_details(raw_pj)[0] == "reply":
            due.append(run_at)
            break
    return min(due, default=None)


async def _drain_until(
    account_id: str,
    sandbox_path: Path,
    target: _dt.datetime,
    *,
    phase_name: str,
    budget: list[int],
    skipped_ids: set[int],
    sent_items: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[dict[str, str]], bool]:
    """Drain every pending allowlisted job with `run_at <= target` in `(run_at, id)`
    order, advancing and persisting the sandbox clock to each job's `run_at` when later
    than now, and claiming each job through `automation_executor.run_once`."""
    from sqlalchemy import select

    import automation_executor as ax
    import automation_registry as reg
    import webhook_dispatch
    from db.engine import get_session
    from db.models import ScheduledJob

    runs: list[dict[str, Any]] = []
    not_run: list[dict[str, Any]] = []
    errors: list[dict[str, str]] = []
    reply_resolved = False

    while True:
        async with get_session() as s:
            rows = (
                await s.execute(
                    select(
                        ScheduledJob.id,
                        ScheduledJob.kind,
                        ScheduledJob.payload_json,
                        ScheduledJob.run_at,
                    )
                    .where(
                        ScheduledJob.account_id == account_id,
                        ScheduledJob.status == "pending",
                        ScheduledJob.run_at <= target,
                    )
                    .order_by(ScheduledJob.run_at.asc(), ScheduledJob.id.asc())
                )
            ).all()

        picked = None
        for r in rows:
            jid_int = int(r[0])
            if jid_int in skipped_ids:
                continue
            canon = reg.canonical_kind(str(r[1]))
            if canon not in ALLOWLIST_KINDS:
                skipped_ids.add(jid_int)
                not_run.append(
                    {
                        "job_id": jid_int,
                        "kind": str(r[1]),
                        "canonical_kind": canon,
                        "run_at": r[3].isoformat() if r[3] else None,
                        "reason": "not_allowlisted",
                    }
                )
                continue
            picked = (jid_int, canon, r[2], r[3])
            break

        if picked is None:
            break

        if budget[0] >= _DRAIN_JOB_LIMIT:
            errors.append(
                {
                    "where": phase_name,
                    "type": "DrainLimitExceeded",
                    "message": f"stopped after {_DRAIN_JOB_LIMIT} jobs during {phase_name}",
                }
            )
            break

        jid_int, canon, raw_pj, job_run_at = picked
        if job_run_at is not None and job_run_at > clock.utcnow():
            new_off, delta = clock.advance_to(job_run_at)
            if delta > 0.0:
                meta.write_clock_offset(sandbox_path, new_off)

        budget[0] += 1
        ran_at_iso = clock.utcnow().isoformat()
        sent_before = len(sent_items)
        subtype, offer_id = sb_result.job_details(raw_pj)
        is_instant = isinstance(raw_pj, str) and (ax._INSTANT_NEEDLE in raw_pj)
        before_job_tasks = set(asyncio.all_tasks())
        try:
            if is_instant:
                res = await ax.run_once(account_id, canon, instant_job_id=jid_int)
            else:
                res = await ax.run_once(account_id, canon, require_job=True)
        except Exception as exc:
            errors.append({"where": f"run_once:{canon}", "type": type(exc).__name__})
            continue
        finally:
            errors.extend(await _await_background_tasks(before_job_tasks, webhook_dispatch._wake_tasks))

        claimed_jid = res.get("job_id") if isinstance(res, dict) else None
        if claimed_jid is None or int(claimed_jid) != jid_int:
            errors.append(
                {
                    "where": f"claim:{canon}",
                    "type": "ClaimMismatch",
                    "message": f"picked job {jid_int}, claimed {claimed_jid!r}",
                }
            )
            break

        sent_slice = sent_items[sent_before:]
        # A later queued reply must not pull the clock past a pause she is away for.
        if subtype in ("reply", "rhythm_resume") and sent_slice:
            reply_resolved = True
        if subtype in ("reply", "rhythm_resume") and (
            res.get("rhythm_deferred") or res.get("rhythm_waiting")
        ):
            resume = await sb_result.current_resume(
                account_id, meta.SENTINEL_FAN_ID, clock.utcnow())
            reply_resolved = reply_resolved or bool(resume and resume["held"])

        run = {
            "job_id": jid_int,
            "kind": canon,
            "subtype": subtype,
            "offer_id": offer_id,
            "sent_message_ids": [m["id"] for m in sent_slice],
            "instant": is_instant,
            "run_at": job_run_at.isoformat() if job_run_at else None,
            "ran_at": ran_at_iso,
            "result": res,
        }
        runs.append(run)
        if res.get("status") == "error":
            errors.append(
                {
                    "where": f"run_once:{canon}",
                    "type": str(res.get("reason") or "RunError"),
                }
            )
        elif canon == "ai_chatter" and res.get("errors"):
            errors.append({"where": f"run_once:{canon}", "type": "RunError"})

    return runs, not_run, errors, reply_resolved


async def _drain_answer(
    account_id: str, sandbox_path: Path, engine: str, *, phase_name: str, wait_for_reply: bool,
    skipped_ids: set[int], sent_items: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[dict[str, str]]]:
    """Run what is due now. With `wait_for_reply`, also jump to a reply of `engine` which
    only waits out an ordinary delay."""
    budget = [0]
    runs, not_run, errors, resolved = await _drain_until(
        account_id, sandbox_path, clock.utcnow(), phase_name=phase_name,
        budget=budget, skipped_ids=skipped_ids, sent_items=sent_items,
    )
    while wait_for_reply and not resolved and not any(
        e.get("type") in ("DrainLimitExceeded", "ClaimMismatch") for e in errors
    ):
        reply_due_at = await _earliest_pending_reply_job_run_at(account_id, engine)
        if reply_due_at is None:
            break
        more_runs, more_not_run, more_errors, resolved = await _drain_until(
            account_id, sandbox_path, max(clock.utcnow(), reply_due_at), phase_name=phase_name,
            budget=budget, skipped_ids=skipped_ids, sent_items=sent_items,
        )
        runs.extend(more_runs)
        not_run.extend(more_not_run)
        errors.extend(more_errors)
        if not more_runs:
            break
    return runs, not_run, errors


async def _collect_remaining_jobs(
    account_id: str,
    skipped_ids: set[int],
    not_run: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    from sqlalchemy import select

    import automation_registry as reg
    from db.engine import get_session
    from db.models import ScheduledJob

    pending_out: list[dict[str, Any]] = []
    now_after = clock.utcnow()
    async with get_session() as s:
        rem_rows = (
            await s.execute(
                select(
                    ScheduledJob.id,
                    ScheduledJob.kind,
                    ScheduledJob.payload_json,
                    ScheduledJob.run_at,
                )
                .where(
                    ScheduledJob.account_id == account_id,
                    ScheduledJob.status == "pending",
                )
                .order_by(ScheduledJob.run_at.asc(), ScheduledJob.id.asc())
            )
        ).all()

    for jid, raw_kind, raw_pj, run_at in rem_rows:
        jid_int = int(jid)
        canon = reg.canonical_kind(str(raw_kind))
        if canon in ALLOWLIST_KINDS:
            pending_out.append(
                {
                    "job_id": jid_int,
                    "kind": canon,
                    "run_at": run_at.isoformat() if run_at else None,
                    "subtype": sb_result.job_details(raw_pj)[0],
                }
            )
        elif jid_int not in skipped_ids and run_at is not None and run_at <= now_after:
            skipped_ids.add(jid_int)
            not_run.append(
                {
                    "job_id": jid_int,
                    "kind": str(raw_kind),
                    "canonical_kind": canon,
                    "run_at": run_at.isoformat(),
                    "reason": "not_allowlisted",
                }
            )
    return pending_out


def _disable_model_failover() -> None:
    """A key passed for a side question must not let its provider write the reply."""
    import llm_client

    for model_id, model in llm_client.MODELS.items():
        if model.fallback_models:
            llm_client.MODELS[model_id] = dataclasses.replace(model, fallback_models=())


def _final(errors: list[dict[str, str]]) -> dict[str, Any]:
    found = list(errors)
    found += [e for e in (*guards.get_key_errors(), *guards.get_guard_errors()) if e not in errors]
    return {"errors": found, "leaks": guards.get_leaks()}


async def _take_over_from_a_dead_worker(account_id: str) -> None:
    """Only one worker runs at a time, so a `running` job here belongs to one that died.
    Its lease on the fan and its unsent reservations would block the requeued job. Live
    waits for both to expire; here the job would run first and the answer would be lost.

    Its last message counts as sent when it is in the send log. What the engine had not
    written down about it is added here, the offer by `recover_orphaned_sent_offers`. The
    job is requeued last: another worker which dies here leaves the rest to the next one."""
    from sqlalchemy import select

    import automation_executor as ax
    from db.engine import get_session
    from db.models import ScheduledJob

    async with get_session() as s:
        cut_off = await s.scalar(
            select(ScheduledJob.kind).where(ScheduledJob.status == "running").limit(1))
    if cut_off is not None:
        await ax.release_fan_lease(account_id, meta.SENTINEL_FAN_ID)
        await _settle_last_send(account_id, cut_off)
    await ax._reconcile_orphans()


async def _settle_last_send(account_id: str, kind: str) -> None:
    from sqlalchemy import select, text

    from attribution import write_outbound_attribution
    from db.engine import get_session
    from db.models import Message, ScriptEffectReservation

    async with get_session() as s:
        last = (await s.execute(text(
            "SELECT at, payload_json FROM fan_sandbox_client_calls "
            "WHERE method = 'send_message' AND response_json IS NOT NULL ORDER BY id DESC LIMIT 1"))).first()
        sent = json.loads(last.payload_json) if last else {}
        sent_at = _dt.datetime.fromisoformat(last.at.rstrip("Z")) if last else _dt.datetime.min
        price_cents = round(sent["price"] * 100) if sent else 0
        effects = (await s.scalars(
            select(ScriptEffectReservation)
            .where(ScriptEffectReservation.status.in_(("reserved", "sent")))
            .order_by(ScriptEffectReservation.updated_at.desc(), ScriptEffectReservation.id.desc()))).all()
        last_effect = next((e for e in effects if e.status == "sent" and e.provider_message_id is None), None)
        # The send log keeps milliseconds only.
        if last_effect is not None and (last_effect.price_cents or 0) == price_cents and sent_at >= (
                last_effect.updated_at.replace(microsecond=last_effect.updated_at.microsecond // 1000 * 1000)):
            last_effect.provider_message_id = sent["id"]
        for effect in effects:
            if effect.status == "reserved" or effect.provider_message_id is None:
                effect.status = "cancelled"
                continue
            if effect.provider_message_id == sent.get("id") and effect.action == "p15_bonus":
                kind = "script_chatter_bonus"
            # The engine leaves younger ones to the run which sent them.
            effect.updated_at = min(effect.updated_at, clock.utcnow() - _dt.timedelta(seconds=120))
        stored = not sent or await s.get(Message, (account_id, meta.SENTINEL_FAN_ID, sent["id"]))
    if not stored:
        await write_outbound_attribution(
            account_id=account_id, fan_id=meta.SENTINEL_FAN_ID, message_id=sent["id"],
            sent_by_employee_id=None, body=sent["text"], price_cents=price_cents,
            created_at=sent_at, automation_kind=kind)


def _store_unanswered(
    sandbox_path: Path, summary: dict[str, Any], engine: str, message_id: int | None,
    pending: list[dict[str, Any]], sandbox_now: _dt.datetime,
) -> None:
    """The outbox has no other record of a planned answer's reason, or of a message which
    the dispatcher dropped. An answer which has a job is not dropped."""
    wait = summary["wait"] if summary["wait"] and summary["wait"]["job_id"] else None
    planned = any(
        job["kind"] == engine and job["subtype"] in ("reply", "rhythm_resume") for job in pending)
    drops = [
        {"engine": entry["engine"], "reason": entry["reason"], "at": sandbox_now.isoformat(),
         "message_id": message_id}
        for entry in summary["skipped"]
        if entry["source"] == "dispatch" and not entry["reason"].startswith("error:")
        and not (planned and entry["reason"] in ("paused", "dispatch_skipped"))]
    if not wait and not drops:
        return
    try:
        meta.write_unanswered(sandbox_path, wait, drops)
    except Exception:
        log.warning("fan_sandbox: could not store why there is no answer", exc_info=True)


async def _run_action_async(
    *,
    sandbox_path: Path,
    source_path: Path,
    account_id: str,
    action: dict[str, Any],
    holds: list[dict[str, Any]],
    import_ms: float,
) -> dict[str, Any]:
    import automation_executor as ax
    import event_transcoder
    import webhook_dispatch
    from db.engine import engine as db_engine

    from . import client as sb_client, seed

    engine_override = action.get("engine")
    if engine_override is not None:
        engine_override = str(engine_override).strip()

    errors: list[dict[str, str]] = []
    err_handler = _ActionErrorLogHandler(errors)
    root_logger = logging.getLogger()
    root_logger.addHandler(err_handler)
    try:
        sres = await seed.seed_or_recopy(
            source_db=source_path,
            sandbox_db=sandbox_path,
            account_id=account_id,
            engine_override=engine_override,
        )
        if sres.needs_start_over:
            return {
                "ok": False,
                "needs_start_over": True,
                "reason": sres.reason,
                "account_id": account_id,
                "errors": [],
                "leaks": [],
                "pending": [],
                "metrics": {
                    "import_ms": import_ms,
                    "seed_ms": sres.seed_ms,
                    "seed_read_tx_ms": sres.seed_read_tx_ms,
                    "recopy_read_tx_ms": sres.recopy_read_tx_ms,
                    "ready_mono": time.monotonic(),
                    "peak_rss_mb": _peak_rss_mb(),
                },
            }

        prior_msgs, initial_unopened = meta.load_persisted_sends(
            sandbox_path, account_id, meta.SENTINEL_FAN_ID
        )

        # The engine may swallow a failed write of a send and still end its run as `ok`.
        def _client_write(method: str, write: Any, *args: Any) -> Any:
            try:
                return write(sandbox_path, *args)
            except Exception as exc:
                errors.append({"where": f"client:{method}", "type": type(exc).__name__})
                raise

        def _on_client_call(method: str, entry: dict[str, Any]) -> None:
            _client_write(method, meta.record_client_call, method, entry)
            if entry["error"]:
                errors.append({"where": f"client:{method}", "type": "NotImplementedError"})

        fake_client = sb_client.SandboxOFClient(
            account_id=account_id,
            id_source=lambda: _client_write("send_message", meta.allocate_message_id),
            on_call=_on_client_call,
            prior_messages=prior_msgs,
            initial_unopened=initial_unopened,
            vault_lists_source=lambda **kw: meta.load_sandbox_vault_lists(
                sandbox_path, account_id, **kw
            ),
            vault_media_source=lambda **kw: meta.load_sandbox_vault_media(
                sandbox_path, account_id, **kw
            ),
        )
        ax._make_client = lambda _aid: fake_client  # type: ignore[assignment]

        await _take_over_from_a_dead_worker(account_id)

        ready_mono = time.monotonic()
        t_act0 = time.perf_counter()

        kind = str(action.get("action") or "sync").strip().lower()
        inbound_message_id: int | None = None
        runs: list[dict[str, Any]] = []
        not_run: list[dict[str, Any]] = []
        pending_jobs: list[dict[str, Any]] = []

        async def _arrive(platform_event: dict[str, Any]) -> None:
            before_tasks = set(asyncio.all_tasks())
            try:
                await event_transcoder.transcode(platform_event)
            except Exception as exc:
                errors.append({"where": "transcode", "type": type(exc).__name__})
            errors.extend(await _await_background_tasks(before_tasks, webhook_dispatch._wake_tasks))

        async def _run_engine(engine: str) -> None:
            await ax.enqueue_job(
                account_id, engine, payload={"only_fan_ids": [meta.SENTINEL_FAN_ID]})

        async def _pay(event: dict[str, Any]) -> bool:
            """Safe to repeat: the payment row is keyed by the message id."""
            await _arrive(sb_events.payload(account_id, event))
            if not sb_events.is_paid(sandbox_path, event["message_id"]):
                errors.append({"where": "payment", "type": "PaymentNotStored"})
                return False
            if event["action"] == "unlock":
                # Not before the payment: AI Chatter marks an opened message as paid.
                fake_client.unopened.discard(event["message_id"])
                # Live, AI Chatter notices a payment on its next periodic run.
                if sres.engine == "ai_chatter":
                    await _run_engine("ai_chatter")
            return True

        cut_off = sb_events.cut_off(sandbox_path)
        if cut_off is not None and not sb_events.is_same(cut_off, action):
            await _pay(cut_off)
            sb_events.finish(sandbox_path)
            cut_off = None

        repeat = sb_events.find_repeat(sandbox_path, action) if cut_off is None and kind != "sync" else None
        jobs_before = 0
        if kind in ("message", "unlock", "tip", "run"):
            wait_for_reply = paid = True
            if repeat is not None:
                inbound_message_id, is_answered = repeat
                paid = not is_answered
                if paid:
                    await _run_engine(sres.engine)
            elif kind == "message":
                inbound_message_id = sb_events.message_id_for(sandbox_path, action)
                await _arrive(sb_events.message_payload(
                    account_id, inbound_message_id, str(action.get("text") or "")))
            elif kind == "run":
                if action.get("kind") not in ALLOWLIST_KINDS:
                    raise ValueError(f"cannot run {action.get('kind')!r}")
                await _run_engine(action["kind"])
                wait_for_reply = action["kind"] == sres.engine
            else:
                event = cut_off or sb_events.begin(sandbox_path, account_id, action)
                jobs_before = event["jobs_before"]
                if kind == "tip":
                    inbound_message_id = event["message_id"]
                else:
                    wait_for_reply = sres.engine == "ai_chatter"
                paid = await _pay(event)

            skipped_ids: set[int] = set()
            if paid:
                runs, not_run, drain_errs = await _drain_answer(
                    account_id, sandbox_path, sres.engine, phase_name=kind,
                    wait_for_reply=wait_for_reply, skipped_ids=skipped_ids,
                    sent_items=fake_client.sent,
                )
                errors.extend(drain_errs)
            pending_jobs = await _collect_remaining_jobs(account_id, skipped_ids, not_run)
        elif kind == "skip_time":
            raw_seconds = action.get("seconds")
            if raw_seconds is None or isinstance(raw_seconds, bool):
                raise ValueError("skip_time requires numeric 'seconds'")
            seconds = float(raw_seconds)
            if not math.isfinite(seconds) or seconds < 0.0:
                raise ValueError(f"sandbox clock can only move forward (seconds={raw_seconds!r})")

            old_offset_s = clock.get_offset_s()
            planned_end_s = sb_events.recall(sandbox_path, action)
            if planned_end_s is None:
                end_offset_s = old_offset_s + seconds
                sb_events.remember(sandbox_path, action, end_offset_s)
            else:
                end_offset_s = max(old_offset_s, planned_end_s)
            start_real = clock.real_utcnow()
            # Floor target to whole microseconds <= end_offset_s so no job inside the
            # window can push clock.get_offset_s() past end_offset_s.
            target_sandbox = start_real + _dt.timedelta(
                microseconds=math.floor(end_offset_s * 1_000_000)
            )
            budget = [0]
            skipped_ids = set()
            try:
                runs, not_run, drain_errs, _ = await _drain_until(
                    account_id,
                    sandbox_path,
                    target_sandbox,
                    phase_name="skip_time",
                    budget=budget,
                    skipped_ids=skipped_ids,
                    sent_items=fake_client.sent,
                )
                errors.extend(drain_errs)
            finally:
                cur_offset_s = clock.get_offset_s()
                assert cur_offset_s <= end_offset_s, (
                    f"drained job offset {cur_offset_s} exceeded target {end_offset_s}"
                )
                clock.set_offset_s(end_offset_s)
                meta.write_clock_offset(sandbox_path, end_offset_s)

            pending_jobs = await _collect_remaining_jobs(account_id, skipped_ids, not_run)
        elif kind == "drain":
            budget = [0]
            skipped_ids = set()
            runs, not_run, drain_errs, _ = await _drain_until(
                account_id,
                sandbox_path,
                clock.utcnow(),
                phase_name="drain",
                budget=budget,
                skipped_ids=skipped_ids,
                sent_items=fake_client.sent,
            )
            errors.extend(drain_errs)
            pending_jobs = await _collect_remaining_jobs(account_id, skipped_ids, not_run)
        elif kind in ("sync", "set_engine"):
            pending_jobs = await _collect_remaining_jobs(account_id, set(), not_run)
        else:
            raise ValueError(f"unknown sandbox action: {kind!r}")

        sandbox_now = clock.utcnow()
        # A repeat of an answered message decides nothing: its silence has no reason.
        answered = repeat is not None and repeat[1]
        summary = await sb_result.build_action_summary(
            action_kind="sync" if answered else kind,
            account_id=account_id,
            fan_id=meta.SENTINEL_FAN_ID,
            active_engine=sres.engine,
            runs=runs,
            sent=fake_client.sent,
            holds=holds,
            errors=errors,
            sandbox_now=sandbox_now,
            pending=pending_jobs,
            jobs_before=jobs_before,
        )
        # After a failure the owner is asked to try again, which must not pay again.
        if kind in ("unlock", "tip") and (
                fake_client.sent or not sb_result.action_failed({**summary, **_final(errors)})):
            sb_events.finish(sandbox_path)
        _store_unanswered(
            sandbox_path, summary, sres.engine, inbound_message_id, pending_jobs, sandbox_now)

        action_ms = (time.perf_counter() - t_act0) * 1000.0
        return {
            "ok": len(errors) == 0,
            "needs_start_over": False,
            "account_id": account_id,
            "sentinel_fan_id": meta.SENTINEL_FAN_ID,
            "engine": sres.engine,
            "engine_choice": sres.engine_choice,
            "inbound_message_id": inbound_message_id,
            "clock_offset_s": clock.get_offset_s(),
            "sandbox_now": sandbox_now.isoformat(),
            "runs": runs,
            "not_run": not_run,
            "pending": pending_jobs,
            "errors": errors,
            "leaks": [],
            "sent": fake_client.sent,
            "holds": holds,
            **summary,
            "models": await sb_result.resolve_models(account_id, sres.engine),
            "client_calls": fake_client.calls,
            "metrics": {
                "import_ms": import_ms,
                "seed_ms": sres.seed_ms,
                "seed_read_tx_ms": sres.seed_read_tx_ms,
                "recopy_read_tx_ms": sres.recopy_read_tx_ms,
                "action_ms": action_ms,
                "ready_mono": ready_mono,
                "peak_rss_mb": _peak_rss_mb(),
            },
        }
    finally:
        root_logger.removeHandler(err_handler)
        await db_engine.dispose()


def main(on_imported: Callable[[], None] | None = None) -> int:
    os.nice(10)
    guards.install_stderr_scrubber()
    logging.basicConfig(
        stream=sys.stderr,
        level=logging.WARNING,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )

    try:
        sandbox_path, source_path, path_account_id = validate_env()
    except Exception as exc:
        sys.stderr.write(f"fan_sandbox.worker: {exc}\n")
        return 2

    raw_in = sys.stdin.read().strip()
    if not raw_in:
        sys.stderr.write("fan_sandbox.worker: empty stdin action\n")
        return 2
    try:
        action = json.loads(raw_in)
    except ValueError as exc:
        sys.stderr.write(f"fan_sandbox.worker: invalid JSON action: {exc}\n")
        return 2
    if not isinstance(action, dict):
        sys.stderr.write("fan_sandbox.worker: action must be a JSON object\n")
        return 2

    req_aid = str(action.get("account_id") or path_account_id).strip()
    if req_aid != path_account_id:
        sys.stderr.write(
            f"fan_sandbox.worker: account_id {req_aid!r} != sandbox filename {path_account_id!r}\n"
        )
        return 2

    # Check account id, schema fingerprint, and stored clock offset read-only
    # BEFORE clock swap, guards, service imports, or writing a byte.
    initial_offset_s = 0.0
    if sandbox_path.exists():
        stored_meta = meta.read_meta_ro(sandbox_path)
        mismatch_reason = meta.stale_reason(stored_meta, req_aid)
        if mismatch_reason is not None:
            sys.stdout.write(
                json.dumps(
                    {
                        "ok": False,
                        "needs_start_over": True,
                        "reason": mismatch_reason,
                        "account_id": req_aid,
                        "errors": [],
                        "leaks": [],
                        "pending": [],
                    }
                )
                + "\n"
            )
            sys.stdout.flush()
            return 0
        initial_offset_s = meta.parse_clock_offset_s(stored_meta)

    holds: list[dict[str, Any]] = []

    async def _sandbox_hold_with_typing(
        account_id: str,
        fan_id: int,
        seconds: float,
        *,
        typing_indicator: bool = False,
        quiet_s: float = 0.0,
        think_at_s: float = 0.0,
        think_for_s: float = 0.0,
    ) -> None:
        total = float(seconds or 0.0)
        if total > 0:
            holds.append(
                {
                    "account_id": str(account_id),
                    "fan_id": int(fan_id),
                    "seconds": total,
                    "typing_indicator": bool(typing_indicator),
                }
            )

    t_imp0 = time.perf_counter()
    # Install the shifted clock BEFORE guards.install() and BEFORE the first service import.
    clock.install(initial_offset_s=initial_offset_s)
    # Install all three guard layers + secret isolation BEFORE the first service import.
    guards.install(
        sandbox_path=sandbox_path,
        source_path=source_path,
        account_id=req_aid,
    )

    import db.engine  # noqa: F401
    import db.models  # noqa: F401

    # Replace hold_with_typing right after _common is imported and BEFORE any other
    # automation module imports it by name.
    from automations import _common

    _common.hold_with_typing = _sandbox_hold_with_typing  # type: ignore[assignment]

    import automation_executor as ax
    import automation_registry as reg
    import event_transcoder  # noqa: F401
    import webhook_dispatch  # noqa: F401
    from automations import _instant_hours, _vault_pool  # noqa: F401

    ax._set_write_gap_for_tests(0.0)
    with guards.ephemeral_auth_import_scope():
        reg.load_automation_plugins()
    guards.guard_post_imports()
    _disable_model_failover()
    spend.install(action.get("spend"))
    import_ms = (time.perf_counter() - t_imp0) * 1000.0

    if on_imported is not None:
        on_imported()

    result = asyncio.run(
        _run_action_async(
            sandbox_path=sandbox_path,
            source_path=source_path,
            account_id=req_aid,
            action=action,
            holds=holds,
            import_ms=import_ms,
        )
    )
    # Finalize leaks, guard/key errors, and ok AFTER asyncio.run() has awaited
    # all background tasks and shut down the default threadpool executor.
    result.update(_final(result["errors"]))
    result["ok"] = not (result.get("needs_start_over") or result["errors"] or result["leaks"])

    sys.stdout.write(guards.scrub_text(json.dumps(result, default=str)) + "\n")
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
