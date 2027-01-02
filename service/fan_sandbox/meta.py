"""Sandbox-local metadata, schema fingerprint, monotonic message id, and client call log.

Zero service imports so fingerprint/account checks run before loading SQLAlchemy or service code.
"""
from __future__ import annotations

import datetime as _dt
import hashlib
import importlib.metadata
import json
import math
import sqlite3
import urllib.parse
from pathlib import Path
from typing import Any

from . import clock

SERVICE_DIR = Path(__file__).resolve().parents[1]

SENTINEL_FAN_ID = 8_900_000_000_001
SOLD_FAKE_FAN_IDS: tuple[int, int] = (8_900_000_000_011, 8_900_000_000_012)
INITIAL_MESSAGE_ID = 850_000
SANDBOX_ID_FLOOR = 1_000_000_000
VALID_ENGINE_CHOICES = frozenset({"account", "script_chatter", "ai_chatter"})
# The `resolve_model` purposes each engine asks for. The writer comes first.
ENGINE_PURPOSES: dict[str, tuple[str, ...]] = {
    "script_chatter": ("script_writer", "content_resolver"),
    "ai_chatter": ("ai_chatter", "content_resolver", "pins"),
}


def schema_fingerprint(service_dir: Path | None = None) -> str:
    root = service_dir or SERVICE_DIR
    try:
        sa_ver = importlib.metadata.version("sqlalchemy")
    except importlib.metadata.PackageNotFoundError:
        sa_ver = ""
    h = hashlib.sha256()
    h.update(sqlite3.sqlite_version.encode("ascii"))
    h.update(b"\0")
    h.update(sa_ver.encode("ascii"))
    h.update(b"\0")
    for rel in ("db/models.py", "db/engine.py", "fan_sandbox/meta.py", "fan_sandbox/clock.py"):
        p = root / rel
        h.update(rel.encode("ascii"))
        h.update(b"\0")
        h.update(p.read_bytes())
        h.update(b"\0")
    return h.hexdigest()[:16]


def ensure_meta_tables(conn: sqlite3.Connection) -> None:
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS fan_sandbox_meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS fan_sandbox_client_calls (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            at TEXT NOT NULL,
            method TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            response_json TEXT,
            error TEXT
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS fan_sandbox_spend (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            at TEXT NOT NULL,
            day TEXT NOT NULL,
            provider TEXT NOT NULL,
            call_id INTEGER,
            cost_mc INTEGER NOT NULL,
            calls INTEGER NOT NULL,
            refused INTEGER NOT NULL DEFAULT 0,
            mirrored INTEGER NOT NULL DEFAULT 0
        )
        """
    )


def _sqlite_uri(path: Path, mode: str) -> str:
    return f"file:{urllib.parse.quote(str(path.resolve()), safe='/')}?mode={mode}"


def sqlite_ro_uri(path: Path) -> str:
    return _sqlite_uri(path, "ro")


def sqlite_rw_uri(path: Path) -> str:
    """Writes to an existing file, and never creates one."""
    return _sqlite_uri(path, "rw")


def read_meta_ro(db_path: Path) -> dict[str, str] | None:
    try:
        conn = sqlite3.connect(sqlite_ro_uri(db_path), uri=True, timeout=10.0)
    except sqlite3.Error:
        return None
    try:
        conn.execute("PRAGMA query_only=ON")
        has_tbl = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'fan_sandbox_meta'"
        ).fetchone()
        if not has_tbl:
            return None
        rows = conn.execute("SELECT key, value FROM fan_sandbox_meta").fetchall()
        return {str(k): str(v) for k, v in rows}
    except sqlite3.Error:
        return None
    finally:
        conn.close()


def stale_reason(stored_meta: dict[str, str] | None, account_id: str) -> str | None:
    """Why an existing sandbox file cannot be used any more, or None."""
    if not stored_meta:
        return "schema"
    if stored_meta.get("account_id") != account_id:
        return "account"
    if stored_meta.get("schema_fingerprint") != schema_fingerprint() or not stored_meta.get("seed_id"):
        return "schema"
    try:
        parse_clock_offset_s(stored_meta)
    except ValueError:
        return "clock"
    return None


def get_meta(conn: sqlite3.Connection, key: str, default: str | None = None) -> str | None:
    row = conn.execute("SELECT value FROM fan_sandbox_meta WHERE key = ?", (key,)).fetchone()
    return str(row[0]) if row is not None else default


def set_meta(conn: sqlite3.Connection, key: str, value: str) -> None:
    conn.execute(
        "INSERT INTO fan_sandbox_meta (key, value) VALUES (?, ?) "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (key, str(value)),
    )


def get_meta_json(conn: sqlite3.Connection, key: str, default: Any) -> Any:
    raw = get_meta(conn, key)
    if raw is None:
        return default
    try:
        return json.loads(raw)
    except (TypeError, ValueError):
        return default


def set_meta_json(conn: sqlite3.Connection, key: str, obj: Any) -> None:
    set_meta(conn, key, json.dumps(obj, separators=(",", ":")))


def allocate_message_id(db_path: Path) -> int:
    conn = sqlite3.connect(str(db_path), timeout=30.0, isolation_level=None)
    try:
        conn.execute("PRAGMA busy_timeout=30000")
        conn.execute("BEGIN IMMEDIATE")
        try:
            row = conn.execute(
                "SELECT value FROM fan_sandbox_meta WHERE key = 'next_message_id'"
            ).fetchone()
            cur = int(row[0]) if row is not None else INITIAL_MESSAGE_ID
            nxt = cur + 1
            conn.execute(
                "INSERT INTO fan_sandbox_meta (key, value) VALUES ('next_message_id', ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (str(nxt),),
            )
            conn.execute("COMMIT")
            return nxt
        except Exception:
            conn.execute("ROLLBACK")
            raise
    finally:
        conn.close()


def load_persisted_sends(
    db_path: Path, account_id: str, fan_id: int
) -> tuple[list[dict[str, Any]], set[int]]:
    """Restore outbound non-unsent messages from the sandbox's own `messages` table
    so cross-process `get_messages` / reprice unsend checks see earlier offers."""
    if not db_path.exists():
        return [], set()
    conn = sqlite3.connect(sqlite_ro_uri(db_path), uri=True, timeout=10.0)
    try:
        conn.execute("PRAGMA query_only=ON")
        rows = conn.execute(
            """
            SELECT message_id, body, price_cents, media_ids, is_paid
            FROM messages
            WHERE account_id = ?
              AND fan_id = ?
              AND direction = 'out'
              AND COALESCE(is_unsent, 0) = 0
            ORDER BY message_id ASC
            """,
            (str(account_id), int(fan_id)),
        ).fetchall()
    except sqlite3.Error:
        return [], set()
    finally:
        conn.close()

    prior: list[dict[str, Any]] = []
    unopened: set[int] = set()
    for mid_raw, body, price_c_raw, media_raw, is_paid_raw in rows:
        mid = int(mid_raw)
        price_c = int(price_c_raw or 0)
        is_paid = bool(is_paid_raw)
        try:
            media_ids = json.loads(media_raw or "[]")
            if not isinstance(media_ids, list):
                media_ids = []
        except (TypeError, ValueError):
            media_ids = []
        prior.append(
            {
                "id": mid,
                "fan_id": int(fan_id),
                "text": str(body or ""),
                "price": price_c / 100.0,
                "media_files": media_ids,
                "is_paid": is_paid,
            }
        )
        if price_c > 0 and not is_paid:
            unopened.add(mid)
    return prior, unopened


def parse_clock_offset_s(stored_meta: dict[str, str]) -> float:
    """Parse persisted `clock_offset_s` from an existing sandbox's meta dict.
    Raises `ValueError` on missing, malformed, non-finite, negative, or unreachable values."""
    if "clock_offset_s" not in stored_meta:
        raise ValueError("missing clock_offset_s")
    raw = stored_meta["clock_offset_s"]
    parsed = float(raw)
    if not math.isfinite(parsed) or parsed < 0.0:
        raise ValueError(f"invalid clock_offset_s: {raw!r}")
    try:
        # Ten years of room, so that no timer planned from this clock overflows either.
        clock.real_utcnow() + _dt.timedelta(days=3660, seconds=parsed)
    except OverflowError as exc:
        raise ValueError(f"clock_offset_s out of range: {raw!r}") from exc
    return parsed


def write_unanswered(db_path: Path, wait: dict[str, Any] | None, drops: list[dict[str, Any]]) -> None:
    conn = sqlite3.connect(str(db_path), timeout=30.0)
    try:
        if wait:
            set_meta_json(conn, "wait", wait)
        if drops:
            set_meta_json(conn, "drops", [*get_meta_json(conn, "drops", []), *drops])
        conn.commit()
    finally:
        conn.close()


def write_clock_offset(db_path: Path, offset_s: float) -> None:
    encoded = clock.format_offset_s(offset_s)
    conn = sqlite3.connect(str(db_path), timeout=30.0, isolation_level=None)
    try:
        conn.execute("PRAGMA busy_timeout=30000")
        conn.execute("BEGIN IMMEDIATE")
        try:
            conn.execute(
                "INSERT INTO fan_sandbox_meta (key, value) VALUES ('clock_offset_s', ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (encoded,),
            )
            conn.execute("COMMIT")
        except Exception:
            conn.execute("ROLLBACK")
            raise
    finally:
        conn.close()


def record_client_call(db_path: Path, method: str, entry: dict[str, Any]) -> None:
    conn = sqlite3.connect(str(db_path), timeout=10.0)
    try:
        conn.execute("PRAGMA busy_timeout=10000")
        conn.execute(
            "INSERT INTO fan_sandbox_client_calls (at, method, payload_json, response_json, error) "
            "VALUES (?, ?, ?, ?, ?)",
            (
                _dt.datetime.utcnow().isoformat(timespec="milliseconds") + "Z",
                str(method),
                json.dumps(entry.get("payload"), default=str, ensure_ascii=False),
                (
                    json.dumps(entry.get("response"), default=str, ensure_ascii=False)
                    if entry.get("response") is not None
                    else None
                ),
                entry.get("error"),
            ),
        )
        conn.commit()
    finally:
        conn.close()


def _vault_rows(db_path: Path, sql: str, params: tuple) -> list[dict[str, Any]]:
    conn = sqlite3.connect(sqlite_ro_uri(db_path), uri=True, timeout=10.0)
    try:
        conn.execute("PRAGMA query_only=ON")
        conn.row_factory = sqlite3.Row
        return [dict(row) for row in conn.execute(sql, params)]
    finally:
        conn.close()


def load_sandbox_vault_lists(db_path: Path, account_id: str, *, limit: int, offset: int):
    # Unmirrored folders need a separate id space from the platform list ids.
    return _vault_rows(db_path, """
        SELECT COALESCE(of_list_id, -id) AS id, name FROM vault_folders
        WHERE account_id = ? AND deleted_at IS NULL
        ORDER BY id LIMIT ? OFFSET ?
    """, (account_id, limit, offset))


def load_sandbox_vault_media(
    db_path: Path, account_id: str, *, list_id: int, media_type: str, limit: int, offset: int,
):
    return _vault_rows(db_path, """
        SELECT v.media_id AS id, v.kind AS type, COALESCE(v.duration_seconds, 0) AS duration
        FROM vault_folders f JOIN vault_items v ON v.account_id = f.account_id
        LEFT JOIN vault_folder_items m ON m.account_id = f.account_id
            AND m.folder_id = f.id AND m.media_id = v.media_id
        WHERE f.account_id = ? AND COALESCE(f.of_list_id, -f.id) = ?
          AND f.deleted_at IS NULL AND v.removed_at IS NULL
          AND (? = 'all' OR v.kind = ?)
          AND (m.media_id IS NOT NULL OR v.folder_id = f.of_list_id OR f.of_list_id IN (
              SELECT value FROM json_each(CASE WHEN json_valid(v.of_folder_ids)
                                               THEN v.of_folder_ids ELSE '[]' END)))
        ORDER BY m.manual_order IS NULL, m.manual_order, v.created_at DESC, v.media_id DESC
        LIMIT ? OFFSET ?
    """, (account_id, list_id, media_type, media_type, limit, offset))
