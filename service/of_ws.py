"""
OnlyFans WebSocket client.

OF pushes real-time events (new chat messages, tips, subs, online presence,
counter updates, post expirations, …) over a single persistent WebSocket:

  wss://ws2.onlyfans.com/ws3/<n>          ← `wsUrl` field of /users/me
  Authenticated by a JWT (RS256) returned alongside as `wsAuthToken`.

Protocol shape (captured live 2026-05-17):

  client ──> {"act": "connect", "token": "<jwt>"}
  server <── {"connected": true, "v": "5.4.0"}
  ... then OF pushes events as JSON objects keyed by event type, e.g.:
    {"api2_chat_message": {responseType: "message", text, fromUser, ...}}
    {"chat_messages": 30, "count_priority_chat": 3, "unread_tips": 0}
    {"post_expire": "<post_id>"}
    {"new_message": {...}}   /  {"online_status": {...}}  / …

Usage:

  from of_ws import OFWebSocket
  ws = OFWebSocket.from_latest_session()
  async for event in ws.events():
      print(event)
"""
from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from datetime import datetime, timezone
import json
import logging
import threading
import time
from typing import AsyncIterator

import websockets

from of_client import OFClient

log = logging.getLogger("of-ws")

# OF's token TTL was ~24h on the capture we did; we refresh well before that
# just in case. Practically the JWT carries `exp` so we could parse it, but
# the calling code can also just reconnect any time.
PING_INTERVAL_S = 25         # OF sends `{"unread_tips":...}` style updates;
                              # no formal ping/pong needed, but a benign
                              # `get_onlines` keeps NATs happy.
RECONNECT_MIN_S = 1
RECONNECT_MAX_S = 30
BACKFILL_CHAT_LIMIT = 20
BACKFILL_MSG_LIMIT = 20
BACKFILL_MAX_MSG_PAGES = 10
BACKFILL_MAX_REQUESTS = 50
BACKFILL_MAX_STEPBACKS = 5
BACKFILL_REQ_PAUSE_S = 0.3
BACKFILL_MAX_TRIES = 5  # a try that hit the request cap but got further does not count
BACKFILL_MAX_TOTAL_TRIES = 20
BACKFILL_RETRY_S = 30.0
_BACKFILL_SKEW_S = 5.0
_RECENT_YIELDED_MAX = 2048


def _parse_iso_ts(raw: object) -> float | None:
    if not isinstance(raw, str) or not raw.strip():
        return None
    s = raw.strip()
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(s)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.timestamp()


def _as_int_id(val: object) -> int | None:
    if isinstance(val, bool) or val is None:
        return None
    try:
        return int(val)
    except (TypeError, ValueError):
        return None


def _msg_content(m: dict) -> tuple:
    """What an edit, an unlock or finished media changes. Same id and same content = redelivery."""
    media = m.get("media")
    return (
        str(m.get("text") or ""),
        str(m.get("price") or 0),
        bool(m.get("price")) and bool(m.get("isOpened")),
        str(m.get("tipAmount") or 0),
        tuple(str(x.get("id")) for x in media if isinstance(x, dict)) if isinstance(media, list) else (),
        m.get("isMediaReady") is False,
    )


@dataclass
class _BackfillScan:
    """Progress of one reconnect backfill, kept between its tries.

    The chat list is newest-first and is read in passes, because a live message
    moves its chat to the top, above the pages still to come. A pass that needed
    more than one page is therefore followed by one over the chats newer than its start."""
    offset: int = 0
    pass_top_id: int = 0  # newest message id when the current pass started
    floor_id: int = 0  # the current pass ends here (the first one at the cutoff)
    start_top_id: int = 0  # newest message id when the first pass started
    listed: bool = False
    handled: set[int] = field(default_factory=set)
    todo: dict[int, int] = field(default_factory=dict)  # fan id -> last message id
    failed: dict[int, int] = field(default_factory=dict)
    prev_page_fans: set[int] = field(default_factory=set)
    stepbacks: int = 0
    capped_with_progress: bool = False


@dataclass
class ResumeState:
    """What one account's socket has already handed on. Outlives the pump: a restarted
    pump (new session, crash) continues from here instead of losing the gap."""
    # Written ONLY after a backfill completes and yields all its events.
    # Live WS events never touch this map so a live message arriving during
    # backfill cannot hide earlier missed messages for the same fan.
    checked_by_fan: dict[int, int] = field(default_factory=dict)
    max_seen_msg_id: int = 0
    pending_cutoff_id: int | None = None
    # message id -> content of its last live copy; None = only the backfill handed it on
    recent_yielded: dict[int, tuple | None] = field(default_factory=dict)
    backfill_lock: threading.Lock = field(default_factory=threading.Lock)
    # Time cutoff while no message id was seen yet. Not the drop time: a dead
    # socket is noticed late, and what came in meanwhile is missed too.
    first_connected_at: float | None = None


_RESUME_STATES: dict[str, ResumeState] = {}


def resume_state(account_id: str) -> ResumeState:
    return _RESUME_STATES.setdefault(str(account_id), ResumeState())


def drop_resume_state(account_id: str) -> None:
    _RESUME_STATES.pop(str(account_id), None)


class OFWebSocket:
    """Long-lived WS connection that yields parsed events."""

    def __init__(self, client: OFClient):
        self.client = client
        self._ws_url: str | None = None
        self._token: str | None = None
        self._stop = asyncio.Event()
        # The currently-connected socket, set while events() holds an open
        # connection and cleared on disconnect. Lets other tasks (e.g. the
        # automation layer) push outbound frames — like the "...is typing"
        # indicator — over the SAME authenticated, proxy-tunneled connection
        # instead of opening a second WS. None when not connected.
        self._live_ws = None
        self._me_id: int | None = None
        self.resume = ResumeState()
        self.on_gap = None

    async def send_typing(self, fan_id: int) -> bool:
        """Emit OF's typing indicator to `fan_id` over the live pump socket so
        the fan sees the "...is typing" bubble. OF auto-clears the indicator
        after a few seconds, so callers re-emit every ~2-3s for a longer hold.
        Returns False (no-op) when the socket isn't currently connected."""
        ws = self._live_ws
        if ws is None:
            return False
        try:
            await ws.send(json.dumps({"act": "typing", "typing_to": int(fan_id)}))
            return True
        except Exception:
            log.debug("send_typing failed (fan=%s)", fan_id, exc_info=True)
            return False

    @classmethod
    def from_latest_session(cls) -> "OFWebSocket":
        return cls(OFClient.from_latest_session())

    def _refresh_auth(self) -> None:
        """Fetch a fresh wsUrl + wsAuthToken from /users/me."""
        me = self.client.me()
        self._ws_url = me["wsUrl"]
        self._token = me["wsAuthToken"]
        me_id = _as_int_id(me.get("id"))
        if me_id is not None:
            self._me_id = me_id

    def _note_event(self, msg: object) -> None:
        if not isinstance(msg, dict):
            return
        chat_msg = msg.get("api2_chat_message")
        if not isinstance(chat_msg, dict):
            return
        mid = _as_int_id(chat_msg.get("id"))
        if mid is not None and mid > self.resume.max_seen_msg_id:
            self.resume.max_seen_msg_id = mid

    def _record_yielded(self, mid: int, content: tuple | None) -> None:
        recent = self.resume.recent_yielded
        recent.pop(mid, None)
        recent[mid] = content
        while len(recent) > _RECENT_YIELDED_MAX:
            del recent[next(iter(recent))]

    def _is_redelivery(self, mid: int, chat_msg: dict) -> bool:
        if mid not in self.resume.recent_yielded:
            return False
        content = self.resume.recent_yielded[mid]
        if content is None:  # REST and socket copies may differ in form: only a stated edit counts
            return chat_msg.get("changedAt") in (None, chat_msg.get("createdAt"))
        return content == _msg_content(chat_msg)

    def _fetch_reconnect_backfill(
        self,
        cutoff_id: int,
        cutoff_ts: float | None,
        checked_snapshot: dict[int, int],
        cancel_flag: threading.Event,
        scan: _BackfillScan | None = None,
    ) -> tuple[list[dict], dict[int, int], bool]:
        """One read-only try at the fan messages missed during a dropped WS window.
        Pass the same `scan` again to continue where the last try stopped.
        Never mutates `self.resume.checked_by_fan`; returns `(events, checked_updates, incomplete)`
        so the receive loop commits state only after every recovered event is yielded."""
        if not hasattr(self.client, "list_chats") or not hasattr(self.client, "get_messages"):
            return [], {}, False

        with self.resume.backfill_lock:
            scan = scan if scan is not None else _BackfillScan()
            recovered: list[tuple[int, dict]] = []
            checked_updates: dict[int, int] = {}
            req_count = 0
            hit_cap = False
            progress = False

            def _pause_and_check_budget() -> bool:
                nonlocal req_count, hit_cap
                if cancel_flag.is_set():
                    return False
                if req_count >= BACKFILL_MAX_REQUESTS:
                    hit_cap = True
                    return False
                if req_count > 0 and BACKFILL_REQ_PAUSE_S > 0:
                    if cancel_flag.wait(BACKFILL_REQ_PAUSE_S):
                        return False
                req_count += 1
                return True

            # Failed chats wait until the list is read, so they cannot starve the rest.
            if scan.listed:
                scan.todo.update(scan.failed)
                scan.failed.clear()

            while True:
                while scan.todo:
                    fan_id, last_id = next(iter(scan.todo.items()))
                    chat_msgs, chat_ok = self._fetch_chat_missed_messages(
                        fan_id,
                        max(checked_snapshot.get(fan_id, 0), cutoff_id),
                        cutoff_id,
                        cutoff_ts,
                        _pause_and_check_budget,
                        cancel_flag,
                    )
                    if hit_cap or cancel_flag.is_set():
                        break
                    del scan.todo[fan_id]
                    if chat_ok:
                        checked_updates[fan_id] = last_id
                        recovered.extend(chat_msgs)
                        progress = True
                    else:
                        scan.failed[fan_id] = last_id
                if scan.todo or scan.listed or not _pause_and_check_budget():
                    break
                try:
                    chats_resp = self.client.list_chats(
                        limit=BACKFILL_CHAT_LIMIT,
                        offset=scan.offset,
                        order="recent",
                        skip_users="all",
                    )
                    chat_list = chats_resp["list"]
                    if not isinstance(chat_list, list):
                        raise TypeError("chat list missing")
                except Exception:
                    log.warning("ws reconnect backfill list_chats failed (offset=%d)", scan.offset, exc_info=True)
                    break
                progress = True
                self._scan_chat_page(
                    scan, chat_list, bool(chats_resp.get("hasMore")),
                    cutoff_id, cutoff_ts, checked_snapshot, checked_updates,
                )

            scan.capped_with_progress = hit_cap and progress
            if hit_cap:
                log.warning(
                    "ws reconnect backfill hit cap (%d requests, %d chats scanned); the rest waits for the next try",
                    req_count, len(scan.handled),
                )
            recovered.sort(key=lambda pair: pair[0])
            incomplete = bool(scan.todo or scan.failed or not scan.listed)
            return [ev for _, ev in recovered], checked_updates, incomplete

    def _scan_chat_page(
        self,
        scan: _BackfillScan,
        chat_list: list,
        has_more: bool,
        cutoff_id: int,
        cutoff_ts: float | None,
        checked_snapshot: dict[int, int],
        checked_updates: dict[int, int],
    ) -> None:
        """Queue the chats of one page that may hold missed messages and move the scan on."""
        reached_floor = False
        top_id = 0
        page_fans: set[int] = set()
        for ch in chat_list:
            if not isinstance(ch, dict):
                continue
            with_user = ch.get("withUser")
            fan_id = _as_int_id(with_user.get("id")) if isinstance(with_user, dict) else None
            if fan_id is not None:
                page_fans.add(fan_id)
            last_msg = ch.get("lastMessage")
            last_id = _as_int_id(last_msg.get("id")) if isinstance(last_msg, dict) else None
            if last_id is None:
                continue
            top_id = max(top_id, last_id)
            if last_id <= max(scan.floor_id, cutoff_id):
                reached_floor = True
                continue
            if cutoff_id == 0 and cutoff_ts is not None:
                last_ts = _parse_iso_ts(last_msg.get("createdAt"))
                if last_ts is not None and last_ts < cutoff_ts:
                    reached_floor = True
                    continue
            # A chat seen before in this scan can only be back because of a live message.
            if fan_id is None or fan_id in scan.handled:
                continue
            scan.handled.add(fan_id)
            if last_id <= checked_snapshot.get(fan_id, 0):
                continue

            # Skip mass-blast chats where our own queued blast is last and
            # the chat has 0 unread (avoids 200 get_messages after a blast).
            last_from = last_msg.get("fromUser")
            last_from_id = _as_int_id(last_from.get("id")) if isinstance(last_from, dict) else None
            if (
                self._me_id is not None
                and last_from_id == self._me_id
                and bool(last_msg.get("isFromQueue"))
                and int(ch.get("unreadMessagesCount") or 0) == 0
                and not ch.get("hasUnread")
            ):
                checked_updates[fan_id] = last_id
                continue
            scan.todo[fan_id] = last_id

        # If chats left the already-read prefix mid-scan (hidden/unsent), the
        # list shifted left and this page may not overlap the previous page at
        # all — step back a page (bounded) so shifted chats are not skipped.
        if scan.offset > 0 and scan.prev_page_fans and not (page_fans & scan.prev_page_fans):
            if scan.stepbacks < BACKFILL_MAX_STEPBACKS:
                scan.stepbacks += 1
                step = max(1, BACKFILL_CHAT_LIMIT - 1)
                scan.offset = max(0, scan.offset - step)
                return
            log.warning(
                "ws reconnect backfill hit max stepbacks (%d); continuing forward",
                scan.stepbacks,
            )

        if scan.offset == 0:
            scan.pass_top_id = max(scan.pass_top_id, top_id)
            scan.start_top_id = scan.start_top_id or top_id
        if chat_list and has_more and not reached_floor:
            scan.prev_page_fans = page_fans
            scan.offset += max(1, len(chat_list) - 1)
        elif scan.offset == 0:
            scan.prev_page_fans = set()
            scan.listed = True
        else:
            scan.floor_id, scan.offset = scan.pass_top_id, 0
            scan.prev_page_fans = set()

    def _fetch_chat_missed_messages(
        self,
        fan_id: int,
        min_id: int,
        cutoff_id: int,
        cutoff_ts: float | None,
        pause_and_check_budget=None,
        cancel_flag: threading.Event | None = None,
    ) -> tuple[list[tuple[int, dict]], bool]:
        all_msgs: list[dict] = []
        before_id: int | None = None
        seen_mids: set[int] = set()
        hit_msg_cap = False

        for page_idx in range(BACKFILL_MAX_MSG_PAGES):
            if cancel_flag is not None and cancel_flag.is_set():
                return [], False
            if pause_and_check_budget is not None and not pause_and_check_budget():
                return [], False
            try:
                kw: dict = {"limit": BACKFILL_MSG_LIMIT, "order": "desc"}
                if before_id is not None:
                    kw["before_id"] = before_id
                msgs_resp = self.client.get_messages(fan_id, **kw)
            except Exception:
                log.warning("ws reconnect backfill get_messages failed (fan=%s)", fan_id, exc_info=True)
                return [], False

            msgs = msgs_resp.get("list") if isinstance(msgs_resp, dict) else None
            if not isinstance(msgs, list):
                log.warning("ws reconnect backfill got no message list (fan=%s)", fan_id)
                return [], False
            if not msgs:
                break

            reached_min = False
            oldest_page_id: int | None = None
            for m in msgs:
                if not isinstance(m, dict):
                    continue
                mid = _as_int_id(m.get("id"))
                if mid is None or mid in seen_mids:
                    continue
                seen_mids.add(mid)
                if oldest_page_id is None or mid < oldest_page_id:
                    oldest_page_id = mid
                if mid <= min_id:
                    reached_min = True
                    continue
                if cutoff_id == 0 and cutoff_ts is not None:
                    mts = _parse_iso_ts(m.get("createdAt"))
                    if mts is not None and mts < cutoff_ts:
                        reached_min = True
                        continue
                all_msgs.append(m)

            has_more = bool(msgs_resp.get("hasMore")) if isinstance(msgs_resp, dict) else False
            if not has_more or reached_min or oldest_page_id is None or oldest_page_id == before_id:
                break
            before_id = oldest_page_id
            if page_idx + 1 >= BACKFILL_MAX_MSG_PAGES:
                hit_msg_cap = True

        if hit_msg_cap:
            log.warning(
                "ws reconnect backfill hit message page cap (%d pages) for fan=%s",
                BACKFILL_MAX_MSG_PAGES, fan_id,
            )

        # Ignore isFromQueue mass blasts when deciding whether a fan message was
        # actually answered by a human/direct reply.
        max_outbound_id = 0
        if self._me_id is not None:
            for m in all_msgs:
                from_user = m.get("fromUser")
                from_id = _as_int_id(from_user.get("id")) if isinstance(from_user, dict) else None
                mid = _as_int_id(m.get("id"))
                if (
                    from_id == self._me_id
                    and not m.get("isFromQueue")
                    and mid is not None
                    and mid > max_outbound_id
                ):
                    max_outbound_id = mid

        out: list[tuple[int, dict]] = []
        for m in all_msgs:
            mid = _as_int_id(m.get("id"))
            from_user = m.get("fromUser")
            from_id = _as_int_id(from_user.get("id")) if isinstance(from_user, dict) else None
            if mid is None or from_id is None:
                continue
            if self._me_id is not None and from_id == self._me_id:
                continue
            ev: dict = {"api2_chat_message": m}
            if max_outbound_id > 0 and mid < max_outbound_id:
                ev["__backfill_answered"] = True
            out.append((mid, ev))
        return out, True

    async def events(self) -> AsyncIterator[dict]:
        """Async generator: yields each event dict as it arrives. Reconnects
        automatically on disconnect with exponential backoff. Caller can stop
        by calling `.stop()` (which causes the loop to exit on next iteration).

        The WebSocket is tunneled through the same per-account proxy as the
        REST traffic (when one is assigned). Without this, REST would egress
        from the proxy IP but the WS would egress direct from the host's WAN
        IP — OF would see "same user-id from two distinct IPs at once" and
        flag it as a shared-session anomaly.
        """
        backoff = RECONNECT_MIN_S
        while not self._stop.is_set():
            try:
                # _refresh_auth() does a blocking GET /users/me; run it off the
                # event loop so a (re)connect doesn't freeze every account's pump
                # and every HTTP handler (observed loop-stall during reconnects).
                await asyncio.to_thread(self._refresh_auth)
                assert self._ws_url and self._token
                proxy_url = getattr(self.client, "proxy_url", None) or None
                if proxy_url:
                    log.info("connecting %s via proxy %s",
                             self._ws_url, getattr(self.client, "proxy_label", None) or proxy_url)
                else:
                    log.info("connecting %s (direct — no proxy assigned)", self._ws_url)
                async with websockets.connect(
                    self._ws_url,
                    origin="https://onlyfans.com",
                    user_agent_header=self.client.user_agent,
                    additional_headers={
                        "Accept-Language": "sl-SI,sl;q=0.9",
                    },
                    max_size=8 * 1024 * 1024,
                    open_timeout=15,
                    close_timeout=5,
                    # `proxy=` default in websockets 16 is `True`, which reads
                    # HTTPS_PROXY env var. We want explicit control: account's
                    # proxy when assigned, otherwise direct (None disables).
                    proxy=proxy_url,
                ) as ws:
                    await ws.send(json.dumps({"act": "connect", "token": self._token}))
                    # Expose the open socket so send_typing()/other tasks can
                    # push outbound frames on it. Cleared in finally below.
                    self._live_ws = ws
                    is_reconnect = self.resume.first_connected_at is not None
                    if not is_reconnect:
                        self.resume.first_connected_at = time.time()

                    live_seen_ids: set[int] = set()
                    backfill_q: asyncio.Queue[tuple] = asyncio.Queue()
                    backfill_task: asyncio.Task | None = None
                    backfill_cancel = threading.Event()
                    if is_reconnect:
                        eff_cutoff_id = (
                            self.resume.pending_cutoff_id
                            if self.resume.pending_cutoff_id is not None
                            else self.resume.max_seen_msg_id
                        )
                        eff_cutoff_ts = self.resume.first_connected_at - _BACKFILL_SKEW_S
                        # Pin pending cutoff BEFORE starting backfill so a second drop
                        # mid-backfill or mid-drain keeps the old cutoff intact.
                        self.resume.pending_cutoff_id = eff_cutoff_id
                        checked_snap = dict(self.resume.checked_by_fan)

                        async def _run_backfill(
                            cid: int, cts: float | None, snap: dict[int, int], cflag: threading.Event,
                        ) -> None:
                            scan = _BackfillScan()
                            fails = 0
                            for attempt in range(1, BACKFILL_MAX_TOTAL_TRIES + 1):
                                checked_updates: dict[int, int] = {}
                                had_err = True
                                try:
                                    missed, checked_updates, had_err = await asyncio.to_thread(
                                        self._fetch_reconnect_backfill, cid, cts, snap, cflag, scan,
                                    )
                                    for ev in missed:
                                        await backfill_q.put(("ev", ev))
                                except Exception:
                                    log.warning("ws reconnect backfill failed", exc_info=True)
                                    scan = _BackfillScan()  # its recovered messages are gone: read them again
                                if not scan.capped_with_progress:
                                    fails += 1
                                last_try = (
                                    not had_err or fails >= BACKFILL_MAX_TRIES or attempt == BACKFILL_MAX_TOTAL_TRIES
                                )
                                await backfill_q.put(("done", checked_updates, had_err, last_try, scan.start_top_id))
                                if last_try:
                                    return
                                snap.update(checked_updates)
                                await asyncio.sleep(BACKFILL_RETRY_S)

                        backfill_task = asyncio.create_task(
                            _run_backfill(eff_cutoff_id, eff_cutoff_ts, checked_snap, backfill_cancel)
                        )

                    if self.on_gap is not None:
                        try:
                            self.on_gap()
                        except Exception:
                            log.debug("on_gap callback failed", exc_info=True)
                    # Background pinger for NAT keepalive
                    pinger = asyncio.create_task(_pinger(ws, self._stop))
                    stop_waiter = asyncio.create_task(self._stop.wait())
                    recv_task: asyncio.Task | None = None
                    bf_get_task: asyncio.Task | None = None
                    backfill_done = backfill_task is None
                    try:
                        while not self._stop.is_set():
                            if recv_task is None:
                                recv_task = asyncio.create_task(ws.recv())
                            wait_set = {recv_task, stop_waiter}
                            if not backfill_done:
                                if bf_get_task is None:
                                    bf_get_task = asyncio.create_task(backfill_q.get())
                                wait_set.add(bf_get_task)
                            done, _pending = await asyncio.wait(
                                wait_set,
                                return_when=asyncio.FIRST_COMPLETED,
                            )
                            if stop_waiter in done:
                                break
                            if bf_get_task is not None and bf_get_task in done:
                                item = bf_get_task.result()
                                bf_get_task = None
                                if item[0] == "done":
                                    checked_updates, had_err, backfill_done, start_top_id = item[1:]
                                    for fid, last_id in checked_updates.items():
                                        if last_id > self.resume.checked_by_fan.get(fid, 0):
                                            self.resume.checked_by_fan[fid] = last_id
                                    if (not had_err or backfill_done) and not backfill_cancel.is_set():
                                        if had_err:
                                            log.warning(
                                                "ws reconnect backfill gave up (cutoff=%s); some missed messages may remain",
                                                self.resume.pending_cutoff_id,
                                            )
                                        self.resume.pending_cutoff_id = None
                                        # Not the newest recovered id: an older message may have come in
                                        # after its chat was read, on a socket that was already dead.
                                        self.resume.max_seen_msg_id = max(self.resume.max_seen_msg_id, start_top_id)
                                else:
                                    bf_ev = item[1]
                                    chat_m = bf_ev.get("api2_chat_message")
                                    mid = _as_int_id(chat_m.get("id")) if isinstance(chat_m, dict) else None
                                    if mid is not None and (mid in live_seen_ids or mid in self.resume.recent_yielded):
                                        continue
                                    if mid is not None:
                                        self._record_yielded(mid, None)
                                    yield bf_ev
                            if recv_task in done:
                                raw = recv_task.result()
                                recv_task = None
                                if isinstance(raw, bytes):
                                    try:
                                        raw = raw.decode("utf-8")
                                    except Exception:
                                        continue
                                try:
                                    msg = json.loads(raw)
                                except json.JSONDecodeError:
                                    log.warning("non-JSON frame: %r", raw[:200])
                                    continue
                                chat_m = msg.get("api2_chat_message") if isinstance(msg, dict) else None
                                mid = _as_int_id(chat_m.get("id")) if isinstance(chat_m, dict) else None
                                redelivery = mid is not None and self._is_redelivery(mid, chat_m)
                                # Marked before the yield: the consumer queues an event for the
                                # DB before its first await, so a cancelled one is not lost, and
                                # marking later would hand it on twice.
                                if mid is not None:
                                    live_seen_ids.add(mid)
                                    self._record_yielded(mid, _msg_content(chat_m))
                                if redelivery:
                                    continue
                                self._note_event(msg)
                                yield msg
                    finally:
                        backfill_cancel.set()
                        self._live_ws = None
                        if self.on_gap is not None:
                            try:
                                self.on_gap()
                            except Exception:
                                log.debug("on_gap callback failed", exc_info=True)
                        pinger.cancel()
                        if recv_task is not None and not recv_task.done():
                            recv_task.cancel()
                            await asyncio.gather(recv_task, return_exceptions=True)
                        if bf_get_task is not None and not bf_get_task.done():
                            bf_get_task.cancel()
                            await asyncio.gather(bf_get_task, return_exceptions=True)
                        if backfill_task is not None and not backfill_task.done():
                            backfill_task.cancel()
                        if not stop_waiter.done():
                            stop_waiter.cancel()
                # Clean disconnect — reset backoff
                backoff = RECONNECT_MIN_S
            except asyncio.CancelledError:
                raise
            except Exception as e:
                log.warning("ws error %s — reconnecting in %ds", e, backoff)
                try:
                    await asyncio.wait_for(self._stop.wait(), timeout=backoff)
                    return
                except asyncio.TimeoutError:
                    pass
                backoff = min(int(backoff * 2), RECONNECT_MAX_S)

    def stop(self) -> None:
        self._stop.set()


# ─── Live-pump registry ───────────────────────────────────────────────────
# server.py runs one OFWebSocket pump per account in the same event loop as the
# automation executor. It registers each live pump here so the automation layer
# can reach the open socket (e.g. to emit the typing indicator) without opening
# a second WS. Keyed by account_id (str).
_LIVE_PUMPS: dict[str, "OFWebSocket"] = {}


def register_pump(account_id: str, ws: "OFWebSocket") -> None:
    _LIVE_PUMPS[str(account_id)] = ws


def unregister_pump(account_id: str, ws: "OFWebSocket | None" = None) -> None:
    """Remove the pump for an account. If `ws` is given, only remove it when it
    is still the registered instance (avoids a restarted pump clobbering a newer
    registration)."""
    cur = _LIVE_PUMPS.get(str(account_id))
    if ws is None or cur is ws:
        _LIVE_PUMPS.pop(str(account_id), None)


async def emit_typing(account_id: str, fan_id: int) -> bool:
    """Fire the OF typing indicator from `account_id` to `fan_id` over that
    account's live pump socket. No-op (False) if the pump isn't connected."""
    ws = _LIVE_PUMPS.get(str(account_id))
    if ws is None:
        return False
    return await ws.send_typing(fan_id)


async def _pinger(ws, stop: asyncio.Event) -> None:
    """Send `{"act":"get_onlines"}` every PING_INTERVAL_S so the connection
    stays alive through NAT timeouts. OF accepts unknown acts silently."""
    while not stop.is_set():
        try:
            await asyncio.wait_for(stop.wait(), timeout=PING_INTERVAL_S)
            return
        except asyncio.TimeoutError:
            pass
        try:
            await ws.send(json.dumps({"act": "get_onlines"}))
        except Exception:
            return


# ─── CLI tailer ──────────────────────────────────────────────────────────

async def _tail(pretty: bool = True) -> None:
    """Print each event as it arrives. For ad-hoc debugging:
       ./venv/bin/python service/of_ws.py
    """
    logging.basicConfig(level=logging.INFO,
                        format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    ws = OFWebSocket.from_latest_session()
    print("[*] tailing OF events — Ctrl-C to stop")
    n = 0
    try:
        async for event in ws.events():
            n += 1
            key = next(iter(event)) if isinstance(event, dict) and event else "?"
            if pretty and isinstance(event, dict):
                print(f"\n[{n}] {key}")
                # Trim huge payloads
                preview = json.dumps(event, indent=2)
                if len(preview) > 1500:
                    preview = preview[:1500] + "…"
                print(preview)
            else:
                print(f"[{n}] {event}")
    except KeyboardInterrupt:
        ws.stop()
        print(f"\n[*] stopped after {n} events")


if __name__ == "__main__":
    asyncio.run(_tail())
