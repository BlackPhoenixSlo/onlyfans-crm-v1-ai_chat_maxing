"""What the panel shows of a test chat, read from its sandbox file. Starts no process, writes nothing."""
from __future__ import annotations

import json
import sqlite3
from bisect import bisect_right
from collections import defaultdict
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
from typing import Any

from . import events, meta, reasons, result as sb_result

AUTOMATIONS = ("script_chatter", "ai_chatter")
OUTBOX_LIMIT = 200
_FAN = meta.SENTINEL_FAN_ID
_SCRIPT_STATE_KEYS = (
    "step_position", "active_series_key", "open_offer_price_cents", "open_offer_step_key",
    "last_paid_cents", "bot_strikes", "exit_sent",
)


class WrongAccountError(Exception):
    pass


def utc(raw: Any) -> str | None:
    return datetime.fromisoformat(str(raw)).isoformat() + "Z" if raw else None


def _time(raw: Any) -> datetime:
    return datetime.fromisoformat(str(raw).removesuffix("Z"))


def _object(raw: Any) -> dict[str, Any]:
    try:
        value = json.loads(raw or "{}")
    except (TypeError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


@contextmanager
def _opened(db_path: Path, account_id: str) -> Iterator[sqlite3.Connection]:
    conn = sqlite3.connect(meta.sqlite_ro_uri(db_path), uri=True, timeout=10.0)
    try:
        conn.row_factory = sqlite3.Row
        conn.execute("BEGIN")
        if meta.get_meta(conn, "account_id") != account_id:
            raise WrongAccountError
        yield conn
    finally:
        conn.close()


def _automation(kind: str | None) -> str | None:
    """Who sent a message. AI Chatter stamps its packs with a name of their own."""
    from automation_registry import canonical_kind
    from automations.pack_pricing import PACK_ATTR_KIND

    return "ai_chatter" if kind == PACK_ATTR_KIND else canonical_kind(kind) if kind else None


def _rows(
    conn: sqlite3.Connection, table: str, columns: str, where: str = "1", params: tuple = (),
) -> list[dict[str, Any]]:
    """An older file can miss the table or a column: then there is nothing to tell from it."""
    wanted = columns.split()
    present = {row["name"] for row in conn.execute(f"PRAGMA table_info({table})")}
    if not present:
        return []
    found = ", ".join(name for name in wanted if name in present)
    blank = dict.fromkeys(wanted)
    return [{**blank, **dict(row)} for row in conn.execute(
        f"SELECT {found} FROM {table} WHERE {where} ORDER BY rowid", params)]


def _read_jobs(conn: sqlite3.Connection, account_id: str) -> list[dict[str, Any]]:
    from automation_registry import canonical_kind

    jobs = _rows(conn, "scheduled_jobs", "id kind status run_at attempts payload_json",
                 "account_id = ?", (account_id,))
    for job in jobs:
        job["kind"] = canonical_kind(str(job["kind"]))
        job["subtype"] = sb_result.job_details(job.pop("payload_json"))[0]
    return sorted(jobs, key=lambda job: (str(job["run_at"]), job["id"]))


def _pending(jobs: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [
        {"kind": job["kind"], "label": reasons.pending_label(job["subtype"]), "run_at": utc(job["run_at"])}
        for job in jobs if job["status"] == "pending" and job["kind"] in AUTOMATIONS]


def _read_sends(conn: sqlite3.Connection) -> dict[int, dict[str, Any]]:
    """What reached the stand-in for the platform. The engines store no media with a message."""
    sends = {}
    for row in _rows(conn, "fan_sandbox_client_calls", "id at payload_json response_json",
                     "method = 'send_message' AND response_json IS NOT NULL"):
        message_id, sent = json.loads(row["response_json"])["id"], json.loads(row["payload_json"])
        sends[message_id] = {
            "id": message_id, "at": _time(row["at"]), "text": sent.get("text") or "",
            "media_ids": [int(raw) for raw in sent.get("media_files") or []],
            "price_cents": round(float(sent.get("price") or 0) * 100),
        }
    return sends


def _read_messages(
    conn: sqlite3.Connection, account_id: str, sends: dict[int, dict[str, Any]],
    kinds: dict[int, str], still: Callable[[int], str | None],
) -> list[dict[str, Any]]:
    tips = {row["message_id"]: row["amount_cents"] for row in _rows(
        conn, "transactions", "message_id amount_cents",
        "account_id = ? AND fan_id = ? AND kind = 'tip'", (account_id, _FAN))}

    out = []
    for row in conn.execute(
        "SELECT message_id, direction, body, media_ids, price_cents, is_paid, is_unsent, "
        "created_at, automation_kind, CASE WHEN is_tip THEN raw_json END AS tip_event "
        "FROM messages WHERE account_id = ? AND fan_id = ? "
        "ORDER BY created_at, message_id", (account_id, _FAN),
    ):
        sent = sends.get(row["message_id"]) or {}
        media_ids = [int(raw) for raw in json.loads(row["media_ids"] or "[]") or sent.get("media_ids", [])]
        out.append({
            "id": row["message_id"], "direction": row["direction"], "text": row["body"] or "",
            "price_cents": row["price_cents"] or 0, "tip_cents": tips.get(row["message_id"], 0),
            "tip_text": events.tip_note(row["tip_event"]), "is_paid": bool(row["is_paid"]),
            "is_unsent": bool(row["is_unsent"]), "media": [
                {"id": media_id, "kind": kinds.get(media_id) or "photo", "still": still(media_id)}
                for media_id in media_ids],
            "created_at": utc(row["created_at"]), "automation_kind": _automation(row["automation_kind"]),
        })
    return out


def _read_runs(
    conn: sqlite3.Connection, account_id: str, sends: dict[int, dict[str, Any]], journal: list[SimpleNamespace],
) -> tuple[list[dict[str, Any]], dict[int, str]]:
    """Each run as the worker reports it, with the messages it sent, and why a script run
    was stopped before the wire. The file links neither to a run, but runs never overlap."""
    runs = []
    for row in _rows(conn, "automation_runs", "id kind started_at completed_at status stats_json error_text",
                     "account_id = ?", (account_id,)):
        stats = _object(row["stats_json"])
        if row["status"] == "skipped" and not stats and row["error_text"]:
            stats["reason"] = row["error_text"]
        if stats.get("mode") == "reconcile_only" or stats.get("reconciled") is True:
            subtype = "reconcile"
        else:
            subtype = next((key for key in ("nudge", "post_buy", "aftercare") if stats.get(key)), "reply")
        started = _time(row["started_at"])
        runs.append({
            "kind": row["kind"], "job_id": None, "subtype": subtype, "offer_id": None, "sent_message_ids": [],
            # The send log keeps milliseconds only.
            "started": started.replace(microsecond=started.microsecond // 1000 * 1000),
            "at": _time(row["completed_at"] or row["started_at"]), "status": row["status"],
            "result": {"status": row["status"], **stats, "run_id": row["id"]},
        })

    def _running_at(at: datetime, among: list[dict[str, Any]]) -> dict[str, Any] | None:
        index = bisect_right([run["started"] for run in among], at)
        return among[index - 1] if index else None

    by_id = {run["result"]["run_id"]: run for run in runs}
    told = {row.sent_message_id: row.run_id for row in journal if not sb_result.is_unlock(row)}
    for send in sorted(sends.values(), key=lambda send: (send["at"], send["id"])):
        run = by_id.get(told[send["id"]]) if send["id"] in told else _running_at(send["at"], runs)
        if run is not None:
            run["sent_message_ids"].append(send["id"])

    scripts, stopped = [run for run in runs if run["kind"] == "script_chatter"], {}
    for row in _rows(conn, "script_effect_reservations", "id meta_json updated_at",
                     "account_id = ? AND fan_id = ? AND status IN ('cancelled', 'failed', 'suppressed')",
                     (account_id, _FAN)):
        why, run = _object(row["meta_json"]).get("why"), _running_at(_time(row["updated_at"]), scripts)
        if why and run is not None:
            stopped[run["result"]["run_id"]] = str(why)
    return runs, stopped


def _read_floors(
    conn: sqlite3.Connection, account_id: str,
) -> Callable[[SimpleNamespace | None, int], int | None]:
    """The lowest price the engine could go to for a step, by the engine's own rule."""
    from automations import _script_catalog, _script_fsm

    steps = {}
    for row in _rows(conn, "catalog_scripts", "id plan_json", "account_id = ?", (account_id,)):
        for step in _object(row["plan_json"]).get("steps") or []:
            steps[row["id"], step.get("item_id")] = int(step.get("min_price_cents") or 0)
    config = _rows(conn, "account_ai_config", "script_chatter_config_json", "account_id = ?", (account_id,))

    def _floor(row: SimpleNamespace | None, price_cents: int) -> int | None:
        step_cents = steps.get((row.script_id, row.item_id)) if row is not None else None
        if step_cents is None or not price_cents or not config:
            return None
        account_cents = _script_catalog.account_price_min_cents(
            _object(config[0]["script_chatter_config_json"]))
        return max(_script_fsm._ceil_dollars(cents) if cents > 0 else 0
                   for cents in (step_cents, account_cents))

    return _floor


def _classifier(row: SimpleNamespace | None) -> dict[str, Any] | None:
    details = _object(row.details_json) if row is not None else {}
    if not any(key.startswith(("jev_", "draft_block")) for key in details if key != "jev_inbound_asked"):
        return None
    return {
        "cutoffs": details.get("jev_thresholds"), "inbound_scores": details.get("jev_inbound_scores"),
        "money_labels": details.get("jev_money_labels"), "outbound_scores": details.get("jev_outbound_scores"),
        "attempts": [{**attempt, "rule_text": reasons.describe_rule(attempt.get("rule"))}
                     for attempt in details.get("jev_outbound_attempts") or []],
        "blocked": bool(details.get("draft_blocked")), "block_rule": details.get("draft_block_rule"),
        "block_rule_text": reasons.describe_rule(details.get("draft_block_rule")),
        "logged_ids": details.get("jev_outbound_logged_ids") or [],
        "unavailable": {
            name: details.get(f"jev_{name}_unavailable") for name in ("inbound", "photo", "outbound")},
    }


def _sentence(
    run: dict[str, Any], row: SimpleNamespace | None, decision: dict[str, Any], *, failed: bool,
) -> str:
    sent, gate = bool(decision["sent_message_ids"]), decision["gate_blocked"]
    code = str(decision["reason"] or decision["action"])
    shown = code if row is not None else reasons.clean(code)
    parts = [reasons.describe_failure(code) if failed else reasons.describe(shown)]
    if row is None:
        parts.append(reasons.describe_dropped_offer(gate) if sent else None)
    elif gate and str(gate) not in code:
        parts.append(reasons.describe_block(str(gate), sent=sent))
    if row is not None:
        parts.append(reasons.describe_covered_offer(_object(row.details_json)))
    if sent and run["kind"] == "script_chatter":
        parts += [reasons.describe_prepared_line(reasons.clean(str(why)))
                  for why, count in (run["result"].get("fallback_reasons") or {}).items() if count]
    return " ".join(part for part in parts if part)


def _row(row_id: str, at: datetime, automation: str | None, outcome: str, reason: str, **more: Any) -> dict[str, Any]:
    return {
        "id": row_id, "at": at, "automation": automation, "outcome": outcome, "text": None, "media": [],
        "price_cents": 0, "reason": reason, "message_id": None, "run_id": None, "event": None,
        "event_type": None, **more}


def _sent_fields(sends: list[dict[str, Any]], kinds: dict[int, str]) -> dict[str, Any]:
    priced = next((send for send in sends if send["price_cents"]), sends[-1])
    return {
        "at": sends[-1]["at"], "text": "\n".join(send["text"] for send in sends),
        "media": [{"id": media_id, "kind": kinds.get(media_id) or "photo"}
                  for send in sends for media_id in send["media_ids"]],
        "price_cents": sum(send["price_cents"] for send in sends), "message_id": priced["id"],
    }


def _decided(
    conn: sqlite3.Connection, account_id: str, sends: dict[int, dict[str, Any]], kinds: dict[int, str],
    jobs: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], dict[int, dict[str, Any]]]:
    """One row for each decision of each run, and the "why" of every message."""
    journal = [SimpleNamespace(**entry) for entry in _rows(
        conn, "script_decision_journal",
        "id run_id event_type action reason gate_blocked script_id item_id offer_id sent_message_id "
        "price_cents phase_before phase_after details_json created_at",
        "account_id = ? AND fan_id = ?", (account_id, _FAN))]
    for entry in journal:
        entry.details_json = json.dumps(_object(entry.details_json))
    runs, stopped = _read_runs(conn, account_id, sends, journal)
    known = {run["result"]["run_id"] for run in runs}
    by_run = defaultdict(list)
    for entry in journal:
        by_run[entry.run_id].append(entry)
    for run_id, entries in by_run.items():
        if run_id not in known:
            at = _time(entries[-1].created_at)
            runs.append({
                "kind": "script_chatter", "job_id": None, "subtype": "reply", "offer_id": None, "at": at,
                "status": "ok", "result": {"run_id": run_id},
                "sent_message_ids": [e.sent_message_id for e in entries
                                     if e.sent_message_id in sends and not sb_result.is_unlock(e)]})

    floor = _read_floors(conn, account_id)
    prices = {message_id: send["price_cents"] for message_id, send in sends.items()}
    answered_or_postponed = [
        run["at"] for run in runs if run["kind"] == "ai_chatter" and (
            run["sent_message_ids"] or run["result"].get("rhythm_deferred") or run["result"].get("rhythm_waiting"))]
    resuming = any(job["status"] == "pending" and job["subtype"] == "rhythm_resume" for job in jobs)
    out, whys = [], {}
    for run in runs:
        run_id = run["result"]["run_id"]
        pairs, _ = sb_result.decide_run(run, by_run.get(run_id, []), None, stopped.get(run_id), prices, {})
        for row, decision in pairs:
            mids, action = decision["sent_message_ids"], decision["action"]
            # A postponed answer is told once: by its job, by the run which gave it, or by the
            # last run which postponed it.
            told = action == "defer" and (resuming or run["at"] < max(answered_or_postponed, default=run["at"]))
            if not mids and (action == "reconcile" or told or (row is None and run["status"] == "running")):
                continue
            failed = sb_result.run_failed(run, row, decision)
            reason = _sentence(run, row, decision, failed=failed)
            # A run does not store what started it.
            known_event = row is not None or run["subtype"] != "reply"
            event_type = decision["event_type"] if known_event else None
            event = reasons.event_label(str(event_type)) if known_event else None
            fields = {"run_id": run_id, "event": event, "event_type": event_type,
                      "at": _time(row.created_at) if row else run["at"]}
            outcome = "error" if failed else "skipped"
            if mids:
                outcome = "sent"
                fields.update(_sent_fields([sends[mid] for mid in mids], kinds))
                whys.update({mid: {
                    "automation": run["kind"], "action": action, "action_text": reasons.describe_action(str(action)),
                    "reason": reason, "price_cents": sends[mid]["price_cents"],
                    "floor_cents": floor(row, sends[mid]["price_cents"]), "classifier": _classifier(row)}
                    for mid in mids})
            else:
                fields["price_cents"] = decision["intended_price_cents"] or decision["price_cents"] or 0
            out.append(_row(f"j:{row.id}" if row else f"r:{run_id}", automation=run["kind"],
                            outcome=outcome, reason=reason, **fields))
    return out, whys


def _planned(conn: sqlite3.Connection, jobs: list[dict[str, Any]]) -> list[dict[str, Any]]:
    wait = meta.get_meta_json(conn, "wait", None) or {}
    out = []
    for job in jobs:
        if job["status"] != "pending" or job["subtype"] == "reconcile" and job["kind"] in AUTOMATIONS:
            continue
        outcome, reason, event, event_type = "not_run", reasons.describe("not_allowlisted"), None, None
        if job["kind"] in AUTOMATIONS:
            outcome, event, event_type = "scheduled", reasons.pending_label(job["subtype"]), job["subtype"]
            reason = (reasons.describe(str(wait["reason"])) if wait.get("job_id") == job["id"]
                      else reasons.describe_plan(job["subtype"]))
        out.append(_row(f"job:{job['id']}", _time(job["run_at"]), job["kind"], outcome, reason,
                        event=event, event_type=event_type))
    return out


def _dropped(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    return [
        _row(f"drop:{drop['message_id']}", _time(drop["at"]), drop["engine"], "skipped",
             reasons.describe(drop["reason"]), event=reasons.event_label("inbound"), event_type="inbound")
        for drop in meta.get_meta_json(conn, "drops", [])]


def _leaked(conn: sqlite3.Connection, leaks: list[dict[str, Any]]) -> list[dict[str, Any]]:
    at = _time(meta.get_meta(conn, "seeded_at") or datetime(1970, 1, 1))
    out = []
    for index, leak in enumerate(leaks):
        try:
            at = _time(leak["sandbox_at"] or leak["at"])
        except ValueError:
            pass
        out.append(_row(f"leak:{index}", at, None, "leak", reasons.describe_leak(str(leak["kind"]))))
    return out


def _read(
    conn: sqlite3.Connection, account_id: str, still: Callable[[int], str | None], leaks: list[dict[str, Any]],
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    sends = _read_sends(conn)
    kinds = {row["media_id"]: row["kind"] for row in _rows(
        conn, "vault_items", "media_id kind", "account_id = ?", (account_id,))}
    messages = _read_messages(conn, account_id, sends, kinds, still)
    for message in messages:
        if message["direction"] == "out":
            sends.setdefault(message["id"], {
                "id": message["id"], "at": _time(message["created_at"]),
                "price_cents": message["price_cents"], "media_ids": [m["id"] for m in message["media"]],
                "text": "",
            })
            if message["text"]:
                sends[message["id"]]["text"] = message["text"]
    jobs = _read_jobs(conn, account_id)
    outbox, whys = _decided(conn, account_id, sends, kinds, jobs)
    automations = {message["id"]: message["automation_kind"] for message in messages}
    for message_id, send in sends.items():
        if message_id not in whys:
            reason = reasons.describe("not_recorded")
            whys[message_id] = {
                "automation": automations.get(message_id), "action": "unknown",
                "action_text": reasons.describe_action("unknown"), "reason": reason,
                "price_cents": send["price_cents"], "floor_cents": None, "classifier": None}
            outbox.append(_row(f"m:{message_id}", automation=automations.get(message_id), outcome="sent",
                               reason=reason, **_sent_fields([send], kinds)))
    for message in messages:
        message["why"] = whys.get(message["id"]) if message["direction"] == "out" else None
    outbox += _planned(conn, jobs) + _dropped(conn) + _leaked(conn, leaks)
    outbox.sort(key=lambda row: row["at"])
    outbox.reverse()
    for row in outbox:
        row["at"] = utc(row["at"])
    return {"messages": messages, "pending": _pending(jobs), "outbox": outbox}, jobs


def read_chat(
    db_path: Path, account_id: str, still: Callable[[int], str | None], leaks: list[dict[str, Any]],
) -> dict[str, Any]:
    with _opened(db_path, account_id) as conn:
        chat, _ = _read(conn, account_id, still, leaks)
        arrived = events.arrived(conn, chat["messages"])
    return {**chat, "outbox": chat["outbox"][:OUTBOX_LIMIT], "arrived": arrived}


def _engine_state(conn: sqlite3.Connection, account_id: str) -> dict[str, Any]:
    fan = (account_id, _FAN)

    def _one(table: str, columns: str) -> dict[str, Any] | None:
        return next(iter(_rows(conn, table, columns, "account_id = ? AND fan_id = ?", fan)), None)

    script = _one("script_fan_state", "phase active_script_id hold_reason session_peak_cents budget_cents "
                                      "budget_until last_paid_at last_activity_at state_json")
    if script is not None:
        stored = _object(script.pop("state_json"))
        script.update({key: stored[key] for key in _SCRIPT_STATE_KEYS if key in stored})
    return {
        "script": script, "rhythm": _one("rhythm_state", "context wake_at deferrals"),
        "fan": _one("fans", "lifetime_spend_cents automation_paused_until"),
        "offers": _rows(conn, "content_offers", "id status price_cents offer_message_id issuer_kind "
                                                "offered_at resolved_at resolved_by",
                        "account_id = ? AND fan_id = ?", fan),
    }


def read_export(
    db_path: Path, account_id: str, still: Callable[[int], str | None], leaks: list[dict[str, Any]],
) -> dict[str, Any]:
    """Everything of the chat. Only named fields: the file also holds prompts, drafts and
    the session of the account."""
    with _opened(db_path, account_id) as conn:
        chat, jobs = _read(conn, account_id, still, leaks)
        return {
            "messages": chat["messages"], "outbox": chat["outbox"],
            "jobs": [{**{key: job[key] for key in ("id", "kind", "status", "run_at", "attempts")},
                      "label": reasons.pending_label(job["subtype"])} for job in jobs],
            "engine_state": _engine_state(conn, account_id),
        }


def leak_log(sandboxes_dir: Path, account_id: str) -> Path:
    return sandboxes_dir / f"{account_id}.leaks.jsonl"


def read_leaks(path: Path) -> list[dict[str, Any]]:
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except FileNotFoundError:
        return []
    out = []
    for line in lines:
        try:
            entry = json.loads(line)
        except ValueError:
            continue
        if isinstance(entry, dict):
            out.append({key: entry.get(key) for key in ("at", "sandbox_at", "kind")})
    return out
