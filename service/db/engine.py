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

import os
from contextlib import asynccontextmanager
from pathlib import Path
from typing import AsyncIterator

from dotenv import load_dotenv
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)

HERE = Path(__file__).resolve().parent
# Load service/.env (gitignored). Falls back to env-vars already in process.
load_dotenv(HERE.parent / ".env", override=False)

DATABASE_URL = os.environ.get(
    "DATABASE_URL",
    f"sqlite+aiosqlite:///{HERE.parent / 'chatterly.db'}",
)

_is_sqlite = DATABASE_URL.startswith("sqlite")

# `connect_args` is SQLite-specific; passing it to a Postgres URL is harmless
# but we keep it gated so the engine logs don't show misleading flags.
_connect_args = {"check_same_thread": False} if _is_sqlite else {}

# `echo=False` because the relay logs are noisy enough already. Flip to
# True via env var when debugging a slow query.
engine: AsyncEngine = create_async_engine(
    DATABASE_URL,
    echo=os.environ.get("DB_ECHO") == "1",
    connect_args=_connect_args,
    future=True,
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


def _set_sqlite_pragmas(dbapi_conn, _connection_record) -> None:
    cur = dbapi_conn.cursor()
    cur.execute("PRAGMA journal_mode=WAL")
    cur.execute("PRAGMA synchronous=NORMAL")
    cur.execute("PRAGMA foreign_keys=ON")
    cur.execute("PRAGMA cache_size=-64000")   # 64 MiB
    cur.execute("PRAGMA busy_timeout=30000")  # 30 s — concurrent writers
    cur.close()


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
                        col_type = col.type.compile(dialect=sync_engine.dialect)
                        default_clause = ""
                        if col.server_default is not None:
                            sd = col.server_default
                            sd_text = getattr(sd, "arg", None)
                            if sd_text is not None:
                                default_clause = f" DEFAULT {sd_text}"
                        null_clause = "" if col.nullable else " NOT NULL"
                        alter_stmts.append(
                            f"ALTER TABLE {table_name} "
                            f"ADD COLUMN {col.name} {col_type}{default_clause}{null_clause}"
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

                # Additive-INDEX catch-up (create_all skips existing tables; protects uq_employees_chatter_owner).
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
                            _log.exception(
                                "failed to create missing index %s on %s",
                                ix.name, table_name,
                            )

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
                        col_type = col.type.compile(dialect=sync_engine.dialect)
                        default_clause = ""
                        if col.server_default is not None:
                            sd = col.server_default
                            sd_text = getattr(sd, "arg", None)
                            if sd_text is not None:
                                default_clause = f" DEFAULT {sd_text}"
                        null_clause = "" if col.nullable else " NOT NULL"
                        alter_stmts.append(
                            f"ALTER TABLE {table_name} "
                            f"ADD COLUMN {col.name} {col_type}{default_clause}{null_clause}"
                        )
                    if alter_stmts:
                        with sync_engine.begin() as conn:
                            for stmt in alter_stmts:
                                conn.execute(text(stmt))

                # Additive-INDEX catch-up (create_all skips existing tables; protects uq_employees_chatter_owner).
                for table_name, table_obj in Base.metadata.tables.items():
                    if table_name not in existing_tables:
                        continue
                    live_index_names = {ix["name"] for ix in inspector.get_indexes(table_name)}
                    for ix in table_obj.indexes:
                        if ix.name in live_index_names:
                            continue
                        try:
                            with sync_engine.begin() as conn:
                                conn.execute(CreateIndex(ix, if_not_exists=True))
                            _log.info("created missing index %s on %s", ix.name, table_name)
                        except Exception:
                            _log.exception(
                                "failed to create missing index %s on %s",
                                ix.name, table_name,
                            )
    finally:
        sync_engine.dispose()
