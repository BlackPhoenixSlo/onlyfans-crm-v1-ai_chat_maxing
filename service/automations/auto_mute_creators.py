"""service/automations/auto_mute_creators.py — Scheduled automation that scans
recent subscribers + inbox chats (default cap: 1000) and auto-mutes any detected
OnlyFans models/creators via Jev (profile info + page images + messages).
"""
from __future__ import annotations

import asyncio

import automation_executor as ax
import creator_mute
from automation_registry import register
from ._common import bool_knob


@register("auto_mute_creators")
async def run(account_id: str, payload: dict, *, run_id: int) -> dict:
    payload = payload or {}
    client = await asyncio.to_thread(ax._make_client, account_id)
    try:
        job = creator_mute.start_scan_job(
            account_id,
            client,
            limit=payload.get("limit"),
            dry_run=bool_knob(payload, "dry_run", False),
            force_recheck=bool_knob(payload, "force_recheck", False),
        )
    except creator_mute.ScanAlreadyRunning as e:
        # One scan per account: the popup (or a previous tick) is already on it.
        return {"status": "skipped", "reason": "scan already running", "job_id": e.job.job_id}
    snap = await job.wait()
    if snap["status"] == "error":
        raise RuntimeError(f"auto-mute scan failed: {snap['error']}")
    return {k: v for k, v in snap.items() if k != "items"}
