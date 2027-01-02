"""What the test fan does: write a message, unlock a paid message, send a tip.

Builds the platform events and keeps the one money event which is still under way, so a
killed worker neither loses a payment nor lets a retry pay twice. Each action of the page
has an id of its own, kept before its effect, so the same one never counts twice.
No service imports.
"""
from __future__ import annotations

import html
import json
import re
import sqlite3
from pathlib import Path
from typing import Any

from . import clock, meta

_OPEN_KEY = "open_event"
_ACTION_KEY = "action:"
_SHOWN_ACTIONS = 20


def _platform_time(at: str) -> str:
    return at + "+00:00"


def _inbound(
    account_id: str, message_id: int, text: str, at: str, **tip: Any,
) -> dict[str, Any]:
    return {
        "api2_chat_message": {
            "id": message_id,
            "text": text,
            "price": 0,
            "isFree": True,
            "isOpened": True,
            "isTip": bool(tip),
            **tip,
            "isMediaReady": True,
            "mediaCount": 0,
            "media": [],
            "lockedText": False,
            "fromUser": {
                "id": meta.SENTINEL_FAN_ID,
                "username": "test_fan",
                "name": "Test Fan",
                "subscribedOn": True,
            },
            "createdAt": _platform_time(at),
            "responseType": "message",
            "isFromQueue": False,
        },
        "__account_id": account_id,
    }


def message_payload(account_id: str, message_id: int, text: str) -> dict[str, Any]:
    return _inbound(account_id, message_id, text, clock.utcnow().isoformat())


def payload(account_id: str, event: dict[str, Any]) -> dict[str, Any]:
    if event["action"] == "tip":
        dollars, note = event["amount_cents"] / 100, event["text"]
        return _inbound(
            account_id, event["message_id"], f"I sent you a ${dollars:.2f} tip ", event["at"],
            tipAmount=dollars, tipText=f"<p>{html.escape(note)}</p>" if note else "",
            isFundRaisingTip=False)
    return {
        "paidMessage": {
            "message": {
                "id": event["message_id"], "price": event["price_cents"] / 100,
                "fromUser": {"id": meta.SENTINEL_FAN_ID},
            },
            "openedAt": _platform_time(event["at"]),
        },
        "__account_id": account_id,
    }


def tip_note(stored_event: str | None) -> str:
    """What the fan wrote with a tip, as plain text."""
    note = json.loads(stored_event or "{}").get("tipText") or ""
    return html.unescape(re.sub(r"<[^>]+>", "", note))


def _price_of_unpaid(db_path: Path, account_id: str, message_id: Any) -> int:
    conn = sqlite3.connect(meta.sqlite_ro_uri(db_path), uri=True, timeout=10.0)
    try:
        row = conn.execute(
            "SELECT price_cents FROM messages WHERE account_id = ? AND fan_id = ? AND message_id = ? "
            "AND direction = 'out' AND price_cents > 0 AND COALESCE(is_paid, 0) = 0 "
            "AND COALESCE(is_unsent, 0) = 0", (account_id, meta.SENTINEL_FAN_ID, message_id),
        ).fetchone()
    finally:
        conn.close()
    if row is None:
        raise ValueError("there is no unpaid message with this id")
    return int(row[0])


def _newest_job_id(db_path: Path) -> int:
    conn = sqlite3.connect(meta.sqlite_ro_uri(db_path), uri=True, timeout=10.0)
    try:
        return conn.execute("SELECT coalesce(max(id), 0) FROM scheduled_jobs").fetchone()[0]
    finally:
        conn.close()


def _write_open(db_path: Path, event: dict[str, Any] | None) -> None:
    conn = sqlite3.connect(str(db_path), timeout=30.0)
    try:
        meta.set_meta_json(conn, _OPEN_KEY, event)
        conn.commit()
    finally:
        conn.close()


def remember(db_path: Path, action: dict[str, Any], value: float) -> None:
    """`value`: the message of the action, or where a skip moves the clock to."""
    if not action.get("action_id"):
        return
    conn = sqlite3.connect(str(db_path), timeout=30.0)
    try:
        meta.set_meta_json(conn, _ACTION_KEY + action["action_id"], [action["action"], value])
        conn.commit()
    finally:
        conn.close()


def recall(db_path: Path, action: dict[str, Any]) -> float | None:
    if not action.get("action_id"):
        return None
    conn = sqlite3.connect(meta.sqlite_ro_uri(db_path), uri=True, timeout=10.0)
    try:
        kind, value = meta.get_meta_json(conn, _ACTION_KEY + action["action_id"], (None, None))
    finally:
        conn.close()
    return value if kind == action["action"] else None


def message_id_for(db_path: Path, action: dict[str, Any]) -> int:
    message_id = recall(db_path, action)
    if message_id is None:
        message_id = meta.allocate_message_id(db_path)
        remember(db_path, action, message_id)
    return message_id


def arrived(conn: sqlite3.Connection, messages: list[dict[str, Any]]) -> list[str]:
    """The ids of the last actions whose effect is in the chat."""
    by_id = {message["id"]: message for message in messages}
    offset_s = float(meta.get_meta(conn, "clock_offset_s") or 0)

    def _is_there(kind: str, value: float) -> bool:
        if kind == "skip_time":
            return offset_s >= value - 0.001  # stored rounded
        message = by_id.get(value)
        return message is not None and bool(
            kind == "message" or message["tip_cents"] or message["is_paid"])

    rows = conn.execute(
        "SELECT key, value FROM fan_sandbox_meta WHERE key LIKE ? ORDER BY rowid DESC LIMIT ?",
        (_ACTION_KEY + "%", _SHOWN_ACTIONS)).fetchall()
    return [key.removeprefix(_ACTION_KEY) for key, value in rows if _is_there(*json.loads(value))]


def begin(db_path: Path, account_id: str, action: dict[str, Any]) -> dict[str, Any]:
    """The price comes from the stored message, never from the action."""
    event = {
        key: action.get(key) for key in ("action", "action_id", "message_id", "amount_cents", "text")}
    if event["action"] == "unlock":
        event["price_cents"] = _price_of_unpaid(db_path, account_id, event["message_id"])
        remember(db_path, action, event["message_id"])
    else:
        event["message_id"] = message_id_for(db_path, action)
    event["jobs_before"] = _newest_job_id(db_path)
    event["at"] = clock.utcnow().isoformat()
    _write_open(db_path, event)
    return event


def finish(db_path: Path) -> None:
    _write_open(db_path, None)


def is_paid(db_path: Path, message_id: int) -> bool:
    conn = sqlite3.connect(meta.sqlite_ro_uri(db_path), uri=True, timeout=10.0)
    try:
        return conn.execute(
            "SELECT 1 FROM transactions WHERE fan_id = ? AND message_id = ?",
            (meta.SENTINEL_FAN_ID, message_id)).fetchone() is not None
    finally:
        conn.close()


def find_repeat(db_path: Path, action: dict[str, Any]) -> tuple[int, bool] | None:
    """The message this same action stored before, and whether an answer came after it."""
    message_id = recall(db_path, action) if action["action"] in ("message", "tip") else None
    if message_id is None or (action["action"] == "tip" and not is_paid(db_path, message_id)):
        return None
    conn = sqlite3.connect(meta.sqlite_ro_uri(db_path), uri=True, timeout=10.0)
    try:
        stored, answered = conn.execute(
            "SELECT MAX(message_id = ?), MAX(message_id > ? AND direction = 'out') FROM messages "
            "WHERE fan_id = ?", (message_id, message_id, meta.SENTINEL_FAN_ID)).fetchone()
    finally:
        conn.close()
    return (message_id, bool(answered)) if stored else None


def cut_off(db_path: Path) -> dict[str, Any] | None:
    """The event an earlier worker did not finish, if its payment was stored."""
    conn = sqlite3.connect(meta.sqlite_ro_uri(db_path), uri=True, timeout=10.0)
    try:
        event = meta.get_meta_json(conn, _OPEN_KEY, None)
    finally:
        conn.close()
    return event if event and is_paid(db_path, event["message_id"]) else None


def is_same(event: dict[str, Any], action: dict[str, Any]) -> bool:
    if event["action"] != action.get("action"):
        return False
    if event["action"] == "unlock":
        return event["message_id"] == action.get("message_id")
    return event.get("action_id") is not None and event["action_id"] == action.get("action_id")


def is_cut_off(db_path: Path, action: dict[str, Any]) -> bool:
    event = cut_off(db_path)
    return event is not None and is_same(event, action)
