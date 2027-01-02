"""
Async SQLAlchemy engine + session factory.

DATABASE_URL comes from service/.env (loaded via python-dotenv). Defaults
to SQLite for the single-machine deployment described in the plan.

Two ergonomics knobs on the SQLite path:
  • `check_same_thread=False` — required because we hand sessions to
    background tasks (the WS pump applies events from one task while
    HTTP handlers serve another).
  • PRAGMA journal_mode=WAL — readers don't block writers. Critical for
    "one tab reads while another tab + the WS pump writes."

For Postgres, none of these knobs apply — drop in the asyncpg URL and the
engine constructs the right pool with sane defaults.
"""

from __future__ import annotations

import asyncio
import os
from contextlib import asynccontextmanager
from pathlib import Path
from typing import AsyncIterator
from uuid import uuid4

from dotenv import load_dotenv
from sqlalchemy import Boolean, event, exc
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)
from sqlalchemy.pool import AsyncAdaptedQueuePool

HERE = Path(__file__).resolve().parent
# Load service/.env (gitignored). Falls back to env-vars already in process.
load_dotenv(HERE.parent / ".env", override=False)

DATABASE_URL = os.environ.get(
    "DATABASE_URL",
    f"sqlite+aiosqlite:///{HERE.parent / 'chatterly.db'}",
)

_is_sqlite = DATABASE_URL.startswith("sqlite")
_is_file_sqlite = (
    _is_sqlite
    and ":memory:" not in DATABASE_URL
    and "mode=memory" not in DATABASE_URL
)

# `connect_args` is SQLite-specific; passing it to a Postgres URL is harmless
# but we keep it gated so the engine logs don't show misleading flags.
_connect_args = {"check_same_thread": False} if _is_sqlite else {}
# File SQLite defaults to NullPool in SQLAlchemy, closing the last connection
# after every session and forcing a WAL close-checkpoint + fsync (~13ms/write).
# Keep 4 warm pooled connections with unbounded overflow (-1) so reads never
# queue behind blocked writers; periodic wal_checkpoint(PASSIVE) + graceful
# shutdown TRUNCATE/dispose keep WAL folded into chatterly.db without stalling writes.
_pool_kwargs = (
    {"poolclass": AsyncAdaptedQueuePool, "pool_size": 4, "max_overflow": -1}
    if _is_file_sqlite
    else {}
)

WAL_CHECKPOINT_INTERVAL_S = float(os.environ.get("SQLITE_WAL_CHECKPOINT_INTERVAL_S", "5"))

# `echo=False` because the relay logs are noisy enough already. Flip to
# True via env var when debugging a slow query.
engine: AsyncEngine = create_async_engine(
    DATABASE_URL,
    echo=os.environ.get("DB_ECHO") == "1",
    connect_args=_connect_args,
    future=True,
    **_pool_kwargs,
)

async_session_factory = async_sessionmaker(
    engine,
    expire_on_commit=False,   # rows stay usable after .commit() — fewer .refresh() calls
    class_=AsyncSession,
)


@asynccontextmanager
async def get_session() -> AsyncIterator[AsyncSession]:
    """Context-managed AsyncSession. Auto-commits on success, rolls back on
    exception. Use this from FastAPI route handlers + background tasks.

    Example:
        async with get_session() as s:
            s.add(Account(id="...", nickname="..."))
    """
    async with async_session_factory() as session:
        try:
            yield session
            await session.commit()
        except Exception:
            await session.rollback()
            raise


def _patch_aiosqlite_rollback_on_close(dbapi_conn, _connection_record) -> None:
    """Roll back any active SQLite write transaction before closing aiosqlite.

    When an asyncio task is cancelled mid-`UPDATE ... RETURNING`, SQLAlchemy
    invalidates and closes the DBAPI connection without rolling back first.
    Python's `sqlite3.Connection.close()` uses `sqlite3_close_v2()`, which
    defers teardown (and keeps holding the SQLite write lock) while an
    unfinalized `RETURNING` cursor is still alive — stalling other writers for
    the full 30s `busy_timeout`. Rolling back on the aiosqlite thread right
    before `raw.close()` releases the write lock immediately.
    """
    aio_conn = getattr(dbapi_conn, "_connection", None)
    if aio_conn is None or getattr(aio_conn, "_rollback_close_patched", False):
        return
    aio_conn._rollback_close_patched = True

    async def _safe_close() -> None:
        raw = aio_conn._connection
        if raw is None:
            return

        def _rb_and_close() -> None:
            try:
                if raw.in_transaction:
                    raw.rollback()
            except Exception:
                pass
            finally:
                raw.close()

        try:
            await aio_conn._execute(_rb_and_close)
        finally:
            aio_conn._stop_running()
            aio_conn._connection = None

    aio_conn.close = _safe_close


def _set_sqlite_pragmas(dbapi_conn, _connection_record) -> None:
    _patch_aiosqlite_rollback_on_close(dbapi_conn, _connection_record)
    cur = dbapi_conn.cursor()
    cur.execute("PRAGMA journal_mode=WAL")
    cur.execute("PRAGMA synchronous=NORMAL")
    cur.execute("PRAGMA foreign_keys=ON")
    cur.execute("PRAGMA cache_size=-16000")   # 16 MiB (4 pooled conns <= 64 MiB)
    cur.execute("PRAGMA busy_timeout=30000")  # 30 s — concurrent writers
    cur.close()


_VALID_WAL_MODES = frozenset({"PASSIVE", "FULL", "RESTART", "TRUNCATE"})


async def wal_checkpoint_truncate(
    mode: str = "TRUNCATE", *, busy_timeout_ms: int | None = None
) -> tuple[int, int, int] | None:
    """Fold WAL frames into the main .db file off the send path.
    Periodic calls pass mode='PASSIVE' so writes never stall behind slow reads;
    shutdown uses mode='TRUNCATE' with a 3s busy_timeout cap so a lingering read
    cannot push shutdown past the container stop grace period."""
    if not _is_file_sqlite:
        return None
    if mode not in _VALID_WAL_MODES:
        raise ValueError(f"invalid wal_checkpoint mode: {mode}")
    timeout_ms = 3000 if (busy_timeout_ms is None and mode != "PASSIVE") else busy_timeout_ms
    async with engine.connect() as conn:
        if timeout_ms is not None:
            await conn.exec_driver_sql(f"PRAGMA busy_timeout={int(timeout_ms)}")
        try:
            row = (await conn.exec_driver_sql(f"PRAGMA wal_checkpoint({mode})")).first()
            return (int(row[0]), int(row[1]), int(row[2])) if row is not None else None
        finally:
            if timeout_ms is not None:
                await conn.exec_driver_sql("PRAGMA busy_timeout=30000")


async def wal_checkpoint_loop(interval_s: float | None = None) -> None:
    """Periodically checkpoint WAL into chatterly.db using PASSIVE mode so
    hard-kill loss stays bounded without blocking writes behind slow reads."""
    if not _is_file_sqlite:
        return
    period = WAL_CHECKPOINT_INTERVAL_S if interval_s is None else float(interval_s)
    if period <= 0:
        return
    while True:
        await asyncio.sleep(period)
        try:
            await wal_checkpoint_truncate("PASSIVE")
        except asyncio.CancelledError:
            raise
        except Exception:
            pass


def _check_aiosqlite_alive(dbapi_conn, _connection_record, _connection_proxy) -> None:
    raw = getattr(dbapi_conn, "_connection", None)
    if raw is not None and hasattr(raw, "is_alive") and not raw.is_alive():
        # Prevent SQLAlchemy's invalidation close() from waiting on a dead worker queue.
        raw._running = False
        raise exc.DisconnectionError("aiosqlite worker thread exited")
    # A task cancelled inside execution_options(isolation_level="AUTOCOMMIT") returns the
    # connection still in autocommit: rollback() would then undo nothing.
    try:
        dbapi = getattr(raw, "_conn", None)
    except ValueError as e:  # aiosqlite's answer for a closed connection
        raise exc.DisconnectionError("pooled connection is closed") from e
    if dbapi is not None and (dbapi.isolation_level != "" or dbapi.in_transaction):
        raise exc.DisconnectionError("pooled connection returned in a dirty state")


if _is_sqlite:
    event.listen(engine.sync_engine, "connect", _set_sqlite_pragmas)
    if _is_file_sqlite:
        event.listen(engine.sync_engine, "checkout", _check_aiosqlite_alive)


# Legacy unique indexes that may legitimately collide on pre-existing dirty
# rows during additive boot catch-up; every other index MUST fail loudly.
_BEST_EFFORT_UNIQUE_INDEXES = frozenset({"uq_employees_chatter_owner"})


def _compile_server_default(col, dialect) -> str:
    """Compile a column's `server_default` into dialect-appropriate SQL
    (e.g. `sa.false()` -> `0` on SQLite, `false` on PostgreSQL; legacy
    `Boolean(server_default=text('0'))` normalized to `false`/`true` on PG)."""
    if col.server_default is None:
        return ""
    ddl_compiler = dialect.ddl_compiler(dialect, None)
    default_sql = ddl_compiler.get_column_default_string(col)
    if default_sql is None:
        return ""
    if dialect.name == "postgresql" and isinstance(col.type, Boolean):
        stripped = default_sql.strip()
        if stripped == "0":
            default_sql = "false"
        elif stripped == "1":
            default_sql = "true"
    return f" DEFAULT {default_sql}"


def _build_additive_alter_stmt(table_name: str, col, dialect) -> str:
    """Build a portable `ALTER TABLE ADD COLUMN` statement for additive boot catch-up."""
    preparer = dialect.identifier_preparer
    col_type = col.type.compile(dialect=dialect)
    default_clause = _compile_server_default(col, dialect)
    null_clause = "" if col.nullable else " NOT NULL"
    return (
        f"ALTER TABLE {preparer.quote(table_name)} "
        f"ADD COLUMN {preparer.quote(col.name)} {col_type}{default_clause}{null_clause}"
    )


_ORPHANED_LEGACY_SMART_LIST_UID = "orphaned-legacy-smart-list"


def _plan_auto_follow_uid_updates(
    conn,
    tables: set[str],
    minted_uids: dict[tuple[str, int], str],
) -> tuple[list[tuple[int, str, str]], list[tuple[int, str, str]]]:
    """Compute `(id, old_json, new_json)` updates for legacy unpinned
    `auto_follow` rules and pending jobs using ONLY the exact `(account_id, id)
    -> uid` map minted in this upgrade transaction (never re-querying
    `smart_lists`). Everything outside `minted_uids` gets the permanent
    `_ORPHANED_LEGACY_SMART_LIST_UID` tombstone."""
    import json
    from sqlalchemy import text

    _max_i64 = (1 << 63) - 1

    def _plan_one(table: str, json_col: str, extra_where: str) -> list[tuple[int, str, str]]:
        rows = conn.execute(
            text(
                f"SELECT id, account_id, {json_col} FROM {table} "
                f"WHERE kind = 'auto_follow' {extra_where} "
                f"AND {json_col} LIKE '%smart_list%'"
            )
        ).all()
        planned: list[tuple[int, str, str]] = []
        for row_id, aid, raw_json in rows:
            if not raw_json:
                continue
            try:
                data = json.loads(raw_json)
            except (TypeError, ValueError):
                continue
            if not isinstance(data, dict):
                continue
            targets = data.get("targets")
            if not isinstance(targets, dict):
                continue
            if "smart_list_uid" in targets:
                continue
            sid = targets.get("smart_list_id")
            if isinstance(sid, bool) or not isinstance(sid, int) or sid <= 0 or sid > _max_i64:
                continue
            pin_uid = minted_uids.get((str(aid), sid), _ORPHANED_LEGACY_SMART_LIST_UID)
            new_data = dict(data)
            new_targets = dict(targets)
            new_targets["smart_list_uid"] = pin_uid
            new_data["targets"] = new_targets
            planned.append((int(row_id), raw_json, json.dumps(new_data)))
        return planned

    rule_plans = (
        _plan_one("automation_rules", "steps_json", "")
        if "automation_rules" in tables
        else []
    )
    job_plans = (
        _plan_one("scheduled_jobs", "payload_json", "AND status = 'pending'")
        if "scheduled_jobs" in tables
        else []
    )
    return rule_plans, job_plans


def _backfill_smart_list_uids(sync_engine, _log) -> int:
    """Atomically backfill unique UUID4 values for upgraded v1 `smart_lists`
    rows whose `uid` is NULL or blank AND pin `targets.smart_list_uid` on
    legacy `auto_follow` rules and pending jobs in ONE transaction using the
    exact captured `(account_id, id) -> uid` map. Read-checks first so warm
    boots take no write lock."""
    from sqlalchemy import inspect as sa_inspect, text

    # Fast read-only pre-check: warm boots take zero write locks.
    with sync_engine.connect() as conn:
        has_missing_uids = conn.execute(
            text("SELECT 1 FROM smart_lists WHERE uid IS NULL OR trim(uid) = '' LIMIT 1")
        ).first() is not None
        insp = sa_inspect(conn)
        tables = set(insp.get_table_names())
        has_sync_state = any(c["name"] == "sync_state" for c in insp.get_columns("smart_lists"))
        has_stash = "smart_list_uid_stash" in tables
        pre_rules, pre_jobs = _plan_auto_follow_uid_updates(conn, tables, {})
        if not has_missing_uids and not pre_rules and not pre_jobs and not has_stash:
            return 0

    updated_lists = 0
    updated_refs = 0

    def _run_atomic_backfill(conn) -> None:
        nonlocal updated_lists, updated_refs
        is_pg = sync_engine.dialect.name == "postgresql"
        if is_pg:
            conn.execute(text("SELECT pg_advisory_xact_lock(73910421)"))
        # Re-check stash existence INSIDE the locked transaction so two
        # concurrent workers that both passed the read-only pre-check never
        # collide on the second worker reading an already-dropped stash table.
        live_stash = (
            conn.execute(text("SELECT to_regclass('smart_list_uid_stash')")).scalar() is not None
            if is_pg
            else conn.execute(
                text(
                    "SELECT 1 FROM sqlite_master "
                    "WHERE type = 'table' AND name = 'smart_list_uid_stash'"
                )
            ).first() is not None
        )
        if live_stash:
            # Restore surviving UIDs stashed by a 0065 -> 0064 downgrade before
            # minting fresh UUIDs for new/replacement rows, then drop the stash.
            conn.execute(
                text(
                    "UPDATE smart_lists SET uid = ("
                    "SELECT st.uid FROM smart_list_uid_stash st "
                    "WHERE st.smart_list_id = smart_lists.id "
                    "AND st.account_id = smart_lists.account_id"
                    ") WHERE (uid IS NULL OR trim(uid) = '') "
                    "AND EXISTS ("
                    "SELECT 1 FROM smart_list_uid_stash st "
                    "WHERE st.smart_list_id = smart_lists.id "
                    "AND st.account_id = smart_lists.account_id"
                    ")"
                )
            )
            if is_pg:
                conn.execute(text("DROP TRIGGER IF EXISTS trg_smart_lists_stash_del ON smart_lists"))
                conn.execute(text("DROP TRIGGER IF EXISTS trg_smart_lists_stash_ins ON smart_lists"))
                conn.execute(text("DROP FUNCTION IF EXISTS fn_smart_lists_stash_del()"))
                conn.execute(text("DROP FUNCTION IF EXISTS fn_smart_lists_stash_ins()"))
            else:
                conn.execute(text("DROP TRIGGER IF EXISTS trg_smart_lists_stash_del"))
                conn.execute(text("DROP TRIGGER IF EXISTS trg_smart_lists_stash_ins"))
            conn.execute(text("DROP TABLE IF EXISTS smart_list_uid_stash"))
        lock_clause = " FOR UPDATE" if is_pg else ""
        sel_cols = "id, account_id, sync_state" if has_sync_state else "id, account_id, NULL"
        missing_rows = conn.execute(
            text(
                f"SELECT {sel_cols} FROM smart_lists "
                f"WHERE uid IS NULL OR trim(uid) = ''{lock_clause}"
            )
        ).all()
        minted_uids: dict[tuple[str, int], str] = {}
        for lid, aid, sync_state in missing_rows:
            new_uid = str(uuid4())
            res = conn.execute(
                text(
                    "UPDATE smart_lists SET uid = :uid "
                    "WHERE id = :id AND (uid IS NULL OR trim(uid) = '')"
                ),
                {"uid": new_uid, "id": int(lid)},
            )
            if int(res.rowcount or 0) > 0:
                updated_lists += int(res.rowcount or 0)
                if str(sync_state or "") != "deleting":
                    minted_uids[(str(aid), int(lid))] = new_uid

        rule_plans, job_plans = _plan_auto_follow_uid_updates(conn, tables, minted_uids)
        for rid, old_j, new_j in rule_plans:
            res = conn.execute(
                text("UPDATE automation_rules SET steps_json = :new WHERE id = :id AND steps_json = :old"),
                {"new": new_j, "id": rid, "old": old_j},
            )
            updated_refs += int(res.rowcount or 0)
        for jid, old_j, new_j in job_plans:
            res = conn.execute(
                text(
                    "UPDATE scheduled_jobs SET payload_json = :new "
                    "WHERE id = :id AND status = 'pending' AND payload_json = :old"
                ),
                {"new": new_j, "id": jid, "old": old_j},
            )
            updated_refs += int(res.rowcount or 0)

    if sync_engine.dialect.name == "sqlite":
        with sync_engine.connect().execution_options(isolation_level="AUTOCOMMIT") as conn:
            conn.exec_driver_sql("PRAGMA busy_timeout=30000")
            conn.exec_driver_sql("BEGIN IMMEDIATE")
            try:
                _run_atomic_backfill(conn)
                conn.exec_driver_sql("COMMIT")
            except Exception:
                conn.exec_driver_sql("ROLLBACK")
                raise
    else:
        with sync_engine.begin() as conn:
            _run_atomic_backfill(conn)

    if updated_lists:
        _log.info("backfilled uid on %d existing smart_lists row(s)", updated_lists)
    if updated_refs:
        _log.info("backfilled smart_list_uid on %d legacy auto_follow rule/job row(s)", updated_refs)
    return updated_lists + updated_refs


async def init_db() -> None:
    """Apply migrations + set SQLite pragmas. Called from the FastAPI
    startup hook. Idempotent.

    Strategy:
      1. SQLite PRAGMAs are wired before any connect (WAL, foreign_keys, etc.).
      2. If `alembic_version` table doesn't exist yet (fresh box), call
         `Base.metadata.create_all()` directly and stamp Alembic to the
         initial revision. We skip `alembic upgrade head` here because
         Alembic+SQLAlchemy 2.0.35+Python 3.13 hits a recursion bug on
         this schema's first run. The diffs in subsequent migrations are
         small enough that the bug doesn't trip.
      3. If `alembic_version` already exists, do the ADDITIVE catch-up below
         (create_all for new tables + ALTER TABLE ADD COLUMN for new nullable
         columns). ⚠️ We do NOT run `alembic upgrade head` — there is no
         `command.upgrade(...)` call anywhere in this service. Any schema
         change that is not additive-and-nullable simply never lands.

    Postgres runs its own copy of this flow below (no SQLite PRAGMAs/WAL);
    the two are not one shared code path.
    """
    if _is_sqlite:
        from sqlalchemy import event

        if not event.contains(engine.sync_engine, "connect", _set_sqlite_pragmas):
            event.listen(engine.sync_engine, "connect", _set_sqlite_pragmas)

    from sqlalchemy import create_engine, inspect, text
    from sqlalchemy.schema import CreateIndex
    import logging as _logging

    _log = _logging.getLogger("of-relay.engine")
    sync_url = DATABASE_URL.replace("+aiosqlite", "").replace("+asyncpg", "")
    sync_is_sqlite = sync_url.startswith("sqlite")
    sync_engine = create_engine(sync_url)
    try:
        if sync_is_sqlite:
            existing_tables: set[str] = set()
            existing_indexes: dict[str, set[str]] = {}
            with sync_engine.connect() as conn:
                mode = conn.exec_driver_sql("PRAGMA journal_mode").scalar()
                if str(mode or "").lower() != "wal":
                    conn.exec_driver_sql("PRAGMA journal_mode=WAL")
                conn.exec_driver_sql("PRAGMA synchronous=NORMAL")
                conn.exec_driver_sql("PRAGMA foreign_keys=ON")
                for obj_type, name, tbl_name in conn.exec_driver_sql(
                    "SELECT type, name, tbl_name FROM sqlite_master "
                    "WHERE type IN ('table', 'index')"
                ).all():
                    if obj_type == "table":
                        existing_tables.add(name)
                    elif obj_type == "index" and tbl_name:
                        existing_indexes.setdefault(tbl_name, set()).add(name)
                conn.commit()

            has_alembic = "alembic_version" in existing_tables
            from .models import Base

            if not has_alembic:
                Base.metadata.create_all(bind=sync_engine)
                with sync_engine.begin() as conn:
                    conn.execute(text(
                        "CREATE TABLE IF NOT EXISTS alembic_version "
                        "(version_num VARCHAR(32) PRIMARY KEY)"
                    ))
                    conn.execute(text("DELETE FROM alembic_version"))
                    conn.execute(text(
                        "INSERT INTO alembic_version (version_num) VALUES ('0001_initial')"
                    ))
            else:
                missing_tables = [
                    table_obj
                    for table_name, table_obj in Base.metadata.tables.items()
                    if table_name not in existing_tables
                ]
                if missing_tables:
                    Base.metadata.create_all(bind=sync_engine, tables=missing_tables)
                    for table_obj in missing_tables:
                        existing_tables.add(table_obj.name)
                        idx_set = existing_indexes.setdefault(table_obj.name, set())
                        for ix in table_obj.indexes:
                            if ix.name:
                                idx_set.add(ix.name)

                cols_by_table: dict[str, set[str]] = {}
                with sync_engine.connect() as conn:
                    for tbl_name, col_name in conn.exec_driver_sql(
                        "SELECT m.name, p.name "
                        "FROM sqlite_master AS m "
                        "JOIN pragma_table_info(m.name) AS p "
                        "WHERE m.type = 'table'"
                    ).all():
                        cols_by_table.setdefault(tbl_name, set()).add(col_name)

                alter_stmts: list[str] = []
                for table_name, table_obj in Base.metadata.tables.items():
                    live_cols = cols_by_table.get(table_name)
                    if live_cols is None:
                        continue
                    for col in table_obj.columns:
                        if col.name in live_cols:
                            continue
                        if not col.nullable and col.server_default is None:
                            continue
                        alter_stmts.append(
                            _build_additive_alter_stmt(table_name, col, sync_engine.dialect)
                        )
                if alter_stmts:
                    with sync_engine.begin() as conn:
                        for stmt in alter_stmts:
                            conn.execute(text(stmt))
                        # Once, with the column that splits the budget: accounts still on
                        # the old $1 default move to the new chat default (owner 2026-12-30).
                        if "describe_cost_cap_cents" not in cols_by_table.get(
                                "account_ai_config", {"describe_cost_cap_cents"}):
                            conn.execute(text(
                                "UPDATE account_ai_config SET daily_cost_cap_cents=200 "
                                "WHERE daily_cost_cap_cents=100"))

                if "smart_lists" in existing_tables:
                    _backfill_smart_list_uids(sync_engine, _log)

                # Additive-INDEX catch-up (create_all skips existing tables).
                for table_name, table_obj in Base.metadata.tables.items():
                    if table_name not in existing_tables:
                        continue
                    live_index_names = existing_indexes.get(table_name, set())
                    for ix in table_obj.indexes:
                        if ix.name in live_index_names:
                            continue
                        try:
                            with sync_engine.begin() as conn:
                                conn.execute(CreateIndex(ix, if_not_exists=True))
                            _log.info("created missing index %s on %s", ix.name, table_name)
                        except Exception:
                            if ix.name in _BEST_EFFORT_UNIQUE_INDEXES:
                                _log.exception(
                                    "failed to create legacy unique index %s on %s",
                                    ix.name, table_name,
                                )
                            else:
                                _log.exception(
                                    "failed to create required index %s on %s",
                                    ix.name, table_name,
                                )
                                raise

                # One-way decline-policy catch-up (ran on prod 2026-07-23 — delete once every box has booted); read-check first so warm boots take no write lock.
                try:
                    with sync_engine.connect() as conn:
                        row = conn.execute(text(
                            "SELECT EXISTS(SELECT 1 FROM ladder_state WHERE status='stopped'), "
                            "EXISTS(SELECT 1 FROM skip_list WHERE reason='ladder_stop')"
                        )).first()
                    has_stopped = bool(row and row[0])
                    has_skip = bool(row and row[1])
                    if has_stopped or has_skip:
                        with sync_engine.begin() as conn:
                            r1_cnt = 0
                            r2_cnt = 0
                            if has_stopped:
                                r1_cnt = conn.execute(text(
                                    "UPDATE ladder_state SET status='idle', "
                                    "offers_paused_until=datetime(COALESCE(updated_at, "
                                    "CURRENT_TIMESTAMP), '+12 hours') WHERE status='stopped'"
                                )).rowcount or 0
                            if has_skip:
                                r2_cnt = conn.execute(text(
                                    "DELETE FROM skip_list WHERE reason='ladder_stop'"
                                )).rowcount or 0
                            if r1_cnt or r2_cnt:
                                _log.info(
                                    "decline-policy catch-up: %s stopped ladders "
                                    "reopened (12h pause), %s ladder_stop skip rows cleared",
                                    r1_cnt, r2_cnt,
                                )
                except Exception:
                    _log.exception("decline-policy data catch-up failed")
        else:
            inspector = inspect(sync_engine)
            existing_tables = set(inspector.get_table_names())
            has_alembic = "alembic_version" in existing_tables
            from .models import Base

            if not has_alembic:
                Base.metadata.create_all(bind=sync_engine)
                with sync_engine.begin() as conn:
                    conn.execute(text(
                        "CREATE TABLE IF NOT EXISTS alembic_version "
                        "(version_num VARCHAR(32) PRIMARY KEY)"
                    ))
                    conn.execute(text("DELETE FROM alembic_version"))
                    conn.execute(text(
                        "INSERT INTO alembic_version (version_num) VALUES ('0001_initial')"
                    ))
            else:
                missing_tables = [
                    table_obj
                    for table_name, table_obj in Base.metadata.tables.items()
                    if table_name not in existing_tables
                ]
                if missing_tables:
                    Base.metadata.create_all(bind=sync_engine, tables=missing_tables)
                    inspector = inspect(sync_engine)
                    existing_tables = set(inspector.get_table_names())

                for table_name, table_obj in Base.metadata.tables.items():
                    if table_name not in existing_tables:
                        continue
                    live_cols = {c["name"] for c in inspector.get_columns(table_name)}
                    alter_stmts = []
                    for col in table_obj.columns:
                        if col.name in live_cols:
                            continue
                        if not col.nullable and col.server_default is None:
                            continue
                        alter_stmts.append(
                            _build_additive_alter_stmt(table_name, col, sync_engine.dialect)
                        )
                    if alter_stmts:
                        with sync_engine.begin() as conn:
                            for stmt in alter_stmts:
                                conn.execute(text(stmt))

                if "smart_lists" in existing_tables:
                    _backfill_smart_list_uids(sync_engine, _log)

                # Additive-INDEX catch-up (create_all skips existing tables).
                for table_name, table_obj in Base.metadata.tables.items():
                    if table_name not in existing_tables:
                        continue
                    live_index_names = {ix["name"] for ix in inspector.get_indexes(table_name)}
                    live_index_names |= {
                        uq["name"] for uq in inspector.get_unique_constraints(table_name)
                        if uq.get("name")
                    }
                    for ix in table_obj.indexes:
                        if ix.name in live_index_names:
                            continue
                        try:
                            with sync_engine.begin() as conn:
                                conn.execute(CreateIndex(ix, if_not_exists=True))
                            _log.info("created missing index %s on %s", ix.name, table_name)
                        except Exception:
                            if ix.name in _BEST_EFFORT_UNIQUE_INDEXES:
                                _log.exception(
                                    "failed to create legacy unique index %s on %s",
                                    ix.name, table_name,
                                )
                            else:
                                _log.exception(
                                    "failed to create required index %s on %s",
                                    ix.name, table_name,
                                )
                                raise
    finally:
        sync_engine.dispose()
