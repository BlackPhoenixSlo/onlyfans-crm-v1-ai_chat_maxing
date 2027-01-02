"""Owner-only test fan: a sandbox chat with the account's own automations.

Actions run in a separate process on a sandbox file. This process reads the real database,
and writes one thing to it: what the test chat spent on AI, through `spend.mirror`.
"""
from __future__ import annotations

import asyncio
import json
import logging
import re
import sqlite3
import time
from collections.abc import Callable
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Body, HTTPException, Query
from fastapi.responses import FileResponse, JSONResponse
from sqlalchemy import func, select

import llm_client
import vault_stills
from auth import assert_account_owned
from automations._reply_owner import decide_account_allows, norm_reply_owner
from db.engine import engine as db_engine, get_session
from db.models import Account, AccountAiConfig, GrokDailyCost
from fan_sandbox import events, meta, reasons, result as sb_result, runner, seed, spend, view
from fan_sandbox.reasons import LEAKED as _LEAKED, RUN_PROBLEM as _RUN_PROBLEM

log = logging.getLogger("of-relay.test_fan_api")

router = APIRouter(prefix="/admin/test-fan", tags=["test_fan"])

_ACCOUNT_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}")
_ACTION_ID = re.compile(r"[A-Za-z0-9_-]{8,64}")
_TEXT_LIMIT = 2000
_TIP_CENTS = (100, 100_000)
_SKIP_SECONDS = (120, 900, 3600, 18000)
_ENGINE_LABELS = {"script_chatter": "Script Chatter", "ai_chatter": "AI Chatter"}

_BUSY = "The test fan is still busy"
_SLOTS_BUSY = "Two other test chats are running. Try again in a moment."
_TIMED_OUT = "The test fan took too long to answer and was stopped. Please try again."
_CRASHED = (
    "The test fan ran into a problem and stopped. Please try again. "
    "If it keeps happening, start over."
)
_RESET_FAILED = "Starting over did not work just now. Please try again in a moment."
_NOT_PAID = "The payment could not be saved, so nothing changed in the chat. Please try again."
_STEP_FAILED = "The answer was sent, but one step around it did not finish."
_STALE = "The app was updated since this test chat started. Start over to continue."
_STALE_REASONS = {
    "script_replaced": "The script this test chat was using was replaced. Start over to continue.",
    "script_removed": "The script this test chat was using was deleted. Start over to continue.",
    "unreadable": "This test chat can no longer be read. Start over to continue.",
}
_PROVIDER_LABELS = {
    "deepseek": "DeepSeek", "deepinfra": "DeepInfra", "grok": "Grok (x.ai)",
    "zai": "Z.ai (GLM)", "twin": "Twin LLM (self-hosted)", "typesafe": "TypeSafe",
}
_NO_KEY = (
    "There is no {provider} API key for this account yet. "
    "Add one in Setup → Your AI keys, then try again."
)
_KEY_DISPUTE = (
    "This account has more than one owner with a {provider} API key, so it is not clear "
    "whose key to use. The owner who should not pay has to clear theirs in "
    "Setup → Your AI keys."
)
_NO_MODEL = (
    "The AI model set for this account cannot be used here. "
    "Choose another model for this account, then try again."
)
_BAD_REQUEST = "This did not work. Reload the page and try again."
_NOT_IN_CHAT = "This message is not in the test chat any more."
_FANS_OWN = "The test fan wrote this message, so there is nothing to unlock."
_FREE = "This message is free, so there is nothing to unlock."
_UNSENT = "This message was taken back, so it can no longer be unlocked."
_ALREADY_PAID = "This message is already unlocked."
_NO_CHAT = "There is no test chat to download yet. Write a message first."


def _checked_account(raw: Any) -> str:
    aid = raw.strip() if isinstance(raw, str) else ""
    assert_account_owned(aid)
    if not _ACCOUNT_ID.fullmatch(aid):
        raise HTTPException(status_code=422, detail="Choose an account first.")
    return aid


def _checked_body(body: Any) -> tuple[str, dict[str, Any]]:
    fields = body if isinstance(body, dict) else {}
    return _checked_account(fields.get("account_id")), fields


def _checked_text(fields: dict[str, Any]) -> str:
    raw = fields.get("text")
    text = raw.strip() if isinstance(raw, str) else ""
    if len(text) > _TEXT_LIMIT:
        raise HTTPException(
            status_code=422, detail=f"This message is too long. The limit is {_TEXT_LIMIT:,} characters.")
    return text


def _source_db() -> Path:
    return Path(db_engine.url.database or "").resolve()


def _sandboxes_dir() -> Path:
    return _source_db().parent / "sandboxes"


async def _live_config(account_id: str) -> dict[str, Any]:
    async with get_session() as s:
        if await s.get(Account, account_id) is None:
            raise HTTPException(status_code=404, detail="This account is not set up yet.")
        row = await s.get(AccountAiConfig, account_id)
    if row is None:
        return {}
    return {
        name: getattr(row, name)
        for name in ("reply_owner", "script_chatter_config_json", "ai_chatter_config_json")
    }


def _engines(cfg: dict[str, Any]) -> list[dict[str, Any]]:
    mode = norm_reply_owner(cfg.get("reply_owner"))
    entries = []
    for key, label in _ENGINE_LABELS.items():
        switched_on = bool(seed._parse_json_dict(cfg.get(f"{key}_config_json")).get("enabled"))
        live = switched_on and decide_account_allows(mode, 0, key)[0]
        entries.append({
            "key": key, "label": label, "live": live, "enabled": switched_on,
            "reason": None if live else
            f"{label} does not answer your real fans right now. You can still try it here.",
        })
    live_labels = [e["label"] for e in entries if e["live"]]
    used = _ENGINE_LABELS[seed.resolve_default_engine(cfg)]
    reason = None
    if live_labels == [used]:
        pass
    elif not live_labels:
        reason = f"Nobody answers your real fans automatically right now. This test uses {used}."
    elif len(live_labels) > 1:
        reason = f"Your real fans are shared between {' and '.join(live_labels)}. This test uses {used}."
    else:
        reason = f"{live_labels[0]} answers your real fans right now. This test uses {used}."
    return [{
        "key": "account", "label": "As the account is set", "live": False,
        "enabled": bool(live_labels), "reason": reason,
    }, *entries]


def _resolve_engine(choice: str, cfg: dict[str, Any]) -> str:
    return seed.resolve_default_engine(cfg) if choice == "account" else choice


def _still_file(account_id: str, media_id: int) -> Path | None:
    for path in (
        vault_stills.image_path(account_id, media_id),
        vault_stills.thumb_path(account_id, media_id),
    ):
        if path.is_file():
            return path
    return None


def _still_url(account_id: str) -> Callable[[int], str | None]:
    return lambda media_id: (
        f"/admin/test-fan/still?account_id={account_id}&media_id={media_id}"
        if _still_file(account_id, media_id) else None)


def _stale_action(previous: dict[str, Any] | None, reason: str) -> dict[str, Any]:
    return {
        "duration_ms": None, "startup_ms": None, **(previous or {}),
        "outcome": "needs_start_over", "reason": None,
        "error": _STALE_REASONS.get(reason, _STALE),
    }


def _stored_last_action(stored: dict[str, str]) -> dict[str, Any] | None:
    last_action = json.loads(stored.get("last_action") or "null")
    if last_action is not None and not isinstance(last_action, dict):
        raise ValueError("last_action is not an object")
    return last_action


def _is_acting(sandboxes_dir: Path, account_id: str) -> bool:
    try:
        with runner.account_lock(sandboxes_dir, account_id):
            return False
    except runner.SandboxBusyError:
        return True


def _read_state(
    account_id: str, cfg: dict[str, Any], sandboxes_dir: Path, *, settled: bool = False,
) -> tuple[dict[str, Any], bool]:
    """The state body, and whether the sandbox file can still be used. `settled`: no other
    action can be writing the file, so one which cannot be read is broken, not unfinished."""
    db_path = sandboxes_dir / f"{account_id}.db"
    state = {
        "account_id": account_id, "exists": db_path.exists(), "needs_start_over": False,
        "engine": "account", "engine_active": _resolve_engine("account", cfg),
        "engines": _engines(cfg),
        "clock": {"offset_s": 0.0, "now": view.utc(datetime.utcnow())},
        "seeded_at": None, "pending": [], "messages": [], "outbox": [],
        "leaks": [], "last_action": None, "arrived": [],
    }
    if not state["exists"]:
        return state, True

    leaks = view.read_leaks(view.leak_log(sandboxes_dir, account_id))
    state["leaks"] = [{"at": leak["at"], "kind": leak["kind"]} for leak in leaks]
    stored = meta.read_meta_ro(db_path) or {}
    stale = meta.stale_reason(stored, account_id)
    if stale == "account":
        return {**state, "needs_start_over": True, "last_action": _stale_action(None, stale)}, False
    unreadable = not stored
    choice = stored.get("engine_choice")
    if choice in meta.VALID_ENGINE_CHOICES:
        state["engine"] = choice
        state["engine_active"] = _resolve_engine(choice, cfg)
    try:
        state["seeded_at"] = view.utc(stored.get("seeded_at"))
        state["last_action"] = _stored_last_action(stored)
        if stale is None:
            offset_s = meta.parse_clock_offset_s(stored)
            state["clock"] = {
                "offset_s": offset_s, "now": view.utc(datetime.utcnow() + timedelta(seconds=offset_s)),
            }
        state.update(view.read_chat(db_path, account_id, _still_url(account_id), leaks))
    except Exception:
        if not db_path.exists():
            return _read_state(account_id, cfg, sandboxes_dir, settled=settled)
        unreadable = True
        if settled:
            log.warning("test fan: sandbox of account=%s is not readable", account_id, exc_info=True)
        stale = stale or "unreadable"
    if unreadable and not settled:
        if _is_acting(sandboxes_dir, account_id):
            return state, True
        return _read_state(account_id, cfg, sandboxes_dir, settled=True)
    if stale is not None:
        state["last_action"] = _stale_action(state["last_action"], stale)
    state["needs_start_over"] = (state["last_action"] or {}).get("outcome") == "needs_start_over"
    return state, stale is None


def _read_export(account_id: str, sandboxes_dir: Path) -> dict[str, Any]:
    db_path = sandboxes_dir / f"{account_id}.db"
    if not db_path.exists():
        raise HTTPException(status_code=404, detail=_NO_CHAT)
    try:
        return view.read_export(
            db_path, account_id, _still_url(account_id),
            view.read_leaks(view.leak_log(sandboxes_dir, account_id)))
    except view.WrongAccountError:
        raise HTTPException(status_code=409, detail=_STALE) from None
    except Exception:
        log.warning("test fan: cannot export account=%s", account_id, exc_info=True)
        raise HTTPException(status_code=409, detail=_STALE_REASONS["unreadable"]) from None


async def _spent_today(account_id: str) -> tuple[dict[str, Any], bool]:
    """The budget to hand a worker, and whether a call was refused for it today."""
    day = spend.real_day()
    async with get_session() as s:
        used_mc, refused = (await s.execute(
            select(func.coalesce(func.sum(GrokDailyCost.cost_cents), 0),
                   func.max(GrokDailyCost.is_capped))
            .where(GrokDailyCost.day == day, GrokDailyCost.account_id == account_id,
                   GrokDailyCost.provider.startswith(spend.LABEL, autoescape=True)))).one()
    return spend.budget(day, int(used_mc)), bool(refused)


async def _load_state(account_id: str, *, settled: bool = False) -> tuple[dict[str, Any], bool]:
    cfg = await _live_config(account_id)
    state, usable = await asyncio.to_thread(
        _read_state, account_id, cfg, _sandboxes_dir(), settled=settled)
    today, refused = await _spent_today(account_id)
    state["spend"] = {
        "used_cents": round(today["used_mc"] / 100, 2), "cap_cents": spend.DAILY_CAP_CENTS,
        "capped": refused or today["used_mc"] >= today["cap_mc"],
    }
    return state, usable


async def _state(account_id: str, *, settled: bool = False) -> dict[str, Any]:
    return (await _load_state(account_id, settled=settled))[0]


def _reason_sentence(code: str) -> str:
    shown = reasons.clean(code)
    sentence = reasons.describe(shown)
    if sentence == reasons.words(shown):
        log.warning("test fan: no sentence for reason=%s", code)
    return sentence


def _last_action(result: dict[str, Any]) -> dict[str, Any]:
    metrics = result["metrics"]
    out = {
        "duration_ms": round(metrics["wall_ms"]), "startup_ms": round(metrics["startup_ms"]),
        "outcome": "done", "reason": None, "error": None,
    }
    if result["leaks"]:
        return {**out, "outcome": "error", "error": _LEAKED}
    if result.get("needs_start_over"):
        return _stale_action(out, str(result.get("reason")))
    if any(e["type"] == "PaymentNotStored" for e in result["errors"]):
        return {**out, "outcome": "error", "error": _NOT_PAID}
    code = result["no_reply_reason"] or ""
    if result["sent"]:
        out.update(outcome="sent", error=None if result["ok"] else _STEP_FAILED)
    elif sb_result.action_failed(result):
        out.update(outcome="error", error=_RUN_PROBLEM)
    elif result["wait"]:
        out.update(outcome="waiting", reason=_reason_sentence(code))
    elif code:
        out.update(
            outcome="no_reply" if result["inbound_message_id"] else "done",
            reason=_reason_sentence(code),
        )
    return out


def _ended(action: dict[str, Any]) -> dict[str, Any]:
    """A second try keeps the id, so only the time tells its end from the first one's."""
    return {"action_id": action.get("action_id"), "at": view.utc(datetime.utcnow())}


def _save_last_action(db_path: Path, last_action: dict[str, Any]) -> None:
    if not db_path.exists():
        return
    try:
        conn = sqlite3.connect(meta.sqlite_rw_uri(db_path), uri=True, timeout=10.0)
        try:
            meta.set_meta_json(conn, "last_action", last_action)
            conn.commit()
        finally:
            conn.close()
    except sqlite3.Error:
        log.exception("test fan: could not store the outcome in %s", db_path.name)


async def _in_thread_to_the_end(work: Callable[..., None], *args: Any) -> None:
    """A cancelled request must not free the account lock while the thread still writes."""
    running = asyncio.ensure_future(asyncio.to_thread(work, *args))
    cancelled = None
    while not running.done():
        try:
            await asyncio.shield(running)
        except asyncio.CancelledError as exc:
            cancelled = exc
    if cancelled is not None:
        raise cancelled
    running.result()


async def _mirror_spend(account_id: str, db_path: Path) -> None:
    """Rows which could not be copied stay new: the worker still counts them, and the
    next action copies them."""
    try:
        await _in_thread_to_the_end(spend.mirror, db_path, _source_db(), account_id)
    except Exception:
        log.exception("test fan: could not copy the spend of account=%s", account_id)


def _key_refusal(exc: llm_client.LLMConfigError) -> str:
    provider = _PROVIDER_LABELS.get(getattr(exc, "provider", ""))
    if provider is None:
        return _NO_MODEL
    missing = isinstance(exc, llm_client.LLMProviderUnavailable)
    return (_NO_KEY if missing else _KEY_DISPUTE).format(provider=provider)


async def _resolve_keys(account_id: str, engine: str) -> runner.ResolvedSandboxKeys:
    """Keys for every model the engine asks. Only the writer's key and the classifier's
    are required: live, the engine also goes on when a side question has no key."""
    writer, *side_purposes = meta.ENGINE_PURPOSES[engine]
    try:
        keys = await runner.resolve_provider_keys(account_id, engine=engine, purpose=writer)
    except llm_client.LLMConfigError as exc:
        log.warning("test fan: key refused account=%s: %s", account_id, exc)
        raise HTTPException(status_code=400, detail=_key_refusal(exc)) from None
    for purpose in side_purposes:
        try:
            side = await runner.resolve_provider_keys(account_id, engine=engine, purpose=purpose)
        except llm_client.LLMConfigError:
            log.info("test fan: no key for purpose=%s account=%s", purpose, account_id)
            continue
        keys = runner.ResolvedSandboxKeys(
            env_keys={**keys.env_keys, **side.env_keys},
            allowed_hosts=tuple(dict.fromkeys((*keys.allowed_hosts, *side.allowed_hosts))),
            twin_base_url=keys.twin_base_url or side.twin_base_url,
        )
    return keys


def _check_unlock(state: dict[str, Any], db_path: Path, action: dict[str, Any]) -> None:
    message = next((m for m in state["messages"] if m["id"] == action["message_id"]), None)
    refusal = None
    # Message ids start again in a new chat.
    if message is None or action.get("seeded_at") not in (None, state["seeded_at"]):
        refusal = _NOT_IN_CHAT
    elif message["direction"] == "in":
        refusal = _FANS_OWN
    elif message["is_unsent"]:
        refusal = _UNSENT
    elif not message["price_cents"]:
        refusal = _FREE
    elif message["is_paid"] and not events.is_cut_off(db_path, action):
        refusal = _ALREADY_PAID
    if refusal:
        raise HTTPException(status_code=422, detail=refusal)


async def _act(account_id: str, action: dict[str, Any], *, needs_keys: bool) -> dict[str, Any]:
    sandboxes_dir = _sandboxes_dir()
    db_path = sandboxes_dir / f"{account_id}.db"
    try:
        with runner.account_lock(sandboxes_dir, account_id) as lock_fd:
            state, usable = await _load_state(account_id, settled=True)
            if not usable:
                return state
            if action["action"] == "unlock":
                _check_unlock(state, db_path, action)
            keys = runner.ResolvedSandboxKeys(env_keys={}, allowed_hosts=())
            if needs_keys:
                keys = await _resolve_keys(account_id, state["engine_active"])
            async with runner.worker_slot(sandboxes_dir) as slot_fd:
                await _mirror_spend(account_id, db_path)
                budget, _ = await _spent_today(account_id)
                try:
                    result = await runner.run_worker(
                        account_id, {**action, "spend": budget},
                        source_db=_source_db(), sandboxes_dir=sandboxes_dir,
                        lock_fds=(lock_fd, slot_fd),
                        provider_keys=keys.env_keys, allowed_hosts=keys.allowed_hosts,
                        twin_base_url=keys.twin_base_url,
                    )
                    outcome = {**_last_action(result), **_ended(action)}
                except Exception as exc:
                    log.exception("test fan: action failed account=%s", account_id)
                    timed_out = isinstance(exc, runner.SandboxTimeoutError)
                    sentence = _TIMED_OUT if timed_out else _CRASHED
                    await _in_thread_to_the_end(_save_last_action, db_path, {
                        "duration_ms": None, "startup_ms": None,
                        "outcome": "error", "reason": None, "error": sentence,
                        **_ended(action),
                    })
                    raise HTTPException(
                        status_code=504 if timed_out else 500, detail=sentence,
                    ) from None
                finally:
                    await _mirror_spend(account_id, db_path)
            if result["errors"] or result["leaks"]:
                log.warning(
                    "test fan: account=%s errors=%s leaks=%s",
                    account_id, result["errors"], result["leaks"],
                )
            await _in_thread_to_the_end(_save_last_action, db_path, outcome)
            state = await _state(account_id, settled=True)
            if not state["needs_start_over"]:
                state["last_action"] = outcome
                state["needs_start_over"] = outcome["outcome"] == "needs_start_over"
            return state
    except runner.SandboxBusyError:
        raise HTTPException(status_code=409, detail=_BUSY) from None
    except runner.SandboxSlotsBusyError:
        raise HTTPException(status_code=503, detail=_SLOTS_BUSY) from None


def _delete_sandbox(sandboxes_dir: Path, account_id: str) -> None:
    with runner.account_lock(sandboxes_dir, account_id):
        db_path = sandboxes_dir / f"{account_id}.db"
        spend.mirror(db_path, _source_db(), account_id)
        is_foreign = meta.stale_reason(meta.read_meta_ro(db_path), account_id) == "account"
        aside = f"{account_id}.foreign.{time.time_ns()}.db"
        # The write-ahead log goes first: left behind, it would be replayed into the next file.
        for suffix in ("-wal", "-shm", "-journal", ""):
            path = sandboxes_dir / f"{account_id}.db{suffix}"
            if is_foreign and path.exists():
                path.rename(sandboxes_dir / f"{aside}{suffix}")
            path.unlink(missing_ok=True)
        view.leak_log(sandboxes_dir, account_id).unlink(missing_ok=True)
        for path in sandboxes_dir.glob(f".{account_id}.*.tmp.db*"):
            path.unlink(missing_ok=True)


_running: set[asyncio.Task] = set()


async def _act_to_the_end(
    account_id: str, fields: dict[str, Any], action: dict[str, Any], *, needs_keys: bool,
) -> dict[str, Any]:
    action_id = fields.get("action_id")
    if action_id is not None and not (isinstance(action_id, str) and _ACTION_ID.fullmatch(action_id)):
        raise HTTPException(status_code=422, detail=_BAD_REQUEST)
    action = {**action, "action_id": action_id}
    # A reloaded or closed page cancels its request. The payment or answer still has to finish.
    task = asyncio.create_task(_act(account_id, action, needs_keys=needs_keys))
    _running.add(task)
    task.add_done_callback(_running.discard)

    def _log_failure(done: asyncio.Task) -> None:
        if not done.cancelled() and (exc := done.exception()):
            log.error("test fan: action failed after its page was closed account=%s", account_id, exc_info=exc)

    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        task.add_done_callback(_log_failure)
        raise


@router.get("/state")
async def get_state(account_id: str = Query("")) -> dict[str, Any]:
    return await _state(_checked_account(account_id))


@router.get("/export")
async def get_export(account_id: str = Query("")) -> JSONResponse:
    aid, sandboxes_dir = _checked_account(account_id), _sandboxes_dir()
    try:
        with runner.account_lock(sandboxes_dir, aid):
            chat = await asyncio.to_thread(_read_export, aid, sandboxes_dir)
            state = await _state(aid, settled=True)
            if state["last_action"]:
                state["last_action"].pop("action_id", None)
    except runner.SandboxBusyError:
        raise HTTPException(status_code=409, detail=_BUSY) from None
    return JSONResponse(
        {"exported_at": view.utc(datetime.utcnow()),
         "state": {key: value for key, value in state.items() if key not in (*chat, "arrived")}, **chat},
        headers={"Content-Disposition": f'attachment; filename="test-fan-{aid}.json"',
                 "Cache-Control": "no-store"})


@router.post("/message")
async def post_message(body: Any = Body(None)) -> dict[str, Any]:
    aid, fields = _checked_body(body)
    text = _checked_text(fields)
    if not text:
        raise HTTPException(status_code=422, detail="Write a message first.")
    return await _act_to_the_end(aid, fields, {"action": "message", "text": text}, needs_keys=True)


@router.post("/event")
async def post_event(body: Any = Body(None)) -> dict[str, Any]:
    aid, fields = _checked_body(body)
    kind = fields.get("type")
    if kind == "unlock":
        message_id = fields.get("message_id")
        if type(message_id) is not int:
            raise HTTPException(status_code=422, detail="Choose the message to unlock.")
        return await _act_to_the_end(aid, fields, {
            "action": "unlock", "message_id": message_id, "seeded_at": fields.get("seeded_at"),
        }, needs_keys=True)
    if kind == "tip":
        cents, (low, high) = fields.get("amount_cents"), _TIP_CENTS
        if type(cents) is not int or not low <= cents <= high:
            raise HTTPException(
                status_code=422,
                detail=f"Choose a tip between ${low // 100:,} and ${high // 100:,}.")
        return await _act_to_the_end(
            aid, fields, {"action": "tip", "amount_cents": cents, "text": _checked_text(fields)},
            needs_keys=True)
    raise HTTPException(
        status_code=422, detail="Choose what the fan does: unlock a message or send a tip.")


@router.post("/run")
async def post_run(body: Any = Body(None)) -> dict[str, Any]:
    aid, fields = _checked_body(body)
    kind = fields.get("kind")
    if not isinstance(kind, str) or kind not in _ENGINE_LABELS:
        raise HTTPException(
            status_code=400, detail="This automation is not available in the test yet.")
    return await _act_to_the_end(aid, fields, {"action": "run", "kind": kind}, needs_keys=True)


@router.post("/skip-time")
async def post_skip_time(body: Any = Body(None)) -> dict[str, Any]:
    aid, fields = _checked_body(body)
    seconds = fields.get("seconds")
    if type(seconds) is not int or seconds not in _SKIP_SECONDS:
        raise HTTPException(
            status_code=422, detail="You can skip 2 minutes, 15 minutes, 1 hour or 5 hours.")
    return await _act_to_the_end(aid, fields, {"action": "skip_time", "seconds": seconds}, needs_keys=True)


@router.post("/engine")
async def post_engine(body: Any = Body(None)) -> dict[str, Any]:
    aid, fields = _checked_body(body)
    engine = fields.get("engine")
    if not isinstance(engine, str) or engine not in meta.VALID_ENGINE_CHOICES:
        raise HTTPException(status_code=422, detail="Choose who answers from the list.")
    return await _act_to_the_end(aid, fields, {"action": "set_engine", "engine": engine}, needs_keys=False)


@router.post("/reset")
async def post_reset(body: Any = Body(None)) -> dict[str, Any]:
    aid, _ = _checked_body(body)
    try:
        await asyncio.to_thread(_delete_sandbox, _sandboxes_dir(), aid)
    except runner.SandboxBusyError:
        raise HTTPException(status_code=409, detail=_BUSY) from None
    except sqlite3.Error:
        log.exception("test fan: could not start over account=%s", aid)
        raise HTTPException(status_code=503, detail=_RESET_FAILED) from None
    return await _state(aid)


@router.get("/still")
async def get_still(account_id: str = Query(""), media_id: int = Query(...)) -> FileResponse:
    aid = _checked_account(account_id)
    path = await asyncio.to_thread(_still_file, aid, media_id)
    if path is None:
        raise HTTPException(status_code=404, detail="There is no picture for this item yet.")
    return FileResponse(path, media_type="image/jpeg", headers={"Cache-Control": "private, max-age=3600"})
