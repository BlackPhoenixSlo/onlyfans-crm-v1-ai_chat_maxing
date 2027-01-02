"""Read-only seeding and per-action re-copy from the source database into a sandbox file."""
from __future__ import annotations

import datetime as _dt
import json
import os
import sqlite3
import time
import urllib.parse
import uuid
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from sqlalchemy import create_engine, event
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from automations import _vault_pool
from db.models import Base

from . import clock, meta

# Explicit allowlist of copied tables and columns. Sessions, cookies, auth rows,
# users, LLM keys, real fans, messages, sales, engine state, jobs, runs, journal,
# and ledger are NEVER in this map.
_COPIED_TABLES: tuple[tuple[str, tuple[str, ...], str], ...] = (
    (
        "accounts",
        (
            "id", "nickname", "color", "proxy_label", "x_of_rev", "static_param",
            "user_agent", "is_active_default", "created_at", "last_used_at",
        ),
        "account_pk",
    ),
    (
        "account_ai_config",
        (
            "account_id", "persona", "welcome_rules", "utc_offset", "timezone",
            "location", "persona_facts_json", "language", "voice",
            "time_activities_json", "day_log_json", "time_images_json",
            "welcome_pinned_json", "daily_cost_cap_cents", "describe_cost_cap_cents", "model",
            "model_by_purpose", "reasoning_effort", "nudge_config_json",
            "webhook_config_json", "autoreply_config_json", "style_config_json",
            "tip_reward_config_json", "ai_chatter_config_json",
            "ppv_library_config_json", "vault_ai_config_json",
            "make_right_config_json", "audience_mode", "audience_list_id",
            "audience_auto_add", "banned_words_config_json", "cotag_tag_videos",
            "cotag_username", "reply_owner", "reply_epoch",
            "script_chatter_config_json", "updated_at",
        ),
        "account_id",
    ),
    (
        "automation_rules",
        (
            "id", "account_id", "name", "kind", "trigger_json", "steps_json",
            "is_enabled", "quiet_hours_json", "frequency_caps_json", "created_at",
        ),
        "account_id",
    ),
    (
        "catalog_scripts",
        (
            "id", "account_id", "name", "theme", "status", "series_key",
            "version", "plan_json", "created_at", "updated_at",
        ),
        "account_id",
    ),
    (
        "catalog_items",
        (
            "id", "account_id", "script_id", "position", "kind", "label",
            "description_for_ai", "media_ids", "preview_media_ids",
            "duration_sec", "band_lo", "band_hi", "price_cents",
            "tip_unlock_cents", "is_free_teaser", "tags", "enabled",
            "created_at", "updated_at",
        ),
        "account_id",
    ),
    (
        "vault_items",
        (
            "account_id", "media_id", "kind", "duration_seconds", "width",
            "height", "thumb_url", "full_url", "folder_id", "description",
            "suggested_price_cents", "default_price_cents", "tags", "notes",
            "send_count", "last_sent_at", "raw_json", "created_at",
            "search_text", "of_terms", "of_folder_ids", "content_hash",
            "content_hash_kind", "updated_at_of", "last_seen_run_id",
            "removed_at", "updated_at", "manual_order", "video_description",
            "explicitness_tier", "story_suitable", "story_score",
            "tip_vault_flag", "tip_vault_score", "suggested_caption",
            "suggested_script", "describe_status", "describe_generated_at",
            "describe_model", "describe_call_id", "frames_sampled",
            "ai_fields_json", "operator_overrides_json", "locked_fields_json",
            "review_state", "reviewed_at", "reviewed_by", "script_id",
            "script_seq", "script_score", "script_reversed",
        ),
        "account_id",
    ),
    (
        "vault_folders",
        ("id", "account_id", "name", "of_list_id", "created_by", "deleted_at", "created_at"),
        "account_id",
    ),
    (
        "vault_folder_items",
        ("account_id", "folder_id", "media_id", "manual_order", "added_at"),
        "account_id",
    ),
    (
        "vault_presets",
        ("id", "name", "folder_name", "index_in_folder", "index_strategy", "notes", "created_at"),
        "all",
    ),
    (
        "prompts",
        (
            "id", "name", "purpose", "account_id", "version", "body",
            "variables_json", "response_schema_json", "is_active",
            "created_at", "created_by_employee_id",
        ),
        "account_or_global",
    ),
    (
        "model_pricing",
        ("model", "provider", "input_per_1k_cents", "output_per_1k_cents", "updated_at"),
        "all",
    ),
)

_NULLED_COLUMNS: dict[str, frozenset[str]] = {
    "accounts": frozenset({"proxy_label", "x_of_rev", "static_param", "user_agent"}),
    # Real employee rows are not copied; null the FK to keep PRAGMA foreign_keys=ON valid.
    "prompts": frozenset({"created_by_employee_id"}),
    # IP-signed vault CDN URLs and raw OF media payloads are never read by script/ai chatter (V6).
    "vault_items": frozenset({"thumb_url", "full_url", "raw_json"}),
}

# Seeded from the source once, then owned by the engine in the sandbox. Queued jobs carry
# the epoch they were planned in, so a live one would cancel them. _daylog.ensure_day_log
# already expires the day on the creator's local date, including during a time skip.
_SANDBOX_OWNED_COLUMNS: dict[str, frozenset[str]] = {
    "account_ai_config": frozenset({"day_log_json", "reply_epoch"}),
}

# JSON keys in copied configs/rules that can carry real fan IDs or fan usernames (V2).
_FAN_TARGET_LIST_KEYS = frozenset({
    "pilot_allowlist",
    "force_ids",
    "only_fan_ids",
    "refill_ids",
    "fan_ids",
    "chat_ids",
    "included_users",
    "excluded_users",
    "turn_handoff_ids",
    "nudge_fan_ids",
    "intent_fan_ids",
    "usernames",
})
_FAN_TARGET_SCALAR_KEYS = frozenset({"fan_id"})

_SANITIZED_JSON_COLUMNS: dict[str, frozenset[str]] = {
    "account_ai_config": frozenset({
        "script_chatter_config_json",
        "ai_chatter_config_json",
        "webhook_config_json",
        "nudge_config_json",
        "autoreply_config_json",
        "style_config_json",
        "tip_reward_config_json",
        "ppv_library_config_json",
        "vault_ai_config_json",
        "make_right_config_json",
    }),
    "automation_rules": frozenset({"steps_json", "trigger_json"}),
}

_HIGH_AUTOINCREMENT_TABLES = ("catalog_scripts", "catalog_items")


@dataclass
class SeedResult:
    created: bool = False
    needs_start_over: bool = False
    reason: str | None = None
    engine: str = "script_chatter"
    engine_choice: str = "account"
    seed_ms: float = 0.0
    seed_read_tx_ms: float = 0.0
    recopy_read_tx_ms: float = 0.0


def _parse_json_dict(raw: Any) -> dict[str, Any]:
    if not raw:
        return {}
    if isinstance(raw, dict):
        return dict(raw)
    try:
        parsed = json.loads(raw)
        return dict(parsed) if isinstance(parsed, dict) else {}
    except (TypeError, ValueError):
        return {}


def _strip_fan_targets(obj: Any) -> Any:
    if isinstance(obj, dict):
        cleaned: dict[str, Any] = {}
        for key, item in obj.items():
            if key in _FAN_TARGET_LIST_KEYS:
                cleaned[key] = []
            elif key in _FAN_TARGET_SCALAR_KEYS:
                continue
            else:
                cleaned[key] = _strip_fan_targets(item)
        return cleaned
    if isinstance(obj, list):
        return [_strip_fan_targets(item) for item in obj]
    return obj


def _sanitize_json_cell(raw: Any) -> Any:
    if raw is None or not isinstance(raw, str) or not raw.strip():
        return raw
    try:
        parsed = json.loads(raw)
    except (TypeError, ValueError):
        return "{}"
    return json.dumps(_strip_fan_targets(parsed), ensure_ascii=False)


def _sanitize_table_rows(
    table: str, cols: list[str], rows: list[tuple[Any, ...]]
) -> list[tuple[Any, ...]]:
    target_cols = _SANITIZED_JSON_COLUMNS.get(table)
    if not target_cols or not rows:
        return rows
    idxs = [i for i, c in enumerate(cols) if c in target_cols]
    if not idxs:
        return rows
    out: list[tuple[Any, ...]] = []
    for row in rows:
        mut = list(row)
        for i in idxs:
            mut[i] = _sanitize_json_cell(mut[i])
        out.append(tuple(mut))
    return out


def _extract_active_series_key(ai_cfg_dict: dict[str, Any] | None) -> str | None:
    if not ai_cfg_dict:
        return None
    sc_cfg = _parse_json_dict(ai_cfg_dict.get("script_chatter_config_json"))
    raw = sc_cfg.get("active_series_key")
    return str(raw).strip() if raw else None


def _compute_id_floor(ids: list[int] | set[int]) -> int:
    highest = max(ids) if ids else 0
    return max(meta.SANDBOX_ID_FLOOR, highest + meta.SANDBOX_ID_FLOOR)


def resolve_default_engine(ai_cfg_row: dict[str, Any] | None) -> str:
    if not ai_cfg_row:
        return "script_chatter"
    raw_owner = ai_cfg_row.get("reply_owner")
    owner = str(raw_owner).strip().lower() if raw_owner is not None else ""
    owner_norm = owner or None
    ai_cfg = _parse_json_dict(ai_cfg_row.get("ai_chatter_config_json"))
    if owner_norm is None and bool(ai_cfg.get("enabled")):
        return "ai_chatter"
    return "script_chatter"


def _read_source_snapshot(
    source_db: Path, account_id: str
) -> tuple[dict[str, tuple[list[str], list[tuple[Any, ...]]]], float]:
    uri = meta.sqlite_ro_uri(source_db)
    conn = sqlite3.connect(uri, uri=True, timeout=30.0, isolation_level=None)
    snapshot: dict[str, tuple[list[str], list[tuple[Any, ...]]]] = {}
    try:
        conn.execute("PRAGMA query_only=ON")
        t0 = time.perf_counter()
        conn.execute("BEGIN")
        try:
            existing_tables = {
                r[0]
                for r in conn.execute(
                    "SELECT name FROM sqlite_master WHERE type = 'table'"
                ).fetchall()
            }
            for table, allow_cols, scope in _COPIED_TABLES:
                if table not in existing_tables:
                    snapshot[table] = ([], [])
                    continue
                src_cols = {
                    r[1] for r in conn.execute(f'PRAGMA table_info("{table}")').fetchall()
                }
                cols = [c for c in allow_cols if c in src_cols]
                if not cols:
                    snapshot[table] = ([], [])
                    continue
                nulled = _NULLED_COLUMNS.get(table, frozenset())
                select_exprs = ["NULL" if c in nulled else f'"{c}"' for c in cols]
                sel_sql = f'SELECT {", ".join(select_exprs)} FROM "{table}"'
                if scope == "account_pk":
                    rows = conn.execute(f"{sel_sql} WHERE id = ?", (account_id,)).fetchall()
                elif scope == "account_id":
                    rows = conn.execute(f"{sel_sql} WHERE account_id = ?", (account_id,)).fetchall()
                elif scope == "account_or_global":
                    rows = conn.execute(
                        f"{sel_sql} WHERE account_id IS NULL OR account_id = ?",
                        (account_id,),
                    ).fetchall()
                else:
                    rows = conn.execute(sel_sql).fetchall()
                snapshot[table] = (cols, _sanitize_table_rows(table, cols, rows))
        finally:
            conn.execute("ROLLBACK")
        read_tx_ms = (time.perf_counter() - t0) * 1000.0
    finally:
        conn.close()

    if not snapshot.get("accounts", ([], []))[1]:
        raise LookupError(f"account {account_id!r} not found in source database")
    return snapshot, read_tx_ms


async def _read_source_sold_ids(source_db: Path, account_id: str) -> tuple[set[int], float]:
    encoded = urllib.parse.quote(str(source_db.resolve()), safe="/")
    ro_engine = create_async_engine(
        f"sqlite+aiosqlite:///file:{encoded}?mode=ro&uri=true",
        poolclass=NullPool,
        connect_args={"check_same_thread": False},
    )

    def _on_connect(dbapi_conn, _rec) -> None:
        cur = dbapi_conn.cursor()
        cur.execute("PRAGMA query_only=ON")
        cur.close()

    event.listen(ro_engine.sync_engine, "connect", _on_connect)
    sf = async_sessionmaker(ro_engine, expire_on_commit=False, class_=AsyncSession)

    @asynccontextmanager
    async def _ro_session():
        async with sf() as session:
            yield session

    orig_get_session = _vault_pool.get_session
    _vault_pool.get_session = _ro_session
    t0 = time.perf_counter()
    try:
        sold = await _vault_pool._sold(str(account_id))
    finally:
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        _vault_pool.get_session = orig_get_session
        await ro_engine.dispose()
    return set(sold), elapsed_ms


def _create_sandbox_schema(tmp_path: Path) -> None:
    """Create all ORM tables with SQLite AUTOINCREMENT enabled on sandbox-owned
    catalog tables via SQLAlchemy's native dialect option (no DDL regex)."""
    saved: dict[str, Any] = {}
    for tbl_name in _HIGH_AUTOINCREMENT_TABLES:
        tbl = Base.metadata.tables[tbl_name]
        saved[tbl_name] = tbl.dialect_options["sqlite"].get("autoincrement")
        tbl.dialect_options["sqlite"]["autoincrement"] = True
    tmp_eng = create_engine(f"sqlite:///{tmp_path}")
    try:
        Base.metadata.create_all(bind=tmp_eng)
    finally:
        tmp_eng.dispose()
        for tbl_name, prev in saved.items():
            opts = Base.metadata.tables[tbl_name].dialect_options["sqlite"]
            if prev is None:
                opts.pop("autoincrement", None)
            else:
                opts["autoincrement"] = prev


def _bump_sequence_floor(conn: sqlite3.Connection, table: str, floor: int) -> None:
    ddl_row = conn.execute(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?", (table,)
    ).fetchone()
    if not ddl_row or "AUTOINCREMENT" not in str(ddl_row[0] or "").upper():
        raise RuntimeError(f"sandbox table {table!r} lacks AUTOINCREMENT; refusing id-collision risk")
    has_seq = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'"
    ).fetchone()
    if not has_seq:
        raise RuntimeError(f"sqlite_sequence missing after creating AUTOINCREMENT table {table!r}")
    row = conn.execute("SELECT seq FROM sqlite_sequence WHERE name = ?", (table,)).fetchone()
    if row is None:
        conn.execute("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)", (table, int(floor)))
    elif int(row[0]) < int(floor):
        conn.execute("UPDATE sqlite_sequence SET seq = ? WHERE name = ?", (int(floor), table))


def _upsert_rows(
    conn: sqlite3.Connection,
    table: str,
    cols: list[str],
    rows: list[tuple[Any, ...]],
    pk_cols: tuple[str, ...],
) -> None:
    if not cols or not rows:
        return
    col_list = ", ".join(f'"{c}"' for c in cols)
    placeholders = ", ".join("?" for _ in cols)
    pk_list = ", ".join(f'"{c}"' for c in pk_cols)
    kept = _SANDBOX_OWNED_COLUMNS.get(table, frozenset())
    update_cols = [c for c in cols if c not in pk_cols and c not in kept]
    if update_cols:
        set_clause = ", ".join(f'"{c}" = excluded."{c}"' for c in update_cols)
        sql = (
            f'INSERT INTO "{table}" ({col_list}) VALUES ({placeholders}) '
            f"ON CONFLICT({pk_list}) DO UPDATE SET {set_clause}"
        )
    else:
        sql = f'INSERT OR IGNORE INTO "{table}" ({col_list}) VALUES ({placeholders})'
    conn.executemany(sql, rows)


def _insert_rows(
    conn: sqlite3.Connection,
    table: str,
    cols: list[str],
    rows: list[tuple[Any, ...]],
) -> None:
    if not cols or not rows:
        return
    col_list = ", ".join(f'"{c}"' for c in cols)
    placeholders = ", ".join("?" for _ in cols)
    conn.executemany(f'INSERT INTO "{table}" ({col_list}) VALUES ({placeholders})', rows)


def _ensure_extra_rows(conn: sqlite3.Connection, account_id: str, now_iso: str) -> None:
    auto_emp = conn.execute(
        "SELECT id FROM employees WHERE display_name = 'Automation' AND is_active = 0 LIMIT 1"
    ).fetchone()
    if auto_emp is None:
        conn.execute(
            "INSERT INTO employees (display_name, color, is_active, created_at, user_id) "
            "VALUES ('Automation', '#808080', 0, ?, NULL)",
            (now_iso,),
        )

    fan_row = conn.execute(
        "SELECT creator_check_status, creator_check_at FROM fans WHERE account_id = ? AND fan_id = ?",
        (account_id, meta.SENTINEL_FAN_ID),
    ).fetchone()
    if fan_row is None:
        conn.execute(
            """
            INSERT INTO fans (
                account_id, fan_id, of_username, of_display_name,
                is_name_real, recent_events, likes_boobs, likes_ass,
                family_names, pets, communication_style, tags, custom_fields,
                lifetime_spend_cents, is_bot, turn_counter, is_followed, is_muted,
                creator_check_status, creator_check_at,
                deep_convo_state, deep_convo_skip_level, deep_convo_skip_remaining,
                source, created_at, updated_at
            ) VALUES (
                ?, ?, 'test_fan', 'Test Fan',
                1, '[]', 0, 0,
                '{}', '[]', '{}', '[]', '{}',
                0, 0, 0, 0, 0,
                'fan', ?,
                'missing', 0, 0,
                'fan', ?, ?
            )
            """,
            (account_id, meta.SENTINEL_FAN_ID, now_iso, now_iso, now_iso),
        )
    elif fan_row[0] != "fan" or not fan_row[1]:
        conn.execute(
            "UPDATE fans SET creator_check_status = 'fan', creator_check_at = ? "
            "WHERE account_id = ? AND fan_id = ?",
            (now_iso, account_id, meta.SENTINEL_FAN_ID),
        )


def _apply_overrides(
    conn: sqlite3.Connection,
    account_id: str,
    *,
    effective_engine: str,
    src_active_series_key: str | None,
    sandbox_prev_active_series_key: str | None,
    now_iso: str,
    reply_epoch: int = 0,
) -> None:
    row = conn.execute(
        """
        SELECT webhook_config_json, tip_reward_config_json, autoreply_config_json,
               make_right_config_json, nudge_config_json, ppv_library_config_json,
               vault_ai_config_json, script_chatter_config_json, ai_chatter_config_json
        FROM account_ai_config
        WHERE account_id = ?
        """,
        (account_id,),
    ).fetchone()
    if row is None:
        conn.execute(
            "INSERT INTO account_ai_config (account_id, utc_offset, daily_cost_cap_cents, reply_epoch, updated_at) "
            "VALUES (?, 0, 100, ?, ?)",
            (account_id, reply_epoch, now_iso),
        )
        row = (None,) * 9

    wh = _parse_json_dict(row[0])
    wh["enabled"] = True

    tr = _parse_json_dict(row[1])
    tr["enabled"] = False
    tr["always_reward"] = False
    tr["image_reply_enabled"] = False
    tr["image_closer_enabled"] = False

    ar = _parse_json_dict(row[2])
    ar["enabled"] = False

    mr = _parse_json_dict(row[3])
    mr["enabled"] = False

    nu = _parse_json_dict(row[4])
    nu["enabled"] = False

    ppv = _parse_json_dict(row[5])
    ppv["enabled"] = False

    vai = _parse_json_dict(row[6])
    vai["enabled"] = False

    sc = _strip_fan_targets(_parse_json_dict(row[7]))
    sc["pilot_allowlist"] = []
    ai = _strip_fan_targets(_parse_json_dict(row[8]))
    ai["vault_meaning_enabled"] = False

    published_keys = {
        str(r[0])
        for r in conn.execute(
            """
            SELECT DISTINCT series_key
            FROM catalog_scripts
            WHERE account_id = ?
              AND status = 'published'
              AND series_key IS NOT NULL
              AND series_key != '__detour__'
            """,
            (account_id,),
        ).fetchall()
    }
    if src_active_series_key and src_active_series_key in published_keys:
        sc["active_series_key"] = src_active_series_key
    elif sandbox_prev_active_series_key and sandbox_prev_active_series_key in published_keys:
        sc["active_series_key"] = sandbox_prev_active_series_key
    else:
        sc.pop("active_series_key", None)

    if effective_engine == "script_chatter":
        reply_owner = "script"
        sc["enabled"] = True
    else:
        reply_owner = None
        ai["enabled"] = True
        ai["mode"] = "always"
        sc["enabled"] = False

    conn.execute(
        """
        UPDATE account_ai_config
        SET webhook_config_json = ?,
            tip_reward_config_json = ?,
            autoreply_config_json = ?,
            make_right_config_json = ?,
            nudge_config_json = ?,
            ppv_library_config_json = ?,
            vault_ai_config_json = ?,
            script_chatter_config_json = ?,
            ai_chatter_config_json = ?,
            audience_mode = NULL,
            audience_list_id = NULL,
            audience_auto_add = NULL,
            reply_owner = ?,
            updated_at = ?
        WHERE account_id = ?
        """,
        (
            json.dumps(wh),
            json.dumps(tr),
            json.dumps(ar),
            json.dumps(mr),
            json.dumps(nu),
            json.dumps(ppv),
            json.dumps(vai),
            json.dumps(sc),
            json.dumps(ai),
            reply_owner,
            now_iso,
            account_id,
        ),
    )
    conn.execute("UPDATE automation_rules SET is_enabled = 0 WHERE account_id = ?", (account_id,))


def _row_to_dict(cols: list[str], rows: list[tuple[Any, ...]]) -> dict[str, Any] | None:
    return dict(zip(cols, rows[0])) if rows else None


def _cleanup_sqlite_family(path: Path) -> None:
    for suf in ("", "-wal", "-shm", "-journal"):
        try:
            Path(f"{path}{suf}").unlink(missing_ok=True)
        except OSError:
            pass


async def seed_or_recopy(
    *,
    source_db: Path,
    sandbox_db: Path,
    account_id: str,
    engine_override: str | None = None,
) -> SeedResult:
    aid = str(account_id)
    now_iso = _dt.datetime.utcnow().isoformat(sep=" ")
    fp = meta.schema_fingerprint()

    if engine_override is not None and engine_override not in meta.VALID_ENGINE_CHOICES:
        raise ValueError(f"invalid engine choice: {engine_override!r}")

    if not sandbox_db.exists():
        t_seed0 = time.perf_counter()
        snapshot, snap_tx_ms = _read_source_snapshot(source_db, aid)
        sold_ids, sold_tx_ms = await _read_source_sold_ids(source_db, aid)
        seed_read_tx_ms = snap_tx_ms + sold_tx_ms

        sandbox_db.parent.mkdir(parents=True, exist_ok=True)
        tmp_path = sandbox_db.parent / f".{aid}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp.db"
        _cleanup_sqlite_family(tmp_path)

        try:
            _create_sandbox_schema(tmp_path)

            conn = sqlite3.connect(str(tmp_path), timeout=30.0, isolation_level=None)
            try:
                conn.execute("PRAGMA journal_mode=DELETE")
                conn.execute("PRAGMA synchronous=OFF")
                conn.execute("PRAGMA foreign_keys=ON")
                conn.execute(
                    "CREATE TABLE IF NOT EXISTS alembic_version "
                    "(version_num VARCHAR(32) PRIMARY KEY)"
                )
                conn.execute(
                    "INSERT OR REPLACE INTO alembic_version (version_num) VALUES ('0001_initial')"
                )
                src_scripts_cols, src_scripts_rows = snapshot["catalog_scripts"]
                src_items_cols, src_items_rows = snapshot["catalog_items"]
                script_id_idx = src_scripts_cols.index("id") if "id" in src_scripts_cols else None
                item_id_idx = src_items_cols.index("id") if "id" in src_items_cols else None
                copied_script_ids = (
                    sorted(int(r[script_id_idx]) for r in src_scripts_rows)
                    if script_id_idx is not None
                    else []
                )
                copied_item_ids = (
                    sorted(int(r[item_id_idx]) for r in src_items_rows)
                    if item_id_idx is not None
                    else []
                )
                _bump_sequence_floor(conn, "catalog_scripts", _compute_id_floor(copied_script_ids))
                _bump_sequence_floor(conn, "catalog_items", _compute_id_floor(copied_item_ids))
                meta.ensure_meta_tables(conn)

                src_ai_dict = _row_to_dict(*snapshot["account_ai_config"])
                engine_choice = engine_override or "account"
                effective_engine = (
                    resolve_default_engine(src_ai_dict)
                    if engine_choice == "account"
                    else engine_choice
                )
                src_active_key = _extract_active_series_key(src_ai_dict)

                conn.execute("BEGIN IMMEDIATE")
                try:
                    for table, _allow_cols, _scope in _COPIED_TABLES:
                        cols, rows = snapshot[table]
                        _insert_rows(conn, table, cols, rows)

                    _ensure_extra_rows(conn, aid, now_iso)

                    if sold_ids:
                        sold_rows = [
                            (aid, fake_fid, int(mid), None, 0, now_iso, 1)
                            for mid in sorted(sold_ids)
                            for fake_fid in meta.SOLD_FAKE_FAN_IDS
                        ]
                        conn.executemany(
                            "INSERT INTO vault_sends "
                            "(account_id, fan_id, media_id, message_id, price_cents, sent_at, was_purchased) "
                            "VALUES (?, ?, ?, ?, ?, ?, ?)",
                            sold_rows,
                        )

                    _apply_overrides(
                        conn,
                        aid,
                        effective_engine=effective_engine,
                        src_active_series_key=src_active_key,
                        sandbox_prev_active_series_key=None,
                        now_iso=now_iso,
                    )

                    meta.set_meta(conn, "schema_fingerprint", fp)
                    meta.set_meta(conn, "account_id", aid)
                    meta.set_meta(conn, "seed_id", uuid.uuid4().hex)
                    meta.set_meta(conn, "sentinel_fan_id", str(meta.SENTINEL_FAN_ID))
                    meta.set_meta(conn, "engine_choice", engine_choice)
                    meta.set_meta(conn, "resolved_engine", effective_engine)
                    meta.set_meta(conn, "clock_offset_s", "0")
                    meta.set_meta(conn, "next_message_id", str(meta.INITIAL_MESSAGE_ID))
                    meta.set_meta(conn, "seeded_at", now_iso)
                    meta.set_meta(conn, "last_sync_at", now_iso)
                    meta.set_meta_json(conn, "copied_script_ids", copied_script_ids)
                    meta.set_meta_json(conn, "copied_item_ids", copied_item_ids)
                    meta.set_meta_json(conn, "sold_media_ids", sorted(sold_ids))
                    clock.install_sqlite_clock_triggers(conn)
                    conn.execute("COMMIT")
                except Exception:
                    conn.execute("ROLLBACK")
                    raise
            finally:
                conn.close()

            os.replace(tmp_path, sandbox_db)
            seed_ms = (time.perf_counter() - t_seed0) * 1000.0
            return SeedResult(
                created=True,
                engine=effective_engine,
                engine_choice=engine_choice,
                seed_ms=seed_ms,
                seed_read_tx_ms=seed_read_tx_ms,
                recopy_read_tx_ms=0.0,
            )
        except Exception:
            _cleanup_sqlite_family(tmp_path)
            raise

    # Re-copy path on an already-seeded sandbox.
    snapshot, recopy_read_tx_ms = _read_source_snapshot(source_db, aid)
    src_ai_dict = _row_to_dict(*snapshot["account_ai_config"])
    src_active_key = _extract_active_series_key(src_ai_dict)

    src_scripts_cols, src_scripts_rows = snapshot["catalog_scripts"]
    src_items_cols, src_items_rows = snapshot["catalog_items"]
    script_id_idx = src_scripts_cols.index("id") if "id" in src_scripts_cols else None
    skey_idx = src_scripts_cols.index("series_key") if "series_key" in src_scripts_cols else None
    sname_idx = src_scripts_cols.index("name") if "name" in src_scripts_cols else None
    item_id_idx = src_items_cols.index("id") if "id" in src_items_cols else None

    src_script_ids = (
        {int(r[script_id_idx]) for r in src_scripts_rows} if script_id_idx is not None else set()
    )
    src_item_ids = (
        {int(r[item_id_idx]) for r in src_items_rows} if item_id_idx is not None else set()
    )
    src_series_keys = (
        {str(r[skey_idx]) for r in src_scripts_rows if r[skey_idx]} if skey_idx is not None else set()
    )
    src_script_names = (
        {str(r[sname_idx]) for r in src_scripts_rows if r[sname_idx]}
        if sname_idx is not None
        else set()
    )

    conn = sqlite3.connect(str(sandbox_db), timeout=30.0, isolation_level=None)
    try:
        conn.execute("PRAGMA busy_timeout=30000")
        conn.execute("PRAGMA foreign_keys=ON")
        conn.execute("BEGIN IMMEDIATE")
        try:
            prev_copied_script_ids = {
                int(x) for x in meta.get_meta_json(conn, "copied_script_ids", [])
            }
            prev_copied_item_ids = {
                int(x) for x in meta.get_meta_json(conn, "copied_item_ids", [])
            }
            engine_choice = (
                engine_override or meta.get_meta(conn, "engine_choice", "account") or "account"
            )
            effective_engine = (
                resolve_default_engine(src_ai_dict)
                if engine_choice == "account"
                else engine_choice
            )

            prev_cfg_row = conn.execute(
                "SELECT script_chatter_config_json, reply_epoch FROM account_ai_config WHERE account_id = ?",
                (aid,),
            ).fetchone()
            sandbox_prev_active_key = _extract_active_series_key(
                {"script_chatter_config_json": prev_cfg_row[0]} if prev_cfg_row else None
            )

            fan_state_row = conn.execute(
                "SELECT active_script_id FROM script_fan_state WHERE account_id = ? AND fan_id = ?",
                (aid, meta.SENTINEL_FAN_ID),
            ).fetchone()
            fan_active_script_id = (
                int(fan_state_row[0])
                if (fan_state_row is not None and fan_state_row[0] is not None)
                else None
            )

            existing_sb_scripts = conn.execute(
                "SELECT id, name, series_key FROM catalog_scripts WHERE account_id = ?",
                (aid,),
            ).fetchall()
            sandbox_made_scripts = [
                (int(r[0]), str(r[1] or ""), str(r[2]) if r[2] else None)
                for r in existing_sb_scripts
                if int(r[0]) not in prev_copied_script_ids
            ]

            replaced_sandbox_ids = {
                script_id
                for script_id, sname, skey in sandbox_made_scripts
                if (skey and skey in src_series_keys) or (sname in src_script_names)
            }
            if fan_active_script_id is not None and fan_active_script_id in replaced_sandbox_ids:
                conn.execute("ROLLBACK")
                return SeedResult(
                    created=False,
                    needs_start_over=True,
                    reason="script_replaced",
                    engine=effective_engine,
                    engine_choice=engine_choice,
                    recopy_read_tx_ms=recopy_read_tx_ms,
                )

            removed_live_script_ids = prev_copied_script_ids - src_script_ids
            if fan_active_script_id is not None and fan_active_script_id in removed_live_script_ids:
                conn.execute("ROLLBACK")
                return SeedResult(
                    created=False,
                    needs_start_over=True,
                    reason="script_removed",
                    engine=effective_engine,
                    engine_choice=engine_choice,
                    recopy_read_tx_ms=recopy_read_tx_ms,
                )

            # Never delete `accounts` row (ON DELETE CASCADE wipes thread/state).
            _upsert_rows(conn, "accounts", *snapshot["accounts"], pk_cols=("id",))
            if snapshot["account_ai_config"][1]:
                _upsert_rows(
                    conn, "account_ai_config", *snapshot["account_ai_config"], pk_cols=("account_id",)
                )
            else:
                # V10: deleted source config resets to fresh defaults instead of keeping stale settings.
                conn.execute("DELETE FROM account_ai_config WHERE account_id = ?", (aid,))

            ar_cols, ar_rows = snapshot["automation_rules"]
            ar_id_idx = ar_cols.index("id") if "id" in ar_cols else None
            src_rule_ids = {int(r[ar_id_idx]) for r in ar_rows} if ar_id_idx is not None else set()
            existing_rule_ids = {
                int(r[0])
                for r in conn.execute(
                    "SELECT id FROM automation_rules WHERE account_id = ?", (aid,)
                ).fetchall()
            }
            for rid in existing_rule_ids - src_rule_ids:
                conn.execute("DELETE FROM automation_rules WHERE id = ?", (rid,))
            _upsert_rows(conn, "automation_rules", ar_cols, ar_rows, pk_cols=("id",))

            removed_live_item_ids = prev_copied_item_ids - src_item_ids
            for iid in removed_live_item_ids:
                conn.execute("DELETE FROM catalog_items WHERE id = ?", (iid,))
            for script_id in removed_live_script_ids | replaced_sandbox_ids:
                conn.execute("DELETE FROM catalog_scripts WHERE id = ?", (script_id,))

            _upsert_rows(conn, "catalog_scripts", src_scripts_cols, src_scripts_rows, pk_cols=("id",))
            _upsert_rows(conn, "catalog_items", src_items_cols, src_items_rows, pk_cols=("id",))

            _bump_sequence_floor(conn, "catalog_scripts", _compute_id_floor(src_script_ids))
            _bump_sequence_floor(conn, "catalog_items", _compute_id_floor(src_item_ids))

            pr_cols, pr_rows = snapshot["prompts"]
            pr_id_idx = pr_cols.index("id") if "id" in pr_cols else None
            src_prompt_ids = {int(r[pr_id_idx]) for r in pr_rows} if pr_id_idx is not None else set()
            existing_prompt_ids = {
                int(r[0]) for r in conn.execute("SELECT id FROM prompts").fetchall()
            }
            for pid in existing_prompt_ids - src_prompt_ids:
                conn.execute("DELETE FROM prompts WHERE id = ?", (pid,))
            _upsert_rows(conn, "prompts", pr_cols, pr_rows, pk_cols=("id",))

            conn.execute("DELETE FROM vault_items WHERE account_id = ?", (aid,))
            _insert_rows(conn, "vault_items", *snapshot["vault_items"])

            conn.execute("DELETE FROM vault_folders WHERE account_id = ?", (aid,))
            _insert_rows(conn, "vault_folders", *snapshot["vault_folders"])

            conn.execute("DELETE FROM vault_folder_items WHERE account_id = ?", (aid,))
            _insert_rows(conn, "vault_folder_items", *snapshot["vault_folder_items"])

            conn.execute("DELETE FROM vault_presets")
            _insert_rows(conn, "vault_presets", *snapshot["vault_presets"])

            conn.execute("DELETE FROM model_pricing")
            _insert_rows(conn, "model_pricing", *snapshot["model_pricing"])

            _ensure_extra_rows(conn, aid, now_iso)
            _apply_overrides(
                conn,
                aid,
                effective_engine=effective_engine,
                src_active_series_key=src_active_key,
                sandbox_prev_active_series_key=sandbox_prev_active_key,
                now_iso=now_iso,
                reply_epoch=int(prev_cfg_row[1] or 0) if prev_cfg_row else 0,
            )

            meta.set_meta(conn, "engine_choice", engine_choice)
            meta.set_meta(conn, "resolved_engine", effective_engine)
            meta.set_meta(conn, "last_sync_at", now_iso)
            meta.set_meta_json(conn, "copied_script_ids", sorted(src_script_ids))
            meta.set_meta_json(conn, "copied_item_ids", sorted(src_item_ids))
            clock.install_sqlite_clock_triggers(conn)
            conn.execute("COMMIT")
        except Exception:
            conn.execute("ROLLBACK")
            raise
    finally:
        conn.close()

    return SeedResult(
        created=False,
        engine=effective_engine,
        engine_choice=engine_choice,
        recopy_read_tx_ms=recopy_read_tx_ms,
    )
