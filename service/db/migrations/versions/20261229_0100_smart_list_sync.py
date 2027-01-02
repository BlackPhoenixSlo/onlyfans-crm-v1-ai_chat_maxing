"""Smart Lists v2 storage: sync columns + stable uid, subscriber roster tables,
and covering transaction stats index.

Portable across SQLite and PostgreSQL (uses `sa.false()`, dialect-safe partial
indexes, and supports both online idempotent upgrades and offline `--sql`).

Revision ID: 0065_smart_list_sync
Revises: 0064_user_llm_keys
Create Date: 2026-12-29
"""
from __future__ import annotations

from collections.abc import Sequence
from uuid import uuid4

import sqlalchemy as sa
from alembic import context, op

revision: str = "0065_smart_list_sync"
down_revision: str | Sequence[str] | None = "0064_user_llm_keys"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_SMART_LIST_COLUMNS = (
    sa.Column("uid", sa.String(36), nullable=True),
    sa.Column("of_list_id", sa.BigInteger(), nullable=True),
    sa.Column("of_list_name", sa.String(), nullable=True),
    sa.Column("is_active", sa.Boolean(), nullable=False, server_default=sa.false()),
    sa.Column("sync_state", sa.String(), nullable=True),
    sa.Column("sync_error", sa.Text(), nullable=True),
    sa.Column("synced_at", sa.DateTime(), nullable=True),
    sa.Column("member_count", sa.Integer(), nullable=True),
)


def _offline() -> bool:
    return context.is_offline_mode()


def upgrade() -> None:
    offline = _offline()
    insp = None if offline else sa.inspect(op.get_bind())

    if offline or insp.has_table("smart_lists"):
        have = set() if offline else {c["name"] for c in insp.get_columns("smart_lists")}
        missing = [c for c in _SMART_LIST_COLUMNS if c.name not in have]
        if missing:
            for col in missing:
                op.add_column("smart_lists", col)
        if offline:
            dname = op.get_bind().dialect.name
            if dname == "postgresql":
                # Restore surviving UIDs stashed by a 0065 -> 0064 downgrade so
                # untouched lists keep their exact original UID while any row
                # deleted/recreated during rollback (invalidated by triggers)
                # receives a brand-new UUID4.
                op.execute(
                    sa.text(
                        "DO $$\n"
                        "BEGIN\n"
                        "    IF to_regclass('smart_list_uid_stash') IS NOT NULL THEN\n"
                        "        UPDATE smart_lists SET uid = st.uid\n"
                        "        FROM smart_list_uid_stash st\n"
                        "        WHERE st.smart_list_id = smart_lists.id\n"
                        "          AND st.account_id = smart_lists.account_id\n"
                        "          AND (smart_lists.uid IS NULL OR btrim(smart_lists.uid) = '');\n"
                        "    END IF;\n"
                        "END $$;"
                    )
                )
                op.execute(sa.text("DROP TRIGGER IF EXISTS trg_smart_lists_stash_del ON smart_lists"))
                op.execute(sa.text("DROP TRIGGER IF EXISTS trg_smart_lists_stash_ins ON smart_lists"))
                op.execute(sa.text("DROP FUNCTION IF EXISTS fn_smart_lists_stash_del()"))
                op.execute(sa.text("DROP FUNCTION IF EXISTS fn_smart_lists_stash_ins()"))
                op.execute(
                    sa.text(
                        "UPDATE smart_lists SET uid = gen_random_uuid()::text "
                        "WHERE uid IS NULL OR btrim(uid) = ''"
                    )
                )
                for tbl, col, extra in (
                    ("automation_rules", "steps_json", ""),
                    ("scheduled_jobs", "payload_json", "AND status = 'pending'"),
                ):
                    op.execute(
                        sa.text(
                            "DO $$\n"
                            "DECLARE\n"
                            "    rec RECORD;\n"
                            "    data jsonb;\n"
                            "    sid_txt text;\n"
                            "    sid_num numeric;\n"
                            "    pin_uid text;\n"
                            "    has_stash boolean := (to_regclass('smart_list_uid_stash') IS NOT NULL);\n"
                            "    was_stashed boolean;\n"
                            "BEGIN\n"
                            f"    IF to_regclass('{tbl}') IS NULL THEN RETURN; END IF;\n"
                            f"    FOR rec IN SELECT id, account_id, {col} AS raw_j FROM {tbl} "
                            f"WHERE kind = 'auto_follow' {extra} AND {col} LIKE '%smart_list%' LOOP\n"
                            "        BEGIN\n"
                            "            data := rec.raw_j::jsonb;\n"
                            "        EXCEPTION WHEN others THEN\n"
                            "            CONTINUE;\n"
                            "        END;\n"
                            "        IF jsonb_typeof(data) IS DISTINCT FROM 'object' "
                            "OR jsonb_typeof(data->'targets') IS DISTINCT FROM 'object' THEN\n"
                            "            CONTINUE;\n"
                            "        END IF;\n"
                            "        IF (data->'targets') ? 'smart_list_uid' THEN\n"
                            "            CONTINUE;\n"
                            "        END IF;\n"
                            "        IF jsonb_typeof(data->'targets'->'smart_list_id') IS DISTINCT FROM 'number' THEN\n"
                            "            CONTINUE;\n"
                            "        END IF;\n"
                            "        sid_txt := data->'targets'->>'smart_list_id';\n"
                            "        IF sid_txt IS NULL OR sid_txt !~ '^[1-9][0-9]{0,18}$' THEN CONTINUE; END IF;\n"
                            "        sid_num := sid_txt::numeric;\n"
                            "        IF sid_num IS NULL OR sid_num < 1 OR sid_num > 9223372036854775807 THEN CONTINUE; END IF;\n"
                            "        pin_uid := NULL;\n"
                            "        was_stashed := false;\n"
                            "        IF has_stash THEN\n"
                            "            EXECUTE 'SELECT EXISTS(SELECT 1 FROM smart_list_uid_stash WHERE smart_list_id = $1 AND account_id = $2)' "
                            "INTO was_stashed USING sid_num::bigint, rec.account_id;\n"
                            "        END IF;\n"
                            "        IF NOT was_stashed THEN\n"
                            "            SELECT sl.uid INTO pin_uid FROM smart_lists sl\n"
                            "                WHERE sl.id = sid_num::bigint\n"
                            "                  AND sl.account_id = rec.account_id\n"
                            "                  AND (sl.sync_state IS NULL OR sl.sync_state != 'deleting')\n"
                            "                  AND sl.uid IS NOT NULL AND btrim(sl.uid) != '';\n"
                            "        END IF;\n"
                            "        IF pin_uid IS NULL THEN pin_uid := 'orphaned-legacy-smart-list'; END IF;\n"
                            f"        UPDATE {tbl} SET {col} = jsonb_set("
                            "data, '{targets,smart_list_uid}', to_jsonb(pin_uid), true)::text "
                            f"WHERE id = rec.id AND {col} = rec.raw_j;\n"
                            "    END LOOP;\n"
                            "END $$;"
                        )
                    )
                op.execute(sa.text("DROP TABLE IF EXISTS smart_list_uid_stash"))
            elif dname == "sqlite":
                op.execute(
                    sa.text(
                        "CREATE TABLE IF NOT EXISTS smart_list_uid_stash ("
                        "smart_list_id INTEGER PRIMARY KEY, "
                        "account_id TEXT NOT NULL, "
                        "uid VARCHAR(36) NOT NULL)"
                    )
                )
                op.execute(
                    sa.text(
                        "UPDATE smart_lists SET uid = ("
                        "SELECT st.uid FROM smart_list_uid_stash st "
                        "WHERE st.smart_list_id = smart_lists.id "
                        "AND st.account_id = smart_lists.account_id"
                        ") WHERE (uid IS NULL OR trim(uid) = '') "
                        "AND EXISTS ("
                        "SELECT 1 FROM smart_list_uid_stash st "
                        "WHERE st.smart_list_id = smart_lists.id "
                        "AND st.account_id = smart_lists.account_id)"
                    )
                )
                op.execute(sa.text("DROP TRIGGER IF EXISTS trg_smart_lists_stash_del"))
                op.execute(sa.text("DROP TRIGGER IF EXISTS trg_smart_lists_stash_ins"))
                op.execute(
                    sa.text(
                        "UPDATE smart_lists SET uid = lower("
                        "hex(randomblob(4)) || '-' || "
                        "hex(randomblob(2)) || '-4' || "
                        "substr(hex(randomblob(2)), 2) || '-' || "
                        "substr('89ab', 1 + abs(random() % 4), 1) || "
                        "substr(hex(randomblob(2)), 2) || '-' || "
                        "hex(randomblob(6))"
                        ") WHERE uid IS NULL OR trim(uid) = ''"
                    )
                )
                for tbl, col, extra in (
                    ("automation_rules", "steps_json", ""),
                    ("scheduled_jobs", "payload_json", "AND status = 'pending'"),
                ):
                    op.execute(
                        sa.text(
                            f"UPDATE {tbl} SET {col} = json_set("
                            f"{col}, '$.targets.smart_list_uid', "
                            "COALESCE(("
                            "SELECT sl.uid FROM smart_lists sl "
                            f"WHERE sl.id = json_extract({tbl}.{col}, '$.targets.smart_list_id') "
                            f"AND sl.account_id = {tbl}.account_id "
                            "AND (sl.sync_state IS NULL OR sl.sync_state != 'deleting') "
                            "AND sl.uid IS NOT NULL AND trim(sl.uid) != '' "
                            "AND NOT EXISTS ("
                            "SELECT 1 FROM smart_list_uid_stash st "
                            "WHERE st.smart_list_id = sl.id AND st.account_id = sl.account_id)"
                            "), 'orphaned-legacy-smart-list')) "
                            f"WHERE kind = 'auto_follow' {extra} "
                            f"AND {col} IS NOT NULL "
                            f"AND json_valid({col}) "
                            f"AND json_type({col}) = 'object' "
                            f"AND json_type({col}, '$.targets') = 'object' "
                            f"AND json_type({col}, '$.targets.smart_list_id') = 'integer' "
                            f"AND typeof(json_extract({col}, '$.targets.smart_list_id')) = 'integer' "
                            f"AND json_extract({col}, '$.targets.smart_list_id') >= 1 "
                            f"AND json_type({col}, '$.targets.smart_list_uid') IS NULL"
                        )
                    )
                op.execute(sa.text("DROP TABLE IF EXISTS smart_list_uid_stash"))
        else:
            bind = op.get_bind()
            if insp.has_table("smart_list_uid_stash"):
                bind.execute(
                    sa.text(
                        "UPDATE smart_lists SET uid = ("
                        "SELECT st.uid FROM smart_list_uid_stash st "
                        "WHERE st.smart_list_id = smart_lists.id "
                        "AND st.account_id = smart_lists.account_id"
                        ") WHERE (uid IS NULL OR trim(uid) = '') "
                        "AND EXISTS ("
                        "SELECT 1 FROM smart_list_uid_stash st "
                        "WHERE st.smart_list_id = smart_lists.id "
                        "AND st.account_id = smart_lists.account_id)"
                    )
                )
                if bind.dialect.name == "postgresql":
                    bind.execute(sa.text("DROP TRIGGER IF EXISTS trg_smart_lists_stash_del ON smart_lists"))
                    bind.execute(sa.text("DROP TRIGGER IF EXISTS trg_smart_lists_stash_ins ON smart_lists"))
                    bind.execute(sa.text("DROP FUNCTION IF EXISTS fn_smart_lists_stash_del()"))
                    bind.execute(sa.text("DROP FUNCTION IF EXISTS fn_smart_lists_stash_ins()"))
                else:
                    bind.execute(sa.text("DROP TRIGGER IF EXISTS trg_smart_lists_stash_del"))
                    bind.execute(sa.text("DROP TRIGGER IF EXISTS trg_smart_lists_stash_ins"))
                bind.execute(sa.text("DROP TABLE IF EXISTS smart_list_uid_stash"))
            rows = bind.execute(
                sa.text(
                    "SELECT id, account_id, sync_state FROM smart_lists "
                    "WHERE uid IS NULL OR trim(uid) = ''"
                )
            ).all()
            minted_uids: dict[tuple[str, int], str] = {}
            for lid, aid, sync_state in rows:
                new_uid = str(uuid4())
                res = bind.execute(
                    sa.text(
                        "UPDATE smart_lists SET uid = :uid "
                        "WHERE id = :id AND (uid IS NULL OR trim(uid) = '')"
                    ),
                    {"uid": new_uid, "id": int(lid)},
                )
                if int(res.rowcount or 0) > 0 and str(sync_state or "") != "deleting":
                    minted_uids[(str(aid), int(lid))] = new_uid
            # Pin smart_list_uid onto legacy auto_follow rules and pending jobs
            # strictly from the captured `minted_uids` map (no second read);
            # tombstone all others.
            import json as _json
            _max_i64 = (1 << 63) - 1
            for tbl, col, extra in (
                ("automation_rules", "steps_json", ""),
                ("scheduled_jobs", "payload_json", "AND status = 'pending'"),
            ):
                if not insp.has_table(tbl):
                    continue
                for row_id, aid, raw_j in bind.execute(
                    sa.text(
                        f"SELECT id, account_id, {col} FROM {tbl} "
                        f"WHERE kind = 'auto_follow' {extra} AND {col} LIKE '%smart_list%'"
                    )
                ).all():
                    if not raw_j:
                        continue
                    try:
                        data = _json.loads(raw_j)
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
                    pin_uid = minted_uids.get((str(aid), sid), "orphaned-legacy-smart-list")
                    new_data = dict(data)
                    new_targets = dict(targets)
                    new_targets["smart_list_uid"] = pin_uid
                    new_data["targets"] = new_targets
                    bind.execute(
                        sa.text(f"UPDATE {tbl} SET {col} = :new WHERE id = :id AND {col} = :old"),
                        {"new": _json.dumps(new_data), "id": int(row_id), "old": raw_j},
                    )
        op.create_index(
            "ix_smart_lists_account_active",
            "smart_lists",
            ["account_id", "is_active"],
            if_not_exists=True,
        )
        op.create_index(
            "uq_smart_lists_uid",
            "smart_lists",
            ["uid"],
            unique=True,
            if_not_exists=True,
            sqlite_where=sa.text("uid IS NOT NULL"),
            postgresql_where=sa.text("uid IS NOT NULL"),
        )

    if offline or not insp.has_table("subscriber_snapshot"):
        op.create_table(
            "subscriber_snapshot",
            sa.Column("account_id", sa.String(), nullable=False),
            sa.Column("fan_id", sa.BigInteger(), nullable=False),
            sa.Column("subscribe_at", sa.DateTime(), nullable=True),
            sa.Column("expired_at", sa.DateTime(), nullable=True),
            sa.Column("renew_on", sa.Boolean(), nullable=True),
            sa.Column("seen_at", sa.DateTime(), nullable=False),
            sa.Column("resubscribed_at", sa.DateTime(), nullable=True),
            sa.ForeignKeyConstraint(["account_id"], ["accounts.id"], ondelete="CASCADE"),
            sa.PrimaryKeyConstraint("account_id", "fan_id"),
        )
    op.create_index(
        "ix_sub_snap_account_sub_at",
        "subscriber_snapshot",
        ["account_id", "subscribe_at", "fan_id"],
        if_not_exists=True,
        sqlite_where=sa.text("subscribe_at IS NOT NULL"),
        postgresql_where=sa.text("subscribe_at IS NOT NULL"),
    )
    op.create_index(
        "ix_sub_snap_account_seen",
        "subscriber_snapshot",
        ["account_id", "seen_at", "fan_id"],
        if_not_exists=True,
    )

    if offline or not insp.has_table("subscriber_crawl"):
        op.create_table(
            "subscriber_crawl",
            sa.Column("account_id", sa.String(), nullable=False),
            sa.Column("crawled_at", sa.DateTime(), nullable=False),
            sa.ForeignKeyConstraint(["account_id"], ["accounts.id"], ondelete="CASCADE"),
            sa.PrimaryKeyConstraint("account_id"),
        )

    if offline or insp.has_table("transactions"):
        op.create_index(
            "ix_tx_acct_occ_stats",
            "transactions",
            ["account_id", "occurred_at", "status", "kind", "fan_id", "amount_cents"],
            if_not_exists=True,
            sqlite_where=sa.text("fan_id IS NOT NULL AND status IN ('cleared', 'pending')"),
            postgresql_where=sa.text("fan_id IS NOT NULL AND status IN ('cleared', 'pending')"),
        )


def downgrade() -> None:
    offline = _offline()
    insp = None if offline else sa.inspect(op.get_bind())

    if offline or insp.has_table("transactions"):
        op.drop_index("ix_tx_acct_occ_stats", table_name="transactions", if_exists=True)

    if offline or insp.has_table("subscriber_crawl"):
        op.drop_table("subscriber_crawl")

    if offline or insp.has_table("subscriber_snapshot"):
        op.drop_index("ix_sub_snap_account_seen", table_name="subscriber_snapshot", if_exists=True)
        op.drop_index("ix_sub_snap_account_sub_at", table_name="subscriber_snapshot", if_exists=True)
        op.drop_table("subscriber_snapshot")

    if offline or insp.has_table("smart_lists"):
        # 1. Remove deleting tombstone rows before dropping `sync_state` so they
        #    never resurrect as live lists on downgrade.
        # 2. Stash surviving live (id, account_id, uid) into `smart_list_uid_stash`
        #    with AFTER DELETE + BEFORE INSERT triggers so untouched lists recover
        #    their EXACT original UID on re-upgrade while any row deleted/replaced
        #    on 0064 loses its stash entry and receives a brand-new UID (so old
        #    rule/job `smart_list_uid` pins refuse the replacement).
        have = {c.name for c in _SMART_LIST_COLUMNS} if offline else {
            c["name"] for c in insp.get_columns("smart_lists")
        }
        dname = op.get_bind().dialect.name
        if offline or "sync_state" in have:
            op.execute(sa.text("DELETE FROM smart_lists WHERE sync_state = 'deleting'"))
        if offline or "uid" in have:
            if dname == "postgresql":
                op.execute(
                    sa.text(
                        "CREATE TABLE IF NOT EXISTS smart_list_uid_stash ("
                        "smart_list_id BIGINT PRIMARY KEY, "
                        "account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, "
                        "uid VARCHAR(36) NOT NULL)"
                    )
                )
                op.execute(sa.text("DELETE FROM smart_list_uid_stash"))
                op.execute(
                    sa.text(
                        "INSERT INTO smart_list_uid_stash (smart_list_id, account_id, uid) "
                        "SELECT id, account_id, uid FROM smart_lists "
                        "WHERE uid IS NOT NULL AND btrim(uid) != ''"
                    )
                )
                op.execute(
                    sa.text(
                        "CREATE OR REPLACE FUNCTION fn_smart_lists_stash_del() RETURNS trigger AS $$\n"
                        "BEGIN\n"
                        "    DELETE FROM smart_list_uid_stash WHERE smart_list_id = OLD.id;\n"
                        "    RETURN OLD;\n"
                        "END;\n"
                        "$$ LANGUAGE plpgsql;"
                    )
                )
                op.execute(
                    sa.text(
                        "CREATE OR REPLACE FUNCTION fn_smart_lists_stash_ins() RETURNS trigger AS $$\n"
                        "BEGIN\n"
                        "    DELETE FROM smart_list_uid_stash WHERE smart_list_id = NEW.id;\n"
                        "    RETURN NEW;\n"
                        "END;\n"
                        "$$ LANGUAGE plpgsql;"
                    )
                )
                op.execute(sa.text("DROP TRIGGER IF EXISTS trg_smart_lists_stash_del ON smart_lists"))
                op.execute(
                    sa.text(
                        "CREATE TRIGGER trg_smart_lists_stash_del AFTER DELETE ON smart_lists "
                        "FOR EACH ROW EXECUTE FUNCTION fn_smart_lists_stash_del()"
                    )
                )
                op.execute(sa.text("DROP TRIGGER IF EXISTS trg_smart_lists_stash_ins ON smart_lists"))
                op.execute(
                    sa.text(
                        "CREATE TRIGGER trg_smart_lists_stash_ins BEFORE INSERT ON smart_lists "
                        "FOR EACH ROW EXECUTE FUNCTION fn_smart_lists_stash_ins()"
                    )
                )
            elif dname == "sqlite":
                op.execute(
                    sa.text(
                        "CREATE TABLE IF NOT EXISTS smart_list_uid_stash ("
                        "smart_list_id INTEGER PRIMARY KEY, "
                        "account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, "
                        "uid VARCHAR(36) NOT NULL)"
                    )
                )
                op.execute(sa.text("DELETE FROM smart_list_uid_stash"))
                op.execute(
                    sa.text(
                        "INSERT INTO smart_list_uid_stash (smart_list_id, account_id, uid) "
                        "SELECT id, account_id, uid FROM smart_lists "
                        "WHERE uid IS NOT NULL AND trim(uid) != ''"
                    )
                )
                op.execute(sa.text("DROP TRIGGER IF EXISTS trg_smart_lists_stash_del"))
                op.execute(
                    sa.text(
                        "CREATE TRIGGER trg_smart_lists_stash_del AFTER DELETE ON smart_lists "
                        "BEGIN DELETE FROM smart_list_uid_stash WHERE smart_list_id = OLD.id; END"
                    )
                )
                op.execute(sa.text("DROP TRIGGER IF EXISTS trg_smart_lists_stash_ins"))
                op.execute(
                    sa.text(
                        "CREATE TRIGGER trg_smart_lists_stash_ins BEFORE INSERT ON smart_lists "
                        "BEGIN DELETE FROM smart_list_uid_stash WHERE smart_list_id = NEW.id; END"
                    )
                )

        op.drop_index("uq_smart_lists_uid", table_name="smart_lists", if_exists=True)
        op.drop_index("ix_smart_lists_account_active", table_name="smart_lists", if_exists=True)
        present = [c.name for c in reversed(_SMART_LIST_COLUMNS) if c.name in have]
        for name in present:
            op.drop_column("smart_lists", name)
