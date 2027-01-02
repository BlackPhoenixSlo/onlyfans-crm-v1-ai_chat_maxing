"""Why an automation did what it did, as sentences for the account owner.

The one place which turns a code of an engine into words. Both engines may add codes at any
time, so an unknown one is shown as it is.
"""
from __future__ import annotations

import re
from typing import Any

RUN_PROBLEM = "Something went wrong while the answer was being made. Please try again."
LEAKED = (
    "The automation tried to reach something outside this test chat. "
    "That was blocked, and nothing was sent to OnlyFans."
)
_DROPPED = "The chat changed while the answer was being written, so that answer was dropped."
_LATER = "The answer comes a little later. Skip time to see it."
_BUSY_WITH_LAST = "The automation is still busy with the last message. Skip time to continue."
_BAD_DRAFT = "The written answer was not good enough to send, so it was held back. Try another message."
REASONS = {
    "rhythm_asleep": "It is night for the creator, so the answer comes later. Skip time to see it.",
    "rhythm_away": "The creator is away for a while, so the answer comes later. Skip time to see it.",
    "rhythm_stepout": "The creator stepped out for a moment, so the answer comes later. Skip time to see it.",
    "paused": "Answers to this fan are paused for now. Skip time to continue.",
    "muted_creator": "This fan is muted, so nobody answers.",
    "spend_gate": "This fan has spent so much that a person should answer, not the automation.",
    "cap_stopped": "The daily budget for test chats is used up, so no answer was written. "
                   "It starts fresh at midnight UTC. Skipping time here does not change that.",
    "hard_stop": "The automation stopped this chat because of what the fan wrote.",
    "hard_stop_hold_human": "The automation stopped this chat because of what the fan wrote. "
                            "A person has to take over from here.",
    "tip_covers_open_offer_delivered": "The fan tipped at least the price of the open offer, so he got its media "
                                       "for free and the locked message is taken back.",
    "tip_covers_open_offer_thanks_only": "The fan tipped at least the price of the open offer. It thanked him, "
                                         "sent nothing with this answer and will not offer that again.",
    "tip_custom_owed_thanks_only": "The fan waits for a custom order, or this tip pays for one, "
                                   "so it thanked the fan and offered nothing.",
    "tip_reward_answered_noop": "The tip already got its free gift, so there was nothing more to send.",
    "tip_reward_no_second_gift": "The tip already got its free gift, so it only answered the fan.",
    "hold_human_active": "This chat is waiting for a person, so the automation does not answer.",
    "letdown_stop": "The automation stopped because the fan sounded let down.",
    "spend_regret": "The automation stopped because the fan sounded sorry about spending money.",
    "no_candidates": "There was nothing to answer right now.",
    "no_send": "The automation ran, but had nothing to send this time.",
    "dispatch_skipped": "The automation did not start for this message.",
    "skipped_not_payer": "AI Chatter is set to answer only fans who already bought something, "
                         "and this test fan has not.",
    "skipped_muted_creator": "This fan is muted, so nobody answers.",
    "skipped_cadence": "The automation already sent enough answers in a row, so it waits. "
                       "Skip time to continue.",
    "quota_held": "This fan already got all the answers allowed for now. Skip time to continue.",
    "skipped_cooldown": _BUSY_WITH_LAST,
    "skipped_locked": _BUSY_WITH_LAST,
    "requeued": _LATER,
    "rhythm_deferred": _LATER,
    "rhythm_waiting": _LATER,
    "blocked": "The written answer did not pass a check before sending, so it was held back. "
               "Try another message.",
    "blocked_banned": _BAD_DRAFT,
    "dropped_empty": _BAD_DRAFT,
    "unbacked_stripped": _BAD_DRAFT,
    "thread_moved": _DROPPED,
    "stale_drop": _DROPPED,
    "skipped_not_turn": "There is no new message from the fan to answer right now.",
    "p1_already_consumed_or_stale": "The chat moved on, so the planned follow-up was not needed.",
    "reaction_later": "The message is unlocked. The reaction comes a little later. Skip time to see it.",
    "reply_owner_script": "Script Chatter answers in this test chat right now, so AI Chatter did not "
                          "start. Choose AI Chatter as the one who answers, then run it again.",
    "reply_owner_legacy": "AI Chatter answers in this test chat right now, so Script Chatter did not "
                          "start. Choose Script Chatter as the one who answers, then run it again.",
    "not_allowlisted": "This automation is not available in the test yet, so it did not run.",
    "not_recorded": "This message was sent, but there is no record of why.",
    "llm_error": "The AI model did not respond, so no answer was written. Please try again.",
    "run_error": RUN_PROBLEM,
    # What an AI Chatter run did. It stores no reason of its own.
    "reply": "It answered the fan.",
    "offer": "It offered paid content to the fan.",
    "unlock": "It reacted to the payment.",
    "nudge": "It reminded the fan of the open offer.",
    "post_buy": "It followed up after the purchase.",
    "aftercare": "It sent a warm message some time after the purchase.",
    # Script Chatter.
    "send_step_offer": "It offered the next part of the script.",
    "send_free_teaser_step": "The script has a free teaser at this point.",
    "qualify_before_offer": "It got to know the fan first, before offering anything.",
    "step_unsellable": "The next part of the script could not be offered at an allowed price, "
                       "so it kept chatting.",
    "budget_or_ratio_fit_alternative": "Another part of the script fits the price better right now.",
    "closed_vault_fallback": "Every part of the script was already offered, "
                             "so it offered something else from the vault.",
    "script_exhausted_chat_warm": "Every part of the script was already offered, so it kept chatting.",
    "no_active_script_chat_warm": "No script is active, so it kept chatting.",
    "temporarily_blocked_chat_warm": "The next part of the script cannot be offered right now, "
                                     "so it kept chatting.",
    "pivot_temporarily_blocked_chat_warm": "The next script cannot be offered right now, "
                                           "so it kept chatting.",
    "soft_pass_warm_chat": "The fan did not want to buy right now, so it kept chatting.",
    "soft_pass_cleared_pending_reprice": "The fan did not want to buy right now, "
                                         "so the planned cheaper offer was dropped.",
    "open_offer_question": "The fan asked about the open offer.",
    "budget_covers_open_offer_no_discount": "The fan can already afford the open offer, "
                                            "so there was no discount.",
    "p9_unsend_reprice_same_set": "The fan found the price too high, so the offer was taken back "
                                  "and sent again for less.",
    "p9_smaller_alternative": "The fan found the price too high, so it offered something cheaper.",
    "p9_floor_hold_open_offer": "The price cannot go any lower, so the open offer stays as it is.",
    "p9_budget_below_floor_chat_warm": "The fan wants to pay less than the lowest allowed price, "
                                       "so it kept chatting.",
    "p9_hesitation_warm_hold_no_discount": "The fan did not want to buy right now. "
                                           "The offer stays open at the same price.",
    "open_offer_something_else_pivot": "The fan asked for something else, so it offered another part.",
    "remind_open_offer": "The fan is interested, so it pointed to the open offer.",
    "soft_gatekeep_unpaid_open_offer": "The fan wants more while an offer is still unpaid, "
                                       "so it pointed to that offer.",
    "open_offer_reminders_spent_chat_warm": "It already pointed to the open offer twice, so it kept chatting. "
                                            "The offer stays open.",
    "open_offer_chat_warm": "An offer is still open, so it kept chatting without a new one.",
    "resume_pending_reprice_replacement": "It sent the offer that was still due at the lower price.",
    "pending_detour_reprice_unavailable_chat_warm": "The cheaper offer is not available any more, "
                                                    "so it kept chatting.",
    "unresolved_priced_send_warm_chat": "An earlier offer is still being sent, so it kept chatting.",
    "stale_return_next_act": "The fan came back after a while, so it moved on to the next script.",
    "bailout_next_act": "The fan did not buy this part, so it moved on to the next script.",
    "unlock_settled_p1_armed": "The fan paid. A reaction comes a little later.",
    "unlock_settled_hold_preserved": "The fan paid. A person looks after this chat, "
                                     "so no automatic reaction follows.",
    "detour_unlock_rejoined_home_p1_armed": "The fan paid for the special request. "
                                            "A reaction comes a little later.",
    "detour_unlock_rejoined_home_hold": "The fan paid for the special request. A person looks after "
                                        "this chat, so no automatic reaction follows.",
    "p15_unlock_owed_bonus_replaces_p1": "The fan paid. The promised free bonus comes a little later.",
    "p15_deliver_free_bonus_video": "The fan paid for the mystery box, so the free bonus was due.",
    "p15_free_next_round_invite": "It invited the fan to another round of the game.",
    "p15_next_round_declined": "The fan did not want another round.",
    "p15_next_round_entry_offer": "The fan wants another round, so it offered one.",
    "p15_next_round_requires_consent": "It asks the fan first, before it offers another round.",
    "p15_no_bonus_stock_no_game": "There is no bonus left to give, so the game was not offered.",
    "p15_send_entry": "It offered the mystery box.",
    "p15_bonus_entry_mismatch": "This free bonus was already sent, so there was nothing left to do.",
    "p15_bonus_no_outstanding_debt": "No free bonus is due right now.",
    "p15_bonus_missing_media": "A free bonus is due, but there is no video left to give.",
    "p15_invite_skip_hold_human": "A person looks after this chat, so there was no invitation to another round.",
    "p15_invite_skip_open_offer": "An offer is still open, so there was no invitation to another round.",
    "p15_invite_stale_or_cancelled": "The chat moved on, so there was no invitation to another round.",
    "p15_invite_cancelled_reply_or_human": "The chat went on, so there was no invitation to another round.",
    "p15_invite_skipped_no_fresh_bonus_or_step": "There is no bonus left to give, "
                                                 "so there was no invitation to another round.",
    "post_ppv_hype_line": "An offer is still open, so it reminded the fan of it.",
    "hype_skip_hold_human": "A person looks after this chat, so there was no reminder of the offer.",
    **dict.fromkeys(
        ("hype_offer_not_open", "hype_offer_cancelled", "hype_offer_expired",
         "hype_offer_unsent", "hype_offer_missing", "hype_offer_superseded"),
        "The offer is not open any more, so there was no reminder of it."),
    **dict.fromkeys(
        ("hype_offer_paid", "hype_offer_unlocked", "hype_offer_delivered"), "The fan already paid, so there was no reminder of the offer."),
    "hype_offer_reversed": "The payment for the offer was taken back, so there was no reminder of it.",
    **dict.fromkeys(
        ("hype_cancelled_fan_replied", "hype_cancelled_human_replied", "hype_cancelled_other_send"),
        "The chat went on, so there was no reminder of the offer."),
    "hype_fan_paused": "Answers to this fan are paused for now, so there was no reminder of the offer.",
    "hype_offer_too_old": "The offer has been open for too long, so there was no reminder of it.",
    "p1_skip_hold_human": "A person looks after this chat, so there was no automatic reaction to the purchase.",
    "p1_cancelled_human_replied": "A person already answered, so there was no automatic reaction to the purchase.",
    "p1_deferred_to_fan_reply": "The fan wrote again after paying, so the answer to that message replaces the reaction.",
    "p1_post_buy_free_reaction": "It reacted to the purchase.",
    "p1_payment_no_longer_valid": "The payment is not valid any more, so there was no reaction to it.",
    "p14_resolution_failed_warm_chat": "It could not check the vault for what the fan asked for, "
                                       "so it kept chatting.",
    "p14_clarify": "It asked what exactly the fan wants to see.",
    "p14_clarify_already_asked": "It already asked what exactly the fan wants to see, "
                                 "so it kept chatting.",
    "p14_detour_offer": "The fan asked for something specific, and the vault has it.",
    "jev_unavailable_warm_chat": "The check of the fan's message did not work, so it only kept chatting.",
    "jev_unavailable_react_pic_no_score": "The check of the fan's message did not work, "
                                          "so it only reacted to the picture.",
    "minor_in_scenario_deflect": "The fan's message touched a topic that is not allowed, "
                                 "so it changed the subject.",
    "outbound_minor_scenario_deflect": "The written answer touched a topic that is not allowed, "
                                       "so a neutral message was sent instead.",
    "outbound_deflection": "The planned message could not be used, "
                           "so a neutral message was sent instead.",
    "bot_accusation_strike_1": "The fan asked whether this is a bot, so it answered that.",
    "bot_accusation_strike_2": "The fan asked again whether this is a bot, so it answered that.",
    "bot_dare_callback": "The fan asked before whether this is a bot, so it dared him to send a picture.",
    "farewell_single_exit": "The fan keeps saying this is a bot, so it said goodbye once.",
    "farewell_already_sent_noop": "It already said goodbye to this fan, so it does not answer any more.",
    "image_closer_rate_pic": "The fan sent a picture, so it rated it.",
    "image_closer_react_pic": "The fan sent a picture which is not of him, so it gave it a friendly score.",
    "image_closer_react_pic_no_score": "The fan sent a picture, so it reacted to it without a score.",
    "hard_stop_during_hold_human": "The fan disputes a payment or makes a threat, "
                                   "so a person has to take over from here.",
    "plain_stop_joke": "The fan asked to stop, so it joked back and starts nothing until he writes, tips or unlocks.",
    "quiet_after_stop": "The fan asked to stop, so nothing goes out until he writes, tips or unlocks.",
}
PENDING_LABELS = {
    "reply": "Answer to the fan",
    "rhythm_resume": "Answer after a break",
    "nudge": "Reminder to the fan",
    "reconcile": "Payment check",
}
_EVENT_LABELS = {
    "inbound": "Message from the fan", "inbound_burst": "Message from the fan",
    "unlock_verified": "Payment", "p1_timer": "Reaction to a purchase",
    "p15_bonus_timer": "Promised free bonus", "p15_invite_timer": "Invitation to another round",
    "post_ppv_hype_timer": "Reminder of an open offer", "nudge": "Reminder to the fan",
    "post_buy": "Follow-up after a purchase", "aftercare": "Message some time after a purchase",
}
_DETAILS = {
    "manifest": "the price set in the script", "budget": "the budget the fan named",
    "account_cap": "the highest price set for this account", "price_max": "the highest allowed price",
    "extra_max": "less than the offer before", "ratio_cap": "close to the last price the fan paid",
    "floor_over_budget": "the lowest allowed price", "below_floor": "below the lowest allowed price",
    "min_above_manifest": "the lowest price is above the normal price",
    "unauthorized_price": "the text named a price which was not allowed",
    "newer_inbound": "the fan wrote again", "human_takeover": "a person answered",
    "already_answered": "somebody already answered", "jev_outbound": "check of the written text",
    "plays_minor_scenario": "a topic that is not allowed",
    "false_runtime_or_count": "a wrong video length or number of items",
    "states_other_price": "a price which does not fit the offer",
    "empty": "the text was empty", "banned_word": "the text had a banned word",
    "rating_without_score": "the picture got no score", "rating_flat_ten": "the picture got a full 10",
    "rating_reads_photo_notes": "the text repeated the description of the picture",
    "offplatform": "the text pointed outside the platform", "ai_refusal": "the AI model refused",
    "used_up_exact": "the text repeated an earlier message",
    "used_up_opener": "the text began like an earlier message",
    "alt_account_coaching": "the text spoke about a second account",
    "hype_line_too_long": "the reminder was too long", "invalid_caption_slot": "an unknown kind of caption",
    "prompt_injection": "the text held instructions for an AI model",
    "raw_html": "the text held code", "raw_json": "the text held code",
    "role_prefix": "the text began with a speaker label",
}
_ACTIONS = {
    "noop": "Nothing to send", "chat_warm": "Friendly chat", "qualify_chat": "Getting to know the fan",
    "send_free_teaser": "Free teaser", "deliver_tipped_offer": "What the fan tipped for",
    "send_step_offer": "Offer of the next part of the script",
    "answer_offer_question": "Answer about the open offer", "remind_open_offer": "Reminder of the open offer",
    "offer_smaller_alternative": "Another offer", "reprice_same_set": "The same offer for less",
    "send_detour_offer": "Offer of what the fan asked for", "detour_clarify": "Question about what the fan wants",
    "send_p15_entry": "Offer of the mystery box", "p15_deliver_bonus": "Promised free bonus",
    "p15_next_round_invite": "Invitation to another round", "p1_post_buy_reaction": "Reaction to a purchase",
    "post_ppv_hype": "Reminder of an open offer", "send_farewell_once": "Goodbye to the fan",
    "hold_human": "Waiting for a person", "rate_pic": "Rating of the fan's picture",
    "react_pic": "Reaction to the fan's picture", "bot_brush_off": "Answer to being called a bot",
    "bot_dare": "Dare to send a picture", "minor_deflect": "Change of subject",
    "stop_joke": "Joke after the fan asked to stop",
    # What an AI Chatter run did.
    "reply": "Answer to the fan", "offer": "Paid offer", "unlock": "Reaction to a payment",
    "nudge": "Reminder to the fan", "post_buy": "Follow-up after a purchase",
    "aftercare": "Message some time after a purchase",
}
_OFFER_DROPPED = {
    "gate_blocked": "An offer was left out, because it is not the right moment to sell.",
    "customs_owed": "An offer was left out, because this fan still waits for a custom order.",
    "spend_capped": "An offer was left out, because this fan reached the spending limit.",
}


_CODE = re.compile(r"[a-z0-9_]+(:[A-Za-z0-9_]*)*")
_UNCLEAR = "no_send"
_ENGINE_PREFIX = re.compile(r"(?<![A-Za-z0-9])(?:jev|p\d+)_")


def clean(raw: str) -> str:
    """The code to show for a value an engine stored: without names of exceptions, and the
    general one in place of free text."""
    if not _CODE.fullmatch(raw):
        return _UNCLEAR
    return ":".join(part for part in raw.split(":") if part and part == part.lower())


def words(code: str) -> str:
    return _ENGINE_PREFIX.sub("", code).replace("_", " ").replace(":", ", ")


def _detail(code: str) -> str:
    return ", ".join(_DETAILS.get(part) or words(part) for part in code.split(":"))


def describe(code: str) -> str:
    """Never drops a part it does not know."""
    head, _, tail = code.partition(":")
    sentence = REASONS.get(code)
    if sentence is None and head in REASONS and tail:
        sentence = f"{REASONS[head]} Detail: {_detail(tail)}."
    return sentence or words(code)


def describe_action(code: str) -> str:
    return _ACTIONS.get(code) or words(code)


def describe_rule(code: str | None) -> str | None:
    return _detail(code) if code else None


def is_crash(code: str) -> bool:
    """Script Chatter ends such a run as `ok`; only the exception's name after the code tells."""
    return bool(_CODE.fullmatch(code)) and code != code.lower()


def describe_failure(code: str) -> str:
    shown = clean(code)
    if is_crash(code) or shown in ("run_error", _UNCLEAR):
        return RUN_PROBLEM
    return f"{RUN_PROBLEM} Detail: {describe(shown).removesuffix('.')}."


def describe_block(gate: str, *, sent: bool) -> str:
    what = "A check held back the first version" if sent else "A check held it back"
    return f"{what}. Detail: {_detail(gate)}."


def describe_leak(kind: str) -> str:
    return f"{LEAKED} Detail: {words(kind)}."


def describe_plan(subtype: str) -> str:
    return f"{pending_label(subtype)}, planned for later."


def describe_dropped_offer(gate: str | None) -> str | None:
    return _OFFER_DROPPED.get(gate or "")


def describe_covered_offer(details: dict[str, Any]) -> str | None:
    if not details.get("covered_offer_id"):
        return None
    tip = f"The tip of ${details['tip_cents'] / 100:.2f}" if "tip_cents" in details else "An earlier tip"
    return f"{tip} covers offer {details['covered_offer_id']} at ${details['covered_offer_cents'] / 100:.2f}."


def describe_prepared_line(why: str) -> str:
    if why == "llm_error":
        return "The AI model did not respond, so a prepared line was sent."
    sentence = "A prepared line was sent instead of a newly written one."
    return sentence if why == _UNCLEAR else f"{sentence} Detail: {_detail(why)}."


def event_label(event_type: str) -> str:
    return _EVENT_LABELS.get(event_type) or words(event_type)


def pending_label(subtype: str) -> str:
    event = "p1_timer" if subtype == "timer:p1_post_buy" else subtype.removeprefix("timer:")
    return (PENDING_LABELS.get(subtype) or _EVENT_LABELS.get(event) or _EVENT_LABELS.get(f"{event}_timer")
            or "Follow-up message")
