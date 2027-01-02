"""
lists.py — DB-backed read endpoints for lists, list membership, and the
wall-media cache.

Per T-B5 these are cache-first; the wall-media reader here is a pure DB
read (returns whatever the cached `wall_media` + `wall_scan_state` rows
say), as distinct from /admin/vault/wall-media in server.py which
actively walks OF's /posts feed to extend coverage.
"""

from __future__ import annotations

import asyncio
import json
import logging
from typing import Any

from fastapi import APIRouter, HTTPException, Query
from sqlalchemy import delete, func, or_, select, update

from db.engine import get_session
from db.models import List as ListModel
from db.models import ListMember, WallMedia, WallScanState
from auth import assert_account_owned, assert_principal
from audiences import (
    MASSDMEXCLUDE_LIST,
    MASSPPVEXCLUDE_LIST,
    _valid_pos_int,
    read_all_of_lists,
)
import of_list_ownership as _ownership

log = logging.getLogger("of-relay.lists")
router = APIRouter()


def _list_to_dict(row: ListModel, member_count: int) -> dict[str, Any]:
    return {
        "id": row.id,
        "account_id": row.account_id,
        "of_list_id": row.of_list_id,
        "name": row.name,
        "kind": row.kind,
        "query_json": _safe_load_json(row.query_json),
        "is_system": bool(row.is_system),
        "created_at": row.created_at.isoformat() if row.created_at else None,
        "member_count": int(member_count or 0),
    }


def _list_member_to_dict(m: ListMember) -> dict[str, Any]:
    return {
        "list_id": m.list_id,
        "fan_id": m.fan_id,
        "added_at": m.added_at.isoformat() if m.added_at else None,
        "added_by_employee_id": m.added_by_employee_id,
    }


def _safe_load_json(raw: str | None) -> Any:
    if not raw:
        return None
    try:
        return json.loads(raw)
    except (ValueError, TypeError):
        return None


@router.get("/admin/lists")
async def list_lists(account_id: str = Query(...)) -> dict[str, Any]:
    """All lists for an account, each annotated with its member count.

    Single SQL with a LEFT JOIN + COUNT so we don't fire N+1 member-count
    queries when an account has dozens of lists."""
    assert_account_owned(account_id)
    async with get_session() as s:
        q = (
            select(ListModel, func.count(ListMember.fan_id).label("member_count"))
            .outerjoin(ListMember, ListMember.list_id == ListModel.id)
            .where(ListModel.account_id == account_id)
            .group_by(ListModel.id)
            .order_by(ListModel.name)
        )
        rows = (await s.execute(q)).all()
        return {"lists": [_list_to_dict(r[0], r[1]) for r in rows]}


@router.get("/admin/lists/{list_id}/members")
async def list_list_members(
    list_id: int,
    limit: int = Query(500, ge=1, le=2000),
) -> dict[str, Any]:
    """All fan_ids in a list, newest-add first. 404 if the list doesn't
    exist (vs an empty list, which means the list exists but is empty).
    Ownership: the list's account_id must belong to the signed-in friend."""
    ids = assert_principal()
    async with get_session() as s:
        list_row = (
            await s.execute(select(ListModel.id, ListModel.account_id).where(ListModel.id == list_id))
        ).first()
        if list_row is None:
            raise HTTPException(status_code=404, detail="list not found")
        # Reuse the same 404 message so we don't leak existence of other
        # users' lists. assert_account_owned would 403; we want 404 here.
        if ids is not None and list_row.account_id not in ids:
            raise HTTPException(status_code=404, detail="list not found")
        rows = (
            await s.execute(
                select(ListMember)
                .where(ListMember.list_id == list_id)
                .order_by(ListMember.added_at.desc())
                .limit(limit)
            )
        ).scalars().all()
        return {
            "list_id": list_id,
            "members": [_list_member_to_dict(m) for m in rows],
        }


# ── MASSPPVEXCLUDE / MASSDMEXCLUDE system lists ──────────────────────
# Two per-account exclude lists (kind='exclude'), applied by SEND TYPE:
#   kind=ppv → MASSPPVEXCLUDE — skipped from mass PPV sends (priced broadcasts)
#   kind=dm  → MASSDMEXCLUDE  — skipped from mass DM sends (unpriced + online blast)
# audiences.exclude_list_fan_ids(account_id, name) reads them by name; each is
# mirrored to a same-named PINNED OnlyFans list. `kind` defaults to ppv so the
# original single-toggle callers keep hitting the PPV list. Lazily seeded.
_KIND_TO_NAME = {"ppv": MASSPPVEXCLUDE_LIST, "dm": MASSDMEXCLUDE_LIST}


def _list_name_for(kind: str) -> str:
    name = _KIND_TO_NAME.get((kind or "ppv").strip().lower())
    if name is None:
        raise HTTPException(status_code=400, detail="kind must be 'ppv' or 'dm'")
    return name


async def _system_exclude_list(s, account_id: str, name: str, *, create: bool):
    """The account's system exclude list ROW for `name` (kind='exclude').
    For MASSPPVEXCLUDE, a legacy single system exclude list (e.g. "Do Not Mass")
    is migrated into it so its members keep excluding. create=False → None when
    absent (read path never seeds); create=True → lazily seed it."""
    row = (await s.execute(
        select(ListModel).where(
            ListModel.account_id == account_id,
            ListModel.kind == "exclude",
            ListModel.name == name,
        ).order_by(ListModel.id).limit(1)
    )).scalar_one_or_none()
    if row is not None:
        return row
    if name == MASSPPVEXCLUDE_LIST:
        # Old single-list semantics were "exclude from all mass" — closest to PPV.
        legacy = (await s.execute(
            select(ListModel).where(
                ListModel.account_id == account_id,
                ListModel.kind == "exclude",
                ListModel.is_system.is_(True),
                ListModel.name != MASSDMEXCLUDE_LIST,
            ).order_by(ListModel.id).limit(1)
        )).scalar_one_or_none()
        if legacy is not None:
            legacy.name = MASSPPVEXCLUDE_LIST
            return legacy
    if not create:
        return None
    row = ListModel(
        account_id=account_id, name=name,
        kind="exclude", is_system=True, of_list_id=None,
    )
    s.add(row)
    await s.flush()
    return row


@router.get("/admin/do-not-mass")
async def get_do_not_mass(
    account_id: str = Query(...), fan_id: int = Query(...), kind: str = Query("ppv"),
) -> dict[str, Any]:
    """Is this fan on the account's MASSPPVEXCLUDE (kind=ppv) / MASSDMEXCLUDE
    (kind=dm) list, or both in one query (kind=both)?"""
    assert_account_owned(account_id)
    if (kind or "").strip().lower() == "both":
        async with get_session() as s:
            rows = (await s.execute(
                select(ListModel).where(
                    ListModel.account_id == account_id,
                    ListModel.kind == "exclude",
                    or_(
                        ListModel.name.in_((MASSPPVEXCLUDE_LIST, MASSDMEXCLUDE_LIST)),
                        ListModel.is_system.is_(True),
                    ),
                ).order_by(ListModel.id)
            )).scalars().all()
            ppv_row = next((r for r in rows if r.name == MASSPPVEXCLUDE_LIST), None)
            dm_row = next((r for r in rows if r.name == MASSDMEXCLUDE_LIST), None)
            if ppv_row is None:
                legacy = next(
                    (r for r in rows if r.is_system and r.name != MASSDMEXCLUDE_LIST),
                    None,
                )
                if legacy is not None:
                    legacy.name = MASSPPVEXCLUDE_LIST
                    ppv_row = legacy
            list_ids = [r.id for r in (ppv_row, dm_row) if r is not None]
            if not list_ids:
                return {"ppv": False, "dm": False}
            hits = {
                int(lid)
                for (lid,) in (await s.execute(
                    select(ListMember.list_id).where(
                        ListMember.list_id.in_(list_ids),
                        ListMember.fan_id == int(fan_id),
                    )
                )).all()
            }
            return {
                "ppv": ppv_row is not None and ppv_row.id in hits,
                "dm": dm_row is not None and dm_row.id in hits,
            }
    name = _list_name_for(kind)
    async with get_session() as s:
        row = await _system_exclude_list(s, account_id, name, create=False)
        if row is None:
            return {"do_not_mass": False}
        hit = (await s.execute(
            select(ListMember.fan_id).where(
                ListMember.list_id == row.id,
                ListMember.fan_id == int(fan_id),
            )
        )).first()
        return {"do_not_mass": hit is not None}


def _resolve_of_list_id(all_lists: list[dict], name: str) -> int | None:
    """First OF list id whose name case-insensitively matches `name`, from an
    ALREADY-PAGED list snapshot. None if absent. Raises if a matching row lacks
    a valid positive integer id (refusing to create a duplicate)."""
    from audiences import _valid_pos_int
    want = name.strip().lower()
    for lst in all_lists:
        if str(lst.get("name", "")).strip().lower() == want:
            lid = _valid_pos_int(lst.get("id"))
            if lid is None:
                raise RuntimeError(
                    f"mass_exclude: existing OF list {name!r} has invalid id {lst.get('id')!r} — refusing to create duplicate"
                )
            return lid
    return None


def _resolve_or_create_pair_blocking(
    client,
    targets: list[dict],
    *,
    forbidden_ids: set[int] | None = None,
    per_target_forbidden: dict[str, set[int]] | None = None,
) -> dict[str, dict]:
    """Phase 1 of mass-exclude OF reconcile: read `/lists` once and resolve or
    create each target's OF list id without mutating membership or pinning yet,
    so callers can claim DB ownership before any OF list write."""
    all_lists, incomplete = read_all_of_lists(client)
    if incomplete:
        raise RuntimeError("mass_exclude: OF /lists read was incomplete — refusing to create duplicate exclude lists")
    shared_forbidden = {int(x) for x in (forbidden_ids or ())}
    per_target = per_target_forbidden or {}
    out: dict[str, dict] = {}
    for t in targets:
        name = t["name"]
        target_forbidden = shared_forbidden | {int(x) for x in per_target.get(name, ())}
        res = {"of_list_id": None, "created": False, "pinned": False,
               "added": 0, "add_failed": 0, "ok": False}
        lid = _resolve_of_list_id(all_lists, name)
        if lid is not None and lid in target_forbidden:
            raise RuntimeError(
                f"mass_exclude[{name}]: OF list {lid} is owned by another managed/smart list — refusing to adopt"
            )
        if lid is None:
            created = client.create_list(name)
            raw_id = created.get("id") if isinstance(created, dict) else None
            lid = _valid_pos_int(raw_id)
            if lid is not None and lid in target_forbidden:
                raise RuntimeError(
                    f"mass_exclude[{name}]: OF list {lid} conflicts with another managed/smart list"
                )
            res["created"] = lid is not None
        res["of_list_id"] = lid
        if lid is not None:
            shared_forbidden.add(lid)
        out[name] = res
    return out


async def _verify_exclude_row_still_owns(
    account_id: str, local_id: int, of_list_id: int,
) -> str | None:
    """Return a conflict reason unless `lists.id == local_id` still belongs to
    `account_id` with `kind == 'exclude'` and `of_list_id == of_list_id`, and no
    other feature owns `of_list_id`."""
    async with get_session() as s:
        row = await s.get(ListModel, int(local_id))
        if row is None or str(row.account_id) != str(account_id) or row.kind != "exclude":
            return f"exclude row #{local_id} is no longer valid"
        if row.of_list_id is None or int(row.of_list_id) != int(of_list_id):
            return (
                f"exclude row #{local_id} ({row.name!r}) was rebound from "
                f"{of_list_id} to {row.of_list_id!r}"
            )
        return await _ownership.of_list_ownership_conflict(
            s,
            str(account_id),
            int(of_list_id),
            caller_kind="exclude",
            exclude_list_row_id=int(local_id),
        )


async def _pin_and_backfill_pair_async(
    account_id: str,
    client,
    targets: list[dict],
    resolved: dict[str, dict],
    local_ids: dict[str, int],
) -> dict[str, dict]:
    """Phase 2 of mass-exclude OF reconcile (async): re-verify DB ownership
    before pinning AND before every member add so a concurrent rebind + foreign
    claim never writes to another feature's OF list."""
    out: dict[str, dict] = {}
    for t in targets:
        name = t["name"]
        members = t.get("members") or []
        local_id = int(local_ids[name])
        res = dict(resolved.get(name) or {
            "of_list_id": None, "created": False, "pinned": False,
            "added": 0, "add_failed": 0, "ok": False,
        })
        lid = res.get("of_list_id")
        if lid is None:
            out[name] = res
            continue
        why = await _verify_exclude_row_still_owns(account_id, local_id, int(lid))
        if why is not None:
            log.warning("mass_exclude[%s]: aborting OF pin (ownership changed: %s)", name, why)
            res["of_list_id"] = None
            res["ok"] = False
            out[name] = res
            continue
        try:
            await asyncio.to_thread(client.set_list_pinned_to_chat, lid, True)
            res["pinned"] = True
        except Exception:
            log.warning("mass_exclude[%s]: OF pin failed (non-fatal) list=%s",
                        name, lid, exc_info=True)
        aborted = False
        for m in members:
            why = await _verify_exclude_row_still_owns(account_id, local_id, int(lid))
            if why is not None:
                log.warning(
                    "mass_exclude[%s]: aborting OF backfill before fan=%s (ownership changed: %s)",
                    name, m, why,
                )
                res["of_list_id"] = None
                res["ok"] = False
                aborted = True
                break
            try:
                await asyncio.to_thread(client.add_user_to_list, lid, int(m))
                res["added"] += 1
            except Exception:
                res["add_failed"] += 1
                log.warning("mass_exclude[%s]: OF backfill add %s failed", name, m,
                            exc_info=True)
        if not aborted:
            res["ok"] = res["add_failed"] == 0
        out[name] = res
    return out


async def _ensure_pair_rows(s, account_id: str, *, create: bool) -> dict[str, ListModel | None]:
    """Both system exclude ROWS for the account, keyed by name. PPV first so its
    legacy 'Do Not Mass' migration runs before the DM lookup. create=True seeds any
    missing row (empty) so the OF reconcile can persist BOTH of_list_ids."""
    ppv = await _system_exclude_list(s, account_id, MASSPPVEXCLUDE_LIST, create=create)
    dm = await _system_exclude_list(s, account_id, MASSDMEXCLUDE_LIST, create=create)
    return {MASSPPVEXCLUDE_LIST: ppv, MASSDMEXCLUDE_LIST: dm}


async def _snapshot_pair(s, rows: dict[str, ListModel | None]) -> dict[str, dict]:
    """{name: {local_id, of_list_id, members[]}} for every present row — read
    inside the local transaction so the OF step works off a consistent snapshot."""
    snap: dict[str, dict] = {}
    for name, row in rows.items():
        if row is None:
            continue
        members = [int(x) for x in (await s.execute(
            select(ListMember.fan_id).where(ListMember.list_id == int(row.id)),
        )).scalars().all()]
        snap[name] = {"local_id": int(row.id), "of_list_id": row.of_list_id,
                      "members": members}
    return snap


async def _persist_of_list_ids(updates: dict[int, int]) -> None:
    """Write reconcile's newly-resolved/created of_list_ids back to their rows,
    refusing any id owned by a Smart List or another system-managed list.
    Serialized per account via `lock_account_of_lists` and verified post-flush."""
    if not updates:
        return
    async with get_session() as s:
        loaded: list[tuple[ListModel, int]] = []
        accounts_locked: set[str] = set()
        seen_per_account: dict[str, set[int]] = {}
        for local_id in sorted(int(k) for k in updates):
            of_list_id = updates[local_id]
            row = await s.get(ListModel, local_id)
            if row is None:
                continue
            acct = str(row.account_id)
            if acct not in accounts_locked:
                await _ownership.lock_account_of_lists(s, acct)
                accounts_locked.add(acct)
            lid = _valid_pos_int(of_list_id)
            if lid is None:
                raise RuntimeError(
                    f"mass_exclude: invalid of_list_id {of_list_id!r} for list {local_id}"
                )
            seen = seen_per_account.setdefault(acct, set())
            if lid in seen:
                raise RuntimeError(
                    f"mass_exclude: duplicate of_list_id {lid} across sibling rows on account {acct}"
                )
            seen.add(lid)
            conflict = await _ownership.of_list_ownership_conflict(
                s,
                acct,
                lid,
                caller_kind=row.kind,
                exclude_list_row_id=local_id,
            )
            if conflict is not None:
                raise RuntimeError(
                    f"mass_exclude: refusing to bind list {local_id} ({row.name!r}) — {conflict}"
                )
            loaded.append((row, lid))
        for row, lid in loaded:
            await s.execute(update(ListModel).where(ListModel.id == int(row.id))
                            .values(of_list_id=lid))
        await s.flush()
        for row, lid in loaded:
            post_conflict = await _ownership.of_list_ownership_conflict(
                s,
                str(row.account_id),
                lid,
                caller_kind=row.kind,
                exclude_list_row_id=int(row.id),
            )
            if post_conflict is not None:
                raise RuntimeError(
                    f"mass_exclude: refusing to bind list {row.id} ({row.name!r}) — {post_conflict}"
                )


async def _sync_do_not_mass(account_id: str, fan_id: int, name: str, *, add: bool) -> dict[str, Any]:
    """Flip a fan's `name` (MASSPPVEXCLUDE / MASSDMEXCLUDE) membership on BOTH the
    local mirror (drives the DB-first mass exclusion) and a real PINNED OnlyFans list
    of the SAME NAME. OF is best-effort: the local change ALWAYS lands (the exclusion
    is what matters); `of_synced` is False when the fan's intended OF state couldn't
    land.

    Two OF paths:
      • STEADY STATE — every system list already has an of_list_id → a single
        incremental add/remove of this fan on its list. Cheap; no paging.
      • FIRST USE / HEAL — any of_list_id is still NULL on an ADD → reconcile the
        WHOLE PAIR (page once, find-or-create + pin BOTH names, backfill each). This
        is why toggling PPV also mints MASSdmEXCLUDE: both lists appear together, and
        a stranded account (local member, NULL of_list_id, no OF list) self-heals on
        the next add. A remove never creates an OF list."""
    # 1) Local mirror — the source of truth for the audience exclusion.
    async with get_session() as s:
        rows = await _ensure_pair_rows(s, account_id, create=add)
        target = rows.get(name)
        if target is None:                    # remove with no list → nothing to do
            return {"do_not_mass": False, "of_synced": True, "of_list_id": None}
        target_local_id = int(target.id)
        if add:
            exists = (await s.execute(select(ListMember.fan_id).where(
                ListMember.list_id == target_local_id, ListMember.fan_id == int(fan_id),
            ))).first()
            if exists is None:
                s.add(ListMember(list_id=target_local_id, fan_id=int(fan_id)))
        else:
            await s.execute(delete(ListMember).where(
                ListMember.list_id == target_local_id, ListMember.fan_id == int(fan_id),
            ))
        await s.flush()
        snap = await _snapshot_pair(s, rows)
        per_target_forbidden = {
            n: await _ownership.forbidden_of_list_ids(
                s,
                account_id,
                caller_kind="exclude",
                exclude_list_row_ids={snap[n]["local_id"]},
            )
            for n in snap
        }
        target_of_list_id = snap[name]["of_list_id"]
        target_conflict = (
            await _ownership.of_list_ownership_conflict(
                s,
                account_id,
                int(target_of_list_id),
                caller_kind="exclude",
                exclude_list_row_id=target_local_id,
            )
            if target_of_list_id is not None
            else None
        )

    both_synced = all(v["of_list_id"] is not None for v in snap.values())

    # 2) OnlyFans mirror — best-effort, off-thread (blocking OF client).
    of_synced = True
    try:
        if target_conflict is not None:
            raise RuntimeError(
                f"mass_exclude[{name}]: refusing to mutate conflicting list — {target_conflict}"
            )
        import automation_executor as ax
        client = await asyncio.to_thread(ax._make_client, account_id)

        if not add:
            # A remove only depends on the TARGET list, never the sibling: if the
            # target is mirrored, drop the fan from it; otherwise there is nothing on
            # OF to remove. (Never reconcile/create on a remove.)
            if target_of_list_id is not None:
                why = await _verify_exclude_row_still_owns(account_id, target_local_id, int(target_of_list_id))
                if why is not None:
                    raise RuntimeError(f"mass_exclude[{name}]: ownership changed before remove — {why}")
                await asyncio.to_thread(client.remove_user_from_list, target_of_list_id, int(fan_id))
        elif both_synced:
            # Steady state — one incremental add on the target list.
            why = await _verify_exclude_row_still_owns(account_id, target_local_id, int(target_of_list_id))
            if why is not None:
                raise RuntimeError(f"mass_exclude[{name}]: ownership changed before add — {why}")
            await asyncio.to_thread(client.add_user_to_list, target_of_list_id, int(fan_id))
        else:
            # First use / heal — resolve/create first, claim ownership in DB,
            # and ONLY THEN pin and backfill members on OF.
            targets = [{"name": n, "members": snap[n]["members"]} for n in snap]
            resolved = await asyncio.to_thread(
                _resolve_or_create_pair_blocking,
                client,
                targets,
                per_target_forbidden=per_target_forbidden,
            )
            updates = {snap[n]["local_id"]: resolved[n]["of_list_id"]
                       for n in snap if resolved.get(n, {}).get("of_list_id") is not None}
            await _persist_of_list_ids(updates)
            result = await _pin_and_backfill_pair_async(
                account_id,
                client,
                targets,
                resolved,
                {n: snap[n]["local_id"] for n in snap},
            )
            target_res = result.get(name, {})
            target_of_list_id = target_res.get("of_list_id")
            of_synced = bool(target_res.get("ok"))    # target fan landed on target list
    except Exception:
        of_synced = False
        log.warning("mass_exclude[%s]: OF sync failed (local change kept) account=%s fan=%s",
                    name, account_id, fan_id, exc_info=True)

    return {"do_not_mass": add, "of_synced": of_synced, "of_list_id": target_of_list_id}


@router.post("/admin/do-not-mass")
async def add_do_not_mass(
    account_id: str = Query(...), fan_id: int = Query(...), kind: str = Query("ppv"),
) -> dict[str, Any]:
    """Add a fan to MASSPPVEXCLUDE (kind=ppv) or MASSDMEXCLUDE (kind=dm) — seeds the
    local list AND, on first use, BOTH pinned OnlyFans lists of the same names,
    backfilling existing members."""
    assert_account_owned(account_id)
    return await _sync_do_not_mass(account_id, int(fan_id), _list_name_for(kind), add=True)


@router.delete("/admin/do-not-mass")
async def remove_do_not_mass(
    account_id: str = Query(...), fan_id: int = Query(...), kind: str = Query("ppv"),
) -> dict[str, Any]:
    """Take a fan off MASSPPVEXCLUDE (kind=ppv) or MASSDMEXCLUDE (kind=dm)."""
    assert_account_owned(account_id)
    return await _sync_do_not_mass(account_id, int(fan_id), _list_name_for(kind), add=False)


@router.post("/admin/mass-exclude/sync")
async def sync_mass_exclude(account_id: str = Query(...)) -> dict[str, Any]:
    """Idempotent repair: ensure BOTH MASSppvEXCLUDE and MASSdmEXCLUDE exist as
    pinned OnlyFans lists for the account and additively backfill each from its local
    members, persisting any newly-resolved of_list_id. Heals accounts stranded by a
    failed/never-run first sync (local member, of_list_id NULL, no OF list) WITHOUT
    an operator having to re-toggle a fan. Safe to run for every account on deploy —
    the local rows are seeded empty if absent, but no fan is ever added to a list the
    operator didn't populate. Returns per-list status."""
    assert_account_owned(account_id)
    async with get_session() as s:
        rows = await _ensure_pair_rows(s, account_id, create=True)
        snap = await _snapshot_pair(s, rows)
        per_target_forbidden = {
            n: await _ownership.forbidden_of_list_ids(
                s,
                account_id,
                caller_kind="exclude",
                exclude_list_row_ids={snap[n]["local_id"]},
            )
            for n in snap
        }

    try:
        import automation_executor as ax
        client = await asyncio.to_thread(ax._make_client, account_id)
        targets = [{"name": n, "members": snap[n]["members"]} for n in snap]
        resolved = await asyncio.to_thread(
            _resolve_or_create_pair_blocking,
            client,
            targets,
            per_target_forbidden=per_target_forbidden,
        )
        updates = {snap[n]["local_id"]: resolved[n]["of_list_id"]
                   for n in snap if resolved.get(n, {}).get("of_list_id") is not None}
        await _persist_of_list_ids(updates)
        result = await _pin_and_backfill_pair_async(
            account_id,
            client,
            targets,
            resolved,
            {n: snap[n]["local_id"] for n in snap},
        )
    except Exception:
        log.warning("mass_exclude sync: OF unreachable or ownership conflict account=%s",
                    account_id, exc_info=True)
        return {"account_id": account_id, "of_synced": False, "lists": {}}

    return {
        "account_id": account_id,
        "of_synced": all(r.get("ok") for r in result.values()),
        "lists": result,
    }


@router.get("/admin/wall-media")
async def list_wall_media(account_id: str = Query(...)) -> dict[str, Any]:
    """Cached wall-media ids for one account — pure DB read.

    For the network-walking variant that extends coverage by paginating
    OF's /posts feed, see GET /admin/vault/wall-media in server.py."""
    assert_account_owned(account_id)
    async with get_session() as s:
        media_ids = (
            await s.execute(
                select(WallMedia.media_id).where(WallMedia.account_id == account_id)
            )
        ).scalars().all()
        state = (
            await s.execute(
                select(WallScanState).where(WallScanState.account_id == account_id)
            )
        ).scalar_one_or_none()
        return {
            "account_id": account_id,
            "media_ids": sorted({int(x) for x in media_ids}),
            "scan_state": {
                "newest_post_published_at": (
                    state.newest_post_published_at.isoformat()
                    if state and state.newest_post_published_at else None
                ),
                "oldest_post_published_at": (
                    state.oldest_post_published_at.isoformat()
                    if state and state.oldest_post_published_at else None
                ),
                "fully_backfilled": bool(state.fully_backfilled) if state else False,
                "last_scan_at": (
                    state.last_scan_at.isoformat()
                    if state and state.last_scan_at else None
                ),
                "scanned_posts_total": int(state.scanned_posts_total) if state else 0,
            } if state else None,
        }
