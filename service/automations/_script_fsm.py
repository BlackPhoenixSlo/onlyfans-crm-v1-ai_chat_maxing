"""Pure deterministic finite-state machine for `script_chatter` (Wave 1: P1–P5, P7–P9).

No DB, no network, no LLM calls. Every transition is a pure function:
    transition(state, event, facts) -> TransitionResult
so production execution and fixture simulation run the exact same code path.
"""
from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass, replace
from datetime import datetime, timedelta
from decimal import Decimal
from typing import TYPE_CHECKING, Any

import ownership
from . import _script_jev as _sjev, _script_money as _smoney
from ._common import norm_text

if TYPE_CHECKING:
    from ._script_tips import CoveredOffer, TipTurn

# ── Phases ───────────────────────────────────────────────────────────────────

PHASE_QUALIFY = "QUALIFY"
PHASE_OFFER_OPEN = "OFFER_OPEN"
PHASE_RECOVERY = "RECOVERY"
PHASE_POST_BUY = "POST_BUY"
PHASE_HOLD_HUMAN = "HOLD_HUMAN"
PHASE_CLOSED = "CLOSED"
PHASE_DETOUR = "DETOUR"  # reserved for Wave 2 P14

# ── Events ───────────────────────────────────────────────────────────────────

EV_INBOUND_BURST = "inbound_burst"
EV_UNLOCK_VERIFIED = "unlock_verified"
EV_P1_TIMER = "p1_timer"
EV_P15_BONUS_TIMER = "p15_bonus_timer"
EV_P15_INVITE_TIMER = "p15_invite_timer"
EV_POST_PPV_HYPE_TIMER = "post_ppv_hype_timer"

# ── Actions ──────────────────────────────────────────────────────────────────

ACT_NOOP = "noop"
ACT_QUALIFY_CHAT = "qualify_chat"
ACT_SEND_FREE_TEASER = "send_free_teaser"
ACT_DELIVER_TIPPED_OFFER = "deliver_tipped_offer"
ACT_SEND_STEP_OFFER = "send_step_offer"
ACT_P1_POST_BUY_REACTION = "p1_post_buy_reaction"
ACT_CHAT_WARM = "chat_warm"
ACT_ANSWER_OFFER_QUESTION = "answer_offer_question"
ACT_OFFER_SMALLER_ALTERNATIVE = "offer_smaller_alternative"
ACT_REPRICE_SAME_SET = "reprice_same_set"
ACT_REMIND_OPEN_OFFER = "remind_open_offer"
ACT_SEND_FAREWELL_ONCE = "send_farewell_once"
ACT_HOLD_HUMAN = "hold_human"
ACT_RATE_PIC = "rate_pic"
ACT_REACT_PIC = "react_pic"
ACT_BOT_BRUSH_OFF = "bot_brush_off"
ACT_BOT_DARE = "bot_dare"
ACT_MINOR_DEFLECT = "minor_deflect"
ACT_STOP_JOKE = "stop_joke"
# Wave 2 actions (P14 detour + P15 mystery box)
ACT_SEND_DETOUR_OFFER = "send_detour_offer"
ACT_DETOUR_CLARIFY = "detour_clarify"
ACT_SEND_P15_ENTRY = "send_p15_entry"
ACT_P15_DELIVER_BONUS = "p15_deliver_bonus"
ACT_P15_NEXT_ROUND_INVITE = "p15_next_round_invite"
ACT_POST_PPV_HYPE = "post_ppv_hype"

PRICED_ACTIONS = frozenset({
    ACT_SEND_STEP_OFFER,
    ACT_OFFER_SMALLER_ALTERNATIVE,
    ACT_REPRICE_SAME_SET,
    ACT_SEND_DETOUR_OFFER,
    ACT_SEND_P15_ENTRY,
})

DEFAULT_MARKDOWN_RATIO = 0.80  # price objection without an amount
HYPE_MAX_AGE_S = 120
QUALIFY_ASKS_LIMIT = 2
UNINVITED_REMINDERS_LIMIT = 2
BAILOUT_MIN_OFFER_AGE_S = 120
JUMP_BAILOUT = "bailout"
JUMP_STALE_RETURN = "stale_return"
OWNER_CAPTION_CHAR_LIMIT = _sjev.OWNER_CAPTION_CHAR_LIMIT
OWNER_PITCH_CHAR_LIMIT = _sjev.OWNER_PITCH_CHAR_LIMIT


# ── Frozen plan & state dataclasses ──────────────────────────────────────────


@dataclass(frozen=True)
class StepSpec:
    step_key: str
    position: int                  # 1-based unique position inside script revision
    item_id: int                   # CatalogItem.id
    label: str
    media_ids: tuple[int, ...]
    preview_ids: tuple[int, ...] = ()
    price_cents: int = 0
    min_price_cents: int = 0
    max_price_cents: int = 0
    is_free_teaser: bool = False
    duration_sec: int = 0
    description_for_ai: str = ""
    kind: str = ""                 # "video" | "photo" | "mixed" | ""
    allowed_override: bool = False
    is_game_entry: bool = False    # Wave 2 P15 "Always Lucky" Mystery Box step
    pitch_variants: tuple[str, ...] = ()
    pitch_source: str = "default"  # "owner" (typed in the publish request) | "default" (bot-written)
    is_authored_fixed_price: bool = True
    silent_fire: bool = False
    shortcut_entry: bool = False
    is_finale: bool = False
    access_code: str = ""

    @property
    def locked_media_ids(self) -> tuple[int, ...]:
        prev = set(self.preview_ids)
        return tuple(m for m in self.media_ids if m not in prev)


@dataclass(frozen=True)
class ScriptPlan:
    script_id: int
    series_key: str
    version: int
    name: str
    steps: tuple[StepSpec, ...]
    step_ratio_max: float = 1.40
    session_reset_hours: float = 4.0
    act_next_series_key: str | None = None
    p1_delay_min_s: int = 30
    p1_delay_max_s: int = 90
    origin: str = "owner"          # "auto" (built from the vault) | "owner"
    silent_fire_enabled: bool = False
    outreach_entry: bool = False

    def step_by_key(self, step_key: str | None) -> StepSpec | None:
        if not step_key:
            return None
        for st in self.steps:
            if st.step_key == step_key:
                return st
        return None

    def step_by_position(self, pos: int) -> StepSpec | None:
        for st in self.steps:
            if st.position == pos:
                return st
        return None

    def next_unfinished_step(self, start_pos: int) -> StepSpec | None:
        for st in self.steps:
            if st.position >= start_pos:
                return st
        return None


@dataclass(frozen=True)
class FanSnapshot:
    account_id: str
    fan_id: int
    revision: int = 0
    active_script_id: int | None = None
    active_series_key: str | None = None
    active_script_version: int = 0
    phase: str = PHASE_QUALIFY
    step_position: int = 1
    completed_step_keys: tuple[str, ...] = ()
    open_offer_id: int | None = None
    open_offer_msg_id: int | None = None
    open_offer_step_key: str | None = None
    open_offer_price_cents: int = 0
    open_offer_reprice_used: bool = False
    last_out_was_pitch: bool = False
    pending_post_buy_offer_id: int | None = None
    pending_post_buy_step_label: str | None = None
    budget_cents: int | None = None
    budget_until: datetime | None = None
    budget_spent_since_cents: int = 0
    session_peak_cents: int = 0
    last_paid_cents: int = 0
    bot_strikes: int = 0
    exit_sent: bool = False
    last_in_id: int | None = None
    last_in_at: datetime | None = None
    last_out_id: int | None = None
    last_event_at: datetime | None = None
    hold_at: datetime | None = None
    hold_reason: str | None = None
    pending_reprice_step_key: str | None = None
    pending_reprice_cents: int = 0
    pending_reprice_script_id: int | None = None
    pending_reprice_bonus_media_id: int | None = None
    pending_reprice_item_id: int | None = None
    # Wave 2 P14 detour checkpoint & P15 Mystery Box durable fields
    home_script_id: int | None = None
    home_step_position: int | None = None
    detour_offer_id: int | None = None
    last_clarified_subject: str | None = None
    p15_bonus_media_id: int | None = None
    p15_bonus_offer_id: int | None = None
    p15_owed_entry_msg_id: int | None = None
    p15_owed_queue: tuple[int, ...] = ()
    p15_invite_pending_entry_msg_id: int | None = None
    p15_invite_open: bool = False
    p15_last_delivered_at: datetime | None = None
    # Wave 4
    stall_count: int = 0
    stall_offer_id: int | None = None
    jump_kind: str | None = None
    jump_script_id: int | None = None
    jump_step_key: str | None = None
    jump_used_kinds: tuple[str, ...] = ()
    jump_offer_id: int | None = None
    jump_offer_price_cents: int = 0
    jump_offer_step_key: str | None = None
    bailed_from_script_ids: tuple[int, ...] = ()
    shortcut_origin_pos: int | None = None
    silent_fire_pending_offer_id: int | None = None
    silent_fire_chain: int = 0
    access_code: str | None = None
    last_outreach_at: datetime | None = None
    outreach_unanswered: int = 0
    bot_accused_in_id: int | None = None    # his bot question she has not followed up yet
    qualify_asks: int = 0
    qualify_step: str | None = None    # "<script_id>:<step_key>" the asks were about
    reminder_count: int = 0    # reminders of `reminder_offer_id` he did not ask for
    reminder_offer_id: int | None = None

    @property
    def all_p15_owed_ids(self) -> tuple[int, ...]:
        out: list[int] = []
        for mid in self.p15_owed_queue:
            im = int(mid)
            if im > 0 and im not in out:
                out.append(im)
        if self.p15_owed_entry_msg_id is not None:
            im0 = int(self.p15_owed_entry_msg_id)
            if im0 > 0 and im0 not in out:
                out.insert(0, im0)
        return tuple(out)


# `hold_reason` outside PHASE_HOLD_HUMAN: he said stop, so no timer may write before his next
# message, tip or unlock. Only the mystery-box bonus still goes out: he has paid for it.
STOP_QUIET = "plain_stop"


def is_quiet_after_stop(snap: FanSnapshot) -> bool:
    return snap.phase != PHASE_HOLD_HUMAN and snap.hold_reason == STOP_QUIET


def is_detour_key(step_key: str | None) -> bool:
    """Single predicate for P14 detour step keys (`detour:...` or `detour`)."""
    s = str(step_key or "").strip().lower()
    return s == "detour" or s.startswith("detour:")


_PENDING_REPRICE_CLEAR_FIELDS: tuple[str, ...] = (
    "pending_reprice_step_key",
    "pending_reprice_script_id",
    "pending_reprice_bonus_media_id",
    "pending_reprice_item_id",
)


def clear_pending_reprice(snap: FanSnapshot) -> FanSnapshot:
    """Clear all durable pending-reprice fields atomically."""
    return replace(
        snap,
        pending_reprice_step_key=None,
        pending_reprice_cents=0,
        pending_reprice_script_id=None,
        pending_reprice_bonus_media_id=None,
        pending_reprice_item_id=None,
    )


def clear_jump_ref(snap: FanSnapshot) -> FanSnapshot:
    """Forget the unpaid offer a returning fan may still jump from."""
    return replace(
        snap, jump_kind=None, jump_offer_id=None, jump_offer_price_cents=0, jump_offer_step_key=None)


_TURN_CHANGED_FIELDS: tuple[str, ...] = (
    "stall_count",
    "stall_offer_id",
    "jump_kind",
    "jump_script_id",
    "jump_step_key",
    "jump_used_kinds",
    "jump_offer_id",
    "jump_offer_price_cents",
    "jump_offer_step_key",
    "bailed_from_script_ids",
    "shortcut_origin_pos",
    "silent_fire_pending_offer_id",
    "silent_fire_chain",
    "access_code",
    "last_outreach_at",
    "outreach_unanswered",
    "bot_accused_in_id",
    "qualify_asks",
    "qualify_step",
    "reminder_count",
    "reminder_offer_id",
)


def reminders_spent(snap: FanSnapshot) -> bool:
    return (
        snap.open_offer_id is not None
        and snap.reminder_offer_id == snap.open_offer_id
        and snap.reminder_count >= UNINVITED_REMINDERS_LIMIT
    )


def _count_reminder(snap: FanSnapshot) -> FanSnapshot:
    seen = snap.reminder_count if snap.reminder_offer_id == snap.open_offer_id else 0
    return replace(snap, reminder_count=seen + 1, reminder_offer_id=snap.open_offer_id)


def turn_changes(before: FanSnapshot, after: FanSnapshot) -> dict[str, Any]:
    """The Wave 4 fields this turn changed. A save that lost the revision race writes
    these over the latest row and leaves the others as the other writer saved them."""
    return {f: getattr(after, f) for f in _TURN_CHANGED_FIELDS if getattr(after, f) != getattr(before, f)}


def owed_ids_from_blob(blob: Any) -> tuple[int, ...]:
    """Single canonical parser for owed P15 entry message IDs from `state_json`.
    When `p15_owed_queue` is present as a list, it is authoritative (even when `[]`);
    legacy blobs lacking `p15_owed_queue` fall back to `p15_owed_entry_msg_id`."""
    if not isinstance(blob, dict):
        return ()
    if "p15_owed_queue" in blob and isinstance(blob.get("p15_owed_queue"), list):
        raw_q = blob["p15_owed_queue"]
    elif blob.get("p15_owed_entry_msg_id") is not None:
        raw_q = [blob["p15_owed_entry_msg_id"]]
    else:
        raw_q = []
    out: list[int] = []
    for x in raw_q:
        if isinstance(x, bool) or x is None:
            continue
        try:
            ix = int(x)
        except (TypeError, ValueError):
            continue
        if ix > 0 and ix not in out:
            out.append(ix)
    return tuple(out)


def pop_p15_owed(
    snap: FanSnapshot,
    entry_msg_id: int | None = None,
    *,
    clear_bonus_when_empty: bool = True,
) -> tuple[FanSnapshot, tuple[int, ...], int | None]:
    """Single source of truth for popping one owed P15 bonus obligation from
    `all_p15_owed_ids`, keeping `p15_owed_queue` and `p15_owed_entry_msg_id`
    strictly in sync (never leaving stale entries behind in the queue)."""
    owed_all = snap.all_p15_owed_ids
    if not owed_all:
        return snap, (), None
    target = int(entry_msg_id) if entry_msg_id is not None else int(owed_all[0])
    if target not in owed_all:
        return snap, owed_all, owed_all[0]
    rem = tuple(m for m in owed_all if int(m) != target)
    next_head = rem[0] if rem else None
    kw: dict[str, Any] = {
        "p15_owed_entry_msg_id": next_head,
        "p15_owed_queue": rem,
    }
    if clear_bonus_when_empty and next_head is None:
        kw["p15_bonus_media_id"] = None
        kw["p15_bonus_offer_id"] = None
    return replace(snap, **kw), rem, next_head


@dataclass(frozen=True)
class TurnEvent:
    kind: str
    now: datetime
    text: str = ""
    inbound_msg_id: int | None = None
    inbound_at: datetime | None = None
    unanswered_pic_id: int | None = None
    unanswered_pic_desc: str | None = None
    unanswered_pic_rateable: bool = False
    unanswered_pic_scorable: bool = False    # not of him, but described and safe to rate
    quoted_message_id: int | None = None
    quoted_message_body: str | None = None
    jev_scores: dict[str, Any] | None = None
    jev_unavailable: bool = False
    unlocked_offer_id: int | None = None
    unlocked_script_id: int | None = None
    unlocked_step_key: str | None = None
    unlocked_step_position: int | None = None
    unlocked_step_label: str | None = None
    unlocked_price_cents: int = 0
    unlocked_paid_at: datetime | None = None
    fan_replied_since_unlock: bool = False
    human_replied_since_unlock: bool = False
    human_replied_since_hold: bool = False
    # Wave 2 signals
    jev_not_her: bool = False
    tip: TipTurn | None = None
    tip_covered_after_words: bool = False    # a tip worth the open offer came after all he wrote
    is_detour_unlock: bool = False
    is_p15_entry_unlock: bool = False
    p15_entry_msg_id: int | None = None
    p15_bonus_media_id: int | None = None
    p15_delivered_at: datetime | None = None
    fan_replied_since_delivery: bool = False
    human_replied_since_delivery: bool = False
    hype_offer_id: int | None = None
    hype_offered_at: datetime | None = None
    hype_thread_moved: str = ""


@dataclass(frozen=True)
class TurnFacts:
    active_plan: ScriptPlan | None = None
    pivot_plan: ScriptPlan | None = None
    pivot_progress_position: int = 1
    pivot_completed_step_keys: frozenset[str] = frozenset()
    owned_media: frozenset[int] = frozenset()
    seen_media: frozenset[int] = frozenset()
    other_lane_open_media: frozenset[int] = frozenset()
    superseded_media: frozenset[int] = frozenset()
    media_kinds: dict[int, str] | None = None
    unavailable_step_keys: frozenset[str] = frozenset()    # "<script_id>:<step_key>", never offered again
    other_lane_parse_error: bool = False
    unresolved_priced_in_flight: bool = False
    account_cap_cents: int | None = None
    price_min_cents: int = 300
    price_max_cents: int = 20000
    vision_enabled: bool = True
    dare_armed: bool = False    # he questioned her just now, was not dared lately, and his photo would be read
    tip_debt: bool = False    # a tip of his paid for something he has not got yet
    creator_voice: str = "her"
    # Wave 2 P14 / P15 / P13 facts
    open_offer_step_override: StepSpec | None = None
    open_offer_media_ids: frozenset[int] = frozenset()
    open_offer_offered_at: datetime | None = None
    pending_reprice_step_override: StepSpec | None = None
    detour_step: StepSpec | None = None
    detour_clarify_reason: str | None = None
    detour_resolution_failed: bool = False
    detour_subject: str | None = None
    closed_fallback_step: StepSpec | None = None
    p15_game_enabled: bool = False
    p15_entry_step: StepSpec | None = None
    p15_reserved_bonus_media_id: int | None = None
    p15_valid_held_bonus_ids: frozenset[int] = frozenset()    # bonuses of his open or pending box that can still be delivered
    p15_fresh_bonus_available: bool = False
    aggressive_sales_active: bool = False
    auto_unsend_minutes: int = 0
    bailout_enabled: bool = False
    bailout_after_stalls: int = 2
    bailout_resume_positions: dict[int, int] | None = None    # per act he bailed from: where he goes on in it


@dataclass(frozen=True)
class QuoteOutcome:
    sellable: bool
    price_cents: int
    manifest_cents: int
    reason: str


@dataclass(frozen=True)
class TransitionResult:
    action: str
    next_state: FanSnapshot
    reason: str
    step: StepSpec | None = None
    price_cents: int = 0
    reprice_target_msg_id: int | None = None
    fold_post_buy: bool = False
    schedule_p1_delay_s: int | None = None
    advance_progress_script_id: int | None = None
    advance_progress_to: int | None = None
    resume_progress_script_id: int | None = None    # the act a bailout left, and where it goes on later
    resume_progress_to: int | None = None
    mark_progress_complete_script_id: int | None = None
    schedule_p15_bonus: bool = False
    p15_bonus_media_id: int | None = None
    clear_fields: tuple[str, ...] = ()
    intent: str = ""
    details: dict[str, Any] | None = None
    closed_fallback_unpriced: bool = False    # he was ready to buy, but `closed_fallback_step` could not be sold


# ── Deterministic classifiers & safety patterns ──────────────────────────────

_ALT_ACCOUNT_COACHING_RE = re.compile(
    r"\b(?:"
    r"(?:make|create|open|start|use|set\s*up|try|spin\s*up|register|sign\s*up(?:\s+for)?|switch\s+to)\s+"
    r"(?:a\s+|an\s+)?(?:new|second|2nd|fresh|other|another|alt|backup|spare|diff(?:erent)?)\s+"
    r"(?:(?:of|onlyfans)\s+)?(?:account|acct|profile|login)"
    r"|(?:make|create|open|start|set\s*up|spin\s*up|register|sign\s*up(?:\s+for)?|switch\s+to)\s+"
    r"(?:a\s+|an\s+)?(?:new|second|2nd|fresh|other|another|alt|backup|spare)\s+onlyfans"
    r"|(?:second|2nd|alt|backup|spare|fresh|another|other|diff(?:erent)?)\s+(?:(?:of|onlyfans)\s+)?(?:accounts?|acct|profiles?)"
    r"|(?:second|2nd|alt|backup|spare|fresh|another|other|diff(?:erent)?)\s+onlyfans"
    r"|(?:someone\s+else|friend|buddy|roommate|girlfriend|wife|brother|mom|dad)['\u2019]?s\s+(?:(?:credit|debit|bank)\s+cards?|cards?|accounts?|acct|profiles?)"
    r"|(?:bypass|dodge|get\s+around|avoid|beat|reset)\s+(?:the\s+|your\s+|that\s+)?(?:of\s+|onlyfans\s+)?(?:spend(?:ing)?\s+|daily\s+|weekly\s+|monthly\s+)?limits?"
    r")\b",
    re.I,
)


def contains_alt_account_coaching(text: str | None) -> bool:
    """Permanent hard block: never coach fans to create alt accounts to dodge spend limits."""
    t = norm_text(text)
    return bool(t and _ALT_ACCOUNT_COACHING_RE.search(t))


# Emergency-only hard-stop check used ONLY when Jev is unavailable (timeout/no-key/402).
EMERGENCY_HARD_STOP_RE = _sjev.EMERGENCY_HARD_STOP_RE


def is_emergency_hard_stop(text: str | None) -> bool:
    return _sjev.is_emergency_hard_stop(text)


def is_hard_stop_signal(
    text: str | None,
    *,
    jev_scores: dict[str, Any] | None = None,
    jev_unavailable: bool = False,
) -> bool:
    """Single source of truth for hard-stop detection: uses calibrated Jev
    `hard_stop` when it was answered, falling back ONLY to `is_emergency_hard_stop`
    when it was not."""
    score = None if jev_unavailable else _sjev.usable_score(jev_scores, "hard_stop")
    if score is not None:
        return score >= _sjev.CALIBRATED_THRESHOLDS["hard_stop"]
    return is_emergency_hard_stop(text)


def stop_intent(
    text: str | None,
    *,
    jev_scores: dict[str, Any] | None = None,
    jev_unavailable: bool = False,
) -> str | None:
    """`hard_stop` (a dispute: a human takes over), `plain_stop` (he only said stop), or None."""
    if not is_hard_stop_signal(text, jev_scores=jev_scores, jev_unavailable=jev_unavailable):
        return None
    score = None if jev_unavailable else _sjev.usable_score(jev_scores, _sjev.DISPUTE)
    dispute = score >= _sjev.DISPUTE_CUTOFF if score is not None else _sjev.is_emergency_dispute(text)
    return "hard_stop" if dispute else "plain_stop"


def _wants_different_item(event: TurnEvent) -> bool:
    if event.jev_unavailable or not event.jev_scores:
        return False
    score = _sjev.usable_score(event.jev_scores, "wants_different_item")
    return score is not None and score >= _sjev.CALIBRATED_THRESHOLDS["wants_different_item"]


def is_minor_in_scenario(
    jev_scores: dict[str, Any] | None,
    *,
    jev_unavailable: bool = False,
    text: str | None = None,
) -> bool:
    """`text` is only read while the classifier is down."""
    if jev_unavailable or jev_scores is None:
        return _sjev.states_age_under_18(text)
    score = _sjev.usable_score(jev_scores, "minor_in_scenario")
    return score is not None and score >= _sjev.CALIBRATED_THRESHOLDS["minor_in_scenario"]


def _classify_from_jev_full(
    text: str | None,
    *,
    jev_scores: dict[str, Any] | None,
    jev_unavailable: bool = False,
    open_offer: bool = False,
    after_pitch: bool = False,
    open_offer_price_cents: int = 0,
    jev_not_her: bool = False,
) -> tuple[str, int | None, str | None, int | None, str | None, bool, int | None]:
    t = norm_text(text).strip()
    stop = stop_intent(t, jev_scores=jev_scores, jev_unavailable=jev_unavailable)
    if stop == "hard_stop":
        return stop, None, None, None, None, False, None
    if is_minor_in_scenario(jev_scores, jev_unavailable=jev_unavailable, text=text):
        return "minor_in_scenario", None, None, None, None, False, None
    if stop is not None:
        return stop, None, None, None, None, False, None
    if jev_unavailable or jev_scores is None:
        return "continue_chat", None, None, None, None, False, None

    T = _sjev.CALIBRATED_THRESHOLDS

    p_bot = float(jev_scores.get("thinks_not_her") or 0.0)
    p_end = float(jev_scores.get("ending_convo") or 0.0)
    p_dec = float(jev_scores.get("declines_or_pauses") or 0.0)
    p_obj = float(jev_scores.get("price_objection") or 0.0)
    p_ask = float(jev_scores.get("asks_about_offer") or 0.0)
    p_yes = float(jev_scores.get("says_yes_to_offer") or 0.0)
    p_want = float(jev_scores.get("wants_content") or 0.0)
    raw_cap = jev_scores.get("money_cap_type")
    if raw_cap is None:
        cap_type = "none"
    else:
        try:
            cap_type = _sjev.normalize_choice_value(raw_cap)
        except ValueError:
            # Malformed money_cap_type choice -> fail safe to warm chat (never ignore cap!)
            return "continue_chat", None, None, None, None, False, None

    if p_bot >= T["thinks_not_her"] or jev_not_her:
        return "bot_accusation", None, None, None, None, False, None
    if p_end >= T["ending_convo"] and p_want < T["wants_content"] and p_yes < T["says_yes_to_offer"]:
        return "farewell", None, None, None, None, False, None

    budget_c: int | None = None
    budget_phrase: str | None = None
    counter_c: int | None = None
    counter_phrase: str | None = None
    rej_c: int | None = None
    rej_phrase: str | None = None

    if cap_type != "none" or p_obj >= T["price_objection"]:
        budget_c, budget_phrase, counter_c, counter_phrase, rej_c, rej_phrase = (
            _smoney.roles_from_labels(
                jev_scores.get("money_labels"),
                open_offer_price_cents=(
                    open_offer_price_cents if open_offer and p_obj >= T["price_objection"] else 0
                ),
            )
        )

    # Open-price acceptance safety: agreeing at/above the open price without price pushback
    # is `accept_offer`, NEVER a discount!
    if (
        open_offer
        and open_offer_price_cents > 0
        and cap_type == "item_counter"
        and counter_c is not None
        and counter_c >= open_offer_price_cents
        and (rej_c is None or rej_c > open_offer_price_cents)
        and p_yes >= T["says_yes_to_offer"]
        and p_obj < T["price_objection"]
    ):
        cap_type = "none"
        counter_c = None
        counter_phrase = None

    # Explicit haggle check: "i can do $40, can't do $60" on a $40 open offer has
    # counter_c >= open_price AND rej_c > open_price -> NOT haggling down the $40 offer!
    covers_open_without_rejecting_it = bool(
        open_offer
        and open_offer_price_cents > 0
        and (
            (counter_c is not None and counter_c >= open_offer_price_cents)
            or (budget_c is not None and budget_c >= open_offer_price_cents and counter_c is None)
        )
        and (rej_c is None or rej_c > open_offer_price_cents)
    )
    rejected_open_price = bool(
        rej_c is not None and (open_offer_price_cents <= 0 or rej_c <= open_offer_price_cents)
    )
    has_explicit_haggle = bool(
        rejected_open_price
        or (p_obj >= T["price_objection"] and not covers_open_without_rejecting_it)
    )

    is_dec = p_dec >= T["declines_or_pauses"]
    is_obj = bool(
        p_obj >= T["price_objection"]
        or (cap_type != "none" and (budget_c is not None or counter_c is not None or rej_c is not None))
    )

    if is_dec and is_obj:
        if cap_type == "none" and p_dec >= p_obj:
            return "soft_pass", budget_c, budget_phrase, None, None, False, None
        return "budget_objection", budget_c, budget_phrase, counter_c, counter_phrase, has_explicit_haggle, rej_c
    if is_dec:
        return "soft_pass", budget_c, budget_phrase, None, None, False, None
    if is_obj:
        return "budget_objection", budget_c, budget_phrase, counter_c, counter_phrase, has_explicit_haggle, rej_c

    if open_offer and p_ask >= T["asks_about_offer"]:
        return "content_question", None, None, None, None, False, None
    if (open_offer or after_pitch) and p_yes >= T["says_yes_to_offer"]:
        return "accept_offer", None, None, None, None, False, None
    if p_want >= T["wants_content"]:
        return "renewed_interest", None, None, None, None, False, None

    return "continue_chat", None, None, None, None, False, None


def classify_from_jev(
    text: str | None,
    *,
    jev_scores: dict[str, Any] | None,
    jev_unavailable: bool = False,
    open_offer: bool = False,
    after_pitch: bool = False,
    open_offer_price_cents: int = 0,
    jev_not_her: bool = False,
) -> tuple[str, int | None, str | None, int | None, str | None, bool]:
    """Map calibrated 14-question Jev `/v1/systemone` scores + per-number money labels
    into `(intent, budget_cents, budget_phrase, counter_cents, counter_phrase, has_explicit_haggle)`.

    When Jev is unavailable (`jev_unavailable=True` or `jev_scores is None`), runs
    `is_emergency_hard_stop` -> `hard_stop` and `states_age_under_18` -> `minor_in_scenario`, else degrades
    safely to `continue_chat`.
    """
    return _classify_from_jev_full(
        text,
        jev_scores=jev_scores,
        jev_unavailable=jev_unavailable,
        open_offer=open_offer,
        after_pitch=after_pitch,
        open_offer_price_cents=open_offer_price_cents,
        jev_not_her=jev_not_her,
    )[:6]


def roles_from_jev_turn(
    text: str | None,
    *,
    jev_scores: dict[str, Any] | None,
    jev_unavailable: bool = False,
    open_offer: bool = False,
    after_pitch: bool = False,
    open_offer_price_cents: int = 0,
    jev_not_her: bool = False,
) -> dict[str, int | None]:
    _intent, budget_c, _bp, counter_c, _cp, _hg, rej_c = _classify_from_jev_full(
        text,
        jev_scores=jev_scores,
        jev_unavailable=jev_unavailable,
        open_offer=open_offer,
        after_pitch=after_pitch,
        open_offer_price_cents=open_offer_price_cents,
        jev_not_her=jev_not_her,
    )
    return {"budget": budget_c, "counter": counter_c, "rejected": rej_c}


# ── Single media eligibility + single pricing/ceiling helpers ────────────────


_TEMPORARY_BLOCK_REASONS = frozenset({
    "other_lane_open",
    "other_lane_parse_error",
})


def is_step_eligible(
    step: StepSpec,
    facts: TurnFacts,
    *,
    completed_keys: frozenset[str] = frozenset(),
    script_id: int | None = None,
) -> tuple[bool, str]:
    """Single canonical P3 media eligibility check applied across normal steps,
    smaller alternatives, same-set reprices, AND Act 2 pivots."""
    if step.step_key in completed_keys:
        return False, "step_completed"
    if script_id is not None and f"{int(script_id)}:{step.step_key}" in facts.unavailable_step_keys:
        return False, "unavailable_media"
    # P15 game entry gate in ONE place so every path (next step, smaller alt, Round 2) respects it.
    if step.is_game_entry:
        if not facts.p15_game_enabled or facts.p15_reserved_bonus_media_id is None:
            return False, "p15_game_unavailable"
    if not step.is_free_teaser and facts.other_lane_parse_error:
        return False, "other_lane_parse_error"

    target = set(step.media_ids)
    if not target:
        return False, "empty_media"

    all_prior = facts.owned_media | facts.seen_media
    other_open = facts.other_lane_open_media
    superseded = facts.superseded_media

    if step.is_free_teaser:
        if target & all_prior:
            return False, "teaser_already_seen"
        if target & superseded:
            return False, "superseded_already_offered"
        if target & other_open:
            return False, "other_lane_open"
        return True, "ok"

    previews = set(step.preview_ids) & target
    payload = target - previews
    if not payload:
        return False, "no_locked_media"

    if payload & superseded:
        return False, "superseded_already_offered"
    if payload & other_open:
        return False, "other_lane_open"

    kinds = facts.media_kinds or {}
    # Videos: ANY owned/seen/superseded/other-lane video anywhere in target (even previews) blocks.
    for m in target:
        mk = kinds.get(m, "")
        if mk == "video" or (not mk and step.kind == "video"):
            if m in all_prior:
                return False, "owned_or_seen_video"
            if m in superseded:
                return False, "superseded_already_offered"
            if m in other_open:
                return False, "other_lane_open"

    # Non-preview photos: at least 50% fresh (ownership.FRESH_PHOTO_MIN_NUM/DEN) and >0 fresh.
    photos = {m for m in payload if kinds.get(m) == "photo"}
    non_photos = payload - photos
    if non_photos and (non_photos & all_prior):
        return False, "owned_or_seen_item"
    if photos:
        owned_p = photos & all_prior
        fresh = len(photos) - len(owned_p)
        if fresh <= 0:
            return False, "all_photos_owned_or_seen"
        if fresh * ownership.FRESH_PHOTO_MIN_DEN < len(photos) * ownership.FRESH_PHOTO_MIN_NUM:
            return False, "mostly_owned_or_seen_photos"

    return True, "ok"


def _floor_dollars(cents: int) -> int:
    return (max(0, int(cents)) // 100) * 100


def _ceil_dollars(cents: int) -> int:
    c = max(0, int(cents))
    return ((c + 99) // 100) * 100


def session_ratio_cap_cents(
    state: FanSnapshot, plan: ScriptPlan, now: datetime
) -> int | None:
    """Single source of truth for the within-session P8 <= 1.40x price cap."""
    if (
        state.last_paid_cents > 0
        and state.last_event_at is not None
        and (now - state.last_event_at) < timedelta(hours=float(plan.session_reset_hours))
    ):
        # Decimal: 5500 * 1.4 is 7699.99... in floats.
        return _floor_dollars(int(state.last_paid_cents * Decimal(str(plan.step_ratio_max))))
    return None


def effective_ceiling(
    state: FanSnapshot,
    facts: TurnFacts,
    now: datetime,
    *,
    extra_max_cents: int | None = None,
    include_fan_money: bool = True,
) -> tuple[int | None, str]:
    """Single canonical monetary ceiling (always floored to whole dollars).
    Respects `budget_until` expiry. `include_fan_money=False` leaves only the owner's
    hard caps (`account_cap`, `price_max`)."""
    caps: list[tuple[int, str]] = []
    if include_fan_money and state.budget_cents is not None:
        budget_active = state.budget_until is None or now <= state.budget_until
        if budget_active:
            rem = max(0, int(state.budget_cents) - int(state.budget_spent_since_cents))
            caps.append((_floor_dollars(rem), "budget"))
    if facts.account_cap_cents is not None:
        caps.append((_floor_dollars(facts.account_cap_cents), "account_cap"))
    if facts.price_max_cents > 0:
        caps.append((_floor_dollars(facts.price_max_cents), "price_max"))
    if include_fan_money and extra_max_cents is not None:
        caps.append((_floor_dollars(extra_max_cents), "extra_max"))
    if not caps:
        return None, ""
    best_c, best_why = min(caps, key=lambda x: x[0])
    return best_c, best_why


def quote_step_price(
    step: StepSpec,
    state: FanSnapshot,
    facts: TurnFacts,
    plan: ScriptPlan,
    now: datetime,
    *,
    extra_max_cents: int | None = None,
) -> QuoteOutcome:
    """P8 + P2 lowering-only pricing.

    - Enforces `<= step_ratio_max` (1.40x) within a session; NEVER jumps back up
      to full manifest when `ratio_cap < step_floor` (returns `sellable=False`).
    - Applies `effective_ceiling` (active remaining budget, account cap, max price,
      and optional strict `< open_offer` ceiling) floored down to whole dollars.
    - Fan-stated money below the step floor quotes the floor (`floor_over_budget`);
      only an owner hard cap below the floor makes the step unsellable.
    - Never raises a step's price above `step.price_cents`.
    """
    manifest = _floor_dollars(step.price_cents)
    if step.is_free_teaser or manifest <= 0:
        return QuoteOutcome(True, 0, 0, "free")

    step_floor = max(
        _ceil_dollars(step.min_price_cents) if step.min_price_cents > 0 else 0,
        _ceil_dollars(facts.price_min_cents) if facts.price_min_cents > 0 else 0,
    )
    if step_floor > manifest:
        return QuoteOutcome(False, 0, manifest, "below_floor:min_above_manifest")

    price = manifest
    reason = "manifest"

    # P8 within-session ratio cap: applies ONLY to dynamic/unscripted offers (detours /
    # fallback packs), NEVER silently discounting or blocking authored fixed chapter prices
    # (e.g. $30 -> $55 -> $87) after a small intro or $25 detour!
    if not step.is_authored_fixed_price:
        max_step = session_ratio_cap_cents(state, plan, now)
        if max_step is not None and price > max_step:
            if max_step < step_floor:
                return QuoteOutcome(False, 0, manifest, "below_floor:ratio_cap")
            price = max_step
            reason = "ratio_cap"

    ceil_c, ceil_why = effective_ceiling(state, facts, now, extra_max_cents=extra_max_cents)
    if ceil_c is not None and price > ceil_c:
        if ceil_c < step_floor:
            hard_c, hard_why = effective_ceiling(state, facts, now, include_fan_money=False)
            if hard_c is not None and hard_c < step_floor:
                return QuoteOutcome(False, 0, manifest, f"below_floor:{hard_why}")
            return QuoteOutcome(True, step_floor, manifest, "floor_over_budget")
        price = ceil_c
        reason = ceil_why

    if price < step_floor:
        return QuoteOutcome(False, 0, manifest, "below_floor")
    return QuoteOutcome(True, price, manifest, reason)


# ── State helpers ────────────────────────────────────────────────────────────


def _with_open_offer(
    state: FanSnapshot,
    step: StepSpec,
    price_cents: int,
    *,
    phase: str,
    reprice_used: bool = False,
    p15_bonus_media_id: int | None = None,
) -> FanSnapshot:
    """Single source of truth for open-offer fields on FanSnapshot.

    - Strictly ties `p15_bonus_media_id` to game-entry steps (never leaks a prior
      game's bonus onto a non-game replacement offer, while preserving any already
      paid `p15_owed_entry_msg_id` debt!).
    - Clears stale detour checkpoint fields whenever moving to a non-detour offer.
    """
    has_owed = bool(state.all_p15_owed_ids)
    keep_bonus = (
        int(p15_bonus_media_id)
        if (step.is_game_entry and p15_bonus_media_id is not None)
        else (state.p15_bonus_media_id if has_owed else None)
    )
    clear_detour = phase != PHASE_DETOUR
    return replace(
        clear_jump_ref(state),
        phase=phase,
        open_offer_step_key=step.step_key,
        open_offer_price_cents=int(price_cents),
        open_offer_reprice_used=bool(reprice_used),
        last_out_was_pitch=False,
        stall_count=0,
        stall_offer_id=None,
        qualify_asks=0,
        qualify_step=None,
        p15_bonus_media_id=keep_bonus,
        p15_bonus_offer_id=(state.p15_bonus_offer_id if has_owed else None),
        detour_offer_id=(None if clear_detour else state.detour_offer_id),
        home_script_id=(None if clear_detour else state.home_script_id),
        home_step_position=(None if clear_detour else state.home_step_position),
    )


def _detach_open_offer(state: FanSnapshot) -> FanSnapshot:
    """Forget the open-offer pointer. A late unlock still settles via reconcile."""
    owed = bool(state.all_p15_owed_ids)
    return replace(
        state,
        open_offer_id=None,
        open_offer_msg_id=None,
        open_offer_step_key=None,
        open_offer_price_cents=0,
        open_offer_reprice_used=False,
        stall_count=0,
        stall_offer_id=None,
        detour_offer_id=None,
        home_script_id=None,
        home_step_position=None,
        p15_bonus_media_id=(state.p15_bonus_media_id if owed else None),
        p15_bonus_offer_id=(state.p15_bonus_offer_id if owed else None),
    )


def open_offer_step(
    state: FanSnapshot, plan: ScriptPlan | None, facts: TurnFacts
) -> tuple[ScriptPlan | None, StepSpec | None]:
    """The open offer's step and the act that owns it (no act for a detour). A game entry can
    come from the pivot plan, where a step key may repeat one of the active plan's."""
    if facts.open_offer_step_override is not None:
        return None, facts.open_offer_step_override
    for p in (plan, facts.pivot_plan):
        step = p.step_by_key(state.open_offer_step_key) if p else None
        if step is not None and facts.open_offer_media_ids in (frozenset(), frozenset(step.media_ids)):
            return p, step
    return None, None


def drop_unavailable_offer(
    state: FanSnapshot, plan: ScriptPlan | None, facts: TurnFacts
) -> FanSnapshot:
    """Treat an open offer whose step may no longer be sold as closed unsold, so this
    turn moves him on to the next step instead of pointing him back at it."""
    if state.open_offer_id is None or state.phase == PHASE_HOLD_HUMAN:
        return state
    p, step = open_offer_step(state, plan, facts)
    if p is None or step is None or f"{int(p.script_id)}:{step.step_key}" not in facts.unavailable_step_keys:
        return state
    return replace(
        _detach_open_offer(state),
        phase=PHASE_QUALIFY if state.phase in (PHASE_OFFER_OPEN, PHASE_RECOVERY) else state.phase,
        last_out_was_pitch=True,    # his "yes" answers that offer
    )


def _session_is_over(state: FanSnapshot, plan: ScriptPlan | None, now: datetime) -> bool:
    return (
        state.last_event_at is not None
        and plan is not None
        and now - state.last_event_at >= timedelta(hours=float(plan.session_reset_hours))
    )


def _stale_return_ref(state: FanSnapshot, plan: ScriptPlan) -> dict[str, Any]:
    """The unpaid script step the reset is about to detach. A game entry of the next act may
    share a step key with this one, so its reserved bonus tells it apart."""
    step = plan.step_by_key(state.open_offer_step_key)
    if (
        state.open_offer_id is None or step is None or step.is_game_entry
        or state.open_offer_id in (state.p15_bonus_offer_id, state.detour_offer_id)
    ):
        return {}
    return {
        "jump_kind": JUMP_STALE_RETURN,
        "jump_offer_id": state.open_offer_id,
        "jump_offer_price_cents": int(state.open_offer_price_cents or step.price_cents),
        "jump_offer_step_key": step.step_key,
    }


def apply_session_reset_if_needed(
    state: FanSnapshot, plan: ScriptPlan | None, now: datetime
) -> tuple[FanSnapshot, bool]:
    """P8 >4h session reset: resets session spend ramp, POST_BUY urgency, pitch
    latch, farewell exit latch, stale ignored open-offer pointer (late unlocks still
    settle via reconcile!), and expired session budget while preserving CatalogProgress
    and HOLD_HUMAN."""
    if plan is None or not _session_is_over(state, plan, now):
        return state, False
    state = clear_jump_ref(replace(
        state, jump_used_kinds=(), bailed_from_script_ids=(), qualify_asks=0, qualify_step=None))
    if state.phase == PHASE_HOLD_HUMAN:
        return replace(
            state,
            session_peak_cents=0,
            last_paid_cents=0,
            last_out_was_pitch=False,
        ), True
    new_phase = (
        PHASE_QUALIFY
        if state.phase in (PHASE_POST_BUY, PHASE_OFFER_OPEN, PHASE_RECOVERY, PHASE_DETOUR)
        else state.phase
    )
    return replace(
        _detach_open_offer(state),
        phase=new_phase,
        last_clarified_subject=None,
        session_peak_cents=0,
        last_paid_cents=0,
        last_out_was_pitch=False,
        exit_sent=False,
        **_stale_return_ref(state, plan),
    ), True


def normalize_turn_snapshot(
    state: FanSnapshot,
    plan: ScriptPlan | None,
    now: datetime,
    *,
    human_replied_since_hold: bool = False,
    is_hard_stop_msg: bool = False,
) -> tuple[FanSnapshot, bool]:
    """Single canonical pre-turn normalization shared by `script_chatter` and
    `_handle_inbound_burst`: applies >4h session reset AND `HOLD_HUMAN` resume
    so pre-LLM `exit_noop` and FSM decisions can NEVER diverge."""
    cur, did_reset = apply_session_reset_if_needed(state, plan, now)
    if did_reset and cur.pending_reprice_step_key is not None:
        cur = clear_pending_reprice(cur)
    resumed = False
    if cur.phase == PHASE_HOLD_HUMAN and human_replied_since_hold and not is_hard_stop_msg:
        cur = replace(
            cur,
            phase=PHASE_QUALIFY,
            hold_at=None,
            hold_reason=None,
            last_out_was_pitch=False,
            exit_sent=False,
        )
        resumed = True
    return cur, (did_reset or resumed)


def _pick_next_eligible_step(
    plan: ScriptPlan,
    start_pos: int,
    facts: TurnFacts,
    *,
    completed_keys: frozenset[str],
) -> tuple[StepSpec | None, int, bool]:
    """Walk forward from `start_pos`, skipping permanently owned/seen/completed/superseded/unavailable steps.

    NEVER skips past a temporarily blocked step (`other_lane_open`, `other_lane_parse_error`)
    or falsely exhausts the script.
    Returns `(step_or_none, next_position, had_temporary_block)`.
    """
    had_temp = False
    first_temp_pos: int | None = None
    for st in plan.steps:
        if st.position < start_pos:
            continue
        ok, why = is_step_eligible(st, facts, completed_keys=completed_keys, script_id=plan.script_id)
        if ok:
            # If an earlier step was temporarily blocked, keep step_position pinned to it
            return st, (first_temp_pos if first_temp_pos is not None else st.position), had_temp
        if why in _TEMPORARY_BLOCK_REASONS:
            had_temp = True
            if first_temp_pos is None:
                first_temp_pos = st.position
    if had_temp:
        return None, (first_temp_pos if first_temp_pos is not None else start_pos), True
    return None, (plan.steps[-1].position + 1 if plan.steps else start_pos), False


def _bailout_resume_position(plan: ScriptPlan, facts: TurnFacts) -> int:
    return (facts.bailout_resume_positions or {}).get(plan.script_id, 0)


def _pick_smaller_alternative(
    plan: ScriptPlan,
    state: FanSnapshot,
    facts: TurnFacts,
    now: datetime,
    *,
    exclude_step_key: str | None,
    max_price_cents: int,
    max_manifest_cents: int | None = None,
    exclude_media_ids: frozenset[int] = frozenset(),
) -> tuple[StepSpec, QuoteOutcome] | None:
    """Find an eligible paid step strictly cheaper than the open offer (`<= max_price_cents`,
    strictly lower manifest `< max_manifest_cents`, and zero overlapping media with
    `exclude_media_ids` so we never send simultaneous PPVs containing the same clip)."""
    if max_price_cents <= 0:
        return None
    completed = frozenset(state.completed_step_keys)
    resume_pos = _bailout_resume_position(plan, facts)
    best: tuple[StepSpec, QuoteOutcome] | None = None
    for st in plan.steps:
        if st.is_free_teaser or st.is_game_entry or st.step_key == exclude_step_key or st.position < resume_pos:
            continue
        if exclude_media_ids and (set(st.media_ids) & exclude_media_ids):
            continue
        if max_manifest_cents is not None and _floor_dollars(st.price_cents) >= max_manifest_cents:
            continue
        ok, _why = is_step_eligible(st, facts, completed_keys=completed, script_id=plan.script_id)
        if not ok:
            continue
        q = quote_step_price(st, state, facts, plan, now, extra_max_cents=max_price_cents)
        if not q.sellable or q.price_cents <= 0 or q.price_cents > max_price_cents:
            continue
        if best is None or q.price_cents > best[1].price_cents:
            best = (st, q)
    return best


def _deterministic_p1_delay(fan_id: int, offer_id: int, plan: ScriptPlan | None) -> int:
    lo = plan.p1_delay_min_s if plan else 30
    hi = plan.p1_delay_max_s if plan else 90
    if hi <= lo:
        return max(10, lo)
    span = hi - lo + 1
    return lo + ((int(fan_id) * 31 + int(offer_id) * 17) % span)


def deterministic_hype_delay(offer_id: int) -> int:
    return 20 + (int(offer_id) * 17) % 26


def hype_arm(account_id: str, offer_id: int, pct: int) -> str:
    digest = hashlib.sha256(f"post_ppv_hype:{account_id}:{int(offer_id)}".encode()).hexdigest()
    return "hype" if int(digest, 16) % 100 < int(pct) else "holdout"


def hype_too_old(offered_at: datetime | None, now: datetime) -> bool:
    return offered_at is None or now - offered_at > timedelta(seconds=HYPE_MAX_AGE_S)


# ── Event handlers ───────────────────────────────────────────────────────────


def _position_after_unlock(
    plan: ScriptPlan | None, position: int, unlocked_pos: int, completed_keys: set[str] | frozenset[str]
) -> int:
    """Move past the bought step and any completed ones, never past an unsold earlier step."""
    if unlocked_pos <= position:
        position = max(position, unlocked_pos + 1)
    while plan is not None:
        st = plan.step_by_position(position)
        if st is None or st.step_key not in completed_keys:
            break
        position += 1
    return position


def _handle_unlock(
    state: FanSnapshot, event: TurnEvent, facts: TurnFacts
) -> TransitionResult:
    plan = facts.active_plan
    if _session_is_over(state, plan, event.now):    # this unlock hides the gap from the next reset
        state = clear_jump_ref(replace(state, jump_used_kinds=(), bailed_from_script_ids=()))
    if state.jump_offer_id is not None and state.jump_offer_id == event.unlocked_offer_id:
        state = clear_jump_ref(state)
    state = replace(state, stall_count=0, stall_offer_id=None, qualify_asks=0, qualify_step=None)
    # A payment from before his stop may settle after it.
    if is_quiet_after_stop(state) and (
        event.unlocked_paid_at is None or state.last_in_at is None or event.unlocked_paid_at > state.last_in_at
    ):
        state = replace(state, hold_reason=None)
    paid_c = int(event.unlocked_price_cents or 0)
    is_current_open = (
        state.open_offer_id is not None
        and event.unlocked_offer_id is not None
        and int(state.open_offer_id) == int(event.unlocked_offer_id)
    )
    is_detour = bool(
        event.is_detour_unlock
        or (
            state.detour_offer_id is not None
            and event.unlocked_offer_id is not None
            and int(state.detour_offer_id) == int(event.unlocked_offer_id)
        )
        or is_detour_key(event.unlocked_step_key)
    )
    is_p15_entry = bool(
        event.is_p15_entry_unlock
        or (
            is_current_open
            and state.p15_bonus_media_id is not None
            and (
                state.p15_bonus_offer_id is None
                or int(state.p15_bonus_offer_id) == int(event.unlocked_offer_id or -1)
            )
        )
    )
    p15_bonus_mid = event.p15_bonus_media_id or (
        state.p15_bonus_media_id if (is_p15_entry and is_current_open) else None
    )

    # Update budget spent if a budget window is active
    budget_active = state.budget_cents is not None and (
        state.budget_until is None or event.now <= state.budget_until
    )
    new_spent = state.budget_spent_since_cents + (paid_c if budget_active else 0)

    # Preserve PHASE_HOLD_HUMAN! Settle payment + progress without reactivating automation or arming P1.
    preserved_hold = state.phase == PHASE_HOLD_HUMAN
    next_phase = PHASE_HOLD_HUMAN if preserved_hold else PHASE_POST_BUY

    # P14 detour unlock: NEVER credit detour to home CatalogProgress; restore exact home
    # checkpoint ONLY when this unlock matches the currently active detour (so a late
    # historical detour unlock can NEVER rewind a newer script or Act 2!).
    if is_detour:
        matches_active_detour = bool(
            is_current_open
            or (
                state.detour_offer_id is not None
                and event.unlocked_offer_id is not None
                and int(state.detour_offer_id) == int(event.unlocked_offer_id)
            )
        )
        restored_sid = (
            state.home_script_id
            if (matches_active_detour and state.home_script_id is not None)
            else state.active_script_id
        )
        restored_pos = (
            state.home_step_position
            if (matches_active_detour and state.home_step_position is not None)
            else state.step_position
        )
        delay_s = None if preserved_hold else _deterministic_p1_delay(
            state.fan_id, event.unlocked_offer_id or 0, plan
        )
        ns = replace(
            state,
            phase=next_phase,
            active_script_id=restored_sid,
            step_position=max(1, int(restored_pos or 1)),
            home_script_id=(None if matches_active_detour else state.home_script_id),
            home_step_position=(None if matches_active_detour else state.home_step_position),
            detour_offer_id=(None if matches_active_detour else state.detour_offer_id),
            open_offer_id=None if is_current_open else state.open_offer_id,
            open_offer_msg_id=None if is_current_open else state.open_offer_msg_id,
            open_offer_step_key=None if is_current_open else state.open_offer_step_key,
            open_offer_price_cents=0 if is_current_open else state.open_offer_price_cents,
            open_offer_reprice_used=False if is_current_open else state.open_offer_reprice_used,
            last_out_was_pitch=False,
            pending_post_buy_offer_id=(None if preserved_hold else event.unlocked_offer_id),
            pending_post_buy_step_label=(None if preserved_hold else event.unlocked_step_label),
            budget_spent_since_cents=new_spent,
            session_peak_cents=max(state.session_peak_cents, paid_c),
            last_paid_cents=paid_c if paid_c > 0 else state.last_paid_cents,
            exit_sent=False if not preserved_hold else state.exit_sent,
            last_event_at=event.now,
        )
        return TransitionResult(
            action=ACT_NOOP,
            next_state=ns,
            reason="detour_unlock_rejoined_home_hold" if preserved_hold else "detour_unlock_rejoined_home_p1_armed",
            schedule_p1_delay_s=delay_s,
            advance_progress_script_id=None,
            advance_progress_to=None,
            details={"paid_cents": paid_c, "detour_unlock": True, "late_unlock": not matches_active_detour},
        )

    same_script = (
        event.unlocked_script_id is None
        or state.active_script_id is None
        or int(event.unlocked_script_id) == int(state.active_script_id)
    )

    # Track completed step keys & advance step_position monotonically (never rewind,
    # never skip intermediate steps on out-of-order smaller-alternative buys).
    new_completed = set(state.completed_step_keys)
    if same_script and event.unlocked_step_key:
        new_completed.add(event.unlocked_step_key)

    unlocked_pos = event.unlocked_step_position
    new_pos = state.step_position
    adv_script_id = event.unlocked_script_id or state.active_script_id
    adv_pos: int | None = None
    if unlocked_pos is not None:
        if same_script:
            adv_pos = new_pos = _position_after_unlock(plan, state.step_position, unlocked_pos, new_completed)
        else:
            adv_pos = _position_after_unlock(
                facts.pivot_plan, facts.pivot_progress_position, unlocked_pos,
                facts.pivot_completed_step_keys | {event.unlocked_step_key},
            )

    # P15 entry unlock (OPEN -> OWED): guaranteed free bonus video delivery REPLACES P1,
    # appends FIFO into `p15_owed_queue` (so a second paid entry NEVER overwrites the
    # first owed bonus!), and survives rollback/hold because the fan already paid!
    if is_p15_entry and p15_bonus_mid is not None:
        entry_mid = event.p15_entry_msg_id or (state.open_offer_msg_id if is_current_open else None)
        owed_list = list(state.all_p15_owed_ids)
        if entry_mid is not None and int(entry_mid) > 0 and int(entry_mid) not in owed_list:
            owed_list.append(int(entry_mid))
        new_owed_q = tuple(owed_list)
        ns = replace(
            state,
            phase=next_phase,
            step_position=new_pos,
            completed_step_keys=tuple(sorted(new_completed)),
            open_offer_id=None if is_current_open else state.open_offer_id,
            open_offer_msg_id=None if is_current_open else state.open_offer_msg_id,
            open_offer_step_key=None if is_current_open else state.open_offer_step_key,
            open_offer_price_cents=0 if is_current_open else state.open_offer_price_cents,
            open_offer_reprice_used=False if is_current_open else state.open_offer_reprice_used,
            last_out_was_pitch=False,
            pending_post_buy_offer_id=None,
            pending_post_buy_step_label=None,
            p15_bonus_media_id=int(p15_bonus_mid),
            p15_bonus_offer_id=int(event.unlocked_offer_id) if event.unlocked_offer_id else state.p15_bonus_offer_id,
            p15_owed_entry_msg_id=(new_owed_q[0] if new_owed_q else None),
            p15_owed_queue=new_owed_q,
            p15_invite_open=False,
            budget_spent_since_cents=new_spent,
            session_peak_cents=max(state.session_peak_cents, paid_c),
            last_paid_cents=paid_c if paid_c > 0 else state.last_paid_cents,
            exit_sent=False if not preserved_hold else state.exit_sent,
            last_event_at=event.now,
        )
        return TransitionResult(
            action=ACT_NOOP,
            next_state=ns,
            reason="p15_unlock_owed_bonus_replaces_p1",
            schedule_p1_delay_s=None,
            schedule_p15_bonus=True,
            p15_bonus_media_id=int(p15_bonus_mid),
            advance_progress_script_id=adv_script_id,
            advance_progress_to=adv_pos,
            details={"paid_cents": paid_c, "p15_entry_unlock": True, "late_unlock": not is_current_open, "p15_owed_count": len(new_owed_q)},
        )

    delay_s = None if preserved_hold else _deterministic_p1_delay(
        state.fan_id, event.unlocked_offer_id or 0, plan
    )

    ns = replace(
        state,
        phase=next_phase,
        step_position=new_pos,
        completed_step_keys=tuple(sorted(new_completed)),
        open_offer_id=None if is_current_open else state.open_offer_id,
        open_offer_msg_id=None if is_current_open else state.open_offer_msg_id,
        open_offer_step_key=None if is_current_open else state.open_offer_step_key,
        open_offer_price_cents=0 if is_current_open else state.open_offer_price_cents,
        open_offer_reprice_used=False if is_current_open else state.open_offer_reprice_used,
        last_out_was_pitch=False,
        pending_post_buy_offer_id=(None if preserved_hold else event.unlocked_offer_id),
        pending_post_buy_step_label=(None if preserved_hold else event.unlocked_step_label),
        budget_spent_since_cents=new_spent,
        session_peak_cents=max(state.session_peak_cents, paid_c),
        last_paid_cents=paid_c if paid_c > 0 else state.last_paid_cents,
        exit_sent=False if not preserved_hold else state.exit_sent,
        last_event_at=event.now,
    )
    return TransitionResult(
        action=ACT_NOOP,
        next_state=ns,
        reason="unlock_settled_hold_preserved" if preserved_hold else "unlock_settled_p1_armed",
        schedule_p1_delay_s=delay_s,
        advance_progress_script_id=adv_script_id,
        advance_progress_to=adv_pos,
        details={"paid_cents": paid_c, "late_unlock": not is_current_open},
    )


def _handle_p15_bonus_timer(state: FanSnapshot, event: TurnEvent) -> TransitionResult:
    """OWED -> DELIVERED: one idempotent celebration + free unseen bonus video.
    Pops ONLY the matching entry from `state.all_p15_owed_ids` so queued second
    entries are NEVER erased."""
    owed_all = state.all_p15_owed_ids
    if not owed_all:
        return TransitionResult(ACT_NOOP, state, "p15_bonus_no_outstanding_debt")
    if event.p15_entry_msg_id is not None:
        target_mid = int(event.p15_entry_msg_id)
        if target_mid not in owed_all:
            return TransitionResult(ACT_NOOP, state, "p15_bonus_entry_mismatch")
    else:
        target_mid = int(owed_all[0])
    bonus_mid = event.p15_bonus_media_id or state.p15_bonus_media_id
    if bonus_mid is None:
        return TransitionResult(ACT_NOOP, state, "p15_bonus_missing_media")
    popped, remaining, next_owed_head = pop_p15_owed(state, target_mid, clear_bonus_when_empty=False)
    clear_f: tuple[str, ...] = ("p15_owed_entry_msg_id",) if next_owed_head is None else ()
    # A newer open box keeps the bonus it holds.
    if state.open_offer_id is None or state.p15_bonus_offer_id != state.open_offer_id:
        popped = replace(popped, p15_bonus_media_id=None, p15_bonus_offer_id=None)
        clear_f = ("p15_bonus_media_id", "p15_bonus_offer_id", *clear_f)
    ns = replace(
        popped,
        p15_invite_pending_entry_msg_id=(
            None if (state.phase == PHASE_HOLD_HUMAN or next_owed_head is not None) else target_mid
        ),
        p15_last_delivered_at=event.now,
        last_out_was_pitch=False,
        last_event_at=event.now,
    )
    return TransitionResult(
        action=ACT_P15_DELIVER_BONUS,
        next_state=ns,
        reason="p15_deliver_free_bonus_video",
        price_cents=0,
        p15_bonus_media_id=int(bonus_mid),
        clear_fields=clear_f,
        details={"entry_msg_id": target_mid, "remaining_owed_count": len(remaining)},
    )


def _handle_p15_invite_timer(
    state: FanSnapshot, event: TurnEvent, facts: TurnFacts
) -> TransitionResult:
    """DELIVERED + 180s -> one free next-round invite ONLY if fan stayed silent,
    no human takeover/hold/open offer, fresh unseen bonus stock exists, AND a
    sellable game-entry step exists."""
    if state.phase == PHASE_HOLD_HUMAN:
        return TransitionResult(ACT_NOOP, state, "p15_invite_skip_hold_human")
    if state.open_offer_id is not None:
        return TransitionResult(ACT_NOOP, state, "p15_invite_skip_open_offer")
    if (
        state.p15_invite_pending_entry_msg_id is None
        or (
            event.p15_entry_msg_id is not None
            and int(state.p15_invite_pending_entry_msg_id) != int(event.p15_entry_msg_id)
        )
    ):
        return TransitionResult(ACT_NOOP, state, "p15_invite_stale_or_cancelled")
    if event.fan_replied_since_delivery or event.human_replied_since_delivery:
        ns = replace(state, p15_invite_pending_entry_msg_id=None)
        return TransitionResult(
            ACT_NOOP, ns, "p15_invite_cancelled_reply_or_human",
            clear_fields=("p15_invite_pending_entry_msg_id",),
        )
    if not facts.p15_fresh_bonus_available or facts.p15_entry_step is None:
        ns = replace(state, p15_invite_pending_entry_msg_id=None)
        return TransitionResult(
            ACT_NOOP, ns, "p15_invite_skipped_no_fresh_bonus_or_step",
            clear_fields=("p15_invite_pending_entry_msg_id",),
        )
    ns = replace(
        state,
        p15_invite_pending_entry_msg_id=None,
        p15_invite_open=True,
        last_out_was_pitch=True,
        last_event_at=event.now,
    )
    return TransitionResult(
        action=ACT_P15_NEXT_ROUND_INVITE,
        next_state=ns,
        reason="p15_free_next_round_invite",
        price_cents=0,
        clear_fields=("p15_invite_pending_entry_msg_id",),
    )


def _handle_p1_timer(state: FanSnapshot, event: TurnEvent) -> TransitionResult:
    if state.phase == PHASE_HOLD_HUMAN:
        return TransitionResult(ACT_NOOP, state, "p1_skip_hold_human")
    if (
        state.pending_post_buy_offer_id is None
        or (event.unlocked_offer_id is not None and int(state.pending_post_buy_offer_id) != int(event.unlocked_offer_id))
    ):
        return TransitionResult(ACT_NOOP, state, "p1_already_consumed_or_stale")
    if event.human_replied_since_unlock:
        ns = replace(state, pending_post_buy_offer_id=None, pending_post_buy_step_label=None)
        return TransitionResult(
            ACT_NOOP, ns, "p1_cancelled_human_replied",
            clear_fields=("pending_post_buy_offer_id", "pending_post_buy_step_label"),
        )
    if event.fan_replied_since_unlock:
        return TransitionResult(ACT_NOOP, state, "p1_deferred_to_fan_reply")
    ns = replace(
        state,
        pending_post_buy_offer_id=None,
        pending_post_buy_step_label=None,
        last_event_at=event.now,
    )
    return TransitionResult(
        action=ACT_P1_POST_BUY_REACTION,
        next_state=ns,
        reason="p1_post_buy_free_reaction",
        price_cents=0,
        clear_fields=("pending_post_buy_offer_id", "pending_post_buy_step_label"),
    )


def _handle_hype_timer(state: FanSnapshot, event: TurnEvent) -> TransitionResult:
    why = ""
    if state.phase == PHASE_HOLD_HUMAN:
        why = "hype_skip_hold_human"
    elif event.hype_offer_id is None or state.open_offer_id != event.hype_offer_id:
        why = "hype_offer_not_open"
    elif event.hype_thread_moved:
        why = f"hype_cancelled_{event.hype_thread_moved}"
    elif hype_too_old(event.hype_offered_at, event.now):
        why = "hype_offer_too_old"
    if why:
        return TransitionResult(ACT_NOOP, state, why)
    return TransitionResult(
        ACT_POST_PPV_HYPE, _count_reminder(state), "post_ppv_hype_line", details={"hype_offer_id": event.hype_offer_id})


def _try_bailout(
    cur: FanSnapshot,
    event: TurnEvent,
    facts: TurnFacts,
    plan: ScriptPlan,
    stalled_step: StepSpec,
    *,
    unpaid_price_cents: int,
    reason: str,
    intent: str,
    fold_p1: bool,
    turn_cap_cents: int | None,
) -> TransitionResult | None:
    """Leave the unpaid PPV for the first cheaper paid step of the next act. None = no jump."""
    pivot = facts.pivot_plan
    if (
        pivot is None
        or pivot.script_id == plan.script_id
        or pivot.series_key == plan.series_key
        or pivot.act_next_series_key != plan.series_key
        or JUMP_BAILOUT in cur.jump_used_kinds
        or pivot.script_id in cur.bailed_from_script_ids
        or facts.unresolved_priced_in_flight
    ):
        return None
    stalled_media = facts.open_offer_media_ids | frozenset(stalled_step.media_ids)
    held = facts.owned_media | facts.seen_media | facts.other_lane_open_media | facts.superseded_media
    for st in pivot.steps:
        if st.position < facts.pivot_progress_position or st.is_free_teaser or st.is_game_entry:
            continue
        if stalled_media & set(st.media_ids) or held & set(st.locked_media_ids):
            continue
        if not is_step_eligible(
            st, facts, completed_keys=facts.pivot_completed_step_keys, script_id=pivot.script_id
        )[0]:
            continue
        q = quote_step_price(st, cur, facts, pivot, event.now, extra_max_cents=turn_cap_cents)
        if not q.sellable or not 0 < q.price_cents < unpaid_price_cents:
            continue
        ns = replace(
            _with_open_offer(cur, st, q.price_cents, phase=PHASE_OFFER_OPEN),
            active_script_id=pivot.script_id,
            active_series_key=pivot.series_key,
            active_script_version=pivot.version,
            step_position=st.position,
            completed_step_keys=tuple(sorted(facts.pivot_completed_step_keys)),
            exit_sent=False,
            jump_used_kinds=(*cur.jump_used_kinds, JUMP_BAILOUT),
            bailed_from_script_ids=(*cur.bailed_from_script_ids, plan.script_id),
        )
        return TransitionResult(
            action=ACT_SEND_STEP_OFFER,
            next_state=ns,
            reason=reason,
            step=st,
            price_cents=q.price_cents,
            fold_post_buy=fold_p1,
            advance_progress_script_id=pivot.script_id,
            advance_progress_to=st.position,
            resume_progress_script_id=plan.script_id,
            resume_progress_to=max(cur.step_position, stalled_step.position + 1),
            intent=intent,
            details={"quote_reason": q.reason, "stalled_step_key": stalled_step.step_key},
        )
    return None


def _try_stale_return(
    cur: FanSnapshot,
    event: TurnEvent,
    facts: TurnFacts,
    plan: ScriptPlan,
    *,
    intent: str,
    fold_p1: bool,
    turn_cap_cents: int | None,
) -> TransitionResult | None:
    """The bailout of a fan who is back after the session reset detached his unpaid PPV."""
    step = plan.step_by_key(cur.jump_offer_step_key)
    if (
        cur.jump_kind != JUMP_STALE_RETURN or step is None
        or not facts.bailout_enabled or event.unanswered_pic_id is not None
    ):
        return None
    # `_handle_inbound_burst` holds back every priced send while another one is in flight.
    return _try_bailout(
        cur, event, replace(facts, unresolved_priced_in_flight=False), plan, step,
        unpaid_price_cents=cur.jump_offer_price_cents, reason="stale_return_next_act",
        intent=intent, fold_p1=fold_p1, turn_cap_cents=turn_cap_cents,
    )


def _handle_open_offer_turn(
    cur: FanSnapshot,
    event: TurnEvent,
    facts: TurnFacts,
    plan: ScriptPlan | None,
    *,
    intent: str,
    fold_p1: bool,
    budget_phrase: str | None,
    current_turn_budget_c: int | None,
    counter_offer_c: int | None,
    has_explicit_haggle: bool,
    heat_high: bool = False,
    fold_pic_details: dict[str, Any] | None = None,
) -> TransitionResult:
    open_plan, open_step = open_offer_step(cur, plan, facts)
    open_key_in_plan = cur.open_offer_step_key if open_plan is None or open_plan is plan else None
    open_media = (
        frozenset(facts.open_offer_media_ids)
        | (frozenset(open_step.media_ids) if open_step is not None else frozenset())
    )
    open_price = int(cur.open_offer_price_cents or (open_step.price_cents if open_step else 0))
    if intent in ("accept_offer", "content_question") or _sjev.says_payment_failed(event.jev_scores):
        cur = replace(cur, reminder_count=0, reminder_offer_id=None)
    spent = reminders_spent(cur)
    spent_chat = TransitionResult(
        action=ACT_CHAT_WARM,
        next_state=replace(cur, last_out_was_pitch=False),
        reason="open_offer_reminders_spent_chat_warm",
        step=open_step,
        fold_post_buy=fold_p1,
        intent=intent,
        details=fold_pic_details,
    )

    if intent == "content_question":
        ns = replace(cur, last_out_was_pitch=False)
        return TransitionResult(
            action=ACT_ANSWER_OFFER_QUESTION,
            next_state=ns,
            reason="open_offer_question",
            step=open_step,
            fold_post_buy=fold_p1,
            intent=intent,
            details=fold_pic_details,
        )

    if intent == "budget_objection":
        # P9: If fan stated a budget/counter >= open offer price WITHOUT asking for a discount,
        # he can already afford the open offer -> remind cleanly, ZERO false discount!
        stated_c = counter_offer_c if counter_offer_c is not None else current_turn_budget_c
        if (
            stated_c is not None
            and open_price > 0
            and stated_c >= open_price
            and not has_explicit_haggle
        ):
            return TransitionResult(
                action=ACT_REMIND_OPEN_OFFER,
                next_state=replace(cur, last_out_was_pitch=False),
                reason="budget_covers_open_offer_no_discount",
                step=open_step,
                price_cents=open_price,
                fold_post_buy=fold_p1,
                intent=intent,
                details=fold_pic_details,
            )

        # P9: Route genuine objection to strictly cheaper, non-overlapping alternative
        # OR one-shot unsend-first reprice within floor/ceiling (enforcing BOTH
        # `counter_offer_c` AND `current_turn_budget_c`, even when below `price_min_cents`!)
        cap_cands = [c for c in (counter_offer_c, current_turn_budget_c) if c is not None and c > 0]
        extra_max = min(cap_cands) if cap_cands else None
        eff_ceil, ceil_why = effective_ceiling(cur, facts, event.now, extra_max_cents=extra_max)
        hard_ceil, _ = effective_ceiling(cur, facts, event.now, include_fan_money=False)
        strict_max = max(0, open_price - 100) if open_price > 100 else 0
        if eff_ceil is not None:
            strict_max = min(strict_max, eff_ceil)

        open_is_detour = bool(
            cur.phase == PHASE_DETOUR
            or (cur.detour_offer_id is not None and cur.detour_offer_id == cur.open_offer_id)
            or (open_step is not None and is_detour_key(open_step.step_key))
        )
        # A reprice keeps the bonus the box holds, so a fresh spare does not make up for a lost one.
        box_bonus = cur.p15_bonus_media_id if cur.p15_bonus_offer_id in (None, cur.open_offer_id) else None
        if box_bonus not in facts.p15_valid_held_bonus_ids:
            box_bonus = None
        open_eligible = (
            open_step is not None
            and is_step_eligible(
                open_step,
                replace(facts, p15_reserved_bonus_media_id=box_bonus),
                script_id=(None if open_is_detour or open_plan is None else open_plan.script_id),
            )[0]
        )

        def _try_reprice_same_set() -> TransitionResult | None:
            if not (open_eligible and open_step is not None and not cur.open_offer_reprice_used and cur.open_offer_msg_id):
                return None
            step_floor = max(
                _ceil_dollars(open_step.min_price_cents) if open_step.min_price_cents > 0 else 0,
                _ceil_dollars(facts.price_min_cents) if facts.price_min_cents > 0 else 0,
            )
            default_reprice = _floor_dollars(int(open_price * DEFAULT_MARKDOWN_RATIO))
            target_price = min(default_reprice, strict_max)
            if eff_ceil is not None and eff_ceil < open_price:
                target_price = min(eff_ceil, strict_max)
            if target_price < step_floor and (hard_ceil is None or hard_ceil >= step_floor):
                target_price = step_floor
            if target_price >= step_floor and target_price < open_price and target_price > 0:
                keep_bonus = (
                    cur.p15_bonus_media_id
                    if (open_step.is_game_entry and cur.p15_bonus_media_id is not None)
                    else None
                )
                reprice_phase = PHASE_DETOUR if open_is_detour else PHASE_RECOVERY
                ns = _with_open_offer(
                    cur, open_step, target_price,
                    phase=reprice_phase,
                    reprice_used=True,
                    p15_bonus_media_id=keep_bonus,
                )
                return TransitionResult(
                    action=ACT_REPRICE_SAME_SET,
                    next_state=ns,
                    reason="p9_unsend_reprice_same_set",
                    step=open_step,
                    price_cents=target_price,
                    reprice_target_msg_id=cur.open_offer_msg_id,
                    p15_bonus_media_id=keep_bonus,
                    fold_post_buy=fold_p1,
                    intent=intent,
                    details={**(fold_pic_details or {}), "budget_phrase": budget_phrase, "ceiling_why": ceil_why},
                )
            return None

        # On a bespoke kink detour, reprice the requested kink clip FIRST before
        # falling back to an unrelated smaller home-script step!
        if open_is_detour:
            det_rp = _try_reprice_same_set()
            if det_rp is not None:
                return det_rp

        if plan is not None and strict_max > 0:
            smaller_pick = _pick_smaller_alternative(
                plan, cur, facts, event.now,
                exclude_step_key=open_key_in_plan,
                max_price_cents=strict_max,
                max_manifest_cents=open_price if open_price > 0 else None,
                exclude_media_ids=open_media,
            )
            if smaller_pick is not None:
                sm_step, sm_q = smaller_pick
                ns = _with_open_offer(cur, sm_step, sm_q.price_cents, phase=PHASE_RECOVERY, reprice_used=False)
                return TransitionResult(
                    action=ACT_OFFER_SMALLER_ALTERNATIVE,
                    next_state=ns,
                    reason="p9_smaller_alternative",
                    step=sm_step,
                    price_cents=sm_q.price_cents,
                    fold_post_buy=fold_p1,
                    intent=intent,
                    details={**(fold_pic_details or {}), "budget_phrase": budget_phrase, "quote_reason": sm_q.reason},
                )

        # Unsend-first reprice on the SAME set (one-shot per offer, reruns FULL eligibility + floor/ceiling!
        # Preserves P15 bonus media ID when repricing a Mystery Box entry step.)
        if not open_is_detour:
            rp_res = _try_reprice_same_set()
            if rp_res is not None:
                return rp_res

        # Reprice spent → hold the price on the open PPV. Never push one that is ineligible
        # (already owned) or priced above an owner cap.
        if open_eligible and cur.open_offer_msg_id and (hard_ceil is None or hard_ceil >= open_price):
            if spent:
                return spent_chat
            return TransitionResult(
                action=ACT_REMIND_OPEN_OFFER,
                next_state=replace(_count_reminder(cur), phase=PHASE_RECOVERY, last_out_was_pitch=False),
                reason="p9_floor_hold_open_offer",
                step=open_step,
                price_cents=open_price,
                fold_post_buy=fold_p1,
                intent=intent,
                details={**(fold_pic_details or {}), "floor_hold": True},
            )
        return TransitionResult(
            action=ACT_CHAT_WARM,
            next_state=replace(cur, phase=PHASE_RECOVERY, last_out_was_pitch=False),
            reason="p9_budget_below_floor_chat_warm",
            step=open_step,
            fold_post_buy=fold_p1,
            intent=intent,
            details=fold_pic_details,
        )

    if intent == "soft_pass":
        return TransitionResult(
            action=ACT_CHAT_WARM,
            next_state=replace(cur, last_out_was_pitch=False),
            reason="p9_hesitation_warm_hold_no_discount",
            step=open_step,
            fold_post_buy=fold_p1,
            intent=intent,
            details=fold_pic_details,
        )

    # Explicit "show me something else" pivot while an offer is open -> offer a different
    # unseen step at its FULL authored price (never artificially discounting an authored
    # chapter down to the previous step's price!), marking the old offer superseded.
    # Once her reminders are spent, his heat or a wish gets one too, if it costs no more.
    asks_else = intent == "renewed_interest" and _wants_different_item(event)
    move_on = spent and (intent == "renewed_interest" or (intent == "continue_chat" and heat_high))
    if plan is not None and (asks_else or move_on):
        completed_else = frozenset(cur.completed_step_keys)
        resume_pos = _bailout_resume_position(plan, facts)
        alt_pick: tuple[StepSpec, QuoteOutcome] | None = None
        for cand_st in plan.steps:
            if cand_st.is_free_teaser or cand_st.is_game_entry or cand_st.position < resume_pos:
                continue
            if open_key_in_plan and cand_st.step_key == open_key_in_plan:
                continue
            if open_media and (set(cand_st.locked_media_ids or cand_st.media_ids) & open_media):
                continue
            ok_e, _ = is_step_eligible(
                cand_st, facts, completed_keys=completed_else, script_id=plan.script_id
            )
            if not ok_e:
                continue
            q_e = quote_step_price(cand_st, cur, facts, plan, event.now, extra_max_cents=None)
            if q_e.sellable and q_e.price_cents > 0 and (asks_else or q_e.price_cents <= open_price):
                if q_e.reason != "floor_over_budget":
                    alt_pick = (cand_st, q_e)
                    break
                if alt_pick is None and q_e.price_cents < open_price:
                    alt_pick = (cand_st, q_e)
        if alt_pick is not None:
            alt_step, alt_q = alt_pick
            ns = _with_open_offer(cur, alt_step, alt_q.price_cents, phase=PHASE_OFFER_OPEN, reprice_used=False)
            return TransitionResult(
                action=ACT_OFFER_SMALLER_ALTERNATIVE,
                next_state=ns,
                reason="open_offer_something_else_pivot",
                step=alt_step,
                price_cents=alt_q.price_cents,
                fold_post_buy=fold_p1,
                intent=intent,
                details={**(fold_pic_details or {}), "pivot_from_open": True},
            )

    if move_on:
        return spent_chat

    if intent in ("accept_offer", "renewed_interest"):
        return TransitionResult(
            action=ACT_REMIND_OPEN_OFFER,
            next_state=replace(cur, last_out_was_pitch=False),
            reason="remind_open_offer",
            step=open_step,
            price_cents=open_price,
            fold_post_buy=fold_p1,
            intent=intent,
            details=fold_pic_details,
        )

    # Soft gatekeeping when fan keeps sexting intensely over an unpaid open offer
    if heat_high:
        return TransitionResult(
            action=ACT_REMIND_OPEN_OFFER,
            next_state=replace(_count_reminder(cur), last_out_was_pitch=False),
            reason="soft_gatekeep_unpaid_open_offer",
            step=open_step,
            price_cents=open_price,
            fold_post_buy=fold_p1,
            intent=intent,
            details={**(fold_pic_details or {}), "soft_gatekeep": True},
        )

    return TransitionResult(
        action=ACT_CHAT_WARM,
        next_state=replace(cur, last_out_was_pitch=False),
        reason="open_offer_chat_warm",
        step=open_step,
        fold_post_buy=fold_p1,
        intent=intent,
        details=fold_pic_details,
    )


def _handle_no_open_offer_turn(
    cur: FanSnapshot,
    event: TurnEvent,
    facts: TurnFacts,
    plan: ScriptPlan | None,
    *,
    intent: str,
    fold_p1: bool,
    budget_phrase: str | None,
    current_turn_budget_c: int | None,
    counter_offer_c: int | None,
    heat_high: bool = False,
    positive_after_buy_high: bool = False,
    only_ask: bool = False,
    fold_pic_details: dict[str, Any] | None = None,
) -> TransitionResult:
    clear_list: list[str] = []
    # Stated money lowers the price to the step floor, never blocks the offer (owner 2026-12-30).
    cap_candidates = [c for c in (counter_offer_c, current_turn_budget_c) if c is not None and c > 0]
    turn_offer_cap: int | None = min(cap_candidates) if cap_candidates else None
    amountless_objection = intent == "budget_objection" and turn_offer_cap is None

    def _quote_cap(step: StepSpec) -> int | None:
        if amountless_objection:
            return _floor_dollars(int(step.price_cents * DEFAULT_MARKDOWN_RATIO))
        return turn_offer_cap

    # Any inbound reply cancels a pending P15 +180s silent invite timer cleanly.
    if cur.p15_invite_pending_entry_msg_id is not None:
        cur = replace(cur, p15_invite_pending_entry_msg_id=None)
        clear_list.append("p15_invite_pending_entry_msg_id")

    # P15 next-round opt-in: after a free P15 invite, explicit YES (`accept_offer`,
    # NOT an unrelated specific content ask or high heat alone!) + full `is_step_eligible`
    # starts the next round.
    declined_p15_invite = False
    if cur.p15_invite_open:
        if intent == "soft_pass":
            ns = replace(cur, p15_invite_open=False, last_out_was_pitch=False, phase=PHASE_QUALIFY)
            return TransitionResult(
                action=ACT_CHAT_WARM,
                next_state=ns,
                reason="p15_next_round_declined",
                fold_post_buy=fold_p1,
                clear_fields=tuple(clear_list),
                intent=intent,
                details=fold_pic_details,
            )
        if (
            intent == "accept_offer"
            and facts.p15_game_enabled
            and facts.p15_entry_step is not None
            and facts.p15_reserved_bonus_media_id is not None
        ):
            g_step = facts.p15_entry_step
            g_plan = next((p for p in (plan, facts.pivot_plan) if p and g_step in p.steps), plan)
            g_ok, _g_why = is_step_eligible(
                g_step, facts,
                completed_keys=(
                    facts.pivot_completed_step_keys if g_plan is not None and g_plan is facts.pivot_plan
                    else frozenset(cur.completed_step_keys)
                ),
                script_id=(g_plan.script_id if g_plan else None),
            )
            if g_ok:
                q_g = quote_step_price(
                    g_step, cur, facts, plan or ScriptPlan(0, "p15", 1, "P15", (g_step,)),
                    event.now,
                    extra_max_cents=turn_offer_cap,
                )
                if q_g.sellable and q_g.price_cents > 0:
                    ns = _with_open_offer(
                        cur, g_step, q_g.price_cents,
                        phase=PHASE_OFFER_OPEN, reprice_used=False,
                        p15_bonus_media_id=int(facts.p15_reserved_bonus_media_id),
                    )
                    ns = replace(ns, p15_invite_open=False)
                    return TransitionResult(
                        action=ACT_SEND_P15_ENTRY,
                        next_state=ns,
                        reason="p15_next_round_entry_offer",
                        step=g_step,
                        price_cents=q_g.price_cents,
                        p15_bonus_media_id=int(facts.p15_reserved_bonus_media_id),
                        fold_post_buy=fold_p1,
                        clear_fields=tuple(clear_list),
                        intent=intent,
                        details=fold_pic_details,
                    )
        # No stock / not affirmative / ineligible -> clear invite flag and do NOT
        # silently fall through into selling another P15 game entry without consent!
        declined_p15_invite = True
        cur = replace(cur, p15_invite_open=False)

    # P14 extraction/resolver timeout or failure -> warm chat (NEVER blind unrelated PPV
    # and NEVER infinite clarify loop!)
    if facts.detour_resolution_failed and intent != "soft_pass":
        return TransitionResult(
            action=ACT_CHAT_WARM,
            next_state=replace(cur, last_out_was_pitch=False),
            reason="p14_resolution_failed_warm_chat",
            fold_post_buy=fold_p1,
            clear_fields=tuple(clear_list),
            intent=intent,
            details={**(fold_pic_details or {}), "detour_subject": facts.detour_subject},
        )

    # P14 arbitrary kink clarification (exclusions-only / custom shoot / no_match):
    # Ask AT MOST ONCE per subject so we never loop "what do you want to see?" forever!
    if facts.detour_clarify_reason and intent != "soft_pass":
        subj_key = (facts.detour_subject or facts.detour_clarify_reason or "").strip().lower()
        if subj_key and cur.last_clarified_subject == subj_key:
            # Already clarified this subject -> stay in warm chat and KEEP
            # `last_clarified_subject=subj_key` so repeated identical asks never oscillate
            # `clarify -> warm -> clarify -> warm` (clears on subject change, send, or >4h reset).
            return TransitionResult(
                action=ACT_CHAT_WARM,
                next_state=replace(cur, last_out_was_pitch=False, last_clarified_subject=subj_key),
                reason="p14_clarify_already_asked",
                fold_post_buy=fold_p1,
                clear_fields=tuple(clear_list),
                intent=intent,
                details={**(fold_pic_details or {}), "detour_subject": facts.detour_subject},
            )
        return TransitionResult(
            action=ACT_DETOUR_CLARIFY,
            next_state=replace(cur, last_out_was_pitch=False, last_clarified_subject=subj_key or None),
            reason=f"p14_clarify:{facts.detour_clarify_reason}",
            fold_post_buy=fold_p1,
            clear_fields=tuple(clear_list),
            intent=intent,
            details={**(fold_pic_details or {}), "detour_subject": facts.detour_subject, "clarify_reason": facts.detour_clarify_reason},
        )

    # P14 bespoke detour-then-rejoin: verified standalone 1-item PPV preserving exact
    # (home_script_id, home_step_position) WITHOUT crediting home CatalogProgress!
    # Block amountless budget_objection ("i'm broke, wish i could see your feet") from pitching!
    detour_allowed_intent = (
        intent != "soft_pass"
        and not amountless_objection
    )
    if facts.detour_step is not None and detour_allowed_intent:
        d_step = facts.detour_step
        d_ok, _d_why = is_step_eligible(d_step, facts, script_id=None)
        if d_ok:
            q_plan = plan or ScriptPlan(0, "__detour__", 1, "Detour", (d_step,))
            dq = quote_step_price(
                d_step, cur, facts, q_plan, event.now,
                extra_max_cents=turn_offer_cap,
            )
            if dq.sellable and dq.price_cents > 0:
                home_sid = (
                    cur.home_script_id
                    if cur.home_script_id is not None
                    else (cur.active_script_id if cur.active_script_id is not None else (plan.script_id if plan else None))
                )
                home_pos = (
                    cur.home_step_position
                    if cur.home_step_position is not None
                    else max(1, int(cur.step_position or 1))
                )
                # Next turn re-derives a detour's floor from its open price, so any discount
                # at send time must already count as its one reprice.
                ns = _with_open_offer(
                    cur, d_step, dq.price_cents,
                    phase=PHASE_DETOUR, reprice_used=dq.price_cents < dq.manifest_cents,
                )
                ns = replace(
                    ns,
                    home_script_id=home_sid,
                    home_step_position=home_pos,
                    last_clarified_subject=None,
                )
                return TransitionResult(
                    action=ACT_SEND_DETOUR_OFFER,
                    next_state=ns,
                    reason=f"p14_detour_offer:{dq.reason}",
                    step=d_step,
                    price_cents=dq.price_cents,
                    fold_post_buy=fold_p1,
                    clear_fields=tuple(clear_list),
                    intent=intent,
                    details={**(fold_pic_details or {}), "detour_subject": facts.detour_subject, "home_script_id": home_sid, "home_step_position": home_pos},
                )

    if plan is None:
        return TransitionResult(
            action=ACT_CHAT_WARM,
            next_state=replace(cur, last_out_was_pitch=False),
            reason="no_active_script_chat_warm",
            fold_post_buy=fold_p1,
            clear_fields=tuple(clear_list),
            intent=intent,
            details=fold_pic_details,
        )

    # Durable resume of a confirmed-unsent P9 replacement whose previous send failed with 4xx:
    # handles BOTH home-script steps AND P14 detours (`detour:<mid>` via
    # `pending_reprice_step_override`), keeping exact agreed price + `reprice_used=True`!
    if cur.pending_reprice_step_key and cur.pending_reprice_cents > 0:
        is_detour_reprice = bool(
            is_detour_key(cur.pending_reprice_step_key)
            or facts.pending_reprice_step_override is not None
        )
        pend_plan = next((
            p for p in (plan, facts.pivot_plan)
            if p is not None and cur.pending_reprice_script_id in (None, p.script_id)
        ), None)
        if not is_detour_reprice and pend_plan is None:
            cur = clear_pending_reprice(cur)
            clear_list.extend(_PENDING_REPRICE_CLEAR_FIELDS)
        elif intent == "soft_pass":
            ns = replace(clear_pending_reprice(cur), phase=PHASE_QUALIFY, last_out_was_pitch=False)
            return TransitionResult(
                action=ACT_CHAT_WARM,
                next_state=ns,
                reason="soft_pass_cleared_pending_reprice",
                fold_post_buy=fold_p1,
                clear_fields=tuple(clear_list) + _PENDING_REPRICE_CLEAR_FIELDS,
                intent=intent,
                details=fold_pic_details,
            )
        pending_resume_ready = (
            intent in ("accept_offer", "renewed_interest", "budget_objection")
            or (intent == "continue_chat" and (heat_high or (cur.phase == PHASE_POST_BUY and positive_after_buy_high)))
            or (
                intent == "continue_chat" and not only_ask and cur.qualify_asks >= QUALIFY_ASKS_LIMIT
                and pend_plan is not None and not is_detour_reprice
                and cur.qualify_step == f"{pend_plan.script_id}:{cur.pending_reprice_step_key}"
            )
        )
        if cur.pending_reprice_step_key and pending_resume_ready:
            pend_step = (
                facts.pending_reprice_step_override
                if is_detour_reprice or pend_plan is None
                else pend_plan.step_by_key(cur.pending_reprice_step_key)
            )
            pend_completed = (
                facts.pivot_completed_step_keys if pend_plan is not None and pend_plan is facts.pivot_plan
                else frozenset(cur.completed_step_keys)
            )
            pend_bonus = facts.p15_reserved_bonus_media_id
            if cur.pending_reprice_bonus_media_id in facts.p15_valid_held_bonus_ids:
                pend_bonus = cur.pending_reprice_bonus_media_id
            if (
                pend_step is not None
                and is_step_eligible(
                    pend_step, replace(facts, p15_reserved_bonus_media_id=pend_bonus),
                    completed_keys=(frozenset() if is_detour_reprice else pend_completed),
                    script_id=(None if is_detour_reprice or pend_plan is None else pend_plan.script_id),
                )[0]
            ):
                pend_cap = cur.pending_reprice_cents
                if turn_offer_cap is not None and turn_offer_cap > 0:
                    pend_cap = min(pend_cap, turn_offer_cap)
                q_plan = ScriptPlan(0, "__detour__", 1, "Detour", (pend_step,)) if is_detour_reprice else pend_plan
                pq = quote_step_price(pend_step, cur, facts, q_plan, event.now, extra_max_cents=pend_cap)
                if pq.sellable and pq.price_cents > 0:
                    pend_bonus = pend_bonus if pend_step.is_game_entry else None
                    res_phase = PHASE_DETOUR if is_detour_reprice else PHASE_RECOVERY
                    ns = clear_pending_reprice(
                        _with_open_offer(
                            cur, pend_step, pq.price_cents,
                            phase=res_phase, reprice_used=True,
                            p15_bonus_media_id=pend_bonus,
                        )
                    )
                    res_act = (
                        ACT_SEND_DETOUR_OFFER if is_detour_reprice
                        else (ACT_SEND_P15_ENTRY if (pend_step.is_game_entry and pend_bonus) else ACT_SEND_STEP_OFFER)
                    )
                    return TransitionResult(
                        action=res_act,
                        next_state=ns,
                        reason="resume_pending_reprice_replacement",
                        step=pend_step,
                        price_cents=pq.price_cents,
                        p15_bonus_media_id=pend_bonus,
                        fold_post_buy=fold_p1,
                        clear_fields=tuple(clear_list) + _PENDING_REPRICE_CLEAR_FIELDS,
                        intent=intent,
                        details={**(fold_pic_details or {}), "resumed_reprice": True, "detour_reprice": is_detour_reprice, "quote_reason": pq.reason},
                    )
            elif is_detour_reprice:
                # Detour item unavailable/ungrounded -> clear stale pending reprice cleanly
                # and chat warmly instead of silently substituting an unrelated home PPV!
                ns = replace(clear_pending_reprice(cur), phase=PHASE_QUALIFY, last_out_was_pitch=False)
                return TransitionResult(
                    action=ACT_CHAT_WARM,
                    next_state=ns,
                    reason="pending_detour_reprice_unavailable_chat_warm",
                    fold_post_buy=fold_p1,
                    clear_fields=tuple(clear_list) + _PENDING_REPRICE_CLEAR_FIELDS,
                    intent=intent,
                    details=fold_pic_details,
                )

    # Drop permission-begging loop: ready to offer on explicit yes/wants_content, any price
    # objection (no money never blocks an offer, owner 2026-12-30), OR high sexual heat (`heat >= 0.65`), OR warm positive
    # post-buy reaction (`PHASE_POST_BUY` + `positive_after_buy >= 0.65`)!
    ready_to_offer = (
        intent in ("accept_offer", "renewed_interest", "budget_objection")
        or (intent == "continue_chat" and (heat_high or (cur.phase == PHASE_POST_BUY and positive_after_buy_high)))
    )
    stale_jump = _try_stale_return(
        cur, event, facts, plan, intent=intent, fold_p1=fold_p1, turn_cap_cents=turn_offer_cap)
    # The reset dropped the pitch his bare "yes" may answer.
    if stale_jump is not None and (ready_to_offer or classify_from_jev(
        event.text, jev_scores=event.jev_scores, after_pitch=True, jev_not_her=event.jev_not_her,
    )[0] == "accept_offer"):
        return replace(stale_jump, clear_fields=tuple(clear_list))
    if ready_to_offer:
        cur = clear_jump_ref(cur)

    completed = frozenset(cur.completed_step_keys)
    next_step, next_pos, had_temp_block = _pick_next_eligible_step(
        plan, cur.step_position, facts, completed_keys=completed
    )
    mark_complete_sid: int | None = None
    if next_step is None and stale_jump is not None:    # he is not ready yet: his act stays open until he jumps
        next_step, next_pos = stale_jump.step, cur.step_position

    # Temporary blocks (corrupt other-lane media, live other-lane PPV)
    # MUST NOT permanently close the script or skip the fan past unfinished steps!
    if next_step is None and had_temp_block:
        return TransitionResult(
            action=ACT_CHAT_WARM,
            next_state=replace(cur, phase=PHASE_QUALIFY, last_out_was_pitch=False),
            reason="temporarily_blocked_chat_warm",
            fold_post_buy=fold_p1,
            clear_fields=tuple(clear_list),
            intent=intent,
            details=fold_pic_details,
        )

    # P7 Act 1 -> Act 2 pivot when current script is genuinely permanently exhausted
    active_plan = plan
    active_had_temp = had_temp_block
    if next_step is None:
        mark_complete_sid = plan.script_id
        pivot = facts.pivot_plan
        if (
            pivot is not None
            and pivot.script_id != plan.script_id
            and pivot.series_key != plan.series_key
        ):
            p_step, p_pos, p_temp = _pick_next_eligible_step(
                pivot,
                max(1, int(facts.pivot_progress_position or 1)),
                facts,
                completed_keys=facts.pivot_completed_step_keys,
            )
            if p_step is not None:
                active_plan = pivot
                next_step = p_step
                next_pos = p_pos
                active_had_temp = p_temp
                cur = replace(
                    clear_jump_ref(cur),
                    active_script_id=pivot.script_id,
                    active_series_key=pivot.series_key,
                    active_script_version=pivot.version,
                    step_position=p_pos,
                    completed_step_keys=tuple(sorted(facts.pivot_completed_step_keys)),
                    phase=PHASE_QUALIFY if cur.phase == PHASE_CLOSED else cur.phase,
                )
            elif p_temp:
                return TransitionResult(
                    action=ACT_CHAT_WARM,
                    next_state=replace(cur, phase=PHASE_QUALIFY, last_out_was_pitch=False),
                    reason="pivot_temporarily_blocked_chat_warm",
                    fold_post_buy=fold_p1,
                    clear_fields=tuple(clear_list),
                    intent=intent,
                    details=fold_pic_details,
                )
        if next_step is None:
            # Fix PHASE_CLOSED dead-end: when all published scripts are exhausted and the
            # fan is hot/buying, offer an unseen standalone vault pack instead of trapping
            # whales in free chat forever!
            if ready_to_offer and facts.closed_fallback_step is not None:
                fb_step = facts.closed_fallback_step
                if is_step_eligible(fb_step, facts, script_id=None)[0]:
                    fb_q = quote_step_price(
                        fb_step, cur, facts, plan, event.now,
                        extra_max_cents=_quote_cap(fb_step),
                    )
                    if fb_q.sellable and fb_q.price_cents > 0:
                        ns = _with_open_offer(
                            cur, fb_step, fb_q.price_cents,
                            phase=PHASE_DETOUR, reprice_used=fb_q.price_cents < fb_q.manifest_cents,
                        )
                        return TransitionResult(
                            action=ACT_SEND_DETOUR_OFFER,
                            next_state=ns,
                            reason=f"closed_vault_fallback:{fb_q.reason}",
                            step=fb_step,
                            price_cents=fb_q.price_cents,
                            fold_post_buy=fold_p1,
                            mark_progress_complete_script_id=mark_complete_sid,
                            clear_fields=tuple(clear_list),
                            intent=intent,
                            details={**(fold_pic_details or {}), "closed_vault_fallback": True},
                        )
            return TransitionResult(
                action=ACT_CHAT_WARM,
                next_state=replace(cur, phase=PHASE_CLOSED, last_out_was_pitch=False),
                reason="script_exhausted_chat_warm",
                fold_post_buy=fold_p1,
                mark_progress_complete_script_id=mark_complete_sid,
                clear_fields=tuple(clear_list),
                intent=intent,
                details=fold_pic_details,
                closed_fallback_unpriced=ready_to_offer and facts.closed_fallback_step is not None,
            )

    cur = replace(cur, step_position=next_pos)

    # Declines/hesitations/bad news NEVER fire a priced PPV (even after a pitch or POST_BUY)
    warm = TransitionResult(
        action=ACT_CHAT_WARM,
        next_state=replace(cur, phase=PHASE_QUALIFY, last_out_was_pitch=False),
        reason="soft_pass_warm_chat",
        fold_post_buy=fold_p1,
        mark_progress_complete_script_id=mark_complete_sid,
        clear_fields=tuple(clear_list),
        intent=intent,
        details=fold_pic_details,
    )
    if intent == "soft_pass":
        return warm
    if next_step.is_free_teaser and event.tip is not None and event.tip.rewarded:
        return replace(warm, reason="tip_reward_no_second_gift")

    # Free teaser step: can send directly on engage/qualify.
    if next_step.is_free_teaser:
        new_comp = tuple(sorted(set(cur.completed_step_keys) | {next_step.step_key}))
        new_pos_after_teaser = next_pos if active_had_temp else (next_step.position + 1)
        ns = replace(
            cur,
            step_position=new_pos_after_teaser,
            completed_step_keys=new_comp,
            phase=PHASE_QUALIFY,
            last_out_was_pitch=True,
        )
        return TransitionResult(
            action=ACT_SEND_FREE_TEASER,
            next_state=ns,
            reason="send_free_teaser_step",
            step=next_step,
            price_cents=0,
            fold_post_buy=fold_p1,
            advance_progress_script_id=(None if active_had_temp else active_plan.script_id),
            advance_progress_to=(None if active_had_temp else new_pos_after_teaser),
            mark_progress_complete_script_id=mark_complete_sid,
            clear_fields=tuple(clear_list),
            intent=intent,
            details=fold_pic_details,
        )

    ask_key = f"{active_plan.script_id}:{next_step.step_key}"
    asks = cur.qualify_asks if cur.qualify_step == ask_key else 0
    if not ready_to_offer and (asks < QUALIFY_ASKS_LIMIT or only_ask):
        ns = replace(
            cur, phase=PHASE_QUALIFY, last_out_was_pitch=True, qualify_asks=asks + 1, qualify_step=ask_key)
        return TransitionResult(
            action=ACT_QUALIFY_CHAT,
            next_state=ns,
            reason="qualify_before_offer",
            step=next_step,
            fold_post_buy=fold_p1,
            mark_progress_complete_script_id=mark_complete_sid,
            clear_fields=tuple(clear_list),
            intent=intent,
            details=fold_pic_details,
        )

    if not ready_to_offer:
        if stale_jump is not None:
            return replace(stale_jump, clear_fields=tuple(clear_list))
        cur = clear_jump_ref(cur)

    def _fit_alternative() -> TransitionResult | None:
        """Eligible non-game step that truly fits the budget/account/ratio ceiling."""
        eff_ceil, _ = effective_ceiling(
            cur, facts, event.now,
            extra_max_cents=turn_offer_cap,
        )
        fit_max = eff_ceil
        if not next_step.is_authored_fixed_price:
            rc = session_ratio_cap_cents(cur, active_plan, event.now)
            if rc is not None:
                fit_max = rc if fit_max is None else min(fit_max, rc)
        if fit_max is not None and fit_max > 0:
            alt = _pick_smaller_alternative(
                active_plan, cur, facts, event.now,
                exclude_step_key=next_step.step_key,
                max_price_cents=fit_max,
            )
            if alt is not None:
                alt_step, alt_q = alt
                ns = _with_open_offer(cur, alt_step, alt_q.price_cents, phase=PHASE_OFFER_OPEN, reprice_used=False)
                return TransitionResult(
                    action=ACT_OFFER_SMALLER_ALTERNATIVE,
                    next_state=ns,
                    reason=f"budget_or_ratio_fit_alternative:{alt_q.reason}",
                    step=alt_step,
                    price_cents=alt_q.price_cents,
                    fold_post_buy=fold_p1,
                    mark_progress_complete_script_id=mark_complete_sid,
                    clear_fields=tuple(clear_list),
                    intent=intent,
                    details=fold_pic_details,
                )
        return None

    q = quote_step_price(
        next_step, cur, facts, active_plan, event.now,
        extra_max_cents=_quote_cap(next_step),
    )
    markdown_used = amountless_objection and q.price_cents < q.manifest_cents
    if q.reason == "floor_over_budget":
        # An amountless markdown can hit the floor with no real ceiling to fit under.
        real_ceil, _ = effective_ceiling(cur, facts, event.now, extra_max_cents=turn_offer_cap)
        fit = _fit_alternative() if real_ceil is not None and real_ceil < q.price_cents else None
        if fit is not None:
            return fit
    if q.sellable:
        if next_step.is_game_entry:
            # Subsequent P15 Mystery Box rounds require explicit affirmative acceptance
            # (NEVER selling another round on high heat alone after a non-affirmative
            # reply to a P15 invite!).
            if (declined_p15_invite or cur.p15_last_delivered_at is not None) and intent not in ("accept_offer", "renewed_interest"):
                return TransitionResult(
                    action=ACT_CHAT_WARM,
                    next_state=replace(
                        cur, phase=PHASE_QUALIFY, last_out_was_pitch=False, qualify_asks=0, qualify_step=None),
                    reason="p15_next_round_requires_consent",
                    fold_post_buy=fold_p1,
                    mark_progress_complete_script_id=mark_complete_sid,
                    clear_fields=tuple(clear_list),
                    intent=intent,
                    details=fold_pic_details,
                )
            if not facts.p15_game_enabled or facts.p15_reserved_bonus_media_id is None:
                return TransitionResult(
                    action=ACT_CHAT_WARM,
                    next_state=replace(cur, phase=PHASE_QUALIFY, last_out_was_pitch=False),
                    reason="p15_no_bonus_stock_no_game",
                    fold_post_buy=fold_p1,
                    mark_progress_complete_script_id=mark_complete_sid,
                    clear_fields=tuple(clear_list),
                    intent=intent,
                    details=fold_pic_details,
                )
            ns = _with_open_offer(
                cur, next_step, q.price_cents,
                phase=PHASE_OFFER_OPEN, reprice_used=markdown_used,
                p15_bonus_media_id=int(facts.p15_reserved_bonus_media_id),
            )
            return TransitionResult(
                action=ACT_SEND_P15_ENTRY,
                next_state=ns,
                reason=f"p15_send_entry:{q.reason}",
                step=next_step,
                price_cents=q.price_cents,
                p15_bonus_media_id=int(facts.p15_reserved_bonus_media_id),
                fold_post_buy=fold_p1,
                mark_progress_complete_script_id=mark_complete_sid,
                clear_fields=tuple(clear_list),
                intent=intent,
                details={**(fold_pic_details or {}), "quote_reason": q.reason, "budget_phrase": budget_phrase},
            )
        ns = _with_open_offer(cur, next_step, q.price_cents, phase=PHASE_OFFER_OPEN, reprice_used=markdown_used)
        return TransitionResult(
            action=ACT_SEND_STEP_OFFER,
            next_state=ns,
            reason=f"send_step_offer:{q.reason}",
            step=next_step,
            price_cents=q.price_cents,
            fold_post_buy=fold_p1,
            mark_progress_complete_script_id=mark_complete_sid,
            clear_fields=tuple(clear_list),
            intent=intent,
            details={**(fold_pic_details or {}), "quote_reason": q.reason, "budget_phrase": budget_phrase},
        )

    fit = _fit_alternative()
    if fit is not None:
        return fit

    return TransitionResult(
        action=ACT_CHAT_WARM,
        next_state=replace(cur, phase=PHASE_QUALIFY, last_out_was_pitch=False),
        reason=f"step_unsellable:{q.reason}",
        fold_post_buy=fold_p1,
        mark_progress_complete_script_id=mark_complete_sid,
        clear_fields=tuple(clear_list),
        intent=intent,
        details=fold_pic_details,
    )


def _deliver_tipped_offer(
    cur: FanSnapshot, event: TurnEvent, facts: TurnFacts, covered: CoveredOffer, *, intent: str, fold_p1: bool,
) -> TransitionResult:
    """He gets what he tipped for, and the script goes on as after an unlock, without a sale."""
    step = covered.step
    detour = is_detour_key(step.step_key)
    known = {cur.active_script_id, facts.pivot_plan.script_id if facts.pivot_plan else None, None}
    out = _handle_unlock(cur, replace(
        event,
        unlocked_offer_id=covered.offer_id,
        unlocked_script_id=None if detour else covered.script_id,
        unlocked_step_key=step.step_key,
        unlocked_step_position=None if detour or covered.script_id not in known else step.position,
        unlocked_step_label=step.label,
        unlocked_price_cents=0,
        is_detour_unlock=detour,
    ), facts)
    return replace(
        out, action=ACT_DELIVER_TIPPED_OFFER, reason="tip_covers_open_offer_delivered", step=step,
        fold_post_buy=fold_p1, intent=intent,
        details={"covered_offer_id": covered.offer_id, "covered_offer_msg_id": covered.msg_id},
    )


def _handle_inbound_burst(
    state: FanSnapshot, event: TurnEvent, facts: TurnFacts
) -> TransitionResult:
    plan = facts.active_plan
    jev_down = bool(event.jev_unavailable or event.jev_scores is None)
    stop = stop_intent(event.text, jev_scores=event.jev_scores, jev_unavailable=jev_down)
    cur, _ = normalize_turn_snapshot(
        state, plan, event.now,
        human_replied_since_hold=event.human_replied_since_hold,
        is_hard_stop_msg=stop is not None,
    )
    cur = drop_unavailable_offer(cur, plan, facts)
    # R2-B2: If a >4h session reset or an unavailable step detached a STILL-OPEN PPV pointer, keep
    # that offer's media blocked in `superseded_media` so we NEVER re-sell the exact same live PPV!
    if state.open_offer_id is not None and cur.open_offer_id is None:
        stale_mids: set[int] = set(facts.open_offer_media_ids)
        if not stale_mids:
            _old_plan, old_st = open_offer_step(state, plan, facts)
            if old_st is not None:
                stale_mids.update(int(m) for m in (old_st.locked_media_ids or old_st.media_ids))
        if stale_mids:
            facts = replace(facts, superseded_media=(facts.superseded_media | frozenset(stale_mids)))

    # Hold state stays silent until explicit operator resume OR a human stepped in
    # and replied in chat followed by a brand-new non-hard-stop message from the fan.
    # S-M1: If the fan disputes WHILE already held (e.g. during a P15 bonus hold, or
    # right after a human reply), upgrade `hold_reason` to `hard_stop_hold_human` and
    # refresh `hold_at` past the inbound timestamp so neither "Bonus sent" nor an
    # earlier human reply can ever un-hold a dispute!
    if cur.phase == PHASE_HOLD_HUMAN:
        if stop == "hard_stop":
            eff_hold_at = max(event.now, event.inbound_at) if event.inbound_at is not None else event.now
            ns = replace(
                clear_pending_reprice(cur),
                phase=PHASE_HOLD_HUMAN,
                hold_at=eff_hold_at,
                hold_reason="hard_stop_hold_human",
                last_in_id=event.inbound_msg_id or cur.last_in_id,
                last_in_at=event.inbound_at or event.now,
                last_out_was_pitch=False,
            )
            return TransitionResult(
                ACT_HOLD_HUMAN,
                ns,
                "hard_stop_during_hold_human",
                clear_fields=_PENDING_REPRICE_CLEAR_FIELDS,
                intent="hard_stop",
            )
        ns = replace(
            cur,
            last_in_id=event.inbound_msg_id or cur.last_in_id,
            last_in_at=event.inbound_at or event.now,
        )
        return TransitionResult(ACT_NOOP, ns, "hold_human_active", intent="hold")

    # P1 folding: if a free post-buy reaction was pending, consume it into THIS reply
    saved_p1_id = cur.pending_post_buy_offer_id
    saved_p1_lbl = cur.pending_post_buy_step_label
    fold_p1 = saved_p1_id is not None
    if fold_p1:
        cur = replace(cur, pending_post_buy_offer_id=None, pending_post_buy_step_label=None)

    cur = replace(
        cur,
        last_in_id=event.inbound_msg_id or cur.last_in_id,
        last_in_at=event.inbound_at or event.now,
        last_event_at=event.now,
    )
    if stop == "plain_stop" and not event.tip_covered_after_words:
        cur = replace(cur, hold_reason=STOP_QUIET)
    elif is_quiet_after_stop(cur):
        cur = replace(cur, hold_reason=None)

    # Calibrated Jev classification (+ emergency-only regex during Jev outage)
    has_open = cur.open_offer_id is not None
    open_price_c = int(cur.open_offer_price_cents or 0) if has_open else 0
    intent, budget_c, budget_phrase, counter_c, counter_phrase, has_explicit_haggle = classify_from_jev(
        event.text,
        jev_scores=event.jev_scores,
        jev_unavailable=jev_down,
        open_offer=has_open,
        after_pitch=bool(cur.last_out_was_pitch or cur.pending_reprice_step_key),
        open_offer_price_cents=open_price_c,
        jev_not_her=event.jev_not_her,
    )

    if intent in ("soft_pass", "plain_stop", "hard_stop", "minor_in_scenario"):
        cur = replace(cur, qualify_asks=0, qualify_step=None)

    # Record newly stated TOTAL remaining budget (session TTL = session_reset_hours,
    # NEVER persisting budgets below `price_min_cents`!). Per-offer `counter_c` is
    # NEVER persisted as a total budget.
    if budget_c is not None and budget_c >= max(100, int(facts.price_min_cents or 300)):
        ttl_hours = float(plan.session_reset_hours) if plan else 4.0
        cur = replace(
            cur,
            budget_cents=budget_c,
            budget_until=event.now + timedelta(hours=ttl_hours),
            budget_spent_since_cents=0,
        )

    # 1) Dispute / chargeback / refund demand → permanent hold until human intervention / resume
    if intent == "hard_stop":
        ns = replace(
            clear_pending_reprice(cur),
            phase=PHASE_HOLD_HUMAN,
            hold_at=event.now,
            hold_reason="hard_stop_hold_human",
            last_out_was_pitch=False,
        )
        return TransitionResult(
            action=ACT_HOLD_HUMAN,
            next_state=ns,
            reason="hard_stop_hold_human",
            clear_fields=_PENDING_REPRICE_CLEAR_FIELDS,
            intent=intent,
        )
    if intent == "plain_stop" and event.tip_covered_after_words:
        intent = "continue_chat"
    if intent == "plain_stop":
        return TransitionResult(
            action=ACT_STOP_JOKE,
            next_state=replace(
                cur, pending_post_buy_offer_id=saved_p1_id, pending_post_buy_step_label=saved_p1_lbl,
                last_out_was_pitch=False, exit_sent=False,
            ),
            reason="plain_stop_joke",
            intent=intent,
        )

    tip = event.tip
    covered = tip.covered if tip is not None else None
    bare_tip = tip is not None and bool(tip.rows) and not event.text

    def _or_silent(out: TransitionResult) -> TransitionResult:
        """`tip_reward` has answered a bare tip already, so only an offer may still follow it."""
        if (
            not (bare_tip and tip.rewarded) or event.unanswered_pic_id is not None
            or out.action == ACT_BOT_DARE
            or (out.action not in (ACT_CHAT_WARM, ACT_QUALIFY_CHAT) and not has_open)
        ):
            return out
        return TransitionResult(
            action=ACT_NOOP,
            next_state=replace(
                cur, pending_post_buy_offer_id=saved_p1_id, pending_post_buy_step_label=saved_p1_lbl,
            ),
            reason="tip_reward_answered_noop",
            intent=intent,
        )

    # A tip without words says nothing that could lift the block.
    if bare_tip and tip.after_minor_block:
        intent = "minor_in_scenario"
    if intent == "minor_in_scenario":
        ns = replace(
            cur,
            pending_post_buy_offer_id=saved_p1_id,
            pending_post_buy_step_label=saved_p1_lbl,
            last_out_was_pitch=False,
            exit_sent=False,
        )
        return TransitionResult(
            action=ACT_MINOR_DEFLECT,
            next_state=ns,
            reason="minor_in_scenario_deflect",
            fold_post_buy=False,
            intent=intent,
        )

    # Jev outage fail-safe: NEVER blind-discount or blind-detour while Jev is down!
    # Every non-hard-stop outage turn falls back to photo reaction or warm chat
    # (even if `exit_sent` was True!).
    if jev_down:
        if event.unanswered_pic_id is not None:
            return TransitionResult(
                action=ACT_REACT_PIC,
                next_state=replace(cur, last_out_was_pitch=False, exit_sent=False),
                reason="jev_unavailable_react_pic_no_score",
                fold_post_buy=fold_p1,
                intent="continue_chat",
            )
        thanks_only = bool(covered and not covered.owed)
        return TransitionResult(
            action=ACT_CHAT_WARM,
            next_state=replace(cur, last_out_was_pitch=False, exit_sent=False),
            step=open_offer_step(cur, plan, facts)[1] if has_open and plan is not None and not thanks_only else None,
            reason="tip_covers_open_offer_thanks_only" if thanks_only else "jev_unavailable_warm_chat",
            fold_post_buy=fold_p1,
            intent="continue_chat",
        )

    # Every turn that leaves the PPV unpaid counts, but a question about it.
    stalled_step: StepSpec | None = None
    if has_open and facts.bailout_enabled and plan is not None and intent != "content_question":
        open_plan, open_step = open_offer_step(cur, plan, facts)
        if open_plan is plan and open_step is not None and not open_step.is_game_entry:
            stalled_step = open_step
            cur = replace(
                cur,
                stall_count=1 + (cur.stall_count if cur.stall_offer_id == cur.open_offer_id else 0),
                stall_offer_id=cur.open_offer_id,
            )
    bailout_ready = bool(
        stalled_step is not None
        and cur.stall_count >= facts.bailout_after_stalls
        and facts.open_offer_offered_at is not None
        and event.now - facts.open_offer_offered_at >= timedelta(seconds=BAILOUT_MIN_OFFER_AGE_S)
    )

    def _bailout() -> TransitionResult | None:
        if stalled_step is None or plan is None or event.unanswered_pic_id is not None:
            return None
        caps = [c for c in (counter_c, budget_c) if c]
        return _try_bailout(
            cur, event, facts, plan, stalled_step,
            unpaid_price_cents=int(cur.open_offer_price_cents or stalled_step.price_cents), reason="bailout_next_act",
            intent=intent, fold_p1=fold_p1, turn_cap_cents=min(caps, default=None),
        )

    pic_rateable = bool(
        event.unanswered_pic_id is not None
        and facts.vision_enabled and event.unanswered_pic_rateable and event.unanswered_pic_desc
    )

    # 2) Bot accusation → one brush-off; the dare waits for his next message. A photo of him
    # in the same message is rated instead: the rating is the answer.
    if intent == "bot_accusation":
        strikes = cur.bot_strikes + 1
        ns = replace(
            cur, bot_strikes=strikes, last_out_was_pitch=False, exit_sent=False,
            bot_accused_in_id=None if pic_rateable else event.inbound_msg_id,
        )
        return TransitionResult(
            action=ACT_RATE_PIC if pic_rateable else ACT_BOT_BRUSH_OFF,
            next_state=ns,
            reason="image_closer_rate_pic" if pic_rateable else f"bot_accusation_strike_{min(strikes, 2)}",
            fold_post_buy=fold_p1,
            intent=intent,
        )

    # 3) P4 single-exit farewell & closing-pleasantry latch (Jev `ending_convo` catches closing pleasantries)
    if cur.exit_sent:
        if intent == "farewell":
            return TransitionResult(
                action=ACT_NOOP,
                next_state=cur,
                reason="farewell_already_sent_noop",
                intent="farewell",
            )
        cur = replace(cur, exit_sent=False)

    if intent == "farewell":
        ns = replace(
            clear_pending_reprice(cur),
            exit_sent=True,
            last_out_was_pitch=False,
        )
        return TransitionResult(
            action=ACT_SEND_FAREWELL_ONCE,
            next_state=ns,
            reason="farewell_single_exit",
            fold_post_buy=fold_p1,
            clear_fields=_PENDING_REPRICE_CLEAR_FIELDS,
            intent=intent,
        )

    # Extract calibrated heat / positive_after_buy from the same Jev scores
    T = _sjev.CALIBRATED_THRESHOLDS
    heat_high = bool(
        event.jev_scores and float(event.jev_scores.get("heat") or 0.0) >= T["heat"]
    )
    pos_after_buy_high = bool(
        event.jev_scores
        and float(event.jev_scores.get("positive_after_buy") or 0.0) >= T["positive_after_buy"]
    )

    pic_scored = facts.vision_enabled and (pic_rateable or event.unanswered_pic_scorable)
    dare_open = facts.dare_armed and facts.vision_enabled and event.unanswered_pic_id is None
    # Her dare, and the score she promised for his photo, come before a new offer. What he has paid for does not wait.
    bot_step = (intent == "continue_chat" and dare_open) or (
        tip is not None and tip.dared_lately and event.unanswered_pic_id is not None and pic_scored
    )
    tip_opens_offer = (
        tip is not None and not has_open and not bot_step
        and intent == "continue_chat" and tip.opens_offer(bare=bare_tip)
    )
    delivers = (
        covered is not None and covered.step is not None
        and not tip.custom and not tip.after_minor_block and intent != "soft_pass"
    )
    # 4) Unanswered fan photo: if fan ALSO explicitly accepted an offer ("yes send it" + pic) or
    # talks money or asks about the offer, fold the photo reaction into that answer!
    fold_pic_details: dict[str, Any] | None = None
    if event.unanswered_pic_id is not None:
        if intent in ("accept_offer", "budget_objection", "content_question") or (
            intent == "renewed_interest" and cur.last_out_was_pitch
        ) or tip_opens_offer or delivers:
            fold_pic_details = {"fold_pic_reaction": True, "pic_rateable": pic_rateable}
            if delivers and tip.dared_lately and pic_scored:
                fold_pic_details["pic_scored"] = True
        else:
            if pic_rateable:
                return TransitionResult(
                    action=ACT_RATE_PIC,
                    next_state=replace(cur, last_out_was_pitch=False),
                    reason="image_closer_rate_pic",
                    fold_post_buy=fold_p1,
                    intent=intent,
                )
            return TransitionResult(
                action=ACT_REACT_PIC,
                next_state=replace(cur, last_out_was_pitch=False),
                reason="image_closer_react_pic" if event.unanswered_pic_scorable else "image_closer_react_pic_no_score",
                fold_post_buy=fold_p1,
                intent=intent,
                details={"pic_scored": True} if event.unanswered_pic_scorable else None,
            )

    def _dare_wins(out: TransitionResult) -> bool:
        if not (facts.dare_armed and facts.vision_enabled) or intent != "continue_chat" or event.unanswered_pic_id is not None:
            return False
        if out.closed_fallback_unpriced:    # the engine still has other vault clips to try
            return False
        buying = heat_high or (cur.phase == PHASE_POST_BUY and pos_after_buy_high)
        return out.action in (ACT_CHAT_WARM, ACT_QUALIFY_CHAT) or (out.action == ACT_SEND_FREE_TEASER and not buying)

    def _dare(out: TransitionResult) -> TransitionResult:
        ns = replace(
            out.next_state, bot_accused_in_id=None, last_out_was_pitch=False,
            qualify_asks=cur.qualify_asks, qualify_step=cur.qualify_step)
        if out.action == ACT_SEND_FREE_TEASER and out.step is not None:    # it stays unsent
            ns = replace(
                ns,
                step_position=ns.step_position if out.advance_progress_to is None else out.step.position,
                completed_step_keys=tuple(k for k in ns.completed_step_keys if k != out.step.step_key),
            )
        return replace(
            out, action=ACT_BOT_DARE, next_state=ns, reason="bot_dare_callback", step=None,
            advance_progress_script_id=None, advance_progress_to=None,
        )

    if delivers:
        out = _deliver_tipped_offer(cur, event, facts, covered, intent=intent, fold_p1=fold_p1)
        return replace(out, details={**out.details, **(fold_pic_details or {})})
    if tip is not None and (tip.custom or covered is not None) and intent != "soft_pass":
        out = TransitionResult(
            action=ACT_CHAT_WARM,
            next_state=replace(cur, last_out_was_pitch=False),
            reason="tip_custom_owed_thanks_only" if tip.custom else "tip_covers_open_offer_thanks_only",
            fold_post_buy=fold_p1,
            intent=intent,
            details=fold_pic_details,
        )
        return _or_silent(_dare(out) if _dare_wins(out) else out)

    # 5) Open offer vs no open offer
    if has_open:
        out = _handle_open_offer_turn(
            cur, event, facts, plan,
            intent=intent, fold_p1=fold_p1,
            budget_phrase=(budget_phrase or counter_phrase),
            current_turn_budget_c=budget_c,
            counter_offer_c=counter_c,
            has_explicit_haggle=has_explicit_haggle,
            heat_high=heat_high,
            fold_pic_details=fold_pic_details,
        )
        if _dare_wins(out):
            return _dare(out)
        wants_else = intent == "renewed_interest" and _wants_different_item(event)
        if out.action in (ACT_REMIND_OPEN_OFFER, ACT_CHAT_WARM) and (
            wants_else or (bailout_ready and intent != "soft_pass")
        ):
            out = _bailout() or out
    else:
        out = _handle_no_open_offer_turn(
            cur, event, facts, plan,
            intent=intent, fold_p1=fold_p1,
            budget_phrase=(budget_phrase or counter_phrase),
            current_turn_budget_c=budget_c,
            counter_offer_c=counter_c,
            heat_high=heat_high or tip_opens_offer,
            positive_after_buy_high=pos_after_buy_high,
            only_ask=dare_open or facts.tip_debt,
            fold_pic_details=fold_pic_details,
        )
        if _dare_wins(out):
            return _dare(out)
    if (
        facts.unresolved_priced_in_flight
        and out.action in PRICED_ACTIONS
        and out.price_cents > 0
    ):
        out = TransitionResult(
            action=ACT_CHAT_WARM,
            next_state=replace(cur, last_out_was_pitch=False),
            reason="unresolved_priced_send_warm_chat",
            fold_post_buy=fold_p1,
            clear_fields=out.clear_fields,
            intent=intent,
        )
    if out.action == ACT_OFFER_SMALLER_ALTERNATIVE:
        out = replace(out, details={**(out.details or {}), "cheaper": out.price_cents < open_price_c if has_open else None})
    return _or_silent(out)


# Plain chat although he may have asked for the offer: the writer keeps its facts.
UNREAD_WISH_REASONS = frozenset({"jev_unavailable_warm_chat", "unresolved_priced_send_warm_chat"})


def writer_offer_facts(before: FanSnapshot, tr: TransitionResult, *, tip_covered: bool = False) -> dict[str, bool]:
    """What the writer has to know about the offer that is open or going out."""
    sells = tr.action in PRICED_ACTIONS and tr.price_cents > 0
    cheaper = (tr.details or {}).get("cheaper")
    quiet = (
        not sells and tr.action not in (ACT_REMIND_OPEN_OFFER, ACT_ANSWER_OFFER_QUESTION, ACT_POST_PPV_HYPE)
        and not tip_covered
        and (reminders_spent(tr.next_state)
             or (tr.action == ACT_CHAT_WARM and tr.next_state.open_offer_id is not None
                 and tr.reason not in UNREAD_WISH_REASONS))
    )
    return {
        "other_item": tr.action == ACT_OFFER_SMALLER_ALTERNATIVE and not cheaper,
        "replaces_offer": tr.action == ACT_OFFER_SMALLER_ALTERNATIVE and cheaper is not None,
        "offer_locked": sells or (before.open_offer_id is not None and not tip_covered),
        "offer_quiet": quiet,
        "price_talk": quiet and tr.intent == "budget_objection",
    }


# ── Public pure entrypoint ───────────────────────────────────────────────────


def transition(
    state: FanSnapshot,
    event: TurnEvent,
    facts: TurnFacts,
) -> TransitionResult:
    """Pure deterministic state transition for `script_chatter`."""
    if event.kind == EV_UNLOCK_VERIFIED:
        return _handle_unlock(state, event, facts)
    if event.kind not in (EV_INBOUND_BURST, EV_P15_BONUS_TIMER) and is_quiet_after_stop(state):
        return TransitionResult(ACT_NOOP, state, "quiet_after_stop")
    if event.kind == EV_P1_TIMER:
        return _handle_p1_timer(state, event)
    if event.kind == EV_P15_BONUS_TIMER:
        return _handle_p15_bonus_timer(state, event)
    if event.kind == EV_P15_INVITE_TIMER:
        return _handle_p15_invite_timer(state, event, facts)
    if event.kind == EV_POST_PPV_HYPE_TIMER:
        return _handle_hype_timer(state, event)
    if event.kind == EV_INBOUND_BURST:
        return _handle_inbound_burst(state, event, facts)
    return TransitionResult(ACT_NOOP, state, f"unknown_event:{event.kind}")
