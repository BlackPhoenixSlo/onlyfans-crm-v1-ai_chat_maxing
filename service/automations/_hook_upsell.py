"""service/automations/_hook_upsell.py — "sell him the thing he is doing", pure parts.

Make It Right checks in 1-3 messages after a sale that everything went smoothly.
This is the selling twin of that idea: after he UNLOCKS a PPV, a few of his
messages later she reads the thread for a reason to sell him one more set — he
asks for something, he says he is off to shower or stuck in the car, or the
things he already bought were photos-only and the vault holds the video. If
there is one, the ordinary reply goes out unchanged and a priced pack follows it,
captioned in her voice.

Everything here is PURE (no DB, no I/O, no LLM) so it unit-tests without a
harness: the per-fan slot shape, the cadence windows, the bridge-line check and
the reasoning-effort pick. `ai_chatter` owns the gate (which turn may carry it),
`content_prompts.read_hook` owns the read, `pack_sender` owns the pack, and the
stamp happens on CONFIRMED send.

The cadence has NO random draw, unlike `_life_tip`. The operator's words are
"at his 5th, 6th and 7th reply after a purchase, check whether there is an
option to upsell him", so the BAND IS THE CHECK WINDOW: every one of his
messages inside it is read until one fires or the resolver refuses, and the
whole decision is explainable from the slot alone.

⚠️ This module is an ADD-ON. Nothing here changes how the post-buy rung, the HOT
ladder, the pack-on-ask lane, make_right or the life-tip behave; with
`hook_upsell_enabled` off none of it is reached at all.

Leaf module: imports nothing from ai_chatter or _common — the same rule as
`_life_tip.py` and `fan_state.py`, so a second engine can pick it up without the
8k-line import. `pack_claim` is the one exception and it is a leaf itself (re +
dataclasses): the bridge line is checked against the SAME ban the caption
composer drops lines by, and a second copy of that regex is a second answer.
"""
from __future__ import annotations

import re
from datetime import datetime

from .pack_claim import voice_line_ok

#: fans.custom_fields slot. Its value:
#:
#:     {"anchor": "<iso of the unlock this cycle counts from>",
#:      "sent": [{"w": 1, "n": 5, "msg": <offer_message_id>, "px": 2700}, ...],
#:      "spent": [1],                 # windows closed by a resolver refusal
#:      "checked_mid": <the last inbound message id the read ran on>,
#:      "chain": {"theme": "me in the shower", "step": 2}}
#:
#: `chain` is what he last bought from this lane, only with `hook_upsell_theme_chain`;
#: a `sent` entry then carries its own `theme` and `step` too.
#:
#: `sent` holds at most one entry per window. A new unlock replaces the whole slot —
#: see `cycle`.
KEY = "_hook_upsell"

# The windows, in HIS messages since the unlock, inclusive on both ends.
#: W0 — asks ONLY, and only when `hook_upsell_early_ask` is on. Off by default:
#: an ask this soon after a buy belongs to the ordinary ask lane and its caps.
#: `hook_upsell_early_any` opens the same window for any reason from `ANY_FROM` on.
EARLY = (1, 4)
ANY_FROM = 2
ANY_SLACK_S = 120
#: W1 — the operator's "his 5th, 6th and 7th reply after a purchase".
FIRST = (5, 7)
#: W2 — "check again after another 5-7, or at 14-20 from the start". From the
#: SAME anchor, so a fan who went quiet does not get a second box in a minute.
SECOND = (14, 20)
#: W3, W4, … — W2 again every 13 of his messages (27-33, 40-46, …) for as long as he
#: keeps chatting inside MAX_AGE_DAYS (owner, 2026-12-27: no stop after W2).
REPEAT_EVERY = 13


def counts_toward_fan_cap(w: int) -> bool:
    """W0-W2 are extra offers outside his per-fan daily ask cap (R2-a). The repeating
    windows are not: every ask and hook box he got today counts, so a chatty buyer
    stays bounded by MAX_ASKS_PER_FAN_PER_DAY."""
    return w >= 3

#: Sets in one theme (`hook_upsell_theme_chain`). The purchase that starts the hook is
#: step 1, so the lane itself sells steps 2 and 3.
CHAIN_STEPS = 3

#: An unlock older than this opens no cycle. A man whose last purchase was three
#: weeks ago is not "just after a buy" by any reading of the operator's ask.
MAX_AGE_DAYS = 14
#: Thread lines the read sees — `content_prompts.read_contract`'s own number.
N_MSGS = 20

#: The config vocabulary for `hook_upsell_effort`. "auto" is the shipped value
#: and means the one-step-up rule in `effort_for`.
EFFORT_PICKS = ("auto", "low", "medium", "high", "max")

# 🚨 ON TOP OF `pack_claim._VOICE_BAN`, not instead of it. That ban stops a voice
# line carrying a digit, a price, "pics", "photos", "videos" or "set" — but
# "clip" and "vid" both PASS it, and this lane's bridge sits directly above a
# claim that has already counted the media ("3 pics + 1 vid of me in the
# shower"). A bridge saying "sending u a lil clip" is a second, unbacked count
# under the contract, so the two media words the shared ban misses are banned
# here.
BRIDGE_BAN = re.compile(r"\b(clips?|vids?)\b", re.I)


def _parse(raw) -> datetime | None:
    """An iso stamp out of the slot; None when absent or corrupt."""
    if not raw:
        return None
    try:
        return datetime.fromisoformat(str(raw))
    except (TypeError, ValueError):
        return None


def cycle(state: dict | None, paid_at: datetime | None, *, slack_s: int = 0,
          won: dict | None = None, buy: int | None = None) -> dict:
    """The slot for the CURRENT purchase — the caller's state, or a fresh one.

    A new unlock starts a new cycle: one send per window means the budget is
    counted from the anchor, so the old `sent`/`spent`/`checked_mid` must not
    survive it. No anchor at all (he has never unlocked anything) is `{}`, and
    `due` refuses on that.

    Compared at SECOND precision. The anchor we write and the
    `coalesce(purchased_at, created_at)` we read back are formatted by the same
    process, but a microsecond of drift between them would restart the cycle on
    every tick — which is the whole budget silently turning itself off.

    `slack_s`: the ledger later corrects `purchased_at` by the detection lag, and
    that shift is the same purchase.

    `won` is the themed `sent` entry he has unlocked: it carries its theme into the
    next cycle and never decides whether there is one.

    `buy`: the message he unlocked. When both sides have one it alone says whether
    this is the same purchase; the clock decides only when one is missing.
    """
    if paid_at is None:
        return {}
    had = (state or {}).get("buy")
    if had is not None and buy is not None:
        if int(had) == int(buy):
            return dict(state or {})
        return _fresh(paid_at, won, buy)
    have = _parse((state or {}).get("anchor"))
    if have is not None and have.replace(microsecond=0) == paid_at.replace(microsecond=0):
        return dict(state or {})
    if have is not None and abs((paid_at - have).total_seconds()) <= slack_s:
        return dict(state or {})
    return _fresh(paid_at, won, buy)


def _fresh(paid_at: datetime, won: dict | None, buy: int | None) -> dict:
    fresh = {"anchor": paid_at.isoformat()}
    if buy is not None:
        fresh["buy"] = int(buy)
    if won:
        fresh["chain"] = {"theme": won["theme"], "step": int(won["step"]),
                          "px": int(won.get("px") or 0)}
    return fresh


def _closed(state: dict | None) -> set[int]:
    """Windows this cycle can no longer use — one send or one refusal each."""
    s = state or {}
    done = {int(e.get("w")) for e in (s.get("sent") or []) if e.get("w") is not None}
    done |= {int(w) for w in (s.get("spent") or [])}
    return done


def window(state: dict | None, n_since: int, *, early: bool = False,
           early_any: bool = False) -> int | None:
    """Which window his `n_since`-th message falls in, or None.

    `early` is the caller's `hook_upsell_early_ask AND he is asking` — W0 is the
    asks-only window, so a caller that has no ask never opens it. `early_any` is
    `hook_upsell_early_any`: the same W0 with no ask needed, never on his 1st.
    """
    n = int(n_since)
    done = _closed(state)
    if ((early or (early_any and n >= ANY_FROM))
            and EARLY[0] <= n <= EARLY[1] and 0 not in done):
        return 0
    if FIRST[0] <= n <= FIRST[1] and 1 not in done:
        return 1
    if n >= SECOND[0]:
        again, into = divmod(n - SECOND[0], REPEAT_EVERY)
        if into <= SECOND[1] - SECOND[0] and 2 + again not in done:
            return 2 + again
    return None


def due(state: dict | None, paid_at: datetime | None, *, n_since: int,
        now: datetime, message_id: int | None, early: bool = False,
        early_any: bool = False) -> int | None:
    """Is a hook due on THIS inbound, and in which window?

    Three questions, cheapest first: is the unlock recent enough to count as
    "after a buy"; have we already read this exact message (the read costs an
    LLM call and the same message cannot produce a different answer); and does
    his count land in an open window.
    """
    if paid_at is None:
        return None
    if (now - paid_at).total_seconds() > MAX_AGE_DAYS * 86400:
        return None
    seen = (state or {}).get("checked_mid")
    if seen is not None and message_id is not None and int(seen) == int(message_id):
        return None
    return window(state, n_since, early=early, early_any=early_any)


def stamp_checked(state: dict | None, message_id: int | None) -> dict:
    """"The read ran on this inbound and found nothing." The window STAYS OPEN —
    his next message inside it is read again."""
    out = dict(state or {})
    if message_id is not None:
        out["checked_mid"] = int(message_id)
    return out


def stamp_spent(state: dict | None, w: int) -> dict:
    """"The resolver refused inside window `w`." The vault could not serve this
    hook, and re-reading on his next two messages would buy the same refusal
    three times — so the window closes and the next one still gets its chance."""
    out = dict(state or {})
    out["spent"] = sorted({*(int(x) for x in (out.get("spent") or [])), int(w)})
    return out


def drop_theme(state: dict | None, theme: str | None) -> dict:
    """The vault had none of `theme`: not picked again this cycle."""
    out = dict(state or {})
    if theme:
        out["over"] = list(dict.fromkeys([*(out.get("over") or []), str(theme)]))
    return out


def last_themed(state: dict | None) -> dict | None:
    """The newest themed box of this cycle: the one whose unlock moves the chain on."""
    return next((e for e in reversed((state or {}).get("sent") or [])
                 if e.get("theme") and e.get("msg") is not None), None)


def themes(state: dict | None) -> tuple[dict | None, list[str]]:
    """(the chain still open, the themes that are over). A theme is over once a box of
    it went unpaid, the vault could not serve it, or its last step sold."""
    s = state or {}
    over = [str(e["theme"]) for e in (s.get("sent") or []) if e.get("theme")]
    over += s.get("over") or []
    chain = s.get("chain")
    if chain and int(chain["step"]) >= CHAIN_STEPS:
        over.append(str(chain["theme"]))
    if chain and chain["theme"] in over:
        chain = None
    return chain, list(dict.fromkeys(over))


def theme_line(state: dict | None) -> str:
    """What the read is told about the theme."""
    chain, over = themes(state)
    out = ("\n\nThe bridge never says the sets match or belong together. `subject` is "
           "one plain place or outfit, e.g. 'me in the shower': no mood, no story, and "
           "no word for how naked she is or what she does there. Only when he asks for "
           "something himself is it what he asked for, in his words.")
    stay = ("The next set stays in that place or outfit and goes one level further. This "
            "comes before kinds 2 and 3: small talk about his evening is no reason to "
            "change it. Only if he asks for something else, follow what he asks for.")
    if chain:
        out += (f"\n\nTHEME: {chain['theme']!r}, step {int(chain['step']) + 1} of "
                f"{CHAIN_STEPS}. He bought the step before. {stay} Add "
                '"same_theme": true or false to the JSON.')
    elif not over:
        out += f"\n\nThe set he bought last is step 1 of {CHAIN_STEPS}. {stay}"
    if over:
        out += ("\n\nOVER: " + ", ".join(repr(t) for t in over) + ". Nothing in the same "
                "place or outfit, even if the chat is about it. Another place and "
                "another outfit from the vault is reason enough: hook true, source "
                '"more". Only his own ask for one brings it back.')
    return out


def same_chain(state: dict | None, same_theme: bool) -> bool:
    """The read's `same_theme`, believed only while a theme is open."""
    return bool(same_theme and themes(state)[0])


def level(state: dict | None, same_theme: bool) -> str:
    """What the next step adds to the plain theme. Nothing after a theme he passed on:
    the new one starts gently. Broad words, or the matcher finds an item or two."""
    chain, over = themes(state)
    if chain and same_theme:
        return "touching myself"
    return "" if over else "uncovered"


def paid_step(state: dict | None, same_theme: bool) -> int:
    """What he paid for the step before this one, 0 when the next set starts a theme."""
    chain, _over = themes(state)
    return int(chain.get("px") or 0) if chain and same_theme else 0


def themed(state: dict | None, subject: str | None, same_theme: bool) -> dict:
    """The `theme`/`step` a box about to go out carries. A new theme starts at step 2."""
    if not subject:
        return {}
    chain, _over = themes(state)
    if chain and same_theme:
        return {"theme": chain["theme"], "step": int(chain["step"]) + 1}
    return {"theme": subject, "step": 2}


def stamp_sent(state: dict | None, w: int, n: int, msg_id: int | None,
               px: int | None, *, theme: dict | None = None) -> dict:
    """The CONFIRMED send. `msg_id` is the offer's own message id, which is what
    lets `own_open_offer` tell our unpaid box from anyone else's."""
    out = dict(state or {})
    out["sent"] = [*(out.get("sent") or []),
                   {"w": int(w), "n": int(n),
                    "msg": (int(msg_id) if msg_id is not None else None),
                    "px": (int(px) if px is not None else None), **(theme or {})}]
    return out


def own_open_offer(state: dict | None, offer_message_id: int | None) -> int | None:
    """Which window sent this open offer, or None if it is not one of ours.

    The caller uses it for the supersede rule: an unpaid box from an EARLIER
    window of the same cycle is expired and unsent so the later window can send
    a fresher one (W1 over W0, W2 over W0/W1). Anything else that is open — a
    post-buy rung, an ask-lane pack, a chatter's own PPV — is not ours to
    expire, and the window simply waits.
    """
    if offer_message_id is None:
        return None
    hit = [int(e["w"]) for e in ((state or {}).get("sent") or [])
           if e.get("msg") is not None and int(e["msg"]) == int(offer_message_id)]
    return max(hit) if hit else None


def bridge_ok(text: str | None) -> bool:
    """Would her one-line bridge survive `compose_caption`, AND say nothing about
    the media? Both halves — see `BRIDGE_BAN` for why one is not enough."""
    return voice_line_ok(text) and not BRIDGE_BAN.search(str(text or ""))


def effort_for(choices, saved: str | None, pick: str = "auto") -> str:
    """The `reasoning_effort` for the hook read. `""` means "send no such field".

    Two rules, and the operator's pick wins. `pick` is `hook_upsell_effort`: a
    value this model actually offers is used as-is, because the switch exists to
    be tested in production and the operator may deliberately go DOWN.

    Otherwise AUTO — the read is one short prompt with a real judgement in it, so
    it runs ONE STEP above the model's weakest setting, and never below what the
    operator saved for the account. A model with no effort control at all (an
    empty list, or a single choice that is therefore not a choice) gets `""`.

    `choices` is `llm_client.effort_options(model)`, weakest first:
    glm-5.3-flash (low, high, max) → "high"; deepseek-v4-pro (low, medium, high)
    → "medium"; deepseek-v4-flash () → "". A pick the model does not offer is
    NOT passed through — `llm_client._resolve_effort` raises on one — so it falls
    back to auto and the caller logs that it did.
    """
    opts = [str(c) for c in (choices or [])]
    want = str(pick or "auto").strip().lower()
    if want and want != "auto" and want in opts:
        return want
    if len(opts) < 2:
        return ""
    have = str(saved or "").strip().lower()
    at = opts.index(have) if have in opts else 0
    return opts[max(1, at)]
